import type { JsonValue } from "@get-bb/plugin-sdk";
import type {
  PluginEnvironmentProviderCreateContext,
  PluginEnvironmentProviderInputsSchema,
  PluginEnvironmentProviderProgress,
  PluginEnvironmentProviderRestoreContext,
} from "@get-bb/plugin-sdk/environment-provider";
import type { EnvironmentProviderRequirements } from "@get-bb/plugin/experimental";
import {
  createFakePluginHost,
  makeHostResponse,
  startPlugin,
  type FakePluginHarness,
  type FakeSdkOverrides,
} from "@get-bb/plugin/testing";
import { describe, expect, it, vi } from "vitest";
import { WorktreeHost } from "./contract.js";
import { GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID } from "./provider-id.js";
import plugin, { worktreeInputsSchema } from "./server.js";

type CreateContext = PluginEnvironmentProviderCreateContext<
  EnvironmentProviderRequirements,
  PluginEnvironmentProviderInputsSchema
>;
type RestoreContext = PluginEnvironmentProviderRestoreContext<
  EnvironmentProviderRequirements,
  PluginEnvironmentProviderInputsSchema
>;
type Project = CreateContext["project"];
type HostRpcCall = FakePluginHarness["experimental_hostRpcCalls"][number];

const HOST_ID = "host-a";
const PROJECT_ID = "project-1";
const THREAD_ID = "thr_1";
const SOURCE_PATH = "/checkouts/bb";
const WORKTREE_PATH =
  "/data/plugins/environment-git-worktree/worktrees/thr_1/bb";

const PROVISION_HOST = makeHostResponse({ id: HOST_ID, name: "Fake machine" });

const PROJECT: Project = {
  id: PROJECT_ID,
  kind: "standard",
  name: "bb",
  gitRemoteUrl: null,
  createdAt: 1,
  updatedAt: 1,
};

function wire(method: string): string {
  return `svc.environment-git-worktree.host.${method}`;
}

async function setup(
  callHost: (call: HostRpcCall) => Promise<unknown> | unknown = (call) => {
    if (call.method === wire("create")) {
      return {
        status: "created",
        path: WORKTREE_PATH,
        baseBranch: "main",
        ownsBranch:
          WorktreeHost.members.create.input.parse(call.input).branchMode ===
          "reset",
      };
    }
    if (call.method === wire("nameBranch")) return { status: "named" };
    if (call.method === wire("remove")) return { status: "removed" };
    throw new Error(`unexpected host method ${call.method}`);
  },
  sdk: FakeSdkOverrides = {},
) {
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: callHost,
    sdk,
  });
  await startPlugin(plugin, { bb });
  const provider = harness.registrations.environmentProviders.get(
    GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID,
  );
  if (provider === undefined) throw new Error("Provider not registered");
  if (provider.apiVersion !== 2) throw new Error("Expected version 2");
  const steps: string[] = [];
  const logs: string[] = [];
  const report: PluginEnvironmentProviderProgress = {
    step: (text) => steps.push(text),
    log: (text) => logs.push(text),
  };
  const signal = new AbortController().signal;
  const order: string[] = [];
  const context: CreateContext = {
    environment: { id: "env_1", name: null, projectId: PROJECT_ID },
    project: PROJECT,
    host: PROVISION_HOST,
    projectCheckout: { ownsPath: false, path: SOURCE_PATH },
    gitRemote: null,
    inputs: { branch: { kind: "default" }, folders: [] },
    branchName: async () => {
      order.push("branchName");
      return "bb/test";
    },
    setup: async (path, options) => {
      const folders = options?.folders ?? [];
      order.push(
        folders.length === 0
          ? `setup ${path}`
          : `setup ${path} after ${folders.join(", ")}`,
      );
    },
    adopt: async (id) => {
      order.push(`adopt ${id}`);
    },
    attempt: 1,
    pathKey: THREAD_ID,
    report,
    signal,
  };
  const restore = provider.restore;
  if (restore === null) throw new Error("Provider cannot restore");
  return {
    context,
    harness,
    logs,
    order,
    provider,
    report,
    restore,
    signal,
    steps,
  };
}

function restoreContext(
  context: CreateContext,
  branchName: string | null,
): RestoreContext {
  return {
    ...context,
    pathKey: "replacement",
    attempt: 2,
    previous: {
      environment: {
        id: "env-retired",
        name: null,
        projectId: PROJECT_ID,
        hostId: HOST_ID,
        path: WORKTREE_PATH,
        additionalPaths: [],
        isGitRepo: true,
        isWorktree: true,
        branchName,
        baseBranch: "main",
        defaultBranch: "main",
        mergeBaseBranch: "main",
        status: "destroyed",
        environmentProviderId: GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID,
        lifecycle: {
          phase: "destroyed",
          retireAt: null,
          teardown: { status: "removed", attempt: 1, needsRecovery: false },
        },
        hostLifecycle: "active",
        environmentProviderSelection: null,
        environmentProviderInstanceKey: THREAD_ID,
        managed: true,
        heldBy: null,
        statusMessage: null,
        workspaceProvisionType: "managed-worktree",
        createdAt: 1,
        updatedAt: 2,
      },
      resource: null,
    },
  };
}

describe("worktree resource operations", () => {
  it("creates a detached worktree, starts setup there, then names its branch", async () => {
    const fixture = await setup();
    expect(await fixture.provider.create(fixture.context)).toEqual({
      status: "created",
      path: WORKTREE_PATH,
      ownsPath: true,
      mergeBaseBranch: "main",
      resource: {
        ownedBranch: {
          name: "bb/test",
          repositoryPath: SOURCE_PATH,
          baseBranch: "main",
        },
        folderBranches: [],
      },
    });
    expect(fixture.harness.experimental_hostRpcCalls).toMatchObject([
      {
        method: wire("create"),
        hostId: HOST_ID,
        input: {
          operationId: `create#${THREAD_ID}#1`,
          branchName: null,
          pathKey: THREAD_ID,
          baseBranch: { kind: "default" },
          branchMode: "reset",
        },
        signal: fixture.signal,
      },
      {
        method: wire("nameBranch"),
        input: {
          operationId: `name#${THREAD_ID}#1`,
          path: WORKTREE_PATH,
          branchName: "bb/test",
        },
      },
    ]);
    expect(fixture.order).toEqual([`setup ${WORKTREE_PATH}`, "branchName"]);
  });

  it("creates when saved worktree inputs omit folders", async () => {
    const fixture = await setup();
    const created = await fixture.provider.create({
      ...fixture.context,
      inputs: { branch: { kind: "named", name: "release" } },
    });
    expect(created).toMatchObject({ status: "created", path: WORKTREE_PATH });
    expect(fixture.harness.experimental_hostRpcCalls[0]?.input).toMatchObject({
      baseBranch: { kind: "named", name: "release" },
      branchMode: "reset",
    });
  });

  it("removes the worktree and the branch it may have made when naming fails", async () => {
    const fixture = await setup((call) => {
      if (call.method === wire("create"))
        return {
          status: "created",
          path: WORKTREE_PATH,
          baseBranch: "main",
          ownsBranch: false,
        };
      if (call.method === wire("nameBranch"))
        return { status: "failed", message: "switch failed" };
      if (call.method === wire("remove")) return { status: "removed" };
      throw new Error(`unexpected host method ${call.method}`);
    });
    expect(await fixture.provider.create(fixture.context)).toEqual({
      status: "failed",
      message: "switch failed",
    });
    expect(fixture.harness.experimental_hostRpcCalls.at(-1)).toMatchObject({
      method: wire("remove"),
      input: {
        path: WORKTREE_PATH,
        ownedBranch: {
          name: "bb/test",
          repositoryPath: SOURCE_PATH,
          baseBranch: "main",
        },
      },
    });
  });

  it("restores on the destroyed environment's branch, keeping its commits", async () => {
    const fixture = await setup();
    const restored = await fixture.restore({
      ...restoreContext(fixture.context, "bb/original-thread"),
      inputs: { branch: { kind: "named", name: "release" }, folders: [] },
    });
    expect(restored).not.toHaveProperty("resource");
    expect(fixture.harness.experimental_hostRpcCalls[0]?.input).toMatchObject({
      branchName: "bb/original-thread",
      baseBranch: { kind: "named", name: "release" },
      branchMode: "reuse-existing",
      pathKey: "replacement",
    });
  });

  it("restores when saved worktree inputs omit folders", async () => {
    const fixture = await setup();
    const restored = await fixture.restore({
      ...restoreContext(fixture.context, "bb/original-thread"),
      inputs: { branch: { kind: "named", name: "release" } },
    });
    expect(restored).toMatchObject({ status: "created", path: WORKTREE_PATH });
    expect(fixture.harness.experimental_hostRpcCalls[0]?.input).toMatchObject({
      branchName: "bb/original-thread",
      branchMode: "reuse-existing",
    });
    expect(fixture.order).toEqual([`setup ${WORKTREE_PATH}`]);
  });

  it("refuses to restore a worktree that had no branch checked out", async () => {
    const fixture = await setup();
    expect(
      await fixture.restore(restoreContext(fixture.context, null)),
    ).toMatchObject({
      status: "failed",
      message: expect.stringContaining("no branch"),
    });
    expect(fixture.harness.experimental_hostRpcCalls).toHaveLength(0);
  });

  it("forwards host progress while create is running", async () => {
    let finish: (value: unknown) => void = () => {};
    const fixture = await setup((call) =>
      call.method === wire("nameBranch")
        ? { status: "named" }
        : new Promise((resolve) => {
            finish = resolve;
          }),
    );
    const creating = fixture.provider.create(fixture.context);
    await vi.waitFor(() => {
      expect(fixture.harness.experimental_hostRpcCalls).toHaveLength(1);
    });
    await fixture.harness.experimental_emitHostSignal(
      HOST_ID,
      wire("progress"),
      {
        operationId: `create#${THREAD_ID}#1`,
        type: "step",
        text: "Creating worktree",
        status: "started",
      },
    );
    await fixture.harness.experimental_emitHostSignal(
      HOST_ID,
      wire("progress"),
      {
        operationId: `create#${THREAD_ID}#1`,
        type: "output",
        text: "cloning",
        status: null,
      },
    );
    expect(fixture.steps).toEqual(["Creating worktree"]);
    expect(fixture.logs).toEqual(["cloning"]);
    finish({
      status: "created",
      path: WORKTREE_PATH,
      baseBranch: null,
      ownsBranch: true,
    });
    await expect(creating).resolves.toMatchObject({ status: "created" });
  });

  it("returns terminal creation failures for host and transport errors", async () => {
    const failed = await setup(() => ({ status: "failed", message: "dirty" }));
    await expect(failed.provider.create(failed.context)).resolves.toEqual({
      status: "failed",

      message: "dirty",
    });
    const offline = await setup(() => {
      throw new Error("offline");
    });
    await expect(offline.provider.create(offline.context)).resolves.toEqual({
      status: "failed",

      message: "offline",
    });
  });

  it("removes by path key even when create never returned a path", async () => {
    const fixture = await setup();
    expect(
      await fixture.provider.remove({
        environment: null,
        hostId: HOST_ID,
        path: null,
        pathKey: THREAD_ID,
        resource: null,
        attempt: 1,
        report: fixture.report,
        signal: fixture.signal,
      }),
    ).toEqual({ status: "removed" });
    const call = fixture.harness.experimental_hostRpcCalls[0];
    expect(WorktreeHost.members.remove.input.parse(call?.input)).toMatchObject({
      pathKey: THREAD_ID,
      path: null,
      ownedBranch: null,
    });
  });

  it("asks the host to delete only the branch recorded as its own", async () => {
    const fixture = await setup();
    const ownedBranch = {
      name: "bb/test",
      repositoryPath: SOURCE_PATH,
      baseBranch: "origin/main",
    };
    const resources: JsonValue[] = [
      { ownedBranch },
      null,
      { unexpected: true },
    ];
    for (const resource of resources) {
      await fixture.provider.remove({
        environment: null,
        hostId: HOST_ID,
        path: WORKTREE_PATH,
        pathKey: THREAD_ID,
        resource,
        attempt: 1,
        report: fixture.report,
        signal: fixture.signal,
      });
    }
    expect(
      fixture.harness.experimental_hostRpcCalls.map(
        (call) =>
          WorktreeHost.members.remove.input.parse(call.input).ownedBranch,
      ),
    ).toEqual([ownedBranch, null, null]);
  });
});

describe("branching project folders", () => {
  const API = "/code/api";
  const API_WORKTREE =
    "/data/plugins/environment-git-worktree/worktrees/thr_1/api";
  const FOLDER_SDK: FakeSdkOverrides = {
    projects: {
      get: () => ({
        sources: [
          {
            id: "src_1",
            type: "local_path",
            hostId: HOST_ID,
            path: SOURCE_PATH,
          },
        ],
      }),
      sources: {
        experimental_folders: {
          list: () => [
            { id: "fld_1", projectSourceId: "src_1", path: API, createdAt: 1 },
            {
              id: "fld_2",
              projectSourceId: "src_1",
              path: "/code/web",
              createdAt: 1,
            },
          ],
        },
      },
    },
  };

  function folderHost(
    folders: (input: unknown) => unknown = () => ({
      status: "created",
      folders: [
        {
          sourcePath: API,
          path: API_WORKTREE,
          baseBranch: "origin/main",
          ownsBranch: false,
        },
      ],
    }),
  ) {
    return (call: HostRpcCall) => {
      if (call.method === wire("create"))
        return {
          status: "created",
          path: WORKTREE_PATH,
          baseBranch: "main",
          ownsBranch: false,
        };
      if (call.method === wire("createFolders")) return folders(call.input);
      if (call.method === wire("nameBranch")) return { status: "named" };
      if (call.method === wire("remove")) return { status: "removed" };
      throw new Error(`unexpected host method ${call.method}`);
    };
  }

  it("makes a worktree of each chosen folder before setup, names it on the thread's branch, and replaces the folder with it", async () => {
    const fixture = await setup(folderHost(), FOLDER_SDK);
    const context = {
      ...fixture.context,
      inputs: { branch: { kind: "default" }, folders: [`${API}/`] },
    };
    expect(await fixture.provider.validate?.(context)).toEqual({
      action: "accept",
    });
    const created = await fixture.provider.create(context);
    expect(created).toEqual({
      status: "created",
      path: WORKTREE_PATH,
      ownsPath: true,
      mergeBaseBranch: "main",
      additionalPaths: [{ path: API_WORKTREE, replaces: API }],
      resource: {
        ownedBranch: {
          name: "bb/test",
          repositoryPath: SOURCE_PATH,
          baseBranch: "main",
        },
        folderBranches: [
          { name: "bb/test", repositoryPath: API, baseBranch: "origin/main" },
        ],
      },
    });
    expect(
      fixture.harness.experimental_hostRpcCalls.map((call) => [
        call.method,
        call.input,
      ]),
    ).toMatchObject([
      [wire("create"), { branchName: null }],
      [
        wire("createFolders"),
        {
          sourcePath: SOURCE_PATH,
          path: WORKTREE_PATH,
          folders: [API],
          branchName: null,
          branchMode: "reset",
        },
      ],
      [wire("nameBranch"), { path: WORKTREE_PATH, branchName: "bb/test" }],
      [
        wire("nameBranch"),
        { sourcePath: API, path: API_WORKTREE, branchName: "bb/test" },
      ],
    ]);
    expect(fixture.order).toEqual([
      `setup ${WORKTREE_PATH} after ${API_WORKTREE}`,
      "branchName",
    ]);

    await fixture.provider.remove({
      environment: null,
      hostId: HOST_ID,
      path: WORKTREE_PATH,
      pathKey: THREAD_ID,
      resource:
        created.status === "created" ? (created.resource ?? null) : null,
      attempt: 1,
      report: fixture.report,
      signal: fixture.signal,
    });
    expect(fixture.harness.experimental_hostRpcCalls.at(-1)).toMatchObject({
      method: wire("remove"),
      input: {
        path: WORKTREE_PATH,
        folderBranches: [
          { name: "bb/test", repositoryPath: API, baseBranch: "origin/main" },
        ],
      },
    });
  });

  it("refuses a folder that is not one of the project's folders on the machine", async () => {
    const fixture = await setup(folderHost(), FOLDER_SDK);
    const context = {
      ...fixture.context,
      inputs: { branch: { kind: "default" }, folders: ["/code/other"] },
    };
    expect(await fixture.provider.validate?.(context)).toEqual({
      action: "refuse",
      message: expect.stringContaining(
        "/code/other is not one of this project's folders",
      ),
    });
    expect(await fixture.provider.create(context)).toMatchObject({
      status: "failed",
    });
    expect(fixture.harness.experimental_hostRpcCalls).toEqual([]);
  });

  it("sets up each folder worktree a restore makes before its main worktree", async () => {
    const fixture = await setup(folderHost(), FOLDER_SDK);
    const restored = await fixture.restore({
      ...restoreContext(fixture.context, "bb/original-thread"),
      inputs: { branch: { kind: "default" }, folders: [API] },
    });
    expect(restored).toMatchObject({
      status: "created",
      additionalPaths: [{ path: API_WORKTREE, replaces: API }],
    });
    expect(fixture.order).toEqual([
      `setup ${WORKTREE_PATH} after ${API_WORKTREE}`,
    ]);
  });

  it("restores without a folder that left the project, and clears the recorded folder lists", async () => {
    const fixture = await setup(folderHost(), FOLDER_SDK);
    const restored = await fixture.restore({
      ...restoreContext(fixture.context, "bb/original-thread"),
      inputs: { branch: { kind: "default" }, folders: ["/code/gone"] },
    });
    expect(restored).toMatchObject({
      status: "created",
      path: WORKTREE_PATH,
      additionalPaths: [],
    });
    expect(fixture.steps).toContain(
      "Skipped /code/gone: it is no longer one of this project's folders",
    );
    expect(
      fixture.harness.experimental_hostRpcCalls.map((call) => call.method),
    ).toEqual([wire("create")]);
  });

  it("fails the create and removes the main worktree when a folder worktree fails", async () => {
    const fixture = await setup(
      folderHost(() => ({
        status: "failed",
        message: "api is not a repository",
      })),
      FOLDER_SDK,
    );
    expect(
      await fixture.provider.create({
        ...fixture.context,
        inputs: { branch: { kind: "default" }, folders: [API] },
      }),
    ).toEqual({ status: "failed", message: "api is not a repository" });
    expect(fixture.harness.experimental_hostRpcCalls.at(-1)).toMatchObject({
      method: wire("remove"),
      input: { path: WORKTREE_PATH, ownedBranch: null, folderBranches: [] },
    });
    expect(fixture.order).toEqual([]);
  });
});

describe("adopting an existing worktree", () => {
  const EXISTING_PATH = "/code/bb-feature";

  async function setupAdoption(
    overrides: {
      resolve?: unknown;
    } = {},
  ) {
    const fixture = await setup((call) => {
      if (call.method === wire("resolveExistingWorktree")) {
        return (
          overrides.resolve ?? {
            status: "resolved",
            path: EXISTING_PATH,
            branch: "feature",
          }
        );
      }
      if (call.method === wire("remove")) return { status: "removed" };
      throw new Error(`unexpected host method ${call.method}`);
    });
    return {
      ...fixture,
      context: {
        ...fixture.context,
        inputs: { kind: "existing" as const, path: EXISTING_PATH },
      },
    };
  }

  it("attaches the existing path without taking ownership of it", async () => {
    const fixture = await setupAdoption();

    expect(
      await fixture.provider.locate?.({
        host: fixture.context.host,
        projectCheckout: fixture.context.projectCheckout,
        inputs: fixture.context.inputs,
      }),
    ).toEqual({ path: EXISTING_PATH, reuse: true });
    expect(await fixture.provider.create(fixture.context)).toEqual({
      status: "created",
      path: EXISTING_PATH,
      ownsPath: false,
      resource: { adopted: true },
    });
    expect(fixture.harness.experimental_hostRpcCalls).toHaveLength(1);
    expect(fixture.harness.experimental_hostRpcCalls[0]?.method).toBe(
      wire("resolveExistingWorktree"),
    );
  });

  it("restores by adopting the same existing path again", async () => {
    const fixture = await setupAdoption();

    expect(
      await fixture.restore({
        ...restoreContext(fixture.context, "feature"),
        inputs: fixture.context.inputs,
      }),
    ).toEqual({
      status: "created",
      path: EXISTING_PATH,
      ownsPath: false,
      resource: { adopted: true },
    });
    expect(fixture.harness.experimental_hostRpcCalls[0]?.method).toBe(
      wire("resolveExistingWorktree"),
    );
  });

  it("refuses a path the host will not resolve", async () => {
    const fixture = await setupAdoption({
      resolve: { status: "failed", message: "not a worktree of this repo" },
    });

    expect(await fixture.provider.create(fixture.context)).toEqual({
      status: "failed",
      message: "not a worktree of this repo",
    });
  });

  it("never asks the host to delete a directory it adopted", async () => {
    const fixture = await setupAdoption();

    expect(
      await fixture.provider.remove({
        environment: null,
        hostId: HOST_ID,
        path: EXISTING_PATH,
        pathKey: THREAD_ID,
        resource: { adopted: true },
        attempt: 1,
        report: fixture.report,
        signal: fixture.signal,
      }),
    ).toEqual({ status: "removed" });
    expect(fixture.harness.experimental_hostRpcCalls).toHaveLength(0);
  });

  it("still deletes a worktree it created", async () => {
    const fixture = await setupAdoption();

    await fixture.provider.remove({
      environment: null,
      hostId: HOST_ID,
      path: WORKTREE_PATH,
      pathKey: THREAD_ID,
      resource: null,
      attempt: 1,
      report: fixture.report,
      signal: fixture.signal,
    });
    expect(fixture.harness.experimental_hostRpcCalls[0]?.method).toBe(
      wire("remove"),
    );
  });

  it("keeps parsing inputs persisted before adoption existed", () => {
    expect(worktreeInputsSchema.parse({ branch: { kind: "default" } })).toEqual(
      {
        branch: { kind: "default" },
        folders: [],
      },
    );
    expect(
      worktreeInputsSchema.parse({ branch: { kind: "named", name: "main" } }),
    ).toEqual({ branch: { kind: "named", name: "main" }, folders: [] });
    expect(
      worktreeInputsSchema.parse({ kind: "existing", path: "/code/wt" }),
    ).toEqual({ kind: "existing", path: "/code/wt" });
  });
});

describe("default branch label routing", () => {
  it.each([
    { hostId: "host-b", expectedHost: "host-b", expectedPath: "/b" },
    { hostId: null, expectedHost: "host-a", expectedPath: "/a" },
    { hostId: "missing", expectedHost: null, expectedPath: null },
  ])(
    "uses the selected source for $hostId",
    async ({ hostId, expectedHost, expectedPath }) => {
      const { bb, harness } = createFakePluginHost({
        sdk: {
          projects: {
            get: () => ({
              sources: [
                {
                  type: "local_path",
                  hostId: "host-a",
                  path: "/a",
                  isDefault: true,
                },
                {
                  type: "local_path",
                  hostId: "host-b",
                  path: "/b",
                  isDefault: false,
                },
              ],
            }),
          },
        },
        experimental_callHostRpc: () => ({ branch: "origin/main" }),
      });
      await startPlugin(plugin, { bb });
      expect(
        await harness.callRpc("defaultBaseBranch", {
          projectId: PROJECT_ID,
          hostId,
        }),
      ).toEqual({ branch: expectedHost === null ? null : "origin/main" });
      if (expectedHost === null) {
        expect(harness.experimental_hostRpcCalls).toHaveLength(0);
      } else {
        expect(harness.experimental_hostRpcCalls).toHaveLength(1);
        expect(harness.experimental_hostRpcCalls[0]).toMatchObject({
          method: wire("defaultBaseBranch"),
          hostId: expectedHost,
          input: { sourcePath: expectedPath },
        });
      }
    },
  );
});

describe("project checkout lookups", () => {
  it("lists a machine's folders and worktrees under their stable RPC names", async () => {
    const { bb, harness } = createFakePluginHost({
      sdk: {
        projects: {
          get: () => ({
            sources: [
              { id: "src_b", type: "local_path", hostId: "host-b", path: "/b" },
            ],
          }),
          sources: {
            experimental_folders: {
              list: () => [
                {
                  id: "fld_1",
                  projectSourceId: "src_b",
                  path: "/b/api",
                  createdAt: 1,
                },
              ],
            },
          },
        },
      },
      experimental_callHostRpc: ({ method }) =>
        method === wire("listWorktrees")
          ? { worktrees: [] }
          : { paths: ["/b/api"] },
    });
    await startPlugin(plugin, { bb });
    const target = { projectId: PROJECT_ID, hostId: "host-b" };
    expect(await harness.callRpc("listBranchableFolders", target)).toEqual({
      folders: ["/b/api"],
    });
    expect(await harness.callRpc("listExistingWorktrees", target)).toEqual({
      worktrees: [],
    });
    expect(harness.experimental_hostRpcCalls).toMatchObject([
      {
        method: wire("listFolderRepositories"),
        hostId: "host-b",
        input: { paths: ["/b/api"] },
      },
      {
        method: wire("listWorktrees"),
        hostId: "host-b",
        input: { sourcePath: "/b" },
      },
    ]);
  });
});

describe("per-project worktree opt-out", () => {
  const OTHER_PROJECT: Project = {
    id: "project-2",
    kind: "standard",
    name: "docs",
    gitRemoteUrl: null,
    createdAt: 1,
    updatedAt: 1,
  };

  function projectsSdk(
    projects: readonly Project[] = [PROJECT, OTHER_PROJECT],
  ): FakeSdkOverrides {
    return {
      projects: {
        list: () =>
          projects.map((project) => ({
            ...project,
            sources: [],
          })),
        get: ({ projectId }) => {
          if (projectId === "proj_personal") {
            return {
              id: "proj_personal",
              kind: "personal",
              name: "Personal",
              gitRemoteUrl: null,
              createdAt: 1,
              updatedAt: 1,
              sources: [],
            };
          }
          const found = projects.find((project) => project.id === projectId);
          if (found === undefined) {
            const error = new Error(`Project ${projectId} not found`);
            Object.assign(error, { status: 404 });
            throw error;
          }
          return { ...found, sources: [] };
        },
      },
      environments: {
        list: () => [],
      },
      hosts: {
        list: () => [],
      },
    };
  }

  it("reports unavailable and refuses validation while disabled, then restores availability on re-enable", async () => {
    const fixture = await setup(undefined, projectsSdk());
    const availabilityContext = {
      project: PROJECT,
      host: PROVISION_HOST,
      projectCheckout: { path: SOURCE_PATH },
      gitRemote: null,
    };

    expect(await fixture.provider.availability?.(availabilityContext)).toEqual({
      status: "available",
    });
    expect(await fixture.provider.validate?.(fixture.context)).toEqual({
      action: "accept",
    });
    expect(fixture.harness.recheckCount).toBe(0);

    const disabledStatus = await fixture.harness.callRpc(
      "setProjectWorktreesEnabled",
      { projectId: PROJECT_ID, enabled: false },
    );
    expect(disabledStatus).toEqual({
      projects: [
        { projectId: PROJECT_ID, projectName: "bb", worktreesEnabled: false },
        { projectId: "project-2", projectName: "docs", worktreesEnabled: true },
      ],
    });
    expect(fixture.harness.recheckCount).toBe(1);
    expect(fixture.harness.experimental_rpcInvalidations.flat()).toContainEqual(
      expect.stringContaining("projectWorktreeSettings"),
    );
    expect(await fixture.provider.availability?.(availabilityContext)).toEqual({
      status: "unavailable",
      message: "Worktrees are disabled for bb.",
    });
    expect(
      await fixture.provider.availability?.({
        ...availabilityContext,
        project: OTHER_PROJECT,
      }),
    ).toEqual({ status: "available" });
    expect(await fixture.provider.validate?.(fixture.context)).toEqual({
      action: "refuse",
      message: "Worktrees are disabled for bb.",
    });

    const reenabledStatus = await fixture.harness.callRpc(
      "setProjectWorktreesEnabled",
      { projectId: PROJECT_ID, enabled: true },
    );
    expect(reenabledStatus).toEqual({
      projects: [
        { projectId: PROJECT_ID, projectName: "bb", worktreesEnabled: true },
        { projectId: "project-2", projectName: "docs", worktreesEnabled: true },
      ],
    });
    expect(fixture.harness.recheckCount).toBe(2);
    expect(await fixture.provider.availability?.(availabilityContext)).toEqual({
      status: "available",
    });
    expect(await fixture.provider.validate?.(fixture.context)).toEqual({
      action: "accept",
    });

    await fixture.harness.lifecycle.dispose();
  });

  it("supports bb worktree disable, enable, and disabled in text and JSON modes", async () => {
    const fixture = await setup(undefined, projectsSdk());

    const initialText = await fixture.harness.runCli(["disabled"]);
    expect(initialText).toEqual({
      exitCode: 0,
      stdout: "Worktrees are enabled for all projects.",
      stderr: "",
    });
    const initialJson = await fixture.harness.runCli(["disabled", "--json"]);
    expect(initialJson.exitCode).toBe(0);
    expect(JSON.parse(initialJson.stdout)).toEqual({ disabled: [] });

    const disabledText = await fixture.harness.runCli(["disable", PROJECT_ID]);
    expect(disabledText).toEqual({
      exitCode: 0,
      stdout:
        "Disabled git worktrees for bb (project-1). New threads will use the project checkout.",
      stderr: "",
    });

    const disabledJson = await fixture.harness.runCli([
      "disable",
      "project-2",
      "--json",
    ]);
    expect(disabledJson.exitCode).toBe(0);
    expect(JSON.parse(disabledJson.stdout)).toEqual({
      projectId: "project-2",
      projectName: "docs",
      worktreesEnabled: false,
      disabled: [
        { projectId: PROJECT_ID, projectName: "bb" },
        { projectId: "project-2", projectName: "docs" },
      ],
    });

    const listedText = await fixture.harness.runCli(["disabled"]);
    expect(listedText).toEqual({
      exitCode: 0,
      stdout: "bb (project-1)\ndocs (project-2)",
      stderr: "",
    });
    const listedJson = await fixture.harness.runCli(["disabled", "--json"]);
    expect(listedJson.exitCode).toBe(0);
    expect(JSON.parse(listedJson.stdout)).toEqual({
      disabled: [
        { projectId: PROJECT_ID, projectName: "bb" },
        { projectId: "project-2", projectName: "docs" },
      ],
    });

    const enabledText = await fixture.harness.runCli(["enable", PROJECT_ID]);
    expect(enabledText).toEqual({
      exitCode: 0,
      stdout: "Enabled git worktrees for bb (project-1).",
      stderr: "",
    });
    const enabledJson = await fixture.harness.runCli([
      "enable",
      "project-2",
      "--json",
    ]);
    expect(enabledJson.exitCode).toBe(0);
    expect(JSON.parse(enabledJson.stdout)).toEqual({
      projectId: "project-2",
      projectName: "docs",
      worktreesEnabled: true,
      disabled: [],
    });

    await fixture.harness.lifecycle.dispose();
  });

  it("refuses unknown project IDs and proj_personal in CLI and RPC", async () => {
    const fixture = await setup(undefined, projectsSdk());

    const personalCli = await fixture.harness.runCli([
      "disable",
      "proj_personal",
    ]);
    expect(personalCli.exitCode).toBe(1);
    expect(personalCli.stderr).toContain("Personal does not use git worktrees");

    const missingCli = await fixture.harness.runCli([
      "disable",
      "proj_missing",
    ]);
    expect(missingCli.exitCode).toBe(1);
    expect(missingCli.stderr).toContain("proj_missing");

    await expect(
      fixture.harness.callRpc("setProjectWorktreesEnabled", {
        projectId: "proj_personal",
        enabled: false,
      }),
    ).rejects.toThrow("Personal does not use git worktrees");

    await expect(
      fixture.harness.callRpc("setProjectWorktreesEnabled", {
        projectId: "proj_missing",
        enabled: false,
      }),
    ).rejects.toThrow("proj_missing");

    await fixture.harness.lifecycle.dispose();
  });

  it("persists disabled projects deduplicated and sorted in KV across plugin restarts", async () => {
    const { bb, harness } = createFakePluginHost({
      sdk: projectsSdk(),
    });
    await bb.storage.kv.set("disabled-projects", [
      "project-2",
      PROJECT_ID,
      "project-2",
    ]);
    await startPlugin(plugin, { bb });

    const status = await harness.callRpc("projectWorktreeSettings", {});
    expect(status).toEqual({
      projects: [
        { projectId: PROJECT_ID, projectName: "bb", worktreesEnabled: false },
        {
          projectId: "project-2",
          projectName: "docs",
          worktreesEnabled: false,
        },
      ],
    });

    await harness.callRpc("setProjectWorktreesEnabled", {
      projectId: PROJECT_ID,
      enabled: false,
    });
    expect(await bb.storage.kv.get("disabled-projects")).toEqual([
      PROJECT_ID,
      "project-2",
    ]);

    await harness.lifecycle.dispose();
  });

  it("serializes concurrent setProjectWorktreesEnabled calls so both disabled projects survive in KV", async () => {
    const { bb, harness } = createFakePluginHost({
      sdk: projectsSdk(),
    });
    const originalSet = bb.storage.kv.set.bind(bb.storage.kv);
    vi.spyOn(bb.storage.kv, "set").mockImplementation(async (key, value) => {
      if (key === "disabled-projects") {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return originalSet(key, value);
    });
    await startPlugin(plugin, { bb });

    await Promise.all([
      harness.callRpc("setProjectWorktreesEnabled", {
        projectId: PROJECT_ID,
        enabled: false,
      }),
      harness.callRpc("setProjectWorktreesEnabled", {
        projectId: OTHER_PROJECT.id,
        enabled: false,
      }),
    ]);

    expect(await bb.storage.kv.get("disabled-projects")).toEqual([
      PROJECT_ID,
      OTHER_PROJECT.id,
    ]);
    expect(await harness.callRpc("projectWorktreeSettings", {})).toEqual({
      projects: [
        { projectId: PROJECT_ID, projectName: "bb", worktreesEnabled: false },
        {
          projectId: OTHER_PROJECT.id,
          projectName: "docs",
          worktreesEnabled: false,
        },
      ],
    });

    await harness.lifecycle.dispose();
  });

  it("fails create directly for a disabled project without invoking the host, while still allowing restore", async () => {
    const fixture = await setup(undefined, projectsSdk());
    await fixture.harness.callRpc("setProjectWorktreesEnabled", {
      projectId: PROJECT_ID,
      enabled: false,
    });

    expect(await fixture.provider.create(fixture.context)).toEqual({
      status: "failed",
      message: "Worktrees are disabled for bb.",
    });
    expect(fixture.harness.experimental_hostRpcCalls).toHaveLength(0);

    const restored = await fixture.restore(
      restoreContext(fixture.context, "bb/original-thread"),
    );
    expect(restored).toMatchObject({
      status: "created",
      path: WORKTREE_PATH,
    });
    expect(fixture.harness.experimental_hostRpcCalls[0]?.method).toBe(
      wire("create"),
    );

    await fixture.harness.lifecycle.dispose();
  });
});

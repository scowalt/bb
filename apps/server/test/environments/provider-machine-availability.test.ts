import { validatePluginEnvironmentProviderDeclaration } from "@get-bb/plugin-sdk/internal/host-policy";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  environmentProviderMachineAvailability,
  invalidateEnvironmentProviderMachineAvailability,
} from "../../src/services/environments/provider-machine-availability.js";
import {
  setPluginEnvironmentProviderBridge,
  type PluginEnvironmentProviderRecord,
} from "../../src/services/plugins/plugin-environment-provider-registry.js";
import { invokePluginInline } from "../../src/services/plugins/plugin-hook-registry.js";
import { registerTestHostRpcCapture } from "../helpers/commands.js";
import {
  seedHost,
  seedHostSession,
  seedProjectWithSource,
} from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

function installRecord(args: {
  id?: string;
  requiresGitCheckout?: boolean;
  availability?: (
    context: unknown,
  ) =>
    | { status: "available" }
    | { status: "unavailable"; message: string }
    | { status: "setup-required"; message: string };
}): PluginEnvironmentProviderRecord {
  const record: PluginEnvironmentProviderRecord = {
    pluginId: "environment-git-worktree",
    provider: validatePluginEnvironmentProviderDeclaration({
      apiVersion: 2,
      id: args.id ?? "git-worktree",
      displayName: "Worktree",
      description: "Create a worktree.",
      icon: "FolderGit",
      requires: { gitCheckout: args.requiresGitCheckout ?? true },
      ...(args.availability === undefined
        ? {}
        : { availability: args.availability }),
      create: async () => ({ status: "failed", message: "not used" }),
      remove: async () => ({ status: "removed" }),
    }),
  };
  setPluginEnvironmentProviderBridge({
    listEnvironmentProviders: () => [record],
    getEnvironmentProvider: (id) =>
      id === record.provider.id ? record : undefined,
    invokeProvider: (_record, _label, run) => invokePluginInline(run),
    decisionTimeoutMs: 10_000,
  });
  return record;
}

describe("environmentProviderMachineAvailability", () => {
  afterEach(() => {
    setPluginEnvironmentProviderBridge(undefined);
    invalidateEnvironmentProviderMachineAvailability();
  });

  it("resolves plugin unavailable before inspecting git checkout on a connected host", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-connected-disabled",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/disabled-project",
      });
      const inspect = vi.fn();
      registerTestHostRpcCapture(harness, {
        hostId: host.id,
        sessionId: session.id,
        onInspectGitCheckout: inspect,
      });
      const notifySystem = vi.spyOn(harness.hub, "notifySystem");
      const availability = vi.fn(() => ({
        status: "unavailable" as const,
        message: `Worktrees are disabled for ${project.name}.`,
      }));
      const record = installRecord({ availability, requiresGitCheckout: true });

      expect(
        environmentProviderMachineAvailability(harness.deps, record, {
          projectId: project.id,
          hostId: host.id,
        }),
      ).toEqual({ [host.id]: null });

      await vi.waitFor(() => {
        expect(
          environmentProviderMachineAvailability(harness.deps, record, {
            projectId: project.id,
            hostId: host.id,
          }),
        ).toEqual({
          [host.id]: {
            status: "unavailable",
            message: `Worktrees are disabled for ${project.name}.`,
          },
        });
      });

      expect(availability).toHaveBeenCalledTimes(1);
      expect(inspect).not.toHaveBeenCalled();
      expect(notifySystem).toHaveBeenCalledWith([
        "environment-availability-changed",
      ]);
    });
  });

  it("reports plugin unavailable on a disconnected host without a host RPC", async () => {
    await withTestHarness(async (harness) => {
      const host = seedHost(harness.deps, { id: "host-arcane-offline" });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/majesty-decomp",
      });
      const notifySystem = vi.spyOn(harness.hub, "notifySystem");
      const availability = vi.fn(() => ({
        status: "unavailable" as const,
        message: `Worktrees are disabled for ${project.name}.`,
      }));
      const record = installRecord({ availability, requiresGitCheckout: true });

      expect(
        environmentProviderMachineAvailability(harness.deps, record, {
          projectId: project.id,
          hostId: host.id,
        }),
      ).toEqual({ [host.id]: null });

      await vi.waitFor(() => {
        expect(
          environmentProviderMachineAvailability(harness.deps, record, {
            projectId: project.id,
            hostId: host.id,
          }),
        ).toEqual({
          [host.id]: {
            status: "unavailable",
            message: `Worktrees are disabled for ${project.name}.`,
          },
        });
      });

      expect(availability).toHaveBeenCalledTimes(1);
      expect(notifySystem).toHaveBeenCalledWith([
        "environment-availability-changed",
      ]);
    });
  });

  it("keeps availability null while a git-checkout host is disconnected and re-probes once it connects", async () => {
    await withTestHarness(async (harness) => {
      const host = seedHost(harness.deps, { id: "host-reconnect" });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/reconnect-project",
      });
      const notifySystem = vi.spyOn(harness.hub, "notifySystem");
      const availability = vi.fn(() => ({ status: "available" as const }));
      const record = installRecord({ availability, requiresGitCheckout: true });

      expect(
        environmentProviderMachineAvailability(harness.deps, record, {
          projectId: project.id,
          hostId: host.id,
        }),
      ).toEqual({ [host.id]: null });

      await vi.waitFor(() => expect(availability).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(
        environmentProviderMachineAvailability(harness.deps, record, {
          projectId: project.id,
          hostId: host.id,
        }),
      ).toEqual({ [host.id]: null });
      expect(notifySystem).not.toHaveBeenCalled();

      const { session } = seedHostSession(harness.deps, { id: host.id });
      const inspect = vi.fn();
      registerTestHostRpcCapture(harness, {
        hostId: host.id,
        sessionId: session.id,
        onInspectGitCheckout: inspect,
      });

      environmentProviderMachineAvailability(harness.deps, record, {
        projectId: project.id,
        hostId: host.id,
      });

      await vi.waitFor(() => {
        expect(
          environmentProviderMachineAvailability(harness.deps, record, {
            projectId: project.id,
            hostId: host.id,
          }),
        ).toEqual({ [host.id]: { status: "available" } });
      });
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(notifySystem).toHaveBeenCalledWith([
        "environment-availability-changed",
      ]);
    });
  });
});

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getLatestThreadSequence,
  getOwnerUserId,
  getThread,
  listQueuedThreadMessages,
  setDisabledProviderIds,
  setQueuedThreadMessageGroupBoundary,
  setThreadExecutionOverride,
} from "@bb/db";
import { listEvents } from "@bb/db/testing";
import {
  threadScope,
  turnRequestEventDataSchema,
  turnScope,
  type PromptInput,
} from "@bb/domain";
import { retryTurnRequestSchema } from "@bb/server-contract";
import type {
  MessageDispatchHookContext,
  NewThreadExecutionChooser,
  PluginHookName,
  TurnReasoningLevelChooser,
  TurnReasoningLevelRequest,
} from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setPluginExecutionChooserBridge } from "../../src/services/plugins/plugin-execution-chooser.js";
import {
  invokePluginInline,
  setPluginHookProvider,
  type PluginHookInvocation,
  type PluginHookRegistration,
} from "../../src/services/plugins/plugin-hook-registry.js";
import { runRunningTurnReasoningLevelSweep } from "../../src/services/system/periodic-sweeps.js";
import type { ThreadCreateServiceRequestInput } from "../../src/services/threads/thread-create-request.js";
import { queueParentSystemMessage } from "../../src/services/threads/parent-system-messages.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import { createThreadFromRequest } from "../../src/services/threads/thread-create.js";
import { editThreadMessage } from "../../src/services/threads/thread-edit-message.js";
import {
  retryFailedTurn,
  retryTurnAfterRestart,
} from "../../src/services/threads/turn-retry.js";
import {
  forgetQueuedCommand,
  reportQueuedCommandError,
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import {
  EMPTY_WORKSPACE_AGENT_CONTEXT,
  registerHostRpcResponder,
} from "../helpers/host-rpc.js";
import { textInput } from "../helpers/prompt-input.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedStoredEvent,
  seedThread,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import {
  completedTurns,
  createServerPlacedThread,
  waitFor,
  waitForStatus,
} from "../helpers/server-placed.js";
import {
  createTestAppHarness,
  withTestHarness,
  type TestAppHarness,
} from "../helpers/test-app.js";
import { moveThreadStatus } from "../helpers/thread-status.js";

const AUTOPILOT = "usage-pace";
const HOUR_MS = 3_600_000;
const HOST_WAIT_MS = 30_000;

afterEach(() => {
  setPluginExecutionChooserBridge(undefined);
  setPluginHookProvider(undefined);
  vi.restoreAllMocks();
});

function installChoosers(args: {
  newThread?: NewThreadExecutionChooser;
  turn?: TurnReasoningLevelChooser;
  pluginId?: string;
  timeoutMs?: number;
}): void {
  const pluginId = args.pluginId ?? AUTOPILOT;
  const { newThread, turn } = args;
  setPluginExecutionChooserBridge({
    getChooser: () =>
      newThread === undefined ? undefined : { pluginId, chooser: newThread },
    getTurnReasoningLevelChooser: () =>
      turn === undefined ? undefined : { pluginId, chooser: turn },
    invokeChooser: <T>(
      _registration: unknown,
      _label: string,
      run: () => Promise<T>,
    ): Promise<PluginHookInvocation<T>> => invokePluginInline(run),
    timeoutMs: args.timeoutMs ?? 3_000,
  });
}

function installLimiter() {
  const limiter = {
    hold: true,
    seen: [] as MessageDispatchHookContext["executionSources"][],
  };
  const registrations: {
    [K in PluginHookName]: PluginHookRegistration<K>[];
  } = {
    "thread.delete_finalize": [],
    "message.dispatch": [
      {
        pluginId: "limiter",
        handler: (context) => {
          limiter.seen.push(context.executionSources);
          return limiter.hold
            ? { action: "wait", reason: "Not yet" }
            : { action: "proceed" };
        },
      },
    ],
  };
  setPluginHookProvider({
    listHooks: (hook) => registrations[hook],
    invokeHook: (_pluginId, _label, run) => invokePluginInline(run),
    decisionTimeoutMs: 10_000,
    isLoadingPlugins: () => false,
  });
  return limiter;
}

function installAutopilot(
  reasoningLevel: string,
  pluginId?: string,
): TurnReasoningLevelRequest[] {
  const requests: TurnReasoningLevelRequest[] = [];
  installChoosers({
    ...(pluginId === undefined ? {} : { pluginId }),
    turn: (request) => {
      requests.push(request);
      return request.source === "chooser"
        ? { reasoningLevel, reason: "weekly pace" }
        : null;
    },
  });
  return requests;
}

function seedWorkspace(harness: TestAppHarness, name: string) {
  const { host, session } = seedHostSession(harness.deps, {
    id: `host-${name}`,
  });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: `/tmp/${name}`,
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
    path: `/tmp/${name}`,
    status: "ready",
  });
  return { environment, host, project, session };
}

type Workspace = ReturnType<typeof seedWorkspace>;

async function request(
  harness: TestAppHarness,
  method: "DELETE" | "GET" | "PATCH" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await harness.app.request(`/api/v1${path}`, {
    method,
    ...(body === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  const json = (await response.json()) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(`${path} ${response.status}: ${JSON.stringify(json)}`);
  }
  return json;
}

function send(
  harness: TestAppHarness,
  threadId: string,
  body: Record<string, unknown> = {},
) {
  return request(harness, "POST", `/threads/${threadId}/send`, {
    input: textInput("Follow up"),
    mode: "auto",
    ...body,
  });
}

function defaults(harness: TestAppHarness, threadId: string) {
  return request(
    harness,
    "GET",
    `/threads/${threadId}/default-execution-options`,
  );
}

function commandInput(name: "clear" | "compact"): PromptInput[] {
  return [
    {
      type: "text",
      text: `/${name}`,
      mentions: [
        {
          start: 0,
          end: name.length + 1,
          resource: {
            kind: "command",
            trigger: "/",
            name,
            source: "command",
            origin: "builtin",
            label: name,
            argumentHint: null,
          },
        },
      ],
    },
  ];
}

function storedExecutions(harness: TestAppHarness, threadId: string) {
  return listEvents(harness.db, { threadId })
    .filter((event) => event.type === "client/turn/requested")
    .map(
      (event) =>
        turnRequestEventDataSchema.parse(JSON.parse(event.data)).execution,
    );
}

type RecordedLevel = [level: string, chosenBy: string | null];

function recordedLevels(
  harness: TestAppHarness,
  threadId: string,
): RecordedLevel[] {
  return storedExecutions(harness, threadId).map((execution) => [
    execution.reasoningLevel,
    execution.reasoningLevelChosenBy ?? null,
  ]);
}

function startTurn(harness: TestAppHarness, threadId: string): void {
  moveThreadStatus(harness.deps, { move: "run.started", threadId });
  const sequence = getLatestThreadSequence(harness.db, { threadId }) + 1;
  seedTurnStarted(harness.deps, {
    environmentId: getThread(harness.db, threadId)?.environmentId ?? null,
    providerThreadId: `provider-${threadId}`,
    threadId,
    turnId: `turn-${sequence}`,
  });
}

function finishTurn(
  harness: TestAppHarness,
  threadId: string,
  move: "run.succeeded" | "run.failed" = "run.succeeded",
): void {
  moveThreadStatus(harness.deps, { move: "run.started", threadId });
  moveThreadStatus(harness.deps, { move, threadId });
}

function seedCompletedTurn(harness: TestAppHarness, threadId: string): void {
  const providerThreadId = `provider-${threadId}`;
  const lastRequest = listEvents(harness.db, { threadId })
    .filter((event) => event.type === "client/turn/requested")
    .at(-1);
  const { requestId } = turnRequestEventDataSchema.parse(
    JSON.parse(lastRequest!.data),
  );
  const scope = turnScope(`turn-${requestId}`);
  const seedNext = (
    event: Pick<
      Parameters<typeof seedStoredEvent>[1],
      "data" | "scope" | "type"
    >,
  ) =>
    seedStoredEvent(harness.deps, {
      ...event,
      providerThreadId,
      sequence: getLatestThreadSequence(harness.db, { threadId }) + 1,
      threadId,
    });
  seedNext({ type: "thread/identity", scope: threadScope(), data: {} });
  seedNext({ type: "turn/started", scope, data: { providerThreadId } });
  seedNext({
    type: "turn/input/accepted",
    scope,
    data: { providerThreadId, clientRequestId: requestId },
  });
  seedNext({
    type: "turn/completed",
    scope,
    data: { providerThreadId, status: "completed" },
  });
  seedNext({ type: "thread/identity", scope: threadScope(), data: {} });
}

async function drainQueue(
  harness: TestAppHarness,
  threadId: string,
): Promise<void> {
  await runQueuedMessageDispatch(harness.deps, {
    kind: "thread-ready",
    threadId,
  });
}

function reachScheduledTimes(harness: TestAppHarness) {
  return runQueuedMessageDispatch(harness.deps, {
    kind: "time-reached",
    now: Date.now() + 2 * HOUR_MS,
  });
}

function onlyQueuedRow(harness: TestAppHarness, threadId: string) {
  const [row, ...others] = listQueuedThreadMessages(harness.db, threadId);
  if (row === undefined || others.length > 0) {
    throw new Error("Expected exactly one queued message");
  }
  return row;
}

function editQueuedMessage(
  harness: TestAppHarness,
  threadId: string,
  changes: Record<string, unknown>,
) {
  const row = onlyQueuedRow(harness, threadId);
  return request(
    harness,
    "PATCH",
    `/threads/${threadId}/queued-messages/${row.id}`,
    { expectedUpdatedAt: row.updatedAt, ...changes },
  );
}

function answerHost(harness: TestAppHarness, workspace: Workspace): void {
  registerHostRpcResponder(harness, {
    hostId: workspace.host.id,
    sessionId: workspace.session.id,
    handle: async ({ command }) => ({
      ok: true,
      result:
        command.type === "thread.stop"
          ? { providerCheckpointId: null }
          : command.type === "host.read_workspace_agent_context"
            ? EMPTY_WORKSPACE_AGENT_CONTEXT
            : { trace: { spans: [] } },
    }),
  });
}

async function seedFollowingThread(
  harness: TestAppHarness,
  name: string,
  providerId = "codex",
): Promise<Workspace & { threadId: string }> {
  const workspace = seedWorkspace(harness, name);
  const { id: threadId } = seedThread(harness.deps, {
    environmentId: workspace.environment.id,
    projectId: workspace.project.id,
    providerId,
    status: "idle",
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: workspace.environment.id,
    providerThreadId: `provider-${threadId}`,
    threadId,
  });
  installChoosers({
    turn: () => ({ reasoningLevel: "high", reason: "weekly pace" }),
  });
  await send(harness, threadId);
  finishTurn(harness, threadId);
  expect(recordedLevels(harness, threadId)).toEqual([
    ["medium", null],
    ["high", AUTOPILOT],
  ]);
  return { ...workspace, threadId };
}

interface FollowingThread extends Workspace {
  threadId: string;
}

async function nextTurn(harness: TestAppHarness, threadId: string) {
  const requests = installAutopilot("xhigh");
  await send(harness, threadId);
  return {
    source: requests.map((asked) => asked.source),
    recorded: recordedLevels(harness, threadId).at(-1),
  };
}

const FOLLOWS = { source: ["chooser"], recorded: ["xhigh", AUTOPILOT] };

function staysAt(level: string, source: "explicit" | null = null) {
  return { source: [source], recorded: [level, null] };
}

describe("a level someone names on a thread that follows a chooser", () => {
  it.each<{
    name: string;
    level: string;
    source?: "explicit";
    act: (harness: TestAppHarness, thread: FollowingThread) => Promise<unknown>;
  }>([
    {
      name: "in a message to an idle thread",
      level: "low",
      act: (harness, { threadId }) =>
        send(harness, threadId, { reasoningLevel: "low" }),
    },
    {
      name: "in a message that names the level the thread already has",
      level: "high",
      act: (harness, { threadId }) =>
        send(harness, threadId, { reasoningLevel: "high" }),
    },
    {
      name: "in a message that joins the running turn",
      level: "low",
      act: async (harness, { threadId }) => {
        startTurn(harness, threadId);
        await expect(
          send(harness, threadId, { reasoningLevel: "low" }),
        ).resolves.toMatchObject({ delivery: "sent" });
      },
    },
    {
      name: "in a message that joins the running turn, at the level it already has",
      level: "high",
      act: async (harness, { threadId }) => {
        startTurn(harness, threadId);
        await send(harness, threadId, { reasoningLevel: "high" });
      },
    },
    {
      name: "in a message that waits for the running turn",
      level: "low",
      act: async (harness, { threadId }) => {
        startTurn(harness, threadId);
        await expect(
          send(harness, threadId, {
            mode: "queue-if-active",
            reasoningLevel: "low",
          }),
        ).resolves.toMatchObject({ delivery: "queued" });
        finishTurn(harness, threadId);
        await drainQueue(harness, threadId);
      },
    },
    {
      name: "in a message added to the queue, at the level the thread already has",
      level: "high",
      act: async (harness, { threadId }) => {
        startTurn(harness, threadId);
        await request(harness, "POST", `/threads/${threadId}/queued-messages`, {
          input: textInput("Queued"),
          reasoningLevel: "high",
        });
        finishTurn(harness, threadId);
        await drainQueue(harness, threadId);
      },
    },
    ...(["low", "high"] as const).map((level) => ({
      name: `by editing a queued message to ${level}`,
      level,
      act: async (harness: TestAppHarness, { threadId }: FollowingThread) => {
        startTurn(harness, threadId);
        await send(harness, threadId, { mode: "queue-if-active" });
        await editQueuedMessage(harness, threadId, { reasoningLevel: level });
        finishTurn(harness, threadId);
        await drainQueue(harness, threadId);
      },
    })),
    {
      name: "by editing a queued retry",
      level: "low",
      act: async (harness, { threadId }) => {
        finishTurn(harness, threadId, "run.failed");
        await retryFailedTurn(harness.deps, {
          thread: getThread(harness.db, threadId)!,
          request: retryTurnRequestSchema.parse({
            sendAt: Date.now() + HOUR_MS,
          }),
        });
        await editQueuedMessage(harness, threadId, { reasoningLevel: "low" });
        await reachScheduledTimes(harness);
      },
    },
    {
      name: "as the thread's setting, for one turn",
      level: "low",
      act: async (harness, { threadId }) => {
        setThreadExecutionOverride(harness.db, {
          threadId,
          reasoningLevelOverride: "low",
        });
        await send(harness, threadId);
        setThreadExecutionOverride(harness.db, {
          threadId,
          reasoningLevelOverride: null,
        });
      },
    },
    {
      name: "as the thread's setting, cleared while a message it applied to was queued",
      level: "low",
      act: async (harness, { threadId }) => {
        startTurn(harness, threadId);
        setThreadExecutionOverride(harness.db, {
          threadId,
          reasoningLevelOverride: "low",
        });
        await send(harness, threadId, { mode: "queue-if-active" });
        setThreadExecutionOverride(harness.db, {
          threadId,
          reasoningLevelOverride: null,
        });
        finishTurn(harness, threadId);
        await drainQueue(harness, threadId);
      },
    },
    {
      name: "in a typed /compact",
      level: "low",
      act: (harness, { threadId }) =>
        send(harness, threadId, {
          input: commandInput("compact"),
          reasoningLevel: "low",
        }),
    },
    {
      name: "in a typed /clear",
      level: "low",
      source: "explicit",
      act: async (harness, thread) => {
        answerHost(harness, thread);
        await send(harness, thread.threadId, {
          input: commandInput("clear"),
          reasoningLevel: "low",
        });
      },
    },
    {
      name: "in a queued /clear",
      level: "low",
      source: "explicit",
      act: async (harness, thread) => {
        const { threadId } = thread;
        answerHost(harness, thread);
        startTurn(harness, threadId);
        await request(harness, "POST", `/threads/${threadId}/queued-messages`, {
          input: commandInput("clear"),
          reasoningLevel: "low",
        });
        finishTurn(harness, threadId);
        await drainQueue(harness, threadId);
        expect(listQueuedThreadMessages(harness.db, threadId)).toEqual([]);
      },
    },
  ])("stays when named $name", async ({ level, source, act }) => {
    await withTestHarness(async (harness) => {
      const thread = await seedFollowingThread(harness, "named");
      const { threadId } = thread;
      installAutopilot("xhigh");

      await act(harness, thread);
      finishTurn(harness, threadId);

      expect(await nextTurn(harness, threadId)).toEqual(
        staysAt(level, source ?? null),
      );
    });
  });

  it.each<{ name: string; install: () => void }>([
    {
      name: "no chooser is registered",
      install: () => setPluginExecutionChooserBridge(undefined),
    },
    {
      name: "the chooser throws",
      install: () =>
        installChoosers({
          turn: () => {
            throw new Error("usage cache unreadable");
          },
        }),
    },
    {
      name: "the chooser times out",
      install: () =>
        installChoosers({
          turn: () => new Promise<never>(() => {}),
          timeoutMs: 20,
        }),
    },
  ])(
    "stays when $name, and an unnamed turn then keeps the thread following",
    async ({ install }) => {
      await withTestHarness(async (harness) => {
        const named = await seedFollowingThread(harness, "unheard-named");
        const unnamed = await seedFollowingThread(harness, "unheard-unnamed");

        install();
        await send(harness, named.threadId, { reasoningLevel: "low" });
        await send(harness, unnamed.threadId);
        finishTurn(harness, named.threadId);
        finishTurn(harness, unnamed.threadId);

        expect(recordedLevels(harness, unnamed.threadId).at(-1)).toEqual([
          "high",
          AUTOPILOT,
        ]);
        expect(await nextTurn(harness, named.threadId)).toEqual(staysAt("low"));
        expect(await nextTurn(harness, unnamed.threadId)).toEqual(FOLLOWS);
      });
    },
  );

  it("stays when it was named on one of a group of queued messages", async () => {
    await withTestHarness(async (harness) => {
      const { threadId } = await seedFollowingThread(harness, "group");
      startTurn(harness, threadId);
      await send(harness, threadId, { mode: "queue-if-active" });
      await send(harness, threadId, {
        mode: "queue-if-active",
        reasoningLevel: "high",
      });
      const ids = listQueuedThreadMessages(harness.db, threadId).map(
        (row) => row.id,
      );
      expect(
        setQueuedThreadMessageGroupBoundary({
          db: harness.db,
          expectedGroupedPrefixQueuedMessageIds: ids,
          groupBoundaryQueuedMessageId: ids[1]!,
          notifier: harness.hub,
          threadId,
        }).kind,
      ).toBe("updated");
      installAutopilot("xhigh");

      finishTurn(harness, threadId);
      await drainQueue(harness, threadId);
      finishTurn(harness, threadId);

      expect(recordedLevels(harness, threadId).at(-1)).toEqual(["high", null]);
      expect(await nextTurn(harness, threadId)).toEqual(staysAt("high"));
    });
  });

  it("is the only level a /clear changes", async () => {
    await withTestHarness(async (harness) => {
      const thread = await seedFollowingThread(harness, "clear-unnamed");
      answerHost(harness, thread);

      await send(harness, thread.threadId, { input: commandInput("clear") });

      await expect(defaults(harness, thread.threadId)).resolves.toMatchObject({
        reasoningLevel: "high",
        reasoningLevelChosenBy: AUTOPILOT,
      });
    });
  });

  it("does not turn a level named on /clear into a setting on a thread that follows no chooser", async () => {
    await withTestHarness(async (harness) => {
      const workspace = seedWorkspace(harness, "clear-unfollowed");
      const { id: threadId } = seedThread(harness.deps, {
        environmentId: workspace.environment.id,
        projectId: workspace.project.id,
        status: "idle",
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: workspace.environment.id,
        providerThreadId: "provider-clear",
        threadId,
      });
      answerHost(harness, workspace);

      await send(harness, threadId, {
        input: commandInput("clear"),
        reasoningLevel: "low",
      });

      await expect(defaults(harness, threadId)).resolves.toMatchObject({
        reasoningLevel: "medium",
      });
    });
  });
});

describe("a thread that follows a chooser", () => {
  it.each<{
    name: string;
    act: (harness: TestAppHarness, thread: FollowingThread) => Promise<unknown>;
  }>([
    {
      name: "a follow-up",
      act: (harness, { threadId }) => send(harness, threadId),
    },
    {
      name: "a follow-up whose shown level nobody picked",
      act: (harness, { threadId }) =>
        send(harness, threadId, {
          reasoningLevel: "low",
          executionInputSources: {},
        }),
    },
    {
      name: "a message that joins the running turn",
      act: async (harness, { threadId }) => {
        startTurn(harness, threadId);
        await expect(send(harness, threadId)).resolves.toMatchObject({
          delivery: "sent",
        });
      },
    },
    {
      name: "a queued message",
      act: async (harness, { threadId }) => {
        startTurn(harness, threadId);
        await send(harness, threadId, { mode: "queue-if-active" });
        await editQueuedMessage(harness, threadId, {
          input: textInput("Reworded"),
        });
        finishTurn(harness, threadId);
        await drainQueue(harness, threadId);
      },
    },
    {
      name: "a retry",
      act: async (harness, { threadId }) => {
        finishTurn(harness, threadId, "run.failed");
        await retryFailedTurn(harness.deps, {
          thread: getThread(harness.db, threadId)!,
          request: retryTurnRequestSchema.parse({}),
        });
      },
    },
    {
      name: "a retry that waited",
      act: async (harness, { threadId }) => {
        finishTurn(harness, threadId, "run.failed");
        await retryFailedTurn(harness.deps, {
          thread: getThread(harness.db, threadId)!,
          request: retryTurnRequestSchema.parse({
            sendAt: Date.now() + HOUR_MS,
          }),
        });
        await reachScheduledTimes(harness);
      },
    },
    {
      name: "a resume after a restart",
      act: async (harness, { threadId }) => {
        await retryTurnAfterRestart(harness.deps, {
          continuation: "bb restarted while you were working.",
          thread: getThread(harness.db, threadId)!,
          request: retryTurnRequestSchema.parse({
            sendAt: Date.now() + HOUR_MS,
          }),
        });
        await reachScheduledTimes(harness);
      },
    },
    {
      name: "a compaction",
      act: (harness, { threadId }) =>
        request(harness, "POST", `/threads/${threadId}/compact`, {}),
    },
    {
      name: "a typed /compact",
      act: (harness, { threadId }) =>
        send(harness, threadId, { input: commandInput("compact") }),
    },
    {
      name: "a notice from bb",
      act: (harness, { threadId }) =>
        queueParentSystemMessage(harness.deps, {
          input: textInput("child finished"),
          parentThreadId: threadId,
          systemMessageKind: "child-completed",
          systemMessageSubject: {
            kind: "thread",
            threadId: "child-1",
            threadName: "Child",
          },
        }),
    },
  ])(
    "still follows it after $name while no chooser is registered",
    async ({ act }) => {
      await withTestHarness(async (harness) => {
        const thread = await seedFollowingThread(harness, "follows");
        const { threadId } = thread;
        setPluginExecutionChooserBridge(undefined);

        await act(harness, thread);

        expect(recordedLevels(harness, threadId).slice(2)).toEqual([
          ["high", AUTOPILOT],
        ]);
        finishTurn(harness, threadId);
        expect(await nextTurn(harness, threadId)).toEqual(FOLLOWS);
      });
    },
  );

  it("sends an unnamed queued message at its own stored level, still following, after the level changed", async () => {
    await withTestHarness(async (harness) => {
      const { threadId } = await seedFollowingThread(harness, "queued-old");
      await send(harness, threadId, { sendAt: Date.now() + HOUR_MS });
      expect(await nextTurn(harness, threadId)).toEqual(FOLLOWS);
      finishTurn(harness, threadId);
      setPluginExecutionChooserBridge(undefined);

      await reachScheduledTimes(harness);
      finishTurn(harness, threadId);

      expect(recordedLevels(harness, threadId).at(-1)).toEqual([
        "high",
        AUTOPILOT,
      ]);
      expect(await nextTurn(harness, threadId)).toEqual(FOLLOWS);
    });
  });

  it.each([
    { name: "that names nothing", body: {}, sent: ["high", AUTOPILOT] },
    {
      name: "that names a level",
      body: { reasoningLevel: "low" },
      sent: ["low", null],
    },
  ])(
    "compacts without losing it, before a message $name",
    async ({ body, sent }) => {
      await withTestHarness(async (harness) => {
        const { threadId } = await seedFollowingThread(
          harness,
          "compact-first",
        );
        setPluginExecutionChooserBridge(undefined);

        await send(harness, threadId, { ...body, compactFirst: true });
        expect(recordedLevels(harness, threadId).slice(2)).toEqual([
          ["high", AUTOPILOT],
        ]);
        finishTurn(harness, threadId);
        await drainQueue(harness, threadId);

        expect(recordedLevels(harness, threadId).at(-1)).toEqual(sent);
      });
    },
  );

  it("stops when a level was named after an unnamed message was queued", async () => {
    await withTestHarness(async (harness) => {
      const { threadId } = await seedFollowingThread(harness, "queued-late");
      startTurn(harness, threadId);
      await send(harness, threadId, { mode: "queue-if-active" });
      await send(harness, threadId, { reasoningLevel: "low" });
      const requests = installAutopilot("xhigh");
      finishTurn(harness, threadId);

      await drainQueue(harness, threadId);

      expect(requests.map((asked) => asked.source)).toEqual([null]);
      expect(recordedLevels(harness, threadId).slice(2)).toEqual([
        ["low", null],
        ["high", null],
      ]);
    });
  });

  it("does not retry its way back to following after a level was named in the failed turn", async () => {
    await withTestHarness(async (harness) => {
      const { threadId } = await seedFollowingThread(harness, "retry-named");
      startTurn(harness, threadId);
      await send(harness, threadId, { reasoningLevel: "low" });
      finishTurn(harness, threadId, "run.failed");

      await retryFailedTurn(harness.deps, {
        thread: getThread(harness.db, threadId)!,
        request: retryTurnRequestSchema.parse({}),
      });

      expect(recordedLevels(harness, threadId).at(-1)?.[1]).toBeNull();
      finishTurn(harness, threadId);
      expect((await nextTurn(harness, threadId)).source).toEqual([null]);
    });
  });

  it("is its own only to the plugin that picked the level, until another plugin picks one", async () => {
    await withTestHarness(async (harness) => {
      const { threadId } = await seedFollowingThread(harness, "other-plugin");

      const other = installAutopilot("low", "another-plugin");
      await send(harness, threadId);
      finishTurn(harness, threadId);
      expect(other.map((asked) => asked.source)).toEqual([null]);
      expect(recordedLevels(harness, threadId).at(-1)).toEqual([
        "high",
        AUTOPILOT,
      ]);

      installChoosers({
        pluginId: "another-plugin",
        turn: () => ({ reasoningLevel: "medium", reason: "mine now" }),
      });
      await send(harness, threadId);
      finishTurn(harness, threadId);
      expect(recordedLevels(harness, threadId).at(-1)).toEqual([
        "medium",
        "another-plugin",
      ]);
      expect(await nextTurn(harness, threadId)).toEqual({
        source: [null],
        recorded: ["medium", "another-plugin"],
      });
    });
  });

  it("keeps the chooser on a model switch with inherited effort", async () => {
    await withTestHarness(async (harness) => {
      const { threadId } = await seedFollowingThread(harness, "model-switch");
      const requests = installAutopilot("low");
      await send(harness, threadId, {
        model: "openai-codex/gpt-6.3-astra",
        reasoningLevel: "high",
        executionInputSources: {
          model: "explicit",
          reasoningLevel: "client-preference",
        },
      });
      expect(requests.at(-1)).toMatchObject({
        model: "openai-codex/gpt-6.3-astra",
        source: "chooser",
      });
      expect(recordedLevels(harness, threadId).at(-1)).toEqual([
        "low",
        AUTOPILOT,
      ]);
    });
  });

  it("records a pick that equals the current level, without logging a change", async () => {
    await withTestHarness(async (harness) => {
      const { threadId } = await seedFollowingThread(harness, "equal");
      setPluginExecutionChooserBridge(undefined);
      await send(harness, threadId, { reasoningLevel: "low" });
      finishTurn(harness, threadId);
      const info = vi.spyOn(harness.deps.logger, "info");
      installChoosers({
        turn: (asked) => ({
          reasoningLevel: asked.reasoningLevel,
          reason: "already right",
        }),
      });

      await send(harness, threadId);

      expect(recordedLevels(harness, threadId).slice(2)).toEqual([
        ["low", null],
        ["low", AUTOPILOT],
      ]);
      expect(info).not.toHaveBeenCalledWith(
        expect.anything(),
        "Applying the turn reasoning level choice",
      );
    });
  });
});

describe("the default execution options of a thread", () => {
  it("name the plugin whose level the next turn uses, until someone names one", async () => {
    await withTestHarness(async (harness) => {
      const { threadId } = await seedFollowingThread(harness, "defaults");

      setPluginExecutionChooserBridge(undefined);
      await expect(defaults(harness, threadId)).resolves.toMatchObject({
        reasoningLevel: "high",
        reasoningLevelChosenBy: AUTOPILOT,
      });

      const requests = installAutopilot("xhigh");
      await expect(defaults(harness, threadId)).resolves.toMatchObject({
        reasoningLevel: "xhigh",
        reasoningLevelChosenBy: AUTOPILOT,
      });
      expect(requests.map((asked) => asked.source)).toEqual(["chooser"]);

      await send(harness, threadId, { reasoningLevel: "low" });
      const named = await defaults(harness, threadId);
      expect(named).toMatchObject({ reasoningLevel: "low" });
      expect(named).not.toHaveProperty("reasoningLevelChosenBy");
    });
  });
});

describe("a turn request with no chooser registered", () => {
  it("is stored as it was before levels had a chooser", async () => {
    await withTestHarness(async (harness) => {
      const workspace = seedWorkspace(harness, "bytes");
      const thread = await createThreadFromRequest(harness.deps, {
        createdByUserId: getOwnerUserId(harness.db),
        projectId: workspace.project.id,
        environment: { type: "reuse", environmentId: workspace.environment.id },
        providerId: "codex",
        model: "gpt-5",
        input: textInput("Start"),
        origin: "app",
        startedOnBehalfOf: null,
      });
      await startCreatedThread(harness, thread.id);
      await send(harness, thread.id);
      finishTurn(harness, thread.id);
      await send(harness, thread.id, { reasoningLevel: "low" });
      startTurn(harness, thread.id);
      await send(harness, thread.id);
      await send(harness, thread.id, {
        mode: "queue-if-active",
        reasoningLevel: "high",
      });
      finishTurn(harness, thread.id);
      await drainQueue(harness, thread.id);

      const stored = listEvents(harness.db, { threadId: thread.id })
        .filter((event) => event.type === "client/turn/requested")
        .map((event) => event.data.slice(event.data.indexOf('"execution":')));
      const execution = (level: string) =>
        `"execution":{"model":"gpt-5","permissionMode":"auto","reasoningLevel":"${level}","serviceTier":"default","source":"client/turn/requested"}`;
      expect(stored.map((data) => data.split("}")[0] + "}")).toEqual([
        execution("medium"),
        execution("medium"),
        execution("low"),
        execution("low"),
        execution("high"),
      ]);
    });
  });
});

async function startCreatedThread(
  harness: TestAppHarness,
  threadId: string,
): Promise<void> {
  const start = await waitForQueuedCommand(
    harness,
    ({ command }) =>
      command.type === "thread.start" && command.threadId === threadId,
    HOST_WAIT_MS,
  );
  await reportQueuedCommandSuccess(harness, start, {
    providerThreadId: `provider-${threadId}`,
  });
  seedStoredEvent(harness.deps, {
    threadId,
    sequence: getLatestThreadSequence(harness.db, { threadId }) + 1,
    type: "thread/identity",
    scope: threadScope(),
    providerThreadId: `provider-${threadId}`,
    data: {},
  });
  finishTurn(harness, threadId);
}

describe("unpinning a thread's reasoning level", () => {
  function unpin(harness: TestAppHarness, threadId: string) {
    return request(harness, "PATCH", `/threads/${threadId}`, {
      unpinReasoningLevel: true,
    });
  }

  it.each(["spawn", "message", "update"])(
    "follows the chooser again after turns pinned by %s",
    async (pin) => {
      await withTestHarness(async (harness) => {
        const { project, environment } = seedWorkspace(harness, pin);
        const { id } = await createThreadFromRequest(harness.deps, {
          createdByUserId: getOwnerUserId(harness.db),
          projectId: project.id,
          environment: { type: "reuse", environmentId: environment.id },
          providerId: "codex",
          model: "gpt-5",
          ...(pin === "spawn" ? { reasoningLevel: "low" } : {}),
          input: textInput("Start"),
          origin: "app",
          startedOnBehalfOf: null,
        });
        await startCreatedThread(harness, id);
        installAutopilot("high");
        if (pin === "update") {
          setDisabledProviderIds(
            harness.db,
            harness.deps.providerRegistry
              .list()
              .map(({ info }) => info.id)
              .filter((id) => id !== "codex"),
          );
          await request(harness, "PATCH", `/threads/${id}`, {
            model: "test-provider-default",
            reasoningLevel: "low",
          });
        }
        await send(
          harness,
          id,
          pin === "message" ? { reasoningLevel: "low" } : {},
        );
        finishTurn(harness, id);
        const pinned = recordedLevels(harness, id);
        expect(pinned.at(-1)).toEqual(["low", null]);

        await unpin(harness, id);

        expect(recordedLevels(harness, id)).toEqual(pinned);
        setPluginExecutionChooserBridge(undefined);
        await expect(defaults(harness, id)).resolves.toMatchObject({
          model: pin === "update" ? "test-provider-default" : "gpt-5",
          reasoningLevel: "high",
          reasoningLevelChosenBy: AUTOPILOT,
        });
        expect(await nextTurn(harness, id)).toEqual(FOLLOWS);
        finishTurn(harness, id);
        await send(harness, id, { reasoningLevel: "medium" });
        finishTurn(harness, id);
        expect(await nextTurn(harness, id)).toEqual(staysAt("medium"));
      });
    },
  );

  it("recognizes a chooser that proposes the current level only when it would change", async () => {
    await withTestHarness(async (harness) => {
      const { threadId } = await seedFollowingThread(harness, "same-level");
      installAutopilot("high");
      await send(harness, threadId, { reasoningLevel: "low" });
      finishTurn(harness, threadId);
      installChoosers({
        turn: ({ reasoningLevel, source }) =>
          source === "chooser" && reasoningLevel !== "low"
            ? { reasoningLevel: "low", reason: "weekly pace" }
            : null,
      });

      await unpin(harness, threadId);
      await send(harness, threadId);
      expect(recordedLevels(harness, threadId).at(-1)).toEqual([
        "low",
        AUTOPILOT,
      ]);
      finishTurn(harness, threadId);
      expect(await nextTurn(harness, threadId)).toEqual(FOLLOWS);
    });
  });

  it.each<{ name: string; turn?: TurnReasoningLevelChooser }>([
    { name: "is absent" },
    { name: "declines", turn: () => null },
    {
      name: "only chooses a different level for a different fallback",
      turn: ({ reasoningLevel }) =>
        reasoningLevel === "low"
          ? null
          : { reasoningLevel: "high", reason: "unrelated" },
    },
    {
      name: "returns an unsupported level",
      turn: () => ({ reasoningLevel: "ultracode", reason: "unsupported" }),
    },
    {
      name: "throws",
      turn: () => {
        throw new Error("no budget data");
      },
    },
  ])("keeps the pin when the chooser $name", async ({ turn }) => {
    await withTestHarness(async (harness) => {
      const { threadId } = await seedFollowingThread(harness, "refused");
      setThreadExecutionOverride(harness.db, {
        threadId,
        reasoningLevelOverride: "low",
      });
      installChoosers(turn === undefined ? {} : { turn });
      await expect(unpin(harness, threadId)).rejects.toThrow(
        /409:.*(chooser|did not choose)/i,
      );
      expect(await nextTurn(harness, threadId)).toEqual(
        staysAt("low", "explicit"),
      );
    });
  });

  it("does not clear a newer pin while the chooser is deciding", async () => {
    await withTestHarness(async (harness) => {
      const { threadId } = await seedFollowingThread(harness, "concurrent");
      installChoosers({
        turn: () => {
          setThreadExecutionOverride(harness.db, {
            threadId,
            reasoningLevelOverride: "low",
          });
          return { reasoningLevel: "medium", reason: "weekly pace" };
        },
      });
      await expect(unpin(harness, threadId)).rejects.toThrow(/409:.*changed/i);
      expect(await nextTurn(harness, threadId)).toEqual(
        staysAt("low", "explicit"),
      );
    });
  });

  it("keeps a running turn at its level when unnamed messages join it", async () => {
    await withTestHarness(async (harness) => {
      const { threadId } = await seedFollowingThread(harness, "active", "pi");
      installAutopilot("high");
      await send(harness, threadId, { reasoningLevel: "low" });
      startTurn(harness, threadId);
      await unpin(harness, threadId);
      await send(harness, threadId);
      await runRunningTurnReasoningLevelSweep(harness.deps);
      await send(harness, threadId);
      expect(
        recordedLevels(harness, threadId)
          .slice(-2)
          .map(([level]) => level),
      ).toEqual(["low", "low"]);
      finishTurn(harness, threadId);
      expect(await nextTurn(harness, threadId)).toEqual(FOLLOWS);
    });
  });
});

describe("a thread whose first level the new-thread chooser picked", () => {
  type SpawnOverrides = Partial<
    Omit<ThreadCreateServiceRequestInput, "environment" | "projectId">
  >;

  function installNewThreadPick(): void {
    installChoosers({
      newThread: () => ({
        providerId: "codex",
        model: "gpt-5",
        reasoningLevel: "high",
        reason: "weekly pace",
      }),
      turn: () => null,
    });
  }

  function spawn(
    harness: TestAppHarness,
    workspace: Workspace,
    overrides: SpawnOverrides = {},
  ) {
    return createThreadFromRequest(harness.deps, {
      createdByUserId: getOwnerUserId(harness.db),
      projectId: workspace.project.id,
      environment: { type: "reuse", environmentId: workspace.environment.id },
      input: textInput("Start"),
      origin: "app",
      startedOnBehalfOf: null,
      ...overrides,
    });
  }

  const LATER = { sendAt: Date.now() + HOUR_MS };

  it.each<{
    name: string;
    overrides?: SpawnOverrides;
    whileQueued?: (
      harness: TestAppHarness,
      threadId: string,
    ) => Promise<unknown>;
    first: RecordedLevel;
    next: ReturnType<typeof staysAt> | typeof FOLLOWS;
  }>([
    {
      name: "follows it when the spawn named nothing",
      first: ["high", AUTOPILOT],
      next: FOLLOWS,
    },
    {
      name: "follows it when the level came from a remembered default",
      overrides: {
        reasoningLevel: "low",
        executionInputSources: { reasoningLevel: "client-preference" },
      },
      first: ["high", AUTOPILOT],
      next: FOLLOWS,
    },
    {
      name: "does not when the spawn named another level",
      overrides: { reasoningLevel: "low" },
      first: ["high", null],
      next: staysAt("high"),
    },
    {
      name: "does not when the spawn named the level it picked",
      overrides: {
        reasoningLevel: "high",
        executionInputSources: { reasoningLevel: "explicit" },
      },
      first: ["high", null],
      next: staysAt("high"),
    },
    {
      name: "follows it when the first message waited in the queue",
      overrides: LATER,
      first: ["high", AUTOPILOT],
      next: FOLLOWS,
    },
    {
      name: "follows it when the text of the queued first message was edited",
      overrides: LATER,
      whileQueued: (harness, threadId) =>
        editQueuedMessage(harness, threadId, { input: textInput("Reworded") }),
      first: ["high", AUTOPILOT],
      next: FOLLOWS,
    },
    {
      name: "does not when a spawn that waited named a level",
      overrides: { ...LATER, reasoningLevel: "low" },
      first: ["high", null],
      next: staysAt("high"),
    },
    {
      name: "does not when the queued first message was edited to another level",
      overrides: LATER,
      whileQueued: (harness, threadId) =>
        editQueuedMessage(harness, threadId, { reasoningLevel: "low" }),
      first: ["low", null],
      next: staysAt("low"),
    },
    {
      name: "does not when the queued first message was edited to the level it had",
      overrides: LATER,
      whileQueued: (harness, threadId) =>
        editQueuedMessage(harness, threadId, { reasoningLevel: "high" }),
      first: ["high", null],
      next: staysAt("high"),
    },
    {
      name: "does not when the queued first message was edited away and back",
      overrides: LATER,
      whileQueued: async (harness, threadId) => {
        await editQueuedMessage(harness, threadId, { reasoningLevel: "low" });
        await editQueuedMessage(harness, threadId, { reasoningLevel: "high" });
      },
      first: ["high", null],
      next: staysAt("high"),
    },
  ])("$name", async ({ overrides, whileQueued, first, next }) => {
    await withTestHarness(async (harness) => {
      const workspace = seedWorkspace(harness, "spawned");
      installNewThreadPick();

      const { id: threadId } = await spawn(harness, workspace, overrides);
      if (overrides?.sendAt !== undefined) {
        expect(recordedLevels(harness, threadId)).toEqual([]);
        await whileQueued?.(harness, threadId);
        await reachScheduledTimes(harness);
      }

      expect(recordedLevels(harness, threadId)).toEqual([first]);
      await startCreatedThread(harness, threadId);
      expect(await nextTurn(harness, threadId)).toEqual(next);
    });
  });

  it.each([false, true])(
    "unpins a scheduled spawn until a later explicit edit (edited: %s)",
    async (edited) => {
      await withTestHarness(async (harness) => {
        const workspace = seedWorkspace(harness, "unpin-pending");
        const { id } = await spawn(harness, workspace, {
          ...LATER,
          providerId: "codex",
          model: "gpt-5",
          reasoningLevel: "low",
        });
        const requests = installAutopilot("high");
        await request(harness, "PATCH", `/threads/${id}`, {
          unpinReasoningLevel: true,
        });
        expect(requests[0]).toMatchObject({
          source: "chooser",
          hostId: workspace.host.id,
        });
        await expect(defaults(harness, id)).resolves.toMatchObject({
          reasoningLevel: "high",
          reasoningLevelChosenBy: AUTOPILOT,
        });
        if (edited) {
          await editQueuedMessage(harness, id, { reasoningLevel: "high" });
        }
        await reachScheduledTimes(harness);
        expect(recordedLevels(harness, id)).toEqual([
          ["high", edited ? null : AUTOPILOT],
        ]);
        await startCreatedThread(harness, id);
        expect(await nextTurn(harness, id)).toEqual(
          edited ? staysAt("high") : FOLLOWS,
        );
      });
    },
  );

  it("shows the pick, and hides it once someone names a level, while the first message waits", async () => {
    await withTestHarness(async (harness) => {
      const workspace = seedWorkspace(harness, "pending-defaults");
      installNewThreadPick();
      const { id: threadId } = await spawn(harness, workspace, LATER);

      await expect(defaults(harness, threadId)).resolves.toMatchObject({
        reasoningLevel: "high",
        reasoningLevelChosenBy: AUTOPILOT,
      });

      await editQueuedMessage(harness, threadId, { reasoningLevel: "high" });
      expect(await defaults(harness, threadId)).not.toHaveProperty(
        "reasoningLevelChosenBy",
      );
    });
  });

  it("shows a dispatch hook the same execution sources before and after the first message waited", async () => {
    await withTestHarness(async (harness) => {
      const workspace = seedWorkspace(harness, "hook-sources");
      const limiter = installLimiter();
      installNewThreadPick();

      const { id: threadId } = await spawn(harness, workspace);
      expect(recordedLevels(harness, threadId)).toEqual([]);
      limiter.hold = false;
      await runQueuedMessageDispatch(harness.deps, { kind: "plugin-recheck" });

      expect(recordedLevels(harness, threadId)).toEqual([["high", AUTOPILOT]]);
      expect(limiter.seen).toHaveLength(2);
      expect(limiter.seen[1]).toEqual(limiter.seen[0]);
    });
  });

  it("follows it through a first message that overtakes the queued one, unless that one names a level", async () => {
    await withTestHarness(async (harness) => {
      const workspace = seedWorkspace(harness, "overtaken");
      installNewThreadPick();
      const unnamed = await spawn(harness, workspace, LATER);
      const named = await spawn(harness, workspace, LATER);

      await send(harness, unnamed.id);
      await send(harness, named.id, { reasoningLevel: "high" });

      expect(recordedLevels(harness, unnamed.id)).toEqual([
        ["high", AUTOPILOT],
      ]);
      expect(recordedLevels(harness, named.id)).toEqual([["high", null]]);
    });
  });

  it("still follows it when the overtaken first message goes out, unless that one was edited to a level", async () => {
    await withTestHarness(async (harness) => {
      const workspace = seedWorkspace(harness, "overtaken-later");
      installNewThreadPick();
      const untouched = await spawn(harness, workspace, LATER);
      const edited = await spawn(harness, workspace, LATER);
      await editQueuedMessage(harness, edited.id, { reasoningLevel: "high" });
      for (const { id } of [untouched, edited]) {
        await send(harness, id);
        await startCreatedThread(harness, id);
      }

      await reachScheduledTimes(harness);

      expect(recordedLevels(harness, untouched.id).at(-1)?.[1]).toBe(AUTOPILOT);
      expect(recordedLevels(harness, edited.id).at(-1)).toEqual(["high", null]);
      expect(recordedLevels(harness, untouched.id)).toHaveLength(2);
      expect(recordedLevels(harness, edited.id)).toHaveLength(2);
    });
  });

  it("does not follow it when the queued first message was deleted and another one started the thread at another level", async () => {
    await withTestHarness(async (harness) => {
      const workspace = seedWorkspace(harness, "deleted");
      installNewThreadPick();
      const { id: threadId } = await spawn(harness, workspace, LATER);
      await request(
        harness,
        "DELETE",
        `/threads/${threadId}/queued-messages/${onlyQueuedRow(harness, threadId).id}`,
      );

      await send(harness, threadId, { model: "gpt-5" });

      expect(recordedLevels(harness, threadId)).toEqual([["medium", null]]);
    });
  });

  it("does not follow it when a plugin's queued message that names the picked level replaces the deleted first one", async () => {
    await withTestHarness(async (harness) => {
      const workspace = seedWorkspace(harness, "replaced");
      const limiter = installLimiter();
      installNewThreadPick();
      const { id: threadId } = await spawn(harness, workspace);
      const first = onlyQueuedRow(harness, threadId);
      await send(harness, threadId, {
        originPluginId: "another-plugin",
        reasoningLevel: "high",
      });
      await request(
        harness,
        "DELETE",
        `/threads/${threadId}/queued-messages/${first.id}`,
      );

      limiter.hold = false;
      await runQueuedMessageDispatch(harness.deps, { kind: "plugin-recheck" });

      expect(recordedLevels(harness, threadId)).toEqual([["high", null]]);
    });
  });

  it("still follows it when an edited first message is sent again without a level", async () => {
    await withTestHarness(async (harness) => {
      const workspace = seedWorkspace(harness, "edited");
      harness.db.$client
        .prepare(
          "INSERT INTO system_experiments (key, value, updated_at) VALUES ('editMessages', false, 1)",
        )
        .run();
      installNewThreadPick();
      const { id: threadId } = await spawn(harness, workspace);
      const start = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.start" && command.threadId === threadId,
        HOST_WAIT_MS,
      );
      await reportQueuedCommandSuccess(harness, start, {
        providerThreadId: `provider-${threadId}`,
      });
      seedCompletedTurn(harness, threadId);
      finishTurn(harness, threadId);

      const requests = installAutopilot("xhigh");
      await editThreadMessage(harness.deps, {
        senderUserId: null,
        environment: workspace.environment,
        thread: getThread(harness.db, threadId)!,
        payload: {
          operationId: "edit-unnamed",
          input: textInput("Replacement"),
        },
      });

      expect(requests.map((asked) => asked.source)).toEqual(["chooser"]);
      expect(recordedLevels(harness, threadId)).toEqual([["xhigh", AUTOPILOT]]);
    });
  });

  it("still follows it when the first start failed and is retried", async () => {
    await withTestHarness(async (harness) => {
      const workspace = seedWorkspace(harness, "failed-start");
      installNewThreadPick();
      const { id: threadId } = await spawn(harness, workspace);
      const start = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.start" && command.threadId === threadId,
        HOST_WAIT_MS,
      );
      await reportQueuedCommandError(harness, start, {
        errorCode: "provider_request_failed",
        errorMessage: "no such model",
      });
      forgetQueuedCommand(start);
      await vi.waitFor(() =>
        expect(getThread(harness.db, threadId)?.status).toBe("error"),
      );

      await retryFailedTurn(harness.deps, {
        thread: getThread(harness.db, threadId)!,
        request: retryTurnRequestSchema.parse({}),
      });

      expect(recordedLevels(harness, threadId)).toEqual([
        ["high", AUTOPILOT],
        ["high", AUTOPILOT],
      ]);
    });
  });
});

describe("a fork of a thread that follows a chooser", () => {
  it("copies the level its next turn would use and never follows a chooser", async () => {
    await withTestHarness(async (harness) => {
      const source = await seedFollowingThread(harness, "fork");
      seedCompletedTurn(harness, source.threadId);
      installAutopilot("xhigh");

      const { id } = await request(harness, "POST", "/threads/fork", {
        sourceThreadId: source.threadId,
        input: textInput("Continue"),
      });
      const forkId = String(id);

      expect(recordedLevels(harness, forkId).at(-1)).toEqual(["xhigh", null]);
      await startCreatedThread(harness, forkId);
      expect(await nextTurn(harness, forkId)).toEqual(staysAt("xhigh"));
    });
  });

  it("does not inherit the chooser while its own first message waits", async () => {
    await withTestHarness(async (harness) => {
      const source = await seedFollowingThread(harness, "fork-pending");
      seedCompletedTurn(harness, source.threadId);
      setPluginExecutionChooserBridge(undefined);
      const limiter = installLimiter();
      const { id } = await request(harness, "POST", "/threads/fork", {
        sourceThreadId: source.threadId,
        input: textInput("Continue"),
      });
      const forkId = String(id);
      expect(getThread(harness.db, forkId)?.status).toBe("pending");
      const inherited = recordedLevels(harness, forkId);
      expect(inherited).toEqual([["high", AUTOPILOT]]);

      expect(await defaults(harness, forkId)).not.toHaveProperty(
        "reasoningLevelChosenBy",
      );
      limiter.hold = false;
      await send(harness, forkId);

      expect(recordedLevels(harness, forkId)).toEqual([
        ...inherited,
        ["high", null],
      ]);
    });
  });
});

async function writeAutopilotPlugin(dir: string): Promise<string> {
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name: `bb-plugin-${AUTOPILOT}`,
      version: "0.1.0",
      bb: {
        name: "Autopilot",
        description: "Picks louder levels.",
        branding: { icon: "Zap" },
        server: "./server.ts",
      },
    }),
  );
  await writeFile(
    join(dir, "server.ts"),
    `export default function plugin(bb: any) {
      const levels: Record<string, string> = { null: "loud", chooser: "louder" };
      bb.providers.experimental_chooseTurnReasoningLevel((request: any) => {
        const reasoningLevel = levels[String(request.source)];
        return reasoningLevel === undefined
          ? null
          : { reasoningLevel, reason: "weekly pace" };
      });
    }`,
  );
  return dir;
}

describe("a thread whose agent runs in the bb server", () => {
  it("unpins a scheduled first message without a host startup record", async () => {
    const harness = await createTestAppHarness({
      seedFirstPartyProviders: false,
    });
    try {
      await harness.pluginService.installPath(
        fileURLToPath(
          new URL("../fixtures/plugins/bb-plugin-echo-server", import.meta.url),
        ),
      );
      const { id } = await createServerPlacedThread(
        harness,
        "echo-server-placed",
        "Later",
        {
          reasoningLevel: "soft",
          sendAt: Date.now() + HOUR_MS,
        },
      );
      installAutopilot("loud");
      await request(harness, "PATCH", `/threads/${id}`, {
        unpinReasoningLevel: true,
      });
      await expect(defaults(harness, id)).resolves.toMatchObject({
        reasoningLevel: "loud",
        reasoningLevelChosenBy: AUTOPILOT,
      });
      await reachScheduledTimes(harness);
      await waitForStatus(harness, id, "idle");
      expect(recordedLevels(harness, id)).toEqual([["loud", AUTOPILOT]]);
    } finally {
      await harness.cleanup();
    }
  });

  it("follows an installed plugin, also while the plugin is off, until someone names a level", async () => {
    const harness = await createTestAppHarness({
      seedFirstPartyProviders: false,
    });
    const pluginDir = await mkdtemp(join(tmpdir(), "bb-autopilot-"));
    try {
      await harness.pluginService.installPath(
        fileURLToPath(
          new URL("../fixtures/plugins/bb-plugin-echo-server", import.meta.url),
        ),
      );
      const { id: threadId } = await createServerPlacedThread(
        harness,
        "echo-server-placed",
        "hello",
      );
      const finishesTurn = async (count: number) => {
        await waitFor(
          `${count} finished turns`,
          () => completedTurns(harness, threadId).length === count,
        );
        await waitForStatus(harness, threadId, "idle");
      };
      await finishesTurn(1);

      await harness.pluginService.installPath(
        await writeAutopilotPlugin(pluginDir),
      );
      await send(harness, threadId);
      await finishesTurn(2);
      await send(harness, threadId);
      await finishesTurn(3);
      await harness.pluginService.setEnabled(AUTOPILOT, false);
      await send(harness, threadId);
      await finishesTurn(4);
      await send(harness, threadId, { reasoningLevel: "soft" });
      await finishesTurn(5);
      await harness.pluginService.setEnabled(AUTOPILOT, true);
      await send(harness, threadId, { reasoningLevel: "softer" });

      expect(recordedLevels(harness, threadId).slice(1)).toEqual([
        ["loud", AUTOPILOT],
        ["louder", AUTOPILOT],
        ["louder", AUTOPILOT],
        ["soft", null],
        ["softer", null],
      ]);
    } finally {
      await harness.cleanup();
      await rm(pluginDir, { recursive: true, force: true });
    }
  });
});

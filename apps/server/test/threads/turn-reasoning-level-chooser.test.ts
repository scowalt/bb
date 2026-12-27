import {
  getThreadExecutionOverride,
  getOwnerUserId,
  listQueuedThreadMessages,
  setDisabledProviderIds,
  setQueuedThreadMessageGroupBoundary,
  setThreadExecutionOverride,
} from "@bb/db";
import { listEvents } from "@bb/db/testing";
import {
  encodeClientTurnRequestIdNumber,
  threadScope,
  turnRequestEventDataSchema,
  turnScope,
  type ThreadStatus,
} from "@bb/domain";
import { retryTurnRequestSchema } from "@bb/server-contract";
import type {
  TurnReasoningLevelChooser,
  TurnReasoningLevelRequest,
} from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setPluginExecutionChooserBridge } from "../../src/services/plugins/plugin-execution-chooser.js";
import {
  invokePluginInline,
  type PluginHookInvocation,
} from "../../src/services/plugins/plugin-hook-registry.js";
import { createThreadFromRequest } from "../../src/services/threads/thread-create.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import { queueParentSystemMessage } from "../../src/services/threads/parent-system-messages.js";
import { getLastExecutionOptions } from "../../src/services/threads/thread-events.js";
import { editThreadMessage } from "../../src/services/threads/thread-edit-message.js";
import { retryFailedTurn } from "../../src/services/threads/turn-retry.js";
import { waitForQueuedCommand } from "../helpers/commands.js";
import { runRunningTurnReasoningLevelSweep } from "../../src/services/system/periodic-sweeps.js";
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
import { moveThreadStatus } from "../helpers/thread-status.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const PLUGIN_ID = "usage-pace";

afterEach(() => {
  setPluginExecutionChooserBridge(undefined);
  vi.restoreAllMocks();
});

function installChooser(
  chooser: TurnReasoningLevelChooser,
  options: { timeoutMs?: number } = {},
): void {
  setPluginExecutionChooserBridge({
    getChooser: () => undefined,
    getTurnReasoningLevelChooser: () => ({ pluginId: PLUGIN_ID, chooser }),
    invokeChooser: <T>(
      _registration: unknown,
      _label: string,
      run: () => Promise<T>,
    ): Promise<PluginHookInvocation<T>> => invokePluginInline(run),
    timeoutMs: options.timeoutMs ?? 3_000,
  });
}

function chooserAnswering(reasoningLevel: string | null) {
  const requests: TurnReasoningLevelRequest[] = [];
  installChooser((request) => {
    requests.push(request);
    return reasoningLevel === null
      ? null
      : { reasoningLevel, reason: "weekly pace" };
  });
  return requests;
}

function seedRunnableThread(
  harness: TestAppHarness,
  name: string,
  args: { status?: ThreadStatus } = {},
) {
  const { host } = seedHostSession(harness.deps, { id: `host-${name}` });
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
  const thread = seedThread(harness.deps, {
    environmentId: environment.id,
    projectId: project.id,
    status: args.status ?? "idle",
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: environment.id,
    providerThreadId: `provider-${name}`,
    threadId: thread.id,
  });
  return { environment, host, project, thread };
}

function startRunningTurn(
  harness: TestAppHarness,
  fixture: ReturnType<typeof seedRunnableThread>,
): void {
  seedTurnStarted(harness.deps, {
    environmentId: fixture.environment.id,
    providerThreadId: "provider-running",
    threadId: fixture.thread.id,
    turnId: "turn-running",
  });
}

async function expectOnlyAPlainFollowUpToBeAsked(
  harness: TestAppHarness,
  requests: TurnReasoningLevelRequest[],
): Promise<void> {
  const control = seedRunnableThread(harness, "control");
  await send(harness, control.thread.id);
  expect(requests.map((request) => request.threadId)).toEqual([
    control.thread.id,
  ]);
}

async function post(
  harness: TestAppHarness,
  path: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await harness.app.request(`/api/v1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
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
  return post(harness, `/threads/${threadId}/send`, {
    input: textInput("Follow up"),
    mode: "auto",
    ...body,
  });
}

function recordedLevels(harness: TestAppHarness, threadId: string): string[] {
  return listEvents(harness.db, { threadId })
    .filter((event) => event.type === "client/turn/requested")
    .map(
      (event) =>
        turnRequestEventDataSchema.parse(JSON.parse(event.data)).execution
          .reasoningLevel,
    );
}

async function commandedLevel(
  harness: TestAppHarness,
  threadId: string,
): Promise<string | undefined> {
  const { command } = await waitForQueuedCommand(
    harness,
    ({ command }) =>
      (command.type === "turn.submit" || command.type === "thread.start") &&
      command.threadId === threadId,
  );
  if (command.type !== "turn.submit" && command.type !== "thread.start") {
    throw new Error("Expected a turn command");
  }
  return command.options.reasoningLevel;
}

describe("the turn reasoning level chooser", () => {
  it("runs a follow-up on an idle thread at its level, records that level, and logs why", async () => {
    await withTestHarness(async (harness) => {
      const { host, project, thread } = seedRunnableThread(harness, "lands");
      const requests = chooserAnswering("high");
      const info = vi.spyOn(harness.deps.logger, "info");

      await send(harness, thread.id);

      expect(await commandedLevel(harness, thread.id)).toBe("high");
      expect(recordedLevels(harness, thread.id)).toEqual(["medium", "high"]);
      expect(requests).toEqual([
        {
          threadId: thread.id,
          projectId: project.id,
          hostId: host.id,
          providerId: "codex",
          model: "gpt-5",
          reasoningLevel: "medium",
          source: null,
        },
      ]);
      expect(info).toHaveBeenCalledWith(
        {
          pluginId: PLUGIN_ID,
          threadId: thread.id,
          providerId: "codex",
          model: "gpt-5",
          from: "medium",
          to: "high",
          reason: "weekly pace",
        },
        "Applying the turn reasoning level choice",
      );
    });
  });

  it.each([
    {
      name: "a follow-up on a thread whose last turn failed",
      status: "error",
      start: (harness: TestAppHarness, threadId: string) =>
        send(harness, threadId),
    },
    {
      name: "bb's own notice",
      status: "idle",
      start: (harness: TestAppHarness, threadId: string) =>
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
  ] as const)("is asked before $name", async ({ status, start }) => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, "asked", { status });
      const requests = chooserAnswering("high");

      await start(harness, thread.id);

      expect(await commandedLevel(harness, thread.id)).toBe("high");
      expect(requests.map((request) => request.source)).toEqual([null]);
    });
  });

  it.each([
    {
      name: "nothing named",
      body: {},
      override: null,
      source: null,
      level: "medium",
    },
    {
      name: "a level named with no executionInputSources",
      body: { reasoningLevel: "low" },
      override: null,
      source: "explicit",
      level: "low",
    },
    {
      name: "a level the person picked",
      body: {
        reasoningLevel: "low",
        executionInputSources: { reasoningLevel: "explicit" },
      },
      override: null,
      source: "explicit",
      level: "low",
    },
    {
      name: "a level the composer shows but nobody picked",
      body: { reasoningLevel: "low", executionInputSources: {} },
      override: null,
      source: null,
      level: "medium",
    },
    {
      name: "a remembered client default",
      body: {
        reasoningLevel: "low",
        executionInputSources: { reasoningLevel: "client-preference" },
      },
      override: null,
      source: null,
      level: "low",
    },
    {
      name: "the thread's own reasoning level setting",
      body: {},
      override: "low",
      source: "explicit",
      level: "low",
    },
  ])(
    "reports who named the level for $name",
    async ({ body, override, source, level }) => {
      await withTestHarness(async (harness) => {
        const { thread } = seedRunnableThread(harness, "source");
        if (override !== null) {
          setThreadExecutionOverride(harness.db, {
            threadId: thread.id,
            reasoningLevelOverride: override,
          });
        }
        const requests = chooserAnswering(null);

        await send(harness, thread.id, body);

        expect(await commandedLevel(harness, thread.id)).toBe(level);
        expect(
          requests.map((request) => [request.source, request.reasoningLevel]),
        ).toEqual([[source, level]]);
      });
    },
  );

  it.each([
    { named: undefined, override: "low" },
    { named: "medium", override: "medium" },
  ])(
    "leaves the thread's reasoning level setting as a message naming $named would without it",
    async ({ named, override }) => {
      await withTestHarness(async (harness) => {
        const { thread } = seedRunnableThread(harness, "override");
        setDisabledProviderIds(
          harness.db,
          harness.deps.providerRegistry
            .list()
            .map((registration) => registration.info.id)
            .filter((providerId) => providerId !== "codex"),
        );
        setThreadExecutionOverride(harness.db, {
          threadId: thread.id,
          reasoningLevelOverride: "low",
        });
        chooserAnswering("high");

        await send(
          harness,
          thread.id,
          named === undefined ? {} : { reasoningLevel: named },
        );

        expect(await commandedLevel(harness, thread.id)).toBe("high");
        expect(
          getThreadExecutionOverride(harness.db, thread.id)
            ?.reasoningLevelOverride,
        ).toBe(override);
      });
    },
  );

  it.each<{ name: string; chooser: TurnReasoningLevelChooser }>([
    { name: "answers null", chooser: () => null },
    {
      name: "throws",
      chooser: () => {
        throw new Error("usage cache unreadable");
      },
    },
    {
      name: "outlasts its time box",
      chooser: () => new Promise<never>(() => {}),
    },
    {
      name: "answers a level the provider does not support",
      chooser: () => ({ reasoningLevel: "ultracode", reason: "no such level" }),
    },
    {
      name: "answers something else",
      chooser: () => ({ level: "high" }) as never,
    },
  ])(
    "sends the message at its own level when the chooser $name",
    async ({ chooser }) => {
      await withTestHarness(async (harness) => {
        const { thread } = seedRunnableThread(harness, "failure");
        const signals: AbortSignal[] = [];
        installChooser(
          (request, context) => {
            signals.push(context.signal);
            return chooser(request, context);
          },
          { timeoutMs: 20 },
        );

        await expect(send(harness, thread.id)).resolves.toMatchObject({
          delivery: "sent",
        });

        expect(await commandedLevel(harness, thread.id)).toBe("medium");
        expect(recordedLevels(harness, thread.id)).toEqual([
          "medium",
          "medium",
        ]);
        expect(signals).toHaveLength(1);
      });
    },
  );

  it("changes nothing with no chooser registered", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, "none");

      await send(harness, thread.id);

      expect(await commandedLevel(harness, thread.id)).toBe("medium");
      expect(recordedLevels(harness, thread.id)).toEqual(["medium", "medium"]);
    });
  });

  it("is not asked for a thread's first message", async () => {
    await withTestHarness(async (harness) => {
      const { environment, project } = seedRunnableThread(harness, "first");
      const requests = chooserAnswering("high");

      const thread = await createThreadFromRequest(harness.deps, {
        createdByUserId: getOwnerUserId(harness.db),
        projectId: project.id,
        environment: { type: "reuse", environmentId: environment.id },
        providerId: "codex",
        model: "gpt-5",
        reasoningLevel: "low",
        input: textInput("Start"),
        origin: "app",
        startedOnBehalfOf: null,
      });

      expect(await commandedLevel(harness, thread.id)).toBe("low");
      await expectOnlyAPlainFollowUpToBeAsked(harness, requests);
    });
  });

  it.each([
    {
      name: "a message that joins a running turn whose provider keeps its level",
      status: "active",
      body: { mode: "steer" },
      delivery: "sent",
    },
    {
      name: "a message that has to wait for the running turn",
      status: "active",
      body: { mode: "queue-if-active" },
      delivery: "queued",
    },
    {
      name: "a message scheduled for later",
      status: "idle",
      body: { sendAt: Date.now() + 3_600_000 },
      delivery: "queued",
    },
  ] as const)("is not asked for $name", async ({ status, body, delivery }) => {
    await withTestHarness(async (harness) => {
      const fixture = seedRunnableThread(harness, "unasked", { status });
      if (status === "active") startRunningTurn(harness, fixture);
      const requests = chooserAnswering("high");

      await expect(
        send(harness, fixture.thread.id, body),
      ).resolves.toMatchObject({ delivery });

      await expectOnlyAPlainFollowUpToBeAsked(harness, requests);
    });
  });

  describe("when the provider can change a running turn's level", () => {
    async function seedFollowingTurn(harness: TestAppHarness, name: string) {
      vi.spyOn(
        harness.deps.providerRegistry,
        "appliesReasoningLevelMidTurn",
      ).mockReturnValue(true);
      setDisabledProviderIds(
        harness.db,
        harness.deps.providerRegistry
          .list()
          .map((registration) => registration.info.id)
          .filter((providerId) => providerId !== "codex"),
      );
      const fixture = seedRunnableThread(harness, name);
      chooserAnswering("high");
      await send(harness, fixture.thread.id);
      moveThreadStatus(harness.deps, {
        move: "run.started",
        threadId: fixture.thread.id,
      });
      startRunningTurn(harness, fixture);
      return fixture.thread;
    }

    const childReport = (harness: TestAppHarness, threadId: string) =>
      queueParentSystemMessage(harness.deps, {
        input: textInput("child finished"),
        parentThreadId: threadId,
        systemMessageKind: "child-completed",
        systemMessageSubject: {
          kind: "thread",
          threadId: "child-1",
          threadName: "Child",
        },
      });

    const sendQueuedNow = async (harness: TestAppHarness, threadId: string) => {
      const [row] = listQueuedThreadMessages(harness.db, threadId);
      await post(
        harness,
        `/threads/${threadId}/queued-messages/${row?.id}/send`,
        {
          mode: "steer",
        },
      );
    };

    it.each([
      { name: "a message", join: send },
      { name: "a subagent's report", join: childReport },
      {
        name: "a queued message sent now",
        join: async (harness: TestAppHarness, threadId: string) => {
          await send(harness, threadId, { mode: "queue-if-active" });
          await sendQueuedNow(harness, threadId);
        },
      },
    ])(
      "runs the turn on at its latest answer once $name joins, without asking again",
      async ({ join }) => {
        await withTestHarness(async (harness) => {
          const thread = await seedFollowingTurn(harness, "joins");
          const requests = chooserAnswering("low");
          await runRunningTurnReasoningLevelSweep(harness.deps);
          expect(
            requests.map(({ source, reasoningLevel }) => [
              source,
              reasoningLevel,
            ]),
          ).toEqual([["chooser", "high"]]);

          await join(harness, thread.id);

          const { command } = await waitForQueuedCommand(
            harness,
            ({ command }) =>
              command.type === "turn.submit" &&
              command.threadId === thread.id &&
              command.target.mode !== "start" &&
              command.target.expectedTurnId === "turn-running",
          );
          expect(command).toMatchObject({
            options: { reasoningLevel: "low" },
          });
          expect(recordedLevels(harness, thread.id)).toEqual([
            "medium",
            "high",
            "low",
          ]);
          expect(
            getLastExecutionOptions(harness.deps, thread.id)
              ?.reasoningLevelChosenBy,
          ).toBe(PLUGIN_ID);
          expect(requests).toHaveLength(1);
        });
      },
    );

    it("does not hold a joining message for a chooser that never answers", async () => {
      await withTestHarness(async (harness) => {
        const thread = await seedFollowingTurn(harness, "hangs");
        installChooser(() => new Promise<never>(() => {}), {
          timeoutMs: 60_000,
        });
        void runRunningTurnReasoningLevelSweep(harness.deps);

        await expect(send(harness, thread.id)).resolves.toMatchObject({
          delivery: "sent",
        });
        expect(recordedLevels(harness, thread.id).at(-1)).toBe("high");
      });
    });

    it.each([
      {
        name: "a message",
        nameIt: (harness: TestAppHarness, threadId: string) =>
          send(harness, threadId, { mode: "steer", reasoningLevel: "xhigh" }),
      },
      {
        name: "the thread's setting",
        nameIt: async (harness: TestAppHarness, threadId: string) =>
          setThreadExecutionOverride(harness.db, {
            threadId,
            reasoningLevelOverride: "xhigh",
          }),
      },
    ])(
      "drops its answer once $name names a level, and does not ask again",
      async ({ nameIt }) => {
        await withTestHarness(async (harness) => {
          const thread = await seedFollowingTurn(harness, "named");
          const requests = chooserAnswering("low");
          await runRunningTurnReasoningLevelSweep(harness.deps);
          await nameIt(harness, thread.id);

          await childReport(harness, thread.id);
          await send(harness, thread.id);
          await runRunningTurnReasoningLevelSweep(harness.deps);

          expect(recordedLevels(harness, thread.id).at(-1)).toBe("xhigh");
          expect(
            getLastExecutionOptions(harness.deps, thread.id)
              ?.reasoningLevelChosenBy,
          ).toBeUndefined();
          expect(requests).toHaveLength(1);
        });
      },
    );

    it("drops its answer when someone names the level the thread already has", async () => {
      await withTestHarness(async (harness) => {
        const thread = await seedFollowingTurn(harness, "same-level");
        chooserAnswering("low");
        await runRunningTurnReasoningLevelSweep(harness.deps);

        await send(harness, thread.id, { reasoningLevel: "high" });
        await send(harness, thread.id);

        expect(recordedLevels(harness, thread.id).slice(-2)).toEqual([
          "high",
          "high",
        ]);
      });
    });

    it("drops its answer once the thread has a newer request, even at the same level", async () => {
      await withTestHarness(async (harness) => {
        const thread = await seedFollowingTurn(harness, "newer-request");
        chooserAnswering("low");
        await runRunningTurnReasoningLevelSweep(harness.deps);
        const completeTurn = () =>
          moveThreadStatus(harness.deps, {
            move: "run.succeeded",
            threadId: thread.id,
          });
        completeTurn();
        chooserAnswering("high");
        await send(harness, thread.id);
        moveThreadStatus(harness.deps, {
          move: "run.started",
          threadId: thread.id,
        });

        await send(harness, thread.id);

        expect(recordedLevels(harness, thread.id).slice(-2)).toEqual([
          "high",
          "high",
        ]);
      });
    });

    it("drops an answer about a request that a message overtook while it was asked", async () => {
      await withTestHarness(async (harness) => {
        const thread = await seedFollowingTurn(harness, "overtaken");
        let asked = false;
        let answerLow = (): void => {};
        installChooser(
          () =>
            new Promise((resolve) => {
              asked = true;
              answerLow = () =>
                resolve({ reasoningLevel: "low", reason: "weekly pace" });
            }),
        );
        const sweep = runRunningTurnReasoningLevelSweep(harness.deps);
        await vi.waitFor(() => expect(asked).toBe(true));
        await send(harness, thread.id);
        answerLow();
        await sweep;

        await send(harness, thread.id);

        expect(recordedLevels(harness, thread.id).at(-1)).toBe("high");
      });
    });

    it("drops an answer that has grown old", async () => {
      await withTestHarness(async (harness) => {
        const thread = await seedFollowingTurn(harness, "old");
        chooserAnswering("low");
        await runRunningTurnReasoningLevelSweep(harness.deps);
        const later = Date.now() + 10 * 60_000;
        vi.spyOn(Date, "now").mockReturnValue(later);

        await send(harness, thread.id);

        expect(recordedLevels(harness, thread.id).at(-1)).toBe("high");
      });
    });

    it("does not ask about a turn whose level it did not pick", async () => {
      await withTestHarness(async (harness) => {
        await seedFollowingTurn(harness, "following");
        const other = seedRunnableThread(harness, "unfollowed", {
          status: "active",
        });
        startRunningTurn(harness, other);
        const requests = chooserAnswering("low");

        await runRunningTurnReasoningLevelSweep(harness.deps);

        expect(requests.map(({ threadId }) => threadId)).not.toContain(
          other.thread.id,
        );
        expect(requests).toHaveLength(1);
      });
    });
  });

  it("is not asked when a failed turn is retried", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, "retry");
      for (const move of ["run.started", "run.failed"] as const) {
        moveThreadStatus(harness.deps, { move, threadId: thread.id });
      }
      const requests = chooserAnswering("high");

      await retryFailedTurn(harness.deps, {
        thread: { ...thread, status: "error" },
        request: retryTurnRequestSchema.parse({}),
      });

      expect(await commandedLevel(harness, thread.id)).toBe("medium");
      await expectOnlyAPlainFollowUpToBeAsked(harness, requests);
    });
  });

  it.each([
    {
      name: "manual compaction",
      compact: (harness: TestAppHarness, threadId: string) =>
        post(harness, `/threads/${threadId}/compact`, {}),
    },
    {
      name: "a typed /compact",
      compact: (harness: TestAppHarness, threadId: string) =>
        send(harness, threadId, {
          input: [
            {
              type: "text",
              text: "/compact",
              mentions: [
                {
                  start: 0,
                  end: 8,
                  resource: {
                    kind: "command",
                    trigger: "/",
                    name: "compact",
                    source: "command",
                    origin: "builtin",
                    label: "compact",
                    argumentHint: null,
                  },
                },
              ],
            },
          ],
        }),
    },
  ])("is not asked for $name", async ({ compact }) => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, "compaction");
      const requests = chooserAnswering("high");

      await compact(harness, thread.id);

      expect(await commandedLevel(harness, thread.id)).toBe("medium");
      await expectOnlyAPlainFollowUpToBeAsked(harness, requests);
    });
  });

  it("runs an edited message's re-send at its level", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedRunnableThread(harness, "edit");
      const { environment, thread } = fixture;
      harness.db.$client
        .prepare(
          "INSERT INTO system_experiments (key, value, updated_at) VALUES ('editMessages', false, 1)",
        )
        .run();
      const providerThreadId = "provider-edit";
      const turn = { providerThreadId };
      seedTurnStarted(harness.deps, {
        ...turn,
        environmentId: environment.id,
        threadId: thread.id,
        turnId: "turn-first",
      });
      seedStoredEvent(harness.deps, {
        ...turn,
        threadId: thread.id,
        sequence: 4,
        type: "turn/input/accepted",
        scope: turnScope("turn-first"),
        data: {
          providerThreadId,
          clientRequestId: encodeClientTurnRequestIdNumber({ value: 1 }),
        },
      });
      seedStoredEvent(harness.deps, {
        ...turn,
        threadId: thread.id,
        sequence: 5,
        type: "turn/completed",
        scope: turnScope("turn-first"),
        data: { providerThreadId, status: "completed" },
      });
      seedStoredEvent(harness.deps, {
        threadId: thread.id,
        sequence: 6,
        type: "thread/identity",
        scope: threadScope(),
        providerThreadId,
        data: {},
      });
      const requests = chooserAnswering("high");

      await editThreadMessage(harness.deps, {
        senderUserId: null,
        environment,
        thread,
        payload: {
          operationId: "edit-level",
          input: textInput("Replacement"),
        },
      });

      expect(await commandedLevel(harness, thread.id)).toBe("high");
      expect(recordedLevels(harness, thread.id).at(-1)).toBe("high");
      expect(
        requests.map((request) => [request.source, request.reasoningLevel]),
      ).toEqual([[null, "medium"]]);
    });
  });

  async function queue(
    harness: TestAppHarness,
    threadId: string,
    path: "send" | "queued-messages",
    body: Record<string, unknown>,
  ): Promise<void> {
    if (path === "send") {
      await expect(
        send(harness, threadId, { ...body, mode: "queue-if-active" }),
      ).resolves.toMatchObject({ delivery: "queued" });
      return;
    }
    await post(harness, `/threads/${threadId}/queued-messages`, {
      input: textInput("Queued follow up"),
      ...body,
    });
  }

  async function finishTurnAndDrain(
    harness: TestAppHarness,
    threadId: string,
  ): Promise<void> {
    moveThreadStatus(harness.deps, { move: "run.succeeded", threadId });
    await runQueuedMessageDispatch(harness.deps, {
      kind: "thread-ready",
      threadId,
    });
  }

  function seedBusyThread(harness: TestAppHarness, name: string) {
    const fixture = seedRunnableThread(harness, name, { status: "active" });
    startRunningTurn(harness, fixture);
    return fixture;
  }

  async function editQueuedMessage(
    harness: TestAppHarness,
    threadId: string,
    changes: Record<string, unknown>,
  ): Promise<void> {
    const [row] = listQueuedThreadMessages(harness.db, threadId);
    if (row === undefined) throw new Error("Expected a queued message");
    const response = await harness.app.request(
      `/api/v1/threads/${threadId}/queued-messages/${row.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedUpdatedAt: row.updatedAt,
          ...changes,
        }),
      },
    );
    expect(response.status).toBe(200);
  }

  describe.each(["send", "queued-messages"] as const)(
    "a message queued through %s",
    (path) => {
      it("is asked about when it is sent, not when it is queued, and runs at the new level", async () => {
        await withTestHarness(async (harness) => {
          const { thread } = seedBusyThread(harness, "queued-unnamed");
          const requests = chooserAnswering("high");

          await queue(harness, thread.id, path, {});
          expect(requests).toEqual([]);

          await finishTurnAndDrain(harness, thread.id);

          expect(await commandedLevel(harness, thread.id)).toBe("high");
          expect(
            requests.map((request) => [request.source, request.reasoningLevel]),
          ).toEqual([[null, "medium"]]);
        });
      });

      it.each([
        { name: "without executionInputSources", sources: undefined },
        {
          name: "as picked",
          sources: { reasoningLevel: "explicit" as const },
        },
      ])("keeps a level named $name explicit", async ({ sources }) => {
        await withTestHarness(async (harness) => {
          const { thread } = seedBusyThread(harness, "queued-named");
          const requests = chooserAnswering(null);

          await queue(harness, thread.id, path, {
            reasoningLevel: "low",
            ...(sources ? { executionInputSources: sources } : {}),
          });
          await finishTurnAndDrain(harness, thread.id);

          expect(await commandedLevel(harness, thread.id)).toBe("low");
          expect(
            requests.map((request) => [request.source, request.reasoningLevel]),
          ).toEqual([["explicit", "low"]]);
        });
      });

      it("does not take a level nobody picked for a named one", async () => {
        await withTestHarness(async (harness) => {
          const { thread } = seedBusyThread(harness, "queued-shown");
          const requests = chooserAnswering(null);

          await queue(harness, thread.id, path, {
            reasoningLevel: "low",
            executionInputSources: {},
          });
          await finishTurnAndDrain(harness, thread.id);

          expect(await commandedLevel(harness, thread.id)).toBe("medium");
          expect(requests.map((request) => request.source)).toEqual([null]);
        });
      });
    },
  );

  it.each([
    {
      name: "edited to another level",
      changes: { reasoningLevel: "low" },
      source: "explicit",
      level: "low",
    },
    {
      name: "edited to the level it had",
      changes: { reasoningLevel: "medium" },
      source: "explicit",
      level: "medium",
    },
    {
      name: "whose text alone was edited",
      changes: { input: textInput("Reworded") },
      source: null,
      level: "medium",
    },
  ])(
    "reports who named the level of a queued message $name",
    async ({ changes, source, level }) => {
      await withTestHarness(async (harness) => {
        const { thread } = seedBusyThread(harness, "queued-edited");
        const requests = chooserAnswering(null);
        await queue(harness, thread.id, "queued-messages", {});

        await editQueuedMessage(harness, thread.id, changes);
        await finishTurnAndDrain(harness, thread.id);

        expect(await commandedLevel(harness, thread.id)).toBe(level);
        expect(
          requests.map((request) => [request.source, request.reasoningLevel]),
        ).toEqual([[source, level]]);
      });
    },
  );

  it("reports a group of queued messages as explicit when any of them named the level", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedBusyThread(harness, "queued-group");
      const requests = chooserAnswering(null);
      await queue(harness, thread.id, "queued-messages", {});
      await queue(harness, thread.id, "queued-messages", {
        reasoningLevel: "medium",
      });
      const [first, second] = listQueuedThreadMessages(harness.db, thread.id);
      expect(
        setQueuedThreadMessageGroupBoundary({
          db: harness.db,
          expectedGroupedPrefixQueuedMessageIds: [first!.id, second!.id],
          groupBoundaryQueuedMessageId: second!.id,
          notifier: harness.hub,
          threadId: thread.id,
        }).kind,
      ).toBe("updated");

      await finishTurnAndDrain(harness, thread.id);

      expect(await commandedLevel(harness, thread.id)).toBe("medium");
      expect(requests.map((request) => request.source)).toEqual(["explicit"]);
    });
  });

  async function defaultLevel(
    harness: TestAppHarness,
    threadId: string,
  ): Promise<unknown> {
    const response = await harness.app.request(
      `/api/v1/threads/${threadId}/default-execution-options`,
    );
    expect(response.status).toBe(200);
    const options = (await response.json()) as { reasoningLevel?: unknown };
    return options.reasoningLevel;
  }

  it.each([
    { override: null, source: null, level: "medium" },
    { override: "low", source: "explicit", level: "low" },
  ])(
    "shows its level as the next turn's default, asked with source $source, without logging a turn",
    async ({ override, source, level }) => {
      await withTestHarness(async (harness) => {
        const { thread } = seedRunnableThread(harness, "preview");
        if (override !== null) {
          setThreadExecutionOverride(harness.db, {
            threadId: thread.id,
            reasoningLevelOverride: override,
          });
        }
        const requests = chooserAnswering("high");
        const info = vi.spyOn(harness.deps.logger, "info");

        await expect(defaultLevel(harness, thread.id)).resolves.toBe("high");

        expect(
          requests.map((request) => [request.source, request.reasoningLevel]),
        ).toEqual([[source, level]]);
        expect(info).not.toHaveBeenCalledWith(
          expect.anything(),
          "Applying the turn reasoning level choice",
        );
      });
    },
  );

  it("is not asked for the default of a thread whose first message is still waiting", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, "preview-pending", {
        status: "pending",
      });
      const requests = chooserAnswering("high");

      await expect(defaultLevel(harness, thread.id)).resolves.toBe("medium");

      await expectOnlyAPlainFollowUpToBeAsked(harness, requests);
    });
  });

  it("forks a thread at the level its next turn would use", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedRunnableThread(harness, "fork");
      startRunningTurn(harness, fixture);
      const requests = chooserAnswering("high");

      const fork = await post(harness, "/threads/fork", {
        sourceThreadId: fixture.thread.id,
        input: textInput("Continue"),
      });

      expect(await commandedLevel(harness, String(fork.id))).toBe("high");
      expect(recordedLevels(harness, String(fork.id)).at(-1)).toBe("high");
      expect(requests.map((request) => request.threadId)).toEqual([
        fixture.thread.id,
      ]);
    });
  });
});

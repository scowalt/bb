import {
  addCompletionGroupMember,
  deleteQueuedThreadMessage,
  getCompletionGroup,
  getCompletionGroupMembership,
  getLatestThreadSequence,
  getThread,
  listQueuedThreadMessages,
  markThreadDeleted,
  removeCompletionGroupMember,
  updateThread,
} from "@bb/db";
import {
  openCompletionGroup,
  sealCompletionGroup,
  startCompletionGroups,
} from "../../src/services/threads/completion-groups.js";
import {
  clientTurnRequestIdSchema,
  createStandaloneBuiltinCompactCommandInput,
  threadScope,
  turnRequestEventDataSchema,
  turnScope,
  type PromptInput,
} from "@bb/domain";
import {
  queueChildThreadNeedsAttentionNotificationBestEffort,
  queueChildThreadTurnNotificationBestEffort,
} from "../../src/services/threads/child-thread-notifications.js";
import {
  groupHostDaemonEvents,
  type HostDaemonEventEnvelope,
} from "@bb/host-daemon-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runThreadLifecycle } from "../../src/services/threads/lifecycle/finish.js";
import { internalAuthHeaders } from "../helpers/commands.js";
import { moveThreadStatus } from "../helpers/thread-status.js";
import {
  seedQueuedMessage,
  seedStoredEvent,
  seedThread,
  seedThreadFixture,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";
import { listEvents } from "@bb/db/testing";

interface ChildTurn {
  turnId: string;
  status?: "failed" | "interrupted";
  compacted?: boolean;
  messages: { text: string; parentToolCallId?: string }[];
}

function seedParentAndChild(harness: TestAppHarness) {
  const {
    project,
    environment,
    session,
    thread: parent,
  } = seedThreadFixture(harness);
  seedThreadRuntimeState(harness.deps, {
    threadId: parent.id,
    environmentId: environment.id,
    providerThreadId: "parent-provider-thread",
  });
  const child = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    parentThreadId: parent.id,
    parentNotifications: "auto",
    status: "active",
    title: "Worker child",
  });
  return { parent, child, environment, session };
}

function childTurnEvents(
  childId: string,
  turn: ChildTurn,
): HostDaemonEventEnvelope[] {
  const scope = turnScope(turn.turnId);
  const providerThreadId = "provider-child";
  const compaction: HostDaemonEventEnvelope[] = turn.compacted
    ? [
        {
          threadId: childId,
          event: {
            type: "item/completed",
            threadId: childId,
            providerThreadId,
            scope,
            item: {
              id: `${turn.turnId}-compaction`,
              type: "contextCompaction",
            },
          },
        },
      ]
    : [];
  return [
    ...compaction,
    ...turn.messages.map((message, index) => ({
      threadId: childId,
      event: {
        type: "item/completed" as const,
        threadId: childId,
        providerThreadId,
        scope,
        item: {
          id: `${turn.turnId}-message-${index}`,
          type: "agentMessage" as const,
          text: message.text,
          ...(message.parentToolCallId
            ? { parentToolCallId: message.parentToolCallId }
            : {}),
        },
      },
    })),
    {
      threadId: childId,
      event: {
        type: "turn/completed" as const,
        threadId: childId,
        providerThreadId,
        scope,
        status: turn.status ?? ("completed" as const),
      },
    },
  ];
}

function readParentNotices(harness: TestAppHarness, parentId: string) {
  const delivered = listEvents(harness.db, { threadId: parentId })
    .filter((row) => row.type === "client/turn/requested")
    .map((row) => turnRequestEventDataSchema.parse(JSON.parse(row.data)))
    .filter((data) => data.initiator === "system")
    .map((data) => ({ text: JSON.stringify(data.input), version: "sent" }));
  const queued = listQueuedThreadMessages(harness.db, parentId).map((row) => ({
    text: row.content,
    version: `${row.id}@${row.updatedAt}`,
  }));
  return [...delivered, ...queued];
}

async function runChildTurns(
  harness: TestAppHarness,
  turns: ChildTurn[],
): Promise<string[]> {
  const seeded = seedParentAndChild(harness);
  const readNotices = () => readParentNotices(harness, seeded.parent.id);
  const latestNotices: string[] = [];
  vi.useFakeTimers();
  for (const turn of turns) {
    const before = JSON.stringify(readNotices());
    await postChildTurn(harness, { ...seeded, turn });
    await vi.waitFor(() =>
      expect(JSON.stringify(readNotices())).not.toBe(before),
    );
    latestNotices.push(readNotices().at(-1)!.text);
  }
  return latestNotices;
}

async function postChildTurn(
  harness: TestAppHarness,
  args: ReturnType<typeof seedParentAndChild> & { turn: ChildTurn },
): Promise<void> {
  const { child, environment, session, turn } = args;
  seedTurnStarted(harness.deps, {
    environmentId: environment.id,
    threadId: child.id,
    turnId: turn.turnId,
    providerThreadId: "provider-child",
  });
  await postDaemonEvents(
    harness,
    session.id,
    childTurnEvents(child.id, turn).map((entry) => entry.event),
  );
}

type DaemonEvent = HostDaemonEventEnvelope["event"];

async function postDaemonEvents(
  harness: TestAppHarness,
  sessionId: string,
  events: DaemonEvent[],
): Promise<void> {
  const response = await harness.app.request("/internal/session/events", {
    method: "POST",
    headers: internalAuthHeaders(harness),
    body: JSON.stringify({
      sessionId,
      eventGroups: groupHostDaemonEvents(
        events.map((event) => ({ threadId: event.threadId, event })),
      ),
    }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  await vi.advanceTimersByTimeAsync(2_000);
}

function piCompactionTurn(
  threadId: string,
  args: {
    end: "compacted" | "skipped" | "failed" | "interrupted";
    clientRequestId?: string;
    turnId?: string;
  },
): DaemonEvent[] {
  const turnId = args.turnId ?? "da7b8d6fa6-t3";
  const base = {
    threadId,
    providerThreadId: "pi_54ffdf1a-a8c2-419b-8a93-f8cddd225a5f",
    scope: turnScope(turnId),
  };
  const events: DaemonEvent[] = [{ ...base, type: "turn/started" }];
  if (args.clientRequestId !== undefined) {
    events.push({
      ...base,
      type: "turn/input/accepted",
      clientRequestId: clientTurnRequestIdSchema.parse(args.clientRequestId),
    });
  }
  events.push({
    ...base,
    type: "item/started",
    item: { type: "contextCompaction", id: `${turnId}-i78` },
  });
  if (args.end === "compacted") {
    events.push({ ...base, type: "thread/compacted" });
  }
  if (args.end === "skipped") {
    events.push({
      ...base,
      type: "provider/warning",
      category: "compaction-skipped",
      summary: "Context compaction skipped",
      details: "Compaction failed: Already compacted",
    });
  }
  events.push(
    {
      ...base,
      type: "turn/completed",
      status:
        args.end === "failed" || args.end === "interrupted"
          ? args.end
          : "completed",
    },
    {
      ...base,
      type: "thread/contextWindowUsage/updated",
      contextWindowUsage: {
        usedTokens: null,
        modelContextWindow: 1_000_000,
        estimated: true,
      },
    },
  );
  return events;
}

function seedTurnRequest(
  harness: TestAppHarness,
  args: { threadId: string; requestId: string; input: PromptInput[] },
): void {
  seedStoredEvent(harness.deps, {
    threadId: args.threadId,
    scope: threadScope(),
    type: "client/turn/requested",
    sequence:
      getLatestThreadSequence(harness.db, { threadId: args.threadId }) + 1,
    data: {
      direction: "outbound",
      requestId: args.requestId,
      source: "tell",
      initiator: "user",
      senderThreadId: null,
      input: args.input,
      target: { kind: "new-turn" },
      request: { method: "turn/start", params: {} },
      execution: {
        model: "gpt-5",
        serviceTier: "default",
        reasoningLevel: "medium",
        permissionMode: "full",
        source: "client/turn/requested",
      },
    },
  });
}

afterEach(() => vi.useRealTimers());

function pair(harness: TestAppHarness, parentTurnId?: string) {
  const seeded = seedParentAndChild(harness);
  const { parent, environment } = seeded;
  const second = seedThread(harness.deps, {
    projectId: parent.projectId,
    environmentId: environment.id,
    parentThreadId: parent.id,
    status: "active",
    title: "Second reviewer",
  });
  vi.useFakeTimers();
  if (parentTurnId) {
    seedTurnStarted(harness.deps, {
      environmentId: environment.id,
      threadId: parent.id,
      turnId: parentTurnId,
      providerThreadId: "parent-provider-thread",
    });
  }
  const group = openCompletionGroup(harness.deps, parent.id);
  for (const thread of [seeded.child, second]) {
    addCompletionGroupMember(harness.db, {
      groupId: group.id,
      threadId: thread.id,
      afterSequence: 0,
    });
  }
  const notices = () =>
    readParentNotices(harness, parent.id).map((notice) => notice.text);
  return {
    ...seeded,
    second,
    group,
    notices,
    waitForNotice: (text: string) =>
      vi.waitFor(
        () => expect(notices()).toEqual([expect.stringContaining(text)]),
        { timeout: 3000 },
      ),
    seal: () => sealCompletionGroup(harness.deps, parent.id, group.id),
    finish: (child: typeof second, text: string) =>
      postChildTurn(harness, {
        ...seeded,
        child,
        turn: { turnId: `turn-${child.id}`, messages: [{ text }] },
      }),
  };
}

async function stopChildTurn(harness: TestAppHarness, threadId: string) {
  seedTurnStarted(harness.deps, { threadId, turnId: "stopped" });
  await runThreadLifecycle(harness.deps, threadId, {
    type: "stop.finalized",
    fence: true,
    now: Date.now(),
    providerCheckpointId: null,
  });
}

describe("native completion groups", () => {
  it("delivers both results once across restart, even when a child finishes before seal", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      await group.finish(group.child, "First review");
      await vi.advanceTimersByTimeAsync(6_000);
      expect(group.notices()).toEqual([]);
      group.seal();
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(group.notices()).toEqual([]);
      const stop = startCompletionGroups(harness.deps);
      await vi.advanceTimersByTimeAsync(4_000);
      await group.finish(group.second, "Second review");
      await vi.advanceTimersByTimeAsync(4_000);
      await group.waitForNotice("First review");
      expect(group.notices()[0]).toContain("Second review");
      expect(getCompletionGroup(harness.db, group.group.id)).toBeUndefined();
      expect(
        getCompletionGroupMembership(harness.db, group.child.id),
      ).toBeUndefined();
      group.seal();
      stop();
      startCompletionGroups(harness.deps);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(group.notices()).toHaveLength(1);
    });
  });

  it("keeps idle work with an outstanding wakeup out of the final report", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      group.seal();
      const wake = seedQueuedMessage(harness.deps, {
        threadId: group.child.id,
        content: [{ type: "text", text: "resume", mentions: [] }],
        waitingOn: { kind: "time" },
        sendAt: Date.now() + 60_000,
      });
      await group.finish(group.child, "Holding");
      await group.finish(group.second, "Review");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(group.notices()).toEqual([]);
      deleteQueuedThreadMessage(harness.db, harness.hub, wake.id);
      await vi.advanceTimersByTimeAsync(5_000);
      await group.waitForNotice("Review");
    });
  });

  it("preserves the first completion deadline through a restart and hands late agents back", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      group.seal();
      await group.finish(group.child, "First review");
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      startCompletionGroups(harness.deps);
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(group.notices()).toEqual([]);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await group.waitForNotice("1 of 2");
      expect(group.notices()[0]).toContain("First review");
      expect(getThread(harness.db, group.second.id)?.parentNotifications).toBe(
        "auto",
      );
      await group.finish(group.second, "Late review");
      await vi.waitFor(() =>
        expect(group.notices()).toEqual([
          expect.stringContaining("1 of 2"),
          expect.stringContaining("Late review"),
        ]),
      );
    });
  });

  it.each(["failed", "interrupted", "question"] as const)(
    "reports a %s child before the other finishes",
    async (kind) => {
      await withTestHarness(async (harness) => {
        const group = pair(harness);
        group.seal();
        const target = {
          childThread: group.child,
          parentThreadId: group.parent.id,
        };
        if (kind === "question") {
          await queueChildThreadNeedsAttentionNotificationBestEffort(
            harness.deps,
            { ...target, blockerSummary: "Which document?" },
          );
        } else {
          await queueChildThreadTurnNotificationBestEffort(harness.deps, {
            ...target,
            turnId: null,
            turnStatus: kind,
          });
        }
        await vi.advanceTimersByTimeAsync(4_000);
        await group.waitForNotice(
          kind === "question" ? "Which document?" : kind,
        );
        expect(group.notices()[0]).not.toContain(group.second.id);
      });
    },
  );

  it("waits for a nested group even if its parent has gone idle", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      group.seal();
      const inner = openCompletionGroup(harness.deps, group.child.id);
      await group.finish(group.child, "Waiting for nested reports");
      await group.finish(group.second, "Links verified");
      await vi.advanceTimersByTimeAsync(8_000);
      expect(group.notices()).toEqual([]);
      sealCompletionGroup(harness.deps, group.child.id, inner.id);
      await vi.advanceTimersByTimeAsync(8_000);
      await group.waitForNotice("Links verified");
    });
  });

  it("recovers when the parent ends its turn without sealing", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness, "launch");
      await group.finish(group.child, "First");
      await group.finish(group.second, "Second");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(group.notices()).toEqual([]);
      seedStoredEvent(harness.deps, {
        threadId: group.parent.id,
        scope: turnScope("launch"),
        type: "turn/completed",
        providerThreadId: "parent-provider-thread",
        sequence:
          getLatestThreadSequence(harness.db, { threadId: group.parent.id }) +
          1,
        data: {
          providerThreadId: "parent-provider-thread",
          status: "interrupted",
        },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await group.waitForNotice("First");
      expect(group.notices()[0]).toContain("Second");
    });
  });

  it("reports a reply as final when the idle child was compacted afterwards", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      group.seal();
      await group.finish(group.child, "First review");
      await postDaemonEvents(
        harness,
        group.session.id,
        piCompactionTurn(group.child.id, { end: "compacted" }),
      );
      await group.finish(group.second, "Second review");
      await vi.advanceTimersByTimeAsync(5_000);
      await group.waitForNotice("Second review");
      expect(group.notices()[0]).toContain(
        `@thread:${group.child.id} completed:`,
      );
      expect(group.notices()[0]).toContain("First review");
      expect(group.notices()[0]).not.toContain("before the follow-up");
      await postDaemonEvents(
        harness,
        group.session.id,
        piCompactionTurn(group.second.id, {
          end: "compacted",
          turnId: "da7b8d6fa6-t4",
        }),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(group.notices()).toHaveLength(1);
    });
  });

  it("does not repeat a failure the parent already saw when the child is compacted", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      removeCompletionGroupMember(harness.db, group.group.id, group.second.id);
      await postChildTurn(harness, {
        ...group,
        turn: { turnId: "early", status: "failed", messages: [] },
      });
      await group.waitForNotice("failed");
      await postDaemonEvents(
        harness,
        group.session.id,
        piCompactionTurn(group.child.id, { end: "compacted" }),
      );
      group.seal();
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() =>
        expect(getCompletionGroup(harness.db, group.group.id)).toBeUndefined(),
      );
      await group.waitForNotice("failed");
    });
  });

  it("still reports a member whose only work in the group was a compaction", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      group.seal();
      await postDaemonEvents(
        harness,
        group.session.id,
        piCompactionTurn(group.child.id, { end: "compacted" }),
      );
      await group.finish(group.second, "Other review");
      await vi.advanceTimersByTimeAsync(5_000);
      await group.waitForNotice("Other review");
      expect(group.notices()[0]).toContain(
        `@thread:${group.child.id} completed:`,
      );
    });
  });

  it("counts the first finish even if a foreground tool delays sealing", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      await group.finish(group.child, "First");
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      group.seal();
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      await group.waitForNotice("1 of 2");
    });
  });

  it.each(["failed", "interrupted"] as const)(
    "does not repeat a lone child's %s notice after restart",
    async (status) => {
      await withTestHarness(async (harness) => {
        const group = pair(harness);
        removeCompletionGroupMember(
          harness.db,
          group.group.id,
          group.second.id,
        );
        await postChildTurn(harness, {
          ...group,
          turn: { turnId: "early", status, messages: [] },
        });
        await group.waitForNotice(status);
        group.seal();
        startCompletionGroups(harness.deps);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(getCompletionGroup(harness.db, group.group.id)).toBeUndefined();
        await group.waitForNotice(status);
      });
    },
  );

  it("does not send a summary when every failure has already reached the parent", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      for (const child of [group.child, group.second]) {
        await postChildTurn(harness, {
          ...group,
          child,
          turn: {
            turnId: `failed-${child.id}`,
            status: "failed",
            messages: [],
          },
        });
        await vi.waitFor(() =>
          expect(group.notices().join()).toContain(child.id),
        );
      }
      group.seal();
      startCompletionGroups(harness.deps);
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => {
        expect(getCompletionGroup(harness.db, group.group.id)).toBeUndefined();
        for (const child of [group.child, group.second]) {
          expect(
            group.notices().filter((notice) => notice.includes(child.id)),
          ).toHaveLength(1);
        }
      });
    });
  });

  it("keeps a manual stop silent after the server resumes the group", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      removeCompletionGroupMember(harness.db, group.group.id, group.second.id);
      moveThreadStatus(harness.deps, {
        threadId: group.parent.id,
        move: "run.preparing",
      });
      await stopChildTurn(harness, group.child.id);
      group.seal();
      startCompletionGroups(harness.deps);
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() =>
        expect(getCompletionGroup(harness.db, group.group.id)).toBeUndefined(),
      );
      expect(group.notices()).toEqual([]);
    });
  });

  it("reports a daemon loss as an interruption alongside the other answer", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      group.seal();
      const threadId = group.child.id;
      seedTurnStarted(harness.deps, { threadId, turnId: "cut" });
      await runThreadLifecycle(harness.deps, threadId, {
        type: "daemon.lost",
        reason: "host-daemon-restarted",
        resuming: false,
      });
      await group.waitForNotice("was interrupted");
      await group.finish(group.second, "Links verified");
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => {
        const summary = group
          .notices()
          .find((notice) => notice.includes("Links verified"));
        expect(summary).toContain(`@thread:${threadId} interrupted`);
      });
    });
  });

  it("reports the latest reply per child when one takes a follow-up", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      group.seal();
      await postChildTurn(harness, {
        ...group,
        turn: { turnId: "initial", messages: [{ text: "First draft" }] },
      });
      moveThreadStatus(harness.deps, {
        threadId: group.child.id,
        move: "run.started",
      });
      await group.finish(group.child, "Corrected draft");
      await group.finish(group.second, "Links verified");
      await vi.advanceTimersByTimeAsync(5_000);
      await group.waitForNotice("Corrected draft");
      expect(group.notices()[0]).toContain("Links verified");
      expect(group.notices()[0]).not.toContain("First draft");
    });
  });

  it.each(["stopped", "failed", "interrupted", "empty"] as const)(
    "keeps a held reply when the follow-up is %s, even across a restart",
    async (ending) => {
      await withTestHarness(async (harness) => {
        const group = pair(harness);
        removeCompletionGroupMember(
          harness.db,
          group.group.id,
          group.second.id,
        );
        const threadId = group.child.id;
        await group.finish(group.child, "Answer one");
        expect(group.notices()).toEqual([]);
        moveThreadStatus(harness.deps, { threadId, move: "run.started" });
        if (ending === "stopped") {
          await stopChildTurn(harness, threadId);
        } else {
          await postChildTurn(harness, {
            ...group,
            turn: {
              turnId: "follow-up",
              ...(ending === "empty" ? {} : { status: ending }),
              messages: [
                { text: "Unfinished work" },
                ...(ending === "empty" ? [{ text: "\t " }] : []),
                { text: "Nested work", parentToolCallId: "spawn-1" },
              ],
            },
          });
        }
        const urgent = ending === "failed" || ending === "interrupted";
        if (urgent) await group.waitForNotice(ending);
        else expect(group.notices()).toEqual([]);
        group.seal();
        startCompletionGroups(harness.deps);
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => {
          const notices = group.notices();
          expect(notices.at(-1)).toContain(
            `@thread:${threadId} completed this reply before the follow-up:`,
          );
          expect(notices.at(-1)).toContain("Answer one");
          expect(notices).toHaveLength(urgent ? 2 : 1);
          expect(notices.at(-1)).not.toMatch(
            /Unfinished work|Nested work|failed|interrupted/,
          );
        });
      });
    },
  );

  it("links a long held reply to its original message after a stop", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      const threadId = group.child.id;
      await group.finish(group.child, `First answer ${"x".repeat(12_000)}`);
      const reply = listEvents(harness.db, { threadId }).find(
        (event) => event.type === "item/completed",
      );
      expect(reply).toBeDefined();
      moveThreadStatus(harness.deps, { threadId, move: "run.started" });
      await stopChildTurn(harness, threadId);
      await group.finish(group.second, "Second answer");
      group.seal();
      await vi.advanceTimersByTimeAsync(5_000);
      await group.waitForNotice("Second answer");
      const report = group.notices()[0];
      expect(report).toContain("First answer");
      expect(report).toContain(
        `bb thread log ${threadId} --message ${reply?.sequence}`,
      );
      expect(report).not.toContain("bb thread output");
    });
  });

  it("includes the held reply when the deadline cuts off a follow-up", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      const threadId = group.child.id;
      await group.finish(group.child, "First pass");
      moveThreadStatus(harness.deps, { threadId, move: "run.started" });
      seedTurnStarted(harness.deps, { threadId, turnId: "still-running" });
      await group.finish(group.second, "Other review");
      group.seal();
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      await group.waitForNotice("1 of 2");
      expect(group.notices()[0]).toContain("First pass");
      expect(group.notices()[0]).toContain("not final");
    });
  });

  it("never recovers a reply from before this membership", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      const threadId = group.child.id;
      await group.finish(group.child, "Previous group");
      removeCompletionGroupMember(harness.db, group.group.id, threadId);
      addCompletionGroupMember(harness.db, {
        threadId,
        groupId: group.group.id,
        afterSequence: getLatestThreadSequence(harness.db, { threadId }),
      });
      moveThreadStatus(harness.deps, { threadId, move: "run.started" });
      await stopChildTurn(harness, threadId);
      await group.finish(group.second, "Current group");
      group.seal();
      await vi.advanceTimersByTimeAsync(5_000);
      await group.waitForNotice("Current group");
      expect(group.notices()[0]).not.toContain("Previous group");
    });
  });

  it("still delivers a new result after an urgent failure notice", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      removeCompletionGroupMember(harness.db, group.group.id, group.second.id);
      await postChildTurn(harness, {
        ...group,
        turn: { turnId: "early", status: "failed", messages: [] },
      });
      await group.waitForNotice("failed");
      moveThreadStatus(harness.deps, {
        threadId: group.child.id,
        move: "run.started",
      });
      await group.finish(group.child, "Recovered on retry");
      group.seal();
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() =>
        expect(group.notices()).toEqual([
          expect.stringContaining("failed"),
          expect.stringContaining("Recovered on retry"),
        ]),
      );
    });
  });

  it("uses the ordinary child notice when only one tool started work", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      removeCompletionGroupMember(harness.db, group.group.id, group.second.id);
      group.seal();
      await group.finish(group.child, "Dates match");
      await vi.advanceTimersByTimeAsync(5_000);
      await group.waitForNotice("Dates match");
      expect(group.notices()[0]).not.toContain("child threads");
    });
  });

  it.each(["deleted", "reparented"])(
    "does not disclose a %s child's output",
    async (change) => {
      await withTestHarness(async (harness) => {
        const group = pair(harness);
        group.seal();
        await group.finish(group.child, "Private result");
        if (change === "deleted") {
          markThreadDeleted(harness.db, harness.hub, {
            threadId: group.child.id,
          });
        } else {
          updateThread(harness.db, harness.hub, group.child.id, {
            parentThreadId: null,
          });
        }
        await group.finish(group.second, "Other result");
        await vi.advanceTimersByTimeAsync(5_000);
        await group.waitForNotice("Other result");
        expect(group.notices()[0]).not.toContain("Private result");
        expect(group.notices()[0]).toContain("no longer available");
      });
    },
  );

  it("waits for a running workflow before sending idle results", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      group.seal();
      const threadId = group.child.id;
      const workflow = (
        type: "item/started" | "item/backgroundTask/completed",
      ) => {
        seedStoredEvent(harness.deps, {
          threadId,
          type,
          scope: threadScope(),
          providerThreadId: "provider-child",
          itemId: "review-workflow",
          itemKind: "backgroundTask",
          sequence: getLatestThreadSequence(harness.db, { threadId }) + 1,
          data: {
            item: {
              id: "review-workflow",
              type: "backgroundTask",
              taskType: "local_workflow",
              status: type === "item/started" ? "pending" : "completed",
              taskStatus: type === "item/started" ? "running" : "completed",
            },
          },
        });
      };
      workflow("item/started");
      await group.finish(group.child, "Workflow result");
      await group.finish(group.second, "Other review");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(group.notices()).toEqual([]);
      workflow("item/backgroundTask/completed");
      await vi.advanceTimersByTimeAsync(5_000);
      await group.waitForNotice("Workflow result");
    });
  });

  it("reports stuck launches at two hours, including when the caller never sealed", async () => {
    await withTestHarness(async (harness) => {
      const group = pair(harness);
      await vi.advanceTimersByTimeAsync(119 * 60_000);
      expect(group.notices()).toEqual([]);
      await vi.advanceTimersByTimeAsync(61_000);
      await group.waitForNotice("0 of 2");
    });
  });
});

describe("child completion output is scoped to the completed root turn", () => {
  it("does not repeat a previous result for later turns without output", async () => {
    await withTestHarness(async (harness) => {
      const notices = await runChildTurns(harness, [
        {
          turnId: "turn-1",
          messages: [{ text: "This slot is already counted." }],
        },
        { turnId: "turn-2", messages: [{ text: "" }] },
        { turnId: "turn-3", messages: [] },
        { turnId: "turn-4", messages: [{ text: "  " }] },
      ]);

      expect(notices).toHaveLength(4);
      expect(notices[0]).toContain("This slot is already counted.");
      for (const notice of notices.slice(1)) {
        expect(notice).toContain("No final output was recorded.");
        expect(notice).not.toContain("This slot is already counted.");
      }
    });
  });

  it("does not notify the parent for a turn that only compacted context", async () => {
    await withTestHarness(async (harness) => {
      const seeded = seedParentAndChild(harness);
      vi.useFakeTimers();
      await postChildTurn(harness, {
        ...seeded,
        turn: { turnId: "turn-compact", compacted: true, messages: [] },
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(readParentNotices(harness, seeded.parent.id)).toEqual([]);

      await postChildTurn(harness, {
        ...seeded,
        turn: {
          turnId: "turn-compacted-mid-turn",
          compacted: true,
          messages: [{ text: "Result after compaction." }],
        },
      });
      await vi.waitFor(() =>
        expect(readParentNotices(harness, seeded.parent.id)).toEqual([
          expect.objectContaining({
            text: expect.stringContaining("Result after compaction."),
          }),
        ]),
      );
    });
  });

  it("sends one report when Pi compacts the idle child an hour after it finished", async () => {
    await withTestHarness(async (harness) => {
      const seeded = seedParentAndChild(harness);
      const notices = () =>
        readParentNotices(harness, seeded.parent.id).map(({ text }) => text);
      vi.useFakeTimers();
      await postChildTurn(harness, {
        ...seeded,
        turn: {
          turnId: "da7b8d6fa6-t2",
          messages: [{ text: "**PASS** at 098a6c6c." }],
        },
      });
      await vi.waitFor(() =>
        expect(notices()).toEqual([expect.stringContaining("**PASS**")]),
      );
      const reported = notices();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      await postDaemonEvents(
        harness,
        seeded.session.id,
        piCompactionTurn(seeded.child.id, { end: "compacted" }),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(getThread(harness.db, seeded.child.id)?.status).toBe("idle");
      expect(notices()).toEqual(reported);
    });
  });

  it.each([
    { end: "compacted", input: "/compact", notice: null },
    { end: "skipped", input: "/compact", notice: null },
    { end: "skipped", input: null, notice: null },
    { end: "failed", input: null, notice: "failed" },
    { end: "failed", input: "/compact", notice: "failed" },
    { end: "interrupted", input: null, notice: "was interrupted" },
    {
      end: "compacted",
      input: "Check the README",
      notice: "No final output was recorded.",
    },
  ] as const)(
    "a Pi compaction that ends $end after input $input tells the parent $notice",
    async ({ end, input, notice }) => {
      await withTestHarness(async (harness) => {
        const seeded = seedParentAndChild(harness);
        const requestId = "creq_23456789aa";
        if (input !== null) {
          seedTurnRequest(harness, {
            threadId: seeded.child.id,
            requestId,
            input:
              input === "/compact"
                ? createStandaloneBuiltinCompactCommandInput()
                : [{ type: "text", text: input, mentions: [] }],
          });
        }
        vi.useFakeTimers();
        await postDaemonEvents(
          harness,
          seeded.session.id,
          piCompactionTurn(seeded.child.id, {
            end,
            ...(input === null ? {} : { clientRequestId: requestId }),
          }),
        );
        await vi.advanceTimersByTimeAsync(5_000);
        await postChildTurn(harness, {
          ...seeded,
          turn: { turnId: "next", messages: [{ text: "Next result" }] },
        });
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.waitFor(() =>
          expect(
            readParentNotices(harness, seeded.parent.id).map(
              ({ text }) => text,
            ),
          ).toEqual(
            [...(notice === null ? [] : [notice]), "Next result"].map((text) =>
              expect.stringContaining(text),
            ),
          ),
        );
      });
    },
  );

  it("uses the root final message, not nested agent output", async () => {
    await withTestHarness(async (harness) => {
      const notices = await runChildTurns(harness, [
        {
          turnId: "turn-1",
          messages: [
            { text: "Subagent detail.", parentToolCallId: "spawn-1" },
            { text: "Root result after nested work." },
          ],
        },
        {
          turnId: "turn-2",
          messages: [{ text: "Nested only.", parentToolCallId: "spawn-2" }],
        },
      ]);

      expect(notices).toHaveLength(2);
      expect(notices[0]).toContain("Root result after nested work.");
      expect(notices[0]).not.toContain("Subagent detail.");
      expect(notices[1]).toContain("No final output was recorded.");
      expect(notices[1]).not.toContain("Nested only.");
      expect(notices[1]).not.toContain("Root result after nested work.");
    });
  });
});

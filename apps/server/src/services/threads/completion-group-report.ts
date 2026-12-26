import {
  findLastCompletedRootStoredTurn,
  getThread,
  hasPendingCompletionGroup,
  hasPendingQueuedWork,
  hasStoredManualStopInterruptionAfterSequence,
  hasThreadStartTurnRequest,
  hasTurnBoundActivePendingInteractionForThread,
  listActiveBackgroundTaskCountsByThreadIds,
  listCompletionGroupMembers,
  listNonDeletedChildThreads,
  listStoredTurnCompletedRowsByTurnIds,
  type CompletionGroup,
  type CompletionGroupMember,
  type DbConnection,
} from "@bb/db";
import type { ChildThreadOutcome, Thread } from "@bb/domain";
import { renderTemplate } from "@bb/templates";
import {
  buildChildThreadTurnStatusBatchInput,
  childThreadTurnStatusBatchTaxonomy,
  formatChildThreadCompletionOutputExcerpt,
  type ChildThreadTurnNotificationBatchItem,
} from "./child-thread-notifications.js";
import { isJoiningCompletionGroup } from "./completion-group-membership.js";
import {
  buildParentSystemInputFromTemplateSlot,
  buildParentSystemThreadMention,
  type ParentSystemInputSegment,
} from "./parent-system-messages.js";
import { getTurnFinalOutput, parseStoredEvent } from "./thread-data.js";

export function running(thread: Thread) {
  return thread.status !== "idle" && thread.status !== "error";
}

type Member =
  | { kind: "unavailable"; threadId: string }
  | {
      kind: "waiting" | "finished";
      thread: Thread;
      afterSequence: number;
      notifiedSequence: number | null;
    };

export function inspectCompletionGroup(
  db: DbConnection,
  group: CompletionGroup,
  watching: Set<string>,
): Member[] {
  const members = listCompletionGroupMembers(db, group.id);
  const workflows = new Set(
    listActiveBackgroundTaskCountsByThreadIds(db, {
      threadIds: members.map((m) => m.threadId),
    })
      .filter((row) => row.activeWorkflowCount > 0)
      .map((row) => row.threadId),
  );
  return members.map(
    ({
      threadId,
      afterSequence,
      notifiedSequence,
    }: CompletionGroupMember): Member => {
      watching.add(threadId);
      const thread = getThread(db, threadId);
      if (
        !thread ||
        thread.deletedAt !== null ||
        thread.parentThreadId !== group.parentThreadId ||
        thread.parentNotifications === "off"
      ) {
        return { kind: "unavailable", threadId };
      }
      const waiting =
        thread.archivedAt === null &&
        (running(thread) ||
          workflows.has(threadId) ||
          isJoiningCompletionGroup(db, threadId) ||
          hasThreadStartTurnRequest(db, threadId) ||
          hasTurnBoundActivePendingInteractionForThread(db, threadId) ||
          hasPendingQueuedWork(db, threadId) ||
          hasPendingCompletionGroup(db, threadId) ||
          listNonDeletedChildThreads(db, { parentThreadId: threadId }).some(
            (child) => {
              if (child.archivedAt !== null || !running(child)) return false;
              watching.add(child.id);
              return true;
            },
          ));
      return {
        kind: waiting ? "waiting" : "finished",
        thread,
        afterSequence,
        notifiedSequence,
      };
    },
  );
}

function result(
  db: DbConnection,
  member: Exclude<Member, { kind: "unavailable" }>,
) {
  const { thread } = member;
  const threadId = thread.id;
  const turn = findLastCompletedRootStoredTurn(db, { threadId });
  if (!turn || turn.completedSequence <= member.afterSequence) return null;
  const row = listStoredTurnCompletedRowsByTurnIds(db, {
    threadId,
    turnIds: [turn.turnId],
  }).at(-1);
  const event = row && parseStoredEvent(row);
  if (event?.type !== "turn/completed") return null;
  return {
    status: event.status,
    startedSequence: turn.startedSequence,
    sequence: turn.completedSequence,
    output: getTurnFinalOutput(db, { threadId, turnId: turn.turnId }),
  };
}

function reportMember(db: DbConnection, member: Member) {
  if (member.kind === "unavailable") return member;
  const last = result(db, member);
  if (
    member.kind === "finished" &&
    hasStoredManualStopInterruptionAfterSequence(db, {
      threadId: member.thread.id,
      afterSequence: Math.max(member.afterSequence, last?.startedSequence ?? 0),
    })
  )
    return null;
  const alreadyNotified =
    member.kind === "finished" &&
    member.notifiedSequence !== null &&
    (!last || last.sequence <= member.notifiedSequence);
  return { kind: member.kind, thread: member.thread, last, alreadyNotified };
}

export function completionGroupReport(db: DbConnection, group: Member[]) {
  const members = group
    .map((member) => reportMember(db, member))
    .filter((member) => member !== null);
  if (
    members.every(
      (member) => member.kind !== "unavailable" && member.alreadyNotified,
    )
  )
    return null;
  const outcomes: ChildThreadOutcome[] = [];
  const finished = members.filter((member) => member.kind !== "waiting").length;
  const summary =
    finished !== members.length
      ? `The wait limit was reached. ${finished} of ${members.length} finished. The others will report individually.`
      : members.some((member) => member.kind === "unavailable")
        ? "Child thread updates:"
        : `All ${finished} child threads have finished.`;
  const segments: ParentSystemInputSegment[] = [
    { kind: "text", text: summary },
  ];
  for (const member of members) {
    if (member.kind === "unavailable") {
      segments.push({
        kind: "text",
        text: `\n\n${member.threadId} is no longer available to this group.`,
      });
      continue;
    }
    const { thread, last } = member;
    const threadId = thread.id;
    segments.push(
      { kind: "text", text: "\n\n" },
      { kind: "mention", mention: buildParentSystemThreadMention({ thread }) },
    );
    const status =
      thread.status === "error" && last?.status !== "interrupted"
        ? "failed"
        : (last?.status ?? "interrupted");
    if (member.kind === "finished" && members.length === 1) {
      const items: ChildThreadTurnNotificationBatchItem[] = [
        {
          childThread: thread,
          turnStatus: status,
          terminalOutput: last?.output ?? null,
          activeWorkflowCount: 0,
        },
      ];
      return {
        input: buildChildThreadTurnStatusBatchInput({ items }),
        ...childThreadTurnStatusBatchTaxonomy(items),
      };
    }
    if (member.kind === "finished") outcomes.push({ threadId, status });
    const text =
      member.kind === "waiting"
        ? last?.output && !running(thread)
          ? ` is waiting. Latest reply, not final:\n${formatChildThreadCompletionOutputExcerpt({ threadId, output: last.output })}`
          : " is still working."
        : status === "completed"
          ? ` completed:\n${formatChildThreadCompletionOutputExcerpt({ threadId, output: last?.output ?? null })}`
          : ` ${status}.`;
    segments.push({ kind: "text", text });
  }
  const slot = "__BB_COMPLETION_GROUP__";
  return {
    input: buildParentSystemInputFromTemplateSlot({
      renderedText: renderTemplate("systemMessageChildThreadOutcomeBatch", {
        updates: slot,
      }),
      slot,
      segments,
    }),
    systemMessageKind: "child-outcome-batch" as const,
    systemMessageSubject: {
      kind: "thread-batch" as const,
      count: members.length,
      outcomes,
    },
  };
}

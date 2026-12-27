import {
  findLastCompletedRootStoredTurn,
  getLatestCompletedRootReplyRow,
  getThread,
  hasPendingCompletionGroup,
  hasPendingQueuedWork,
  hasStoredManualStopInterruptionAfterSequence,
  hasThreadStartTurnRequest,
  hasTurnBoundActivePendingInteractionForThread,
  isStoredTurnContextCompactionOnly,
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
import { parseStoredEvent } from "./thread-data.js";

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

function lastFinishedTurn(
  db: DbConnection,
  args: { threadId: string; afterSequence: number },
) {
  const { threadId, afterSequence } = args;
  const latest = findLastCompletedRootStoredTurn(db, { threadId });
  let turn = latest;
  while (turn && turn.completedSequence > afterSequence) {
    if (
      !isStoredTurnContextCompactionOnly(db, { threadId, turnId: turn.turnId })
    )
      return turn;
    turn = findLastCompletedRootStoredTurn(db, {
      threadId,
      beforeSequence: turn.startedSequence,
    });
  }
  return latest && latest.completedSequence > afterSequence ? latest : null;
}

function lastOutcome(
  db: DbConnection,
  member: Exclude<Member, { kind: "unavailable" }>,
) {
  const threadId = member.thread.id;
  const turn = lastFinishedTurn(db, {
    threadId,
    afterSequence: member.afterSequence,
  });
  if (!turn) return null;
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
    turnId: turn.turnId,
  };
}

function latestReply(
  db: DbConnection,
  args: { threadId: string; afterSequence: number },
) {
  const row = getLatestCompletedRootReplyRow(db, args);
  if (!row) return null;
  const event = parseStoredEvent(row);
  if (event.type !== "item/completed" || event.item.type !== "agentMessage")
    return null;
  return {
    output: event.item.text,
    messageSequence: row.sequence,
    turnId: row.turnId,
  };
}

function reportMember(db: DbConnection, member: Member) {
  if (member.kind === "unavailable") return member;
  const { thread, afterSequence, notifiedSequence } = member;
  const threadId = thread.id;
  const reply = latestReply(db, { threadId, afterSequence });
  if (member.kind === "waiting") return { kind: member.kind, thread, reply };

  const last = lastOutcome(db, member);
  const stopped = hasStoredManualStopInterruptionAfterSequence(db, {
    threadId,
    afterSequence: Math.max(afterSequence, last?.startedSequence ?? 0),
  });
  if (stopped && !reply) return null;
  const notified =
    notifiedSequence !== null && (!last || last.sequence <= notifiedSequence);
  const replyOnly = reply !== null && (stopped || notified);
  const status: ChildThreadOutcome["status"] = replyOnly
    ? "completed"
    : thread.status === "error" && last?.status !== "interrupted"
      ? "failed"
      : (last?.status ?? "interrupted");
  return {
    kind: member.kind,
    thread,
    reply,
    status,
    earlier:
      replyOnly ||
      (reply !== null &&
        (status !== "completed" || reply.turnId !== last?.turnId)),
    alreadyNotified: notified && !reply,
  };
}

function groupInput(segments: ParentSystemInputSegment[]) {
  const slot = "__BB_COMPLETION_GROUP__";
  return buildParentSystemInputFromTemplateSlot({
    renderedText: renderTemplate("systemMessageChildThreadOutcomeBatch", {
      updates: slot,
    }),
    slot,
    segments,
  });
}

export function completionGroupReport(db: DbConnection, group: Member[]) {
  const members = group
    .map((member) => reportMember(db, member))
    .filter((member) => member !== null);
  if (
    members.every(
      (member) => member.kind === "finished" && member.alreadyNotified,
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
    const { thread, reply } = member;
    const threadId = thread.id;
    const mention: ParentSystemInputSegment = {
      kind: "mention",
      mention: buildParentSystemThreadMention({ thread }),
    };
    const excerpt = formatChildThreadCompletionOutputExcerpt({
      threadId,
      output: reply?.output ?? null,
      messageSequence: reply?.messageSequence,
    });
    segments.push({ kind: "text", text: "\n\n" }, mention);
    if (member.kind === "waiting") {
      const text = reply
        ? ` is still working. Latest reply, not final:\n${excerpt}`
        : " is still working.";
      segments.push({ kind: "text", text });
      continue;
    }
    const { status, earlier } = member;
    const text =
      status === "completed"
        ? ` completed${earlier ? " this reply before the follow-up" : ""}:\n${excerpt}`
        : ` ${status}.${earlier ? ` Last reply before the follow-up:\n${excerpt}` : ""}`;
    if (members.length === 1) {
      const items: ChildThreadTurnNotificationBatchItem[] = [
        {
          childThread: thread,
          turnStatus: status,
          terminalOutput: reply?.output ?? null,
          activeWorkflowCount: 0,
        },
      ];
      return {
        input: earlier
          ? groupInput([mention, { kind: "text", text }])
          : buildChildThreadTurnStatusBatchInput({ items }),
        ...childThreadTurnStatusBatchTaxonomy(items),
      };
    }
    outcomes.push({ threadId, status });
    segments.push({ kind: "text", text });
  }
  return {
    input: groupInput(segments),
    systemMessageKind: "child-outcome-batch" as const,
    systemMessageSubject: {
      kind: "thread-batch" as const,
      count: members.length,
      outcomes,
    },
  };
}

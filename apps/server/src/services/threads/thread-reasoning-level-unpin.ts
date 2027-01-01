import {
  getLastStoredTurnRequestEvent,
  getThread,
  getThreadStartupContext,
  listLatestThreadStateEventRowsByKinds,
  noopNotifier,
  setThreadExecutionOverride,
  setThreadStartupContext,
  updateQueuedThreadMessage,
  type DbQueryConnection,
  type DbTransaction,
  type QueuedThreadMessageRow,
  type ThreadExecutionOverride,
} from "@bb/db";
import {
  pluginIdSchema,
  reasoningLevelSchema,
  threadScope,
  type Thread,
} from "@bb/domain";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { decodeStoredEventRowCached } from "./stored-event-decode-cache.js";
import { appendThreadEvent } from "./thread-events.js";

const UNPIN_KIND = "bb/unpin-reasoning-level";
const choiceSchema = z.object({
  pluginId: pluginIdSchema,
  reasoningLevel: reasoningLevelSchema,
});
type Choice = z.infer<typeof choiceSchema>;

const startupChoiceSchema = z.looseObject({
  kind: z.enum(["pending", "server-placed"]),
  chosenReasoningLevel: choiceSchema.optional(),
});

export function readStartupChoiceContext(
  db: DbQueryConnection,
  threadId: string,
) {
  const stored = getThreadStartupContext(db, threadId);
  return startupChoiceSchema.safeParse(
    stored === null ? { kind: "server-placed" } : JSON.parse(stored),
  ).data;
}

export function readUnpinnedReasoningLevel(
  deps: Pick<AppDeps, "db">,
  threadId: string,
  afterSequence: number,
): Choice | null {
  const [row] = listLatestThreadStateEventRowsByKinds(deps.db, {
    threadId,
    kinds: [UNPIN_KIND],
  });
  if (!row || row.sequence <= afterSequence) return null;
  const event = decodeStoredEventRowCached(deps.db, row);
  return event.type === "thread/extensionState/updated" &&
    event.kind === UNPIN_KIND
    ? (choiceSchema.safeParse(event.payload).data ?? null)
    : null;
}

function changed(): never {
  throw new ApiError(
    409,
    "invalid_request",
    "The thread changed while the chooser was deciding. Try unpinning again.",
  );
}

export function saveUnpinnedReasoningLevel(
  deps: Pick<AppDeps, "db" | "hub">,
  args: {
    thread: Thread & ThreadExecutionOverride;
    lastRequestSequence: number;
    queuedStart: QueuedThreadMessageRow | null;
    choice: Choice;
  },
): void {
  const { thread, queuedStart, choice } = args;
  const threadId = thread.id;
  const clearPin = (tx: DbTransaction) => {
    const current = getThread(tx, threadId);
    if (
      !current ||
      current.deletedAt !== null ||
      current.modelOverride !== thread.modelOverride ||
      current.reasoningLevelOverride !== thread.reasoningLevelOverride ||
      (getLastStoredTurnRequestEvent(tx, threadId)?.sequence ?? 0) !==
        args.lastRequestSequence
    ) {
      changed();
    }
    setThreadExecutionOverride(tx, { threadId, reasoningLevelOverride: null });
  };

  if (thread.status !== "pending") {
    appendThreadEvent(
      deps,
      {
        threadId,
        environmentId: thread.environmentId,
        type: "thread/extensionState/updated",
        scope: threadScope(),
        data: { providerThreadId: "", kind: UNPIN_KIND, payload: choice },
      },
      ({ tx }) => clearPin(tx),
    );
    return;
  }

  if (queuedStart === null) changed();
  deps.db.transaction(
    (tx) => {
      const context = readStartupChoiceContext(tx, threadId);
      if (context === undefined) changed();
      clearPin(tx);
      const result = updateQueuedThreadMessage(deps.db, noopNotifier, {
        id: queuedStart.id,
        threadId,
        expectedUpdatedAt: queuedStart.updatedAt,
        content: null,
        reschedule: null,
        execution: {
          model: queuedStart.model,
          permissionMode: queuedStart.permissionMode,
          serviceTier: queuedStart.serviceTier,
          reasoningLevel: choice.reasoningLevel,
          executionInputSources: {
            ...queuedStart.executionInputSources,
            reasoningLevel: "client-preference",
          },
        },
      });
      if (result.kind !== "updated") changed();
      setThreadStartupContext(tx, {
        threadId,
        startupContext: JSON.stringify({
          ...context,
          chosenReasoningLevel: choice,
        }),
      });
    },
    { behavior: "immediate" },
  );
  deps.hub.notifyThread(threadId, ["queue-changed"]);
}

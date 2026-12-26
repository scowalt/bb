import {
  addCompletionGroupMember,
  getCompletionGroup,
  getCompletionGroupMembership,
  getLatestThreadSequence,
  removeCompletionGroupMember,
  type DbConnection,
} from "@bb/db";
import type { Thread } from "@bb/domain";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import type { RequestSource } from "../../request-context.js";

export function requireCompletionGroupCaller(
  source: RequestSource,
  parentThreadId: string | null | undefined,
) {
  if (source.kind === "agent" && source.threadId !== parentThreadId) {
    throw new ApiError(
      403,
      "forbidden",
      "An agent can only group results for its own children",
    );
  }
}

interface GroupTarget {
  parentThreadId?: string | null;
  senderThreadId?: string;
  parentNotifications: Thread["parentNotifications"];
}

export function requireOpenCompletionGroup(
  db: DbConnection,
  id: string,
  target: GroupTarget,
) {
  const group = getCompletionGroup(db, id);
  if (
    !group ||
    group.parentThreadId !== target.parentThreadId ||
    (target.senderThreadId !== undefined &&
      target.senderThreadId !== group.parentThreadId)
  ) {
    throw new ApiError(
      404,
      "invalid_request",
      "No such completion group for this parent",
    );
  }
  if (group.sealedAt !== null) {
    throw new ApiError(
      409,
      "invalid_request",
      "The completion group is already sealed",
    );
  }
  if (target.parentNotifications !== "auto") {
    throw new ApiError(
      400,
      "invalid_request",
      "Completion groups require automatic parent notifications",
    );
  }
}

const joining = new WeakMap<DbConnection, Set<string>>();

export function isJoiningCompletionGroup(db: DbConnection, threadId: string) {
  return joining.get(db)?.has(threadId) ?? false;
}

export async function dispatchGroupMember<T>(
  deps: Pick<AppDeps, "db" | "hub">,
  args: { groupId: string; thread: Thread; senderThreadId?: string },
  dispatch: () => Promise<T>,
): Promise<T> {
  const { db } = deps;
  const { thread, groupId, senderThreadId } = args;
  requireOpenCompletionGroup(db, groupId, { ...thread, senderThreadId });
  const existing = getCompletionGroupMembership(db, thread.id);
  const inFlight = joining.get(db) ?? new Set<string>();
  if (
    inFlight.has(thread.id) ||
    (existing && existing.parentThreadId !== thread.parentThreadId)
  ) {
    throw new ApiError(
      409,
      "invalid_request",
      "Another completion group request is in progress for this child",
    );
  }
  if (!existing) {
    addCompletionGroupMember(db, {
      threadId: thread.id,
      groupId,
      afterSequence: getLatestThreadSequence(db, { threadId: thread.id }),
    });
  }
  joining.set(db, inFlight);
  inFlight.add(thread.id);
  try {
    if (existing) deps.hub.notifyThread(thread.id, ["queue-changed"]);
    return await dispatch();
  } catch (error) {
    if (!existing) removeCompletionGroupMember(db, groupId, thread.id);
    throw error;
  } finally {
    inFlight.delete(thread.id);
    deps.hub.notifyThread(thread.id, ["queue-changed"]);
  }
}

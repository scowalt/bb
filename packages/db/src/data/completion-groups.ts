import { and, eq, isNull } from "drizzle-orm";
import type { DbQueryConnection } from "../connection.js";
import { createCompletionGroupId } from "../ids.js";
import { completionGroupMembers, completionGroups } from "../schema.js";

export type CompletionGroup = typeof completionGroups.$inferSelect;
export type CompletionGroupMember = typeof completionGroupMembers.$inferSelect;

export function createCompletionGroup(
  db: DbQueryConnection,
  args: Pick<CompletionGroup, "parentThreadId" | "parentTurnId">,
): CompletionGroup {
  return db
    .insert(completionGroups)
    .values({
      ...args,
      id: createCompletionGroupId(),
      openedAt: Date.now(),
    })
    .returning()
    .get();
}

export function getCompletionGroup(db: DbQueryConnection, id: string) {
  return db
    .select()
    .from(completionGroups)
    .where(eq(completionGroups.id, id))
    .get();
}

export function listPendingCompletionGroups(db: DbQueryConnection) {
  return db.select().from(completionGroups).all();
}

export function hasPendingCompletionGroup(
  db: DbQueryConnection,
  parentThreadId: string,
) {
  return (
    db
      .select({ id: completionGroups.id })
      .from(completionGroups)
      .where(eq(completionGroups.parentThreadId, parentThreadId))
      .limit(1)
      .get() !== undefined
  );
}

export function sealOpenCompletionGroup(db: DbQueryConnection, id: string) {
  db.update(completionGroups)
    .set({ sealedAt: Date.now() })
    .where(and(eq(completionGroups.id, id), isNull(completionGroups.sealedAt)))
    .run();
}

export function recordFirstGroupCompletion(
  db: DbQueryConnection,
  id: string,
  now: number,
) {
  db.update(completionGroups)
    .set({ firstFinishedAt: now })
    .where(
      and(
        eq(completionGroups.id, id),
        isNull(completionGroups.firstFinishedAt),
      ),
    )
    .run();
}

export function deleteCompletionGroup(db: DbQueryConnection, id: string) {
  return (
    db.delete(completionGroups).where(eq(completionGroups.id, id)).run()
      .changes === 1
  );
}

export function addCompletionGroupMember(
  db: DbQueryConnection,
  member: typeof completionGroupMembers.$inferInsert,
) {
  db.insert(completionGroupMembers).values(member).run();
}

export function recordCompletionGroupNotice(
  db: DbQueryConnection,
  args: { groupId: string; threadId: string; sequence: number },
) {
  db.update(completionGroupMembers)
    .set({ notifiedSequence: args.sequence })
    .where(
      and(
        eq(completionGroupMembers.groupId, args.groupId),
        eq(completionGroupMembers.threadId, args.threadId),
      ),
    )
    .run();
}

export function getCompletionGroupMembership(
  db: DbQueryConnection,
  threadId: string,
) {
  return db
    .select({
      groupId: completionGroupMembers.groupId,
      parentThreadId: completionGroups.parentThreadId,
    })
    .from(completionGroupMembers)
    .innerJoin(
      completionGroups,
      eq(completionGroups.id, completionGroupMembers.groupId),
    )
    .where(eq(completionGroupMembers.threadId, threadId))
    .get();
}

export function removeCompletionGroupMember(
  db: DbQueryConnection,
  groupId: string,
  threadId: string,
) {
  db.delete(completionGroupMembers)
    .where(
      and(
        eq(completionGroupMembers.groupId, groupId),
        eq(completionGroupMembers.threadId, threadId),
      ),
    )
    .run();
}

export function listCompletionGroupMembers(
  db: DbQueryConnection,
  groupId: string,
) {
  return db
    .select()
    .from(completionGroupMembers)
    .where(eq(completionGroupMembers.groupId, groupId))
    .all();
}

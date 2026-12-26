import type { DbConnection } from "../../src/connection.js";
import {
  addCompletionGroupMember,
  createCompletionGroup,
  deleteCompletionGroup,
  getCompletionGroup,
  getCompletionGroupMembership,
  hasPendingCompletionGroup,
  listCompletionGroupMembers,
  listPendingCompletionGroups,
  recordCompletionGroupNotice,
  recordFirstGroupCompletion,
  removeCompletionGroupMember,
  sealOpenCompletionGroup,
} from "../../src/data/completion-groups.js";
import type { HistoryFixture } from "../../src/history-fixture.js";
import { registerCostGroup, scaled, type QueryCostCase } from "./case.js";

const COMPLETION_GROUPS = "packages/db/src/data/completion-groups.ts";
const PENDING_GROUPS_AT_FULL_SCALE = 200;
const MEMBERS_PER_GROUP = 5;
const NOW = 1_795_000_000_000;

interface CompletionGroupsSeed {
  groupId: string;
  memberThreadId: string;
}

function seedGroup(
  db: DbConnection,
  parentThreadId: string,
  index: number,
): CompletionGroupsSeed {
  const { id: groupId } = createCompletionGroup(db, {
    parentThreadId,
    parentTurnId: `query-cost-group-turn-${index}`,
  });
  const memberThreadId = `query-cost-group-${index}-member-0`;
  for (let member = 0; member < MEMBERS_PER_GROUP; member += 1) {
    addCompletionGroupMember(db, {
      threadId: `query-cost-group-${index}-member-${member}`,
      groupId,
      afterSequence: 0,
    });
  }
  return { groupId, memberThreadId };
}

function seedCompletionGroups(
  db: DbConnection,
  fixture: HistoryFixture,
  scale: number,
): CompletionGroupsSeed {
  const groups = scaled(PENDING_GROUPS_AT_FULL_SCALE, scale);
  for (let index = 1; index < groups; index += 1) {
    const parentThreadId =
      fixture.neighborThreadIds[index % fixture.neighborThreadIds.length];
    if (parentThreadId === undefined) {
      throw new Error("Expected a neighbor thread");
    }
    seedGroup(db, parentThreadId, index);
  }
  return seedGroup(db, fixture.threadId, 0);
}

const CASES: readonly QueryCostCase<CompletionGroupsSeed>[] = [
  {
    name: `${COMPLETION_GROUPS}#createCompletionGroup`,
    run: (db, fixture) =>
      createCompletionGroup(db, {
        parentThreadId: fixture.threadId,
        parentTurnId: null,
      }),
  },
  {
    name: `${COMPLETION_GROUPS}#getCompletionGroup`,
    run: (db, _fixture, seed) => getCompletionGroup(db, seed.groupId),
  },
  {
    name: `${COMPLETION_GROUPS}#listPendingCompletionGroups`,
    run: (db) => listPendingCompletionGroups(db),
  },
  {
    name: `${COMPLETION_GROUPS}#hasPendingCompletionGroup`,
    run: (db, fixture) => hasPendingCompletionGroup(db, fixture.threadId),
  },
  {
    name: `${COMPLETION_GROUPS}#sealOpenCompletionGroup`,
    run: (db, _fixture, seed) => sealOpenCompletionGroup(db, seed.groupId),
  },
  {
    name: `${COMPLETION_GROUPS}#recordFirstGroupCompletion`,
    run: (db, _fixture, seed) =>
      recordFirstGroupCompletion(db, seed.groupId, NOW),
  },
  {
    name: `${COMPLETION_GROUPS}#deleteCompletionGroup`,
    run: (db, _fixture, seed) => deleteCompletionGroup(db, seed.groupId),
  },
  {
    name: `${COMPLETION_GROUPS}#addCompletionGroupMember`,
    run: (db, fixture, seed) =>
      addCompletionGroupMember(db, {
        threadId: fixture.liveTurn.threadId,
        groupId: seed.groupId,
        afterSequence: fixture.liveTurn.latestSequence,
      }),
  },
  {
    name: `${COMPLETION_GROUPS}#recordCompletionGroupNotice`,
    run: (db, fixture, seed) =>
      recordCompletionGroupNotice(db, {
        groupId: seed.groupId,
        threadId: seed.memberThreadId,
        sequence: fixture.latestSequence,
      }),
  },
  {
    name: `${COMPLETION_GROUPS}#getCompletionGroupMembership`,
    run: (db, _fixture, seed) =>
      getCompletionGroupMembership(db, seed.memberThreadId),
  },
  {
    name: `${COMPLETION_GROUPS}#removeCompletionGroupMember`,
    run: (db, _fixture, seed) =>
      removeCompletionGroupMember(db, seed.groupId, seed.memberThreadId),
  },
  {
    name: `${COMPLETION_GROUPS}#listCompletionGroupMembers`,
    run: (db, _fixture, seed) => listCompletionGroupMembers(db, seed.groupId),
  },
];

export const COMPLETION_GROUPS_COST_GROUP = registerCostGroup({
  name: "completion-groups",
  seed: seedCompletionGroups,
  cases: CASES,
});

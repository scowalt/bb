import {
  createCompletionGroup,
  deleteCompletionGroup,
  getActiveStoredTurnId,
  getCompletionGroup,
  getCompletionGroupMembership,
  getThread,
  listPendingCompletionGroups,
  recordFirstGroupCompletion,
  sealOpenCompletionGroup,
  type CompletionGroup,
} from "@bb/db";
import { ApiError } from "../../errors.js";
import type { LoggedPendingInteractionWorkSessionDeps as Deps } from "../../types.js";
import {
  completionGroupReport,
  inspectCompletionGroup,
  running,
} from "./completion-group-report.js";
import { queueParentSystemMessage } from "./parent-system-messages.js";
import { isLiveParentThread } from "./thread-parent.js";

const MAX_WAIT = 2 * 60 * 60_000;
const AFTER_FIRST_FINISH = 30 * 60_000;
const SETTLE_MS = 3_000;
const RETRY_MS = 10_000;

function limit(group: CompletionGroup) {
  return Math.min(
    group.openedAt + MAX_WAIT,
    (group.firstFinishedAt ?? Infinity) + AFTER_FIRST_FINISH,
  );
}

interface Watch {
  threads: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  deadline: number;
}

const monitors = new WeakMap<Deps["hub"], CompletionGroups>();

class CompletionGroups {
  readonly watches = new Map<string, Watch>();
  readonly unsubscribe: () => void;
  readonly deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
    this.unsubscribe = deps.hub.onChangedMessage((message) => {
      if (!this.watches.size || message.entity !== "thread" || !message.id)
        return;
      const mayHaveJoined =
        message.changes.includes("thread-created") ||
        message.changes.includes("queue-changed");
      if (
        !mayHaveJoined &&
        !message.changes.some(
          (kind) =>
            kind === "status-changed" ||
            kind === "title-changed" ||
            kind === "parent-changed" ||
            kind === "interactions-changed" ||
            kind === "thread-deleted" ||
            kind === "archived-changed",
        ) &&
        !message.metadata?.eventTypes?.some(
          (type) =>
            type === "item/backgroundTask/completed" ||
            type === "turn/completed",
        )
      )
        return;
      const joined = mayHaveJoined
        ? getCompletionGroupMembership(deps.db, message.id)
        : undefined;
      for (const [id, watch] of this.watches) {
        if (id === joined?.groupId || watch.threads.has(message.id))
          this.schedule(id, watch, SETTLE_MS);
      }
    });
    for (const group of listPendingCompletionGroups(deps.db)) this.watch(group);
  }

  stop() {
    this.unsubscribe();
    for (const watch of this.watches.values()) clearTimeout(watch.timer);
    this.watches.clear();
  }

  watch(group: CompletionGroup) {
    const state = this.watches.get(group.id) ?? {
      threads: new Set([group.parentThreadId]),
      deadline: limit(group),
    };
    this.schedule(group.id, state, SETTLE_MS);
  }

  private schedule(id: string, state: Watch, delay: number) {
    clearTimeout(state.timer);
    const next: Watch = { threads: state.threads, deadline: state.deadline };
    this.watches.set(id, next);
    const wait = Math.max(0, Math.min(delay, state.deadline - Date.now()));
    next.timer = setTimeout(() => {
      void this.evaluate(id, next).catch((error: unknown) => {
        this.deps.logger.error(
          { err: error, groupId: id },
          "Could not report child completion group",
        );
        if (this.watches.get(id) === next)
          this.schedule(id, { ...next, deadline: Infinity }, RETRY_MS);
      });
    }, wait);
    next.timer.unref();
  }

  private async evaluate(id: string, watch: Watch) {
    const { db } = this.deps;
    const group = getCompletionGroup(db, id);
    if (!group) {
      this.watches.delete(id);
      return;
    }
    const { parentThreadId } = group;
    const parent = getThread(db, parentThreadId);
    if (!parent || !isLiveParentThread({ parentThread: parent })) {
      deleteCompletionGroup(db, id);
      this.watches.delete(id);
      return;
    }
    const now = Date.now();
    watch.deadline = limit(group);
    watch.threads = new Set([parentThreadId]);
    const members = inspectCompletionGroup(db, group, watch.threads);
    const waiting = members.some((member) => member.kind === "waiting");
    if (
      group.firstFinishedAt === null &&
      (waiting || group.sealedAt === null) &&
      members.some((member) => member.kind !== "waiting")
    ) {
      recordFirstGroupCompletion(db, id, now);
      watch.deadline = Math.min(watch.deadline, now + AFTER_FIRST_FINISH);
    }
    if (group.sealedAt === null) {
      const abandoned =
        group.parentTurnId !== null
          ? getActiveStoredTurnId(db, parentThreadId) !== group.parentTurnId
          : !running(parent) && parent.statusChangedAt > group.openedAt;
      if (!abandoned && now < watch.deadline) {
        this.schedule(id, watch, Infinity);
        return;
      }
      sealOpenCompletionGroup(db, id);
    }
    if (waiting && now < watch.deadline) {
      this.schedule(id, watch, Infinity);
      return;
    }
    const report = members.length ? completionGroupReport(db, members) : null;
    if (!report) {
      this.watches.delete(id);
      deleteCompletionGroup(db, id);
      this.deps.hub.notifyThread(parentThreadId, ["queue-changed"]);
      return;
    }
    await queueParentSystemMessage(this.deps, {
      ...report,
      parentThreadId,
      claim: (tx) =>
        this.watches.get(id) === watch && deleteCompletionGroup(tx, id),
    });
    if (this.watches.get(id) === watch) this.watches.delete(id);
  }
}

export function startCompletionGroups(deps: Deps) {
  monitors.get(deps.hub)?.stop();
  const monitor = new CompletionGroups(deps);
  monitors.set(deps.hub, monitor);
  return () => {
    monitor.stop();
    if (monitors.get(deps.hub) === monitor) monitors.delete(deps.hub);
  };
}

export function openCompletionGroup(deps: Deps, parentThreadId: string) {
  if (
    !isLiveParentThread({ parentThread: getThread(deps.db, parentThreadId) })
  ) {
    throw new ApiError(404, "thread_not_found", "No live parent thread");
  }
  const group = createCompletionGroup(deps.db, {
    parentThreadId,
    parentTurnId: getActiveStoredTurnId(deps.db, parentThreadId),
  });
  monitors.get(deps.hub)?.watch(group);
  return { id: group.id };
}

export function sealCompletionGroup(
  deps: Deps,
  parentThreadId: string,
  id: string,
) {
  const group = getCompletionGroup(deps.db, id);
  if (group && group.parentThreadId !== parentThreadId)
    throw new ApiError(
      404,
      "invalid_request",
      "No such completion group for this parent",
    );
  if (group) {
    sealOpenCompletionGroup(deps.db, group.id);
    monitors.get(deps.hub)?.watch(group);
  }
}

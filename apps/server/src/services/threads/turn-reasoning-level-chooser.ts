import {
  getLastStoredTurnRequestEvent,
  getQueuedThreadStartMessage,
  getStoredTurnStartedSequence,
  getThread,
  listRunningThreads,
  setThreadExecutionOverride,
  setThreadStartupContext,
  type QueuedThreadMessageExecution,
  type QueuedThreadMessageRow,
  type ThreadExecutionOverride,
} from "@bb/db";
import {
  isStandaloneBuiltinClearCommand,
  isStandaloneBuiltinCompactCommand,
  type PromptInput,
  type ReasoningLevel,
  type ResolvedThreadExecutionOptions,
  type Thread,
} from "@bb/domain";
import type { SendMessageRequest } from "@bb/server-contract";
import type {
  TurnReasoningLevelChoice,
  TurnReasoningLevelRequest,
} from "@get-bb/plugin-sdk";
import { validateTurnReasoningLevelChoice } from "@get-bb/plugin-sdk/internal/host-policy";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import {
  askExecutionChooser,
  pluginExecutionChooserBridge,
} from "../plugins/plugin-execution-chooser.js";
import {
  readPendingThreadStartContext,
  threadTargetHostId,
} from "./dispatch-attempt.js";
import { buildExecutionOptions } from "./thread-commands.js";
import { parseStoredTurnRequestEvent } from "./thread-events.js";
import { getSupportedReasoningLevelsForProvider } from "./thread-reasoning-policy.js";
import {
  readUnpinnedReasoningLevel,
  saveUnpinnedReasoningLevel,
} from "./thread-reasoning-level-unpin.js";
import {
  buildExistingThreadExecutionInput,
  providerSupportsReasoningLevel,
  type ExistingThreadExecutionInputRequest,
} from "./thread-execution-plan.js";

const RUNNING_TURN_ANSWER_MAX_AGE_MS = 3 * 60_000;

interface RunningTurnAnswer {
  answeredAt: number;
  askedAbout: { model: string; requestSequence: number };
  level: TurnReasoningLevel;
}

const runningTurnAnswers = new Map<string, RunningTurnAnswer>();

type TurnChooserDeps = Pick<AppDeps, "db" | "logger" | "providerRegistry">;

interface TurnReasoningLevelChange {
  model: string;
  from: ReasoningLevel;
  reason: string;
}

export interface TurnReasoningLevel {
  reasoningLevel: ReasoningLevel;
  chosenBy: string | null;
  change: TurnReasoningLevelChange | null;
}

interface TurnLevelArgs {
  thread: Thread;
  execution: Pick<ResolvedThreadExecutionOptions, "model" | "reasoningLevel">;
  named: boolean;
}

function hasReasoningLevelOverride(
  deps: Pick<AppDeps, "db">,
  threadId: string,
): boolean {
  return (
    (getThread(deps.db, threadId)?.reasoningLevelOverride ?? null) !== null
  );
}

export function carriedReasoningLevel(
  deps: Pick<AppDeps, "db">,
  thread: Pick<Thread, "id" | "status">,
  reasoningLevel: ReasoningLevel,
  joinsRunningTurn = false,
): Pick<TurnReasoningLevel, "reasoningLevel" | "chosenBy"> {
  if (hasReasoningLevelOverride(deps, thread.id)) {
    return { reasoningLevel, chosenBy: null };
  }
  if (thread.status === "pending") {
    const chosen = readPendingThreadStartContext(
      deps,
      thread.id,
    )?.chosenReasoningLevel;
    return {
      reasoningLevel,
      chosenBy:
        chosen?.reasoningLevel === reasoningLevel ? chosen.pluginId : null,
    };
  }
  const last = getLastStoredTurnRequestEvent(deps.db, thread.id);
  const unpinned = readUnpinnedReasoningLevel(
    deps,
    thread.id,
    last?.sequence ?? 0,
  );
  const previous =
    last === null ? null : parseStoredTurnRequestEvent(last).execution;
  if (unpinned === null) {
    return {
      reasoningLevel,
      chosenBy: previous?.reasoningLevelChosenBy ?? null,
    };
  }
  return {
    reasoningLevel:
      joinsRunningTurn && previous !== null
        ? previous.reasoningLevel
        : unpinned.reasoningLevel,
    chosenBy: unpinned.pluginId,
  };
}

function levelWithoutAsking(
  deps: TurnChooserDeps,
  { execution, named, thread }: TurnLevelArgs,
  joinsRunningTurn = false,
): TurnReasoningLevel {
  const { reasoningLevel } = execution;
  const level = named
    ? { reasoningLevel, chosenBy: null }
    : carriedReasoningLevel(deps, thread, reasoningLevel, joinsRunningTurn);
  return { ...level, change: null };
}

function turnChooser(deps: TurnChooserDeps, thread: Thread, model: string) {
  const bridge = pluginExecutionChooserBridge();
  const registration = bridge?.getTurnReasoningLevelChooser();
  if (bridge === undefined || registration === undefined) return null;
  const ask = (
    reasoningLevel: ReasoningLevel,
    source: TurnReasoningLevelRequest["source"],
    onDecline?: () => Promise<TurnReasoningLevelChoice | null>,
  ) =>
    askExecutionChooser(
      {
        bridge,
        logger: deps.logger,
        registration,
        request: {
          threadId: thread.id,
          projectId: thread.projectId,
          hostId: threadTargetHostId(deps, thread),
          providerId: thread.providerId,
          model,
          reasoningLevel,
          source,
        },
        validate: validateTurnReasoningLevelChoice,
        refusalReason: (proposed) =>
          providerSupportsReasoningLevel(
            deps.providerRegistry,
            thread.providerId,
            proposed.reasoningLevel,
          )
            ? null
            : `provider "${thread.providerId}" does not support the ${proposed.reasoningLevel} reasoning level`,
        label: "turn reasoning level chooser",
        fallback: "keeping the turn's reasoning level",
      },
      onDecline,
    );
  return { pluginId: registration.pluginId, ask };
}

export async function unpinThreadReasoningLevel(
  deps: TurnChooserDeps & Pick<AppDeps, "hub">,
  thread: Thread & ThreadExecutionOverride,
): Promise<void> {
  const lastRequestSequence =
    getLastStoredTurnRequestEvent(deps.db, thread.id)?.sequence ?? 0;
  const queuedStart =
    thread.status === "pending"
      ? getQueuedThreadStartMessage(deps.db, thread.id)
      : null;
  const { model, reasoningLevel } = await buildExecutionOptions(
    deps,
    {},
    { threadId: thread.id },
  );
  const chooser = turnChooser(deps, thread, model);
  if (chooser === null) {
    throw new ApiError(
      409,
      "invalid_request",
      "No turn reasoning level chooser is registered.",
    );
  }
  const choice = await chooser.ask(reasoningLevel, "chooser", async () => {
    const alternate = getSupportedReasoningLevelsForProvider(
      deps.providerRegistry,
      thread.providerId,
    ).find((level) => level !== reasoningLevel);
    if (alternate === undefined) return null;
    const preview = await chooser.ask(alternate, "chooser");
    return preview?.reasoningLevel === reasoningLevel ? preview : null;
  });
  if (choice === null) {
    throw new ApiError(
      409,
      "invalid_request",
      `${chooser.pluginId} did not choose a reasoning level for ${model}. The thread's level is unchanged.`,
    );
  }
  saveUnpinnedReasoningLevel(deps, {
    thread,
    lastRequestSequence,
    queuedStart,
    choice: {
      pluginId: chooser.pluginId,
      reasoningLevel: choice.reasoningLevel,
    },
  });
}

async function chooseTurnLevel(
  deps: TurnChooserDeps,
  args: TurnLevelArgs,
): Promise<TurnReasoningLevel> {
  const { execution, named, thread } = args;
  const unasked = levelWithoutAsking(deps, args);
  const chooser = turnChooser(deps, thread, execution.model);
  if (chooser === null) return unasked;
  const { pluginId } = chooser;
  const source =
    named || hasReasoningLevelOverride(deps, thread.id)
      ? "explicit"
      : unasked.chosenBy === pluginId
        ? "chooser"
        : null;
  const choice = await chooser.ask(unasked.reasoningLevel, source);
  if (choice === null) return unasked;
  return {
    reasoningLevel: choice.reasoningLevel,
    chosenBy: pluginId,
    change:
      choice.reasoningLevel === execution.reasoningLevel
        ? null
        : {
            model: execution.model,
            from: execution.reasoningLevel,
            reason: choice.reason,
          },
  };
}

function isContextCommand(input: PromptInput[]): boolean {
  return (
    isStandaloneBuiltinCompactCommand(input) ||
    isStandaloneBuiltinClearCommand(input)
  );
}

export function reasoningLevelNamedBy(
  request: ExistingThreadExecutionInputRequest,
): ReasoningLevel | null {
  const level = buildExistingThreadExecutionInput(request).reasoningLevel;
  return level?.source === "explicit" ? level.value : null;
}

export function queuedExecutionInputSources(
  deps: Pick<AppDeps, "db">,
  threadId: string,
  request: ExistingThreadExecutionInputRequest,
): QueuedThreadMessageRow["executionInputSources"] {
  const sources =
    request.executionInputSources ??
    (request.reasoningLevel === undefined
      ? {}
      : { reasoningLevel: "explicit" as const });
  return sources.reasoningLevel === undefined &&
    hasReasoningLevelOverride(deps, threadId)
    ? { ...sources, reasoningLevel: "explicit" }
    : sources;
}

export function editedExecutionInputSources(
  row: Pick<QueuedThreadMessageRow, "executionInputSources">,
  requestedLevel: ReasoningLevel | undefined,
): Pick<QueuedThreadMessageExecution, "executionInputSources"> {
  if (requestedLevel === undefined) {
    return {};
  }
  return {
    executionInputSources: {
      ...row.executionInputSources,
      reasoningLevel: "explicit",
    },
  };
}

export function forgetChosenReasoningLevel(
  deps: Pick<AppDeps, "db">,
  threadId: string,
): void {
  const startContext = readPendingThreadStartContext(deps, threadId);
  if (startContext?.chosenReasoningLevel === undefined) {
    return;
  }
  const { chosenReasoningLevel: _forgotten, ...context } = startContext;
  setThreadStartupContext(deps.db, {
    threadId,
    startupContext: JSON.stringify({ kind: "pending", ...context }),
  });
}

export function keepReasoningLevelNamedOnClear(
  deps: Pick<AppDeps, "db" | "providerRegistry">,
  thread: Pick<Thread, "id" | "providerId" | "status">,
  named: ReasoningLevel | null,
): void {
  if (
    named === null ||
    carriedReasoningLevel(deps, thread, named).chosenBy === null ||
    !providerSupportsReasoningLevel(
      deps.providerRegistry,
      thread.providerId,
      named,
    )
  ) {
    return;
  }
  setThreadExecutionOverride(deps.db, {
    threadId: thread.id,
    reasoningLevelOverride: named,
  });
}

function lastRequestTheChooserPicked(
  deps: Pick<AppDeps, "db">,
  threadId: string,
): number | null {
  const pluginId =
    pluginExecutionChooserBridge()?.getTurnReasoningLevelChooser()?.pluginId;
  const last = getLastStoredTurnRequestEvent(deps.db, threadId);
  if (
    pluginId === undefined ||
    last === null ||
    hasReasoningLevelOverride(deps, threadId)
  ) {
    return null;
  }
  const { execution, target } = parseStoredTurnRequestEvent(last);
  if (execution.reasoningLevelChosenBy !== pluginId) return null;
  const joinedAt =
    "expectedTurnId" in target && target.expectedTurnId !== null
      ? getStoredTurnStartedSequence(deps.db, {
          threadId,
          turnId: target.expectedTurnId,
        })
      : null;
  return readUnpinnedReasoningLevel(
    deps,
    threadId,
    joinedAt ?? last.sequence,
  ) === null
    ? last.sequence
    : null;
}

export function listTurnsTheChooserMayChange(deps: TurnChooserDeps): Thread[] {
  const threads = listRunningThreads(deps.db).flatMap(({ id }) => {
    const thread = getThread(deps.db, id);
    return thread?.status === "active" &&
      deps.providerRegistry.appliesReasoningLevelMidTurn(thread.providerId) &&
      lastRequestTheChooserPicked(deps, id) !== null
      ? [thread]
      : [];
  });
  const listed = new Set(threads.map(({ id }) => id));
  for (const threadId of runningTurnAnswers.keys()) {
    if (!listed.has(threadId)) runningTurnAnswers.delete(threadId);
  }
  return threads;
}

export async function askAboutRunningTurn(
  deps: TurnChooserDeps & Pick<AppDeps, "hub">,
  thread: Thread,
): Promise<void> {
  const requestSequence = lastRequestTheChooserPicked(deps, thread.id);
  if (requestSequence === null) return;
  const execution = await buildExecutionOptions(
    deps,
    {},
    { threadId: thread.id },
  );
  const level = await chooseTurnLevel(deps, {
    thread,
    execution,
    named: false,
  });
  runningTurnAnswers.set(thread.id, {
    answeredAt: Date.now(),
    askedAbout: {
      model: execution.model,
      requestSequence,
    },
    level,
  });
}

function answerForRunningTurn(
  deps: Pick<AppDeps, "db">,
  threadId: string,
  model: string,
): TurnReasoningLevel | null {
  const answer = runningTurnAnswers.get(threadId);
  return answer !== undefined &&
    Date.now() - answer.answeredAt <= RUNNING_TURN_ANSWER_MAX_AGE_MS &&
    answer.askedAbout.model === model &&
    answer.askedAbout.requestSequence ===
      lastRequestTheChooserPicked(deps, threadId)
    ? answer.level
    : null;
}

interface AttemptLevelArgs {
  thread: Thread;
  payload: SendMessageRequest;
  execution: ResolvedThreadExecutionOptions;
  queuedRows: readonly QueuedThreadMessageRow[] | null;
  firstDispatch: boolean;
  joinsRunningTurn: boolean;
  retrying: boolean;
  sendNow: boolean;
}

function attemptNamesLevel(args: AttemptLevelArgs): boolean {
  const { payload, queuedRows, retrying } = args;
  return queuedRows === null
    ? !retrying && reasoningLevelNamedBy(payload) !== null
    : queuedRows.some(
        (row) => row.executionInputSources.reasoningLevel === "explicit",
      );
}

export async function reasoningLevelForAttempt(
  deps: TurnChooserDeps,
  args: AttemptLevelArgs,
): Promise<TurnReasoningLevel> {
  const { execution, payload, thread } = args;
  const level: TurnLevelArgs = {
    thread,
    execution,
    named: attemptNamesLevel(args),
  };
  const canAskNow =
    !args.firstDispatch &&
    !args.retrying &&
    payload.compactFirst !== true &&
    (args.sendNow || (payload.sendAt ?? 0) <= Date.now()) &&
    !isContextCommand(payload.input);
  if (canAskNow && (thread.status === "idle" || thread.status === "error")) {
    return chooseTurnLevel(deps, level);
  }
  const answer =
    canAskNow && args.joinsRunningTurn && !level.named
      ? answerForRunningTurn(deps, thread.id, execution.model)
      : null;
  return answer ?? levelWithoutAsking(deps, level, args.joinsRunningTurn);
}

export async function reasoningLevelForEditedMessage(
  deps: TurnChooserDeps & Pick<AppDeps, "hub">,
  args: { thread: Thread; payload: SendMessageRequest },
): Promise<TurnReasoningLevel> {
  const { payload, thread } = args;
  const level: TurnLevelArgs = {
    thread,
    execution: await buildExecutionOptions(deps, payload, {
      threadId: thread.id,
    }),
    named: reasoningLevelNamedBy(payload) !== null,
  };
  return isContextCommand(payload.input)
    ? levelWithoutAsking(deps, level)
    : chooseTurnLevel(deps, level);
}

export function withTurnReasoningLevel(
  execution: ResolvedThreadExecutionOptions,
  level: TurnReasoningLevel,
): ResolvedThreadExecutionOptions {
  const { reasoningLevelChosenBy: _carried, ...rest } = execution;
  return {
    ...rest,
    reasoningLevel: level.reasoningLevel,
    ...(level.chosenBy === null
      ? {}
      : { reasoningLevelChosenBy: level.chosenBy }),
  };
}

export async function previewTurnReasoningLevel(
  deps: TurnChooserDeps,
  thread: Thread,
  execution: ResolvedThreadExecutionOptions,
): Promise<ResolvedThreadExecutionOptions> {
  if (thread.status === "pending") {
    return execution;
  }
  return withTurnReasoningLevel(
    execution,
    await chooseTurnLevel(deps, {
      thread,
      execution,
      named: false,
    }),
  );
}

export function logTurnReasoningLevelChange(
  deps: Pick<AppDeps, "logger">,
  thread: Pick<Thread, "id" | "providerId">,
  { change, chosenBy, reasoningLevel }: TurnReasoningLevel,
): void {
  if (change === null) {
    return;
  }
  const { model, from, reason } = change;
  deps.logger.info(
    {
      pluginId: chosenBy,
      threadId: thread.id,
      providerId: thread.providerId,
      model,
      from,
      to: reasoningLevel,
      reason,
    },
    "Applying the turn reasoning level choice",
  );
}

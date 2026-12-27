import {
  getLastStoredTurnRequestEvent,
  getThread,
  setThreadExecutionOverride,
  setThreadStartupContext,
  type QueuedThreadMessageExecution,
  type QueuedThreadMessageRow,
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
import type { TurnReasoningLevelRequest } from "@get-bb/plugin-sdk";
import { validateTurnReasoningLevelChoice } from "@get-bb/plugin-sdk/internal/host-policy";
import type { AppDeps } from "../../types.js";
import { resolveEnvironmentHostId } from "../hosts/permission-ceiling.js";
import {
  askExecutionChooser,
  pluginExecutionChooserBridge,
} from "../plugins/plugin-execution-chooser.js";
import { readPendingThreadStartContext } from "./dispatch-attempt.js";
import { buildExecutionOptions } from "./thread-commands.js";
import { getLastExecutionOptions } from "./thread-events.js";
import {
  buildExistingThreadExecutionInput,
  providerSupportsReasoningLevel,
  type ExistingThreadExecutionInputRequest,
} from "./thread-execution-plan.js";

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

export function carriedReasoningLevelChooser(
  deps: Pick<AppDeps, "db">,
  thread: Pick<Thread, "id" | "status">,
  reasoningLevel: ReasoningLevel,
): string | null {
  if (hasReasoningLevelOverride(deps, thread.id)) {
    return null;
  }
  if (thread.status !== "pending") {
    return (
      getLastExecutionOptions(deps, thread.id)?.reasoningLevelChosenBy ?? null
    );
  }
  const chosen = readPendingThreadStartContext(
    deps,
    thread.id,
  )?.chosenReasoningLevel;
  return chosen?.reasoningLevel === reasoningLevel ? chosen.pluginId : null;
}

function levelWithoutAsking(
  deps: TurnChooserDeps,
  { execution, named, thread }: TurnLevelArgs,
): TurnReasoningLevel {
  const { reasoningLevel } = execution;
  return {
    reasoningLevel,
    chosenBy: named
      ? null
      : carriedReasoningLevelChooser(deps, thread, reasoningLevel),
    change: null,
  };
}

async function chooseTurnLevel(
  deps: TurnChooserDeps,
  args: TurnLevelArgs,
): Promise<TurnReasoningLevel> {
  const { execution, named, thread } = args;
  const unasked = levelWithoutAsking(deps, args);
  const bridge = pluginExecutionChooserBridge();
  const registration = bridge?.getTurnReasoningLevelChooser();
  if (bridge === undefined || registration === undefined) {
    return unasked;
  }
  const { pluginId } = registration;
  const source: TurnReasoningLevelRequest["source"] =
    named || hasReasoningLevelOverride(deps, thread.id)
      ? "explicit"
      : unasked.chosenBy === pluginId
        ? "chooser"
        : null;
  const choice = await askExecutionChooser({
    bridge,
    logger: deps.logger,
    registration,
    request: {
      threadId: thread.id,
      projectId: thread.projectId,
      hostId: resolveEnvironmentHostId(deps, thread.environmentId),
      providerId: thread.providerId,
      model: execution.model,
      reasoningLevel: execution.reasoningLevel,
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
  });
  if (choice === null) {
    return unasked;
  }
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
    carriedReasoningLevelChooser(deps, thread, named) === null ||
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

interface AttemptLevelArgs {
  thread: Thread;
  payload: SendMessageRequest;
  execution: ResolvedThreadExecutionOptions;
  queuedRows: readonly QueuedThreadMessageRow[] | null;
  firstDispatch: boolean;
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
  const startsATurnNow =
    (thread.status === "idle" || thread.status === "error") &&
    !args.firstDispatch &&
    !args.retrying &&
    payload.compactFirst !== true &&
    (args.sendNow || (payload.sendAt ?? 0) <= Date.now());
  return startsATurnNow && !isContextCommand(payload.input)
    ? chooseTurnLevel(deps, level)
    : levelWithoutAsking(deps, level);
}

function levelNamedSince(
  deps: Pick<AppDeps, "db">,
  threadId: string,
  lastRequestSequence: number | undefined,
): boolean {
  return (
    hasReasoningLevelOverride(deps, threadId) ||
    (getLastStoredTurnRequestEvent(deps.db, threadId)?.sequence !==
      lastRequestSequence &&
      getLastExecutionOptions(deps, threadId)?.reasoningLevelChosenBy ===
        undefined)
  );
}

export type RunningTurnLevelAnswer =
  | { kind: "named-meanwhile" }
  | { kind: "answered"; level: TurnReasoningLevel };

export async function askAboutRunningTurn(
  deps: TurnChooserDeps,
  args: AttemptLevelArgs,
): Promise<RunningTurnLevelAnswer | null> {
  const { execution, payload, thread } = args;
  const asks =
    deps.providerRegistry.appliesReasoningLevelMidTurn(thread.providerId) &&
    !attemptNamesLevel(args) &&
    !hasReasoningLevelOverride(deps, thread.id) &&
    !args.retrying &&
    payload.compactFirst !== true &&
    (args.sendNow || (payload.sendAt ?? 0) <= Date.now()) &&
    !isContextCommand(payload.input);
  if (!asks) {
    return null;
  }
  const lastRequestSequence = getLastStoredTurnRequestEvent(
    deps.db,
    thread.id,
  )?.sequence;
  const level = await chooseTurnLevel(deps, {
    thread,
    execution,
    named: false,
  });
  return levelNamedSince(deps, thread.id, lastRequestSequence)
    ? { kind: "named-meanwhile" }
    : { kind: "answered", level };
}

export function runningTurnLevel(
  deps: Pick<AppDeps, "db">,
  thread: Thread,
  execution: ResolvedThreadExecutionOptions,
  answer: RunningTurnLevelAnswer,
): TurnReasoningLevel {
  const { reasoningLevel } = execution;
  if (answer.kind === "named-meanwhile") {
    return {
      reasoningLevel,
      chosenBy: carriedReasoningLevelChooser(deps, thread, reasoningLevel),
      change: null,
    };
  }
  return answer.level.change === null
    ? { ...answer.level, reasoningLevel }
    : answer.level;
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

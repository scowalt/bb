import {
  getThreadExecutionOverride,
  getThreadPluginMetadata,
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
import type {
  ExecutionInputFieldSource,
  SendMessageRequest,
} from "@bb/server-contract";
import { validateTurnReasoningLevelChoice } from "@get-bb/plugin-sdk/internal/host-policy";
import type { AppDeps } from "../../types.js";
import { resolveEnvironmentHostId } from "../hosts/permission-ceiling.js";
import {
  askExecutionChooser,
  pluginExecutionChooserBridge,
} from "../plugins/plugin-execution-chooser.js";
import { buildExecutionOptions } from "./thread-commands.js";
import {
  buildExistingThreadExecutionInput,
  providerSupportsReasoningLevel,
  type ExistingThreadExecutionInputRequest,
} from "./thread-execution-plan.js";

type TurnChooserDeps = Pick<AppDeps, "db" | "logger" | "providerRegistry">;

export interface TurnReasoningLevelChange {
  pluginId: string;
  model: string;
  from: ReasoningLevel;
  to: ReasoningLevel;
  reason: string;
}

interface AskTurnReasoningLevelArgs {
  thread: Thread;
  execution: Pick<ResolvedThreadExecutionOptions, "model" | "reasoningLevel">;
  namedSources: readonly (ExecutionInputFieldSource | undefined)[];
}

function turnReasoningLevelSource(
  deps: TurnChooserDeps,
  args: AskTurnReasoningLevelArgs,
): ExecutionInputFieldSource | null {
  const override = getThreadExecutionOverride(deps.db, args.thread.id);
  if (override !== null && override.reasoningLevelOverride !== null) {
    return "explicit";
  }
  return args.namedSources.includes("explicit")
    ? "explicit"
    : (args.namedSources[0] ?? null);
}

async function askTurnReasoningLevel(
  deps: TurnChooserDeps,
  args: AskTurnReasoningLevelArgs,
): Promise<TurnReasoningLevelChange | null> {
  const bridge = pluginExecutionChooserBridge();
  const registration = bridge?.getTurnReasoningLevelChooser();
  if (bridge === undefined || registration === undefined) {
    return null;
  }
  const { thread, execution } = args;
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
      source: turnReasoningLevelSource(deps, args),
      pluginMetadata: getThreadPluginMetadata(
        deps.db,
        thread.id,
        registration.pluginId,
      ).metadata,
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
  if (choice === null || choice.reasoningLevel === execution.reasoningLevel) {
    return null;
  }
  return {
    pluginId: registration.pluginId,
    model: execution.model,
    from: execution.reasoningLevel,
    to: choice.reasoningLevel,
    reason: choice.reason,
  };
}

function isContextCommand(input: PromptInput[]): boolean {
  return (
    isStandaloneBuiltinCompactCommand(input) ||
    isStandaloneBuiltinClearCommand(input)
  );
}

function namedReasoningLevelSource(
  request: ExistingThreadExecutionInputRequest,
): ExecutionInputFieldSource | undefined {
  return buildExistingThreadExecutionInput(request).reasoningLevel?.source;
}

export function queuedExecutionInputSources(
  request: ExistingThreadExecutionInputRequest,
): QueuedThreadMessageRow["executionInputSources"] {
  if (request.executionInputSources !== undefined) {
    return request.executionInputSources;
  }
  return request.reasoningLevel === undefined
    ? {}
    : { reasoningLevel: "explicit" };
}

export function editedExecutionInputSources(
  row: Pick<QueuedThreadMessageRow, "executionInputSources" | "reasoningLevel">,
  requestedLevel: ReasoningLevel | undefined,
): Pick<QueuedThreadMessageExecution, "executionInputSources"> {
  if (requestedLevel === undefined || requestedLevel === row.reasoningLevel) {
    return {};
  }
  return {
    executionInputSources: {
      ...row.executionInputSources,
      reasoningLevel: "explicit",
    },
  };
}

interface ChooseForAttemptArgs {
  thread: Thread;
  payload: SendMessageRequest;
  execution: ResolvedThreadExecutionOptions;
  queuedRows: readonly QueuedThreadMessageRow[] | null;
  firstDispatch: boolean;
  retrying: boolean;
  sendNow: boolean;
}

export async function chooseReasoningLevelForAttempt(
  deps: TurnChooserDeps,
  args: ChooseForAttemptArgs,
): Promise<TurnReasoningLevelChange | null> {
  const { payload, queuedRows, thread } = args;
  const startsATurnNow =
    (thread.status === "idle" || thread.status === "error") &&
    !args.firstDispatch &&
    !args.retrying &&
    payload.compactFirst !== true &&
    (args.sendNow || (payload.sendAt ?? 0) <= Date.now());
  if (!startsATurnNow || isContextCommand(payload.input)) {
    return null;
  }
  return askTurnReasoningLevel(deps, {
    thread,
    execution: args.execution,
    namedSources:
      queuedRows === null
        ? [namedReasoningLevelSource(payload)]
        : queuedRows.map((row) => row.executionInputSources.reasoningLevel),
  });
}

export async function chooseReasoningLevelForEditedMessage(
  deps: TurnChooserDeps & Pick<AppDeps, "hub">,
  args: { thread: Thread; payload: SendMessageRequest },
): Promise<TurnReasoningLevelChange | null> {
  const { payload, thread } = args;
  if (isContextCommand(payload.input)) {
    return null;
  }
  return askTurnReasoningLevel(deps, {
    thread,
    execution: await buildExecutionOptions(deps, payload, {
      threadId: thread.id,
    }),
    namedSources: [namedReasoningLevelSource(payload)],
  });
}

export function withTurnReasoningLevel<
  TExecution extends { reasoningLevel: ReasoningLevel },
>(execution: TExecution, change: TurnReasoningLevelChange | null): TExecution {
  return change === null
    ? execution
    : { ...execution, reasoningLevel: change.to };
}

export async function previewTurnReasoningLevel<
  TExecution extends Pick<
    ResolvedThreadExecutionOptions,
    "model" | "reasoningLevel"
  >,
>(
  deps: TurnChooserDeps,
  thread: Thread,
  execution: TExecution,
): Promise<TExecution> {
  if (thread.status === "pending") {
    return execution;
  }
  return withTurnReasoningLevel(
    execution,
    await askTurnReasoningLevel(deps, {
      thread,
      execution,
      namedSources: [],
    }),
  );
}

export function logTurnReasoningLevelChange(
  deps: Pick<AppDeps, "logger">,
  thread: Pick<Thread, "id" | "providerId">,
  change: TurnReasoningLevelChange | null,
): void {
  if (change === null) {
    return;
  }
  const { pluginId, model, from, to, reason } = change;
  deps.logger.info(
    {
      pluginId,
      threadId: thread.id,
      providerId: thread.providerId,
      model,
      from,
      to,
      reason,
    },
    "Applying the turn reasoning level choice",
  );
}

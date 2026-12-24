import type {
  NewThreadExecutionChoice,
  NewThreadExecutionRequest,
} from "@get-bb/plugin-sdk";
import { validateNewThreadExecutionChoice } from "@get-bb/plugin-sdk/internal/host-policy";
import type { ExecutionInputFieldSource } from "@bb/server-contract";
import { patchThreadPluginMetadata } from "@bb/db";
import type {
  ThreadCreateServiceRequest,
  ThreadCreateServiceRequestInput,
} from "./thread-create-request.js";
import type { AppDeps } from "../../types.js";
import {
  askExecutionChooser,
  pluginExecutionChooserBridge,
} from "../plugins/plugin-execution-chooser.js";
import { isSelectableProvider } from "./project-execution-defaults.js";
import { isServerPlacedProvider } from "./server-placed-thread.js";
import { resolveSupportedPermissionMode } from "./thread-default-policy.js";
import { providerSupportsReasoningLevel } from "./thread-execution-plan.js";

type ChooserDeps = Pick<AppDeps, "logger" | "providerRegistry">;

type CreateExecutionInputSources = NonNullable<
  ThreadCreateServiceRequestInput["executionInputSources"]
>;
type NamedExecutionField = "providerId" | "model" | "reasoningLevel";

interface NamedExecutionValue<TValue> {
  source: ExecutionInputFieldSource | null;
  value: TValue | null;
}

interface ChooseNewThreadExecutionArgs {
  hostId: string | null;
  input: ThreadCreateServiceRequestInput;
}

function namedExecutionValue<TValue>(
  input: ThreadCreateServiceRequestInput,
  field: NamedExecutionField,
  value: TValue | undefined,
): NamedExecutionValue<TValue> {
  if (value === undefined) {
    return { source: null, value: null };
  }
  const sources = input.executionInputSources;
  if (sources === undefined) {
    return { source: "explicit", value };
  }
  const source = sources[field];
  return source === undefined
    ? { source: null, value: null }
    : { source, value };
}

function buildChooserRequest(
  args: ChooseNewThreadExecutionArgs,
  origin: NewThreadExecutionRequest["origin"],
): NewThreadExecutionRequest {
  const { input } = args;
  const providerId = namedExecutionValue(input, "providerId", input.providerId);
  const model = namedExecutionValue(input, "model", input.model);
  const reasoningLevel = namedExecutionValue(
    input,
    "reasoningLevel",
    input.reasoningLevel,
  );
  return {
    projectId: input.projectId,
    hostId: args.hostId,
    origin,
    originPluginId: input.originPluginId ?? null,
    parentThreadId: input.parentThreadId ?? null,
    requested: {
      providerId: providerId.value,
      model: model.value,
      reasoningLevel: reasoningLevel.value,
    },
    sources: {
      providerId: providerId.source,
      model: model.source,
      reasoningLevel: reasoningLevel.source,
    },
  };
}

interface AppliedNewThreadExecutionChoice {
  pluginId: string;
  choice: NewThreadExecutionChoice;
}

async function chooseNewThreadExecution(
  deps: ChooserDeps,
  args: ChooseNewThreadExecutionArgs,
): Promise<AppliedNewThreadExecutionChoice | null> {
  const origin = args.input.origin;
  const bridge = pluginExecutionChooserBridge();
  const registration = bridge?.getChooser();
  if (
    origin === null ||
    args.input.originKind != null ||
    bridge === undefined ||
    registration === undefined
  ) {
    return null;
  }
  const choice = await askExecutionChooser({
    bridge,
    logger: deps.logger,
    registration,
    request: buildChooserRequest(args, origin),
    validate: validateNewThreadExecutionChoice,
    refusalReason: (proposed) => unusableChoiceReason(deps, proposed),
    label: "new-thread execution chooser",
    fallback: "creating the thread without it",
  });
  if (choice === null) {
    return null;
  }
  deps.logger.info(
    {
      pluginId: registration.pluginId,
      projectId: args.input.projectId,
      hostId: args.hostId,
      providerId: choice.providerId,
      model: choice.model,
      reasoningLevel: choice.reasoningLevel,
      reason: choice.reason,
    },
    "Applying the new-thread execution choice",
  );
  return { pluginId: registration.pluginId, choice };
}

function unusableChoiceReason(
  deps: Pick<AppDeps, "providerRegistry">,
  choice: NewThreadExecutionChoice,
): string | null {
  if (!isSelectableProvider(deps.providerRegistry, choice.providerId)) {
    return `provider "${choice.providerId}" is unknown, disabled, or unavailable`;
  }
  if (isServerPlacedProvider(deps, choice.providerId)) {
    return `provider "${choice.providerId}" runs in the bb server and cannot be chosen for a new thread`;
  }
  if (
    !providerSupportsReasoningLevel(
      deps.providerRegistry,
      choice.providerId,
      choice.reasoningLevel,
    )
  ) {
    return `provider "${choice.providerId}" does not support the ${choice.reasoningLevel} reasoning level`;
  }
  return null;
}

function explicitExecutionSources(
  input: ThreadCreateServiceRequestInput,
): CreateExecutionInputSources {
  if (input.executionInputSources !== undefined) {
    return input.executionInputSources;
  }
  return {
    ...(input.providerId !== undefined ? { providerId: "explicit" } : {}),
    ...(input.model !== undefined ? { model: "explicit" } : {}),
    ...(input.reasoningLevel !== undefined
      ? { reasoningLevel: "explicit" }
      : {}),
    ...(input.serviceTier !== undefined ? { serviceTier: "explicit" } : {}),
    ...(input.permissionMode !== undefined
      ? { permissionMode: "explicit" }
      : {}),
  };
}

function applyNewThreadExecutionChoice(
  deps: Pick<AppDeps, "providerRegistry">,
  input: ThreadCreateServiceRequestInput,
  choice: NewThreadExecutionChoice,
): ThreadCreateServiceRequestInput {
  const requestedProviderId = namedExecutionValue(
    input,
    "providerId",
    input.providerId,
  ).value;
  const requestedModel = namedExecutionValue(input, "model", input.model).value;
  const providerChanged = requestedProviderId !== choice.providerId;
  const moved = providerChanged || requestedModel !== choice.model;
  const { permissionMode, serviceTier, sessionOptions, ...rest } = input;
  return {
    ...rest,
    ...(moved || serviceTier === undefined ? {} : { serviceTier }),
    ...(moved || sessionOptions === undefined ? {} : { sessionOptions }),
    ...(permissionMode === undefined
      ? {}
      : {
          permissionMode: providerChanged
            ? resolveSupportedPermissionMode(deps.providerRegistry, {
                preferredPermissionMode: permissionMode,
                providerId: choice.providerId,
              })
            : permissionMode,
        }),
    providerId: choice.providerId,
    model: choice.model,
    reasoningLevel: choice.reasoningLevel,
    executionInputSources: {
      ...explicitExecutionSources(input),
      providerId: "explicit",
      model: "explicit",
      reasoningLevel: "explicit",
    },
  };
}

export interface ResolvedThreadCreateExecutionInput {
  chooserApplied: boolean;
  chooserMetadata: ThreadCreateServiceRequest["pluginMetadata"];
  input: ThreadCreateServiceRequestInput;
}

export async function resolveThreadCreateExecutionInput(
  deps: ChooserDeps,
  args: ChooseNewThreadExecutionArgs,
): Promise<ResolvedThreadCreateExecutionInput> {
  const applied = await chooseNewThreadExecution(deps, args);
  if (applied === null) {
    return {
      chooserApplied: false,
      chooserMetadata: null,
      input: args.input,
    };
  }
  const { pluginId, choice } = applied;
  return {
    chooserApplied: true,
    chooserMetadata:
      choice.pluginMetadata === undefined
        ? null
        : { pluginId, metadata: choice.pluginMetadata },
    input: applyNewThreadExecutionChoice(deps, args.input, choice),
  };
}

export function storeChooserMetadata(
  deps: Pick<AppDeps, "db" | "logger">,
  threadId: string,
  chooserMetadata: ThreadCreateServiceRequest["pluginMetadata"],
): void {
  if (chooserMetadata === null) {
    return;
  }
  const { pluginId, metadata } = chooserMetadata;
  const stored = patchThreadPluginMetadata(deps.db, {
    threadId,
    pluginId,
    set: metadata,
    remove: [],
  });
  if (!stored.ok) {
    deps.logger.warn(
      { pluginId, threadId },
      "The new-thread execution choice's pluginMetadata did not fit on the thread",
    );
  }
}

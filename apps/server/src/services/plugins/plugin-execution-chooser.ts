import type {
  NewThreadExecutionChooser,
  TurnReasoningLevelChooser,
} from "@get-bb/plugin-sdk";
import type { AppDeps } from "../../types.js";
import { errorMessage } from "../lib/error-log-fields.js";
import type { PluginHookInvocation } from "./plugin-hook-registry.js";
import { raceTimeout } from "./plugin-time-box.js";

export interface PluginExecutionChooserRegistration {
  pluginId: string;
  chooser: NewThreadExecutionChooser;
}

export interface PluginTurnReasoningLevelChooserRegistration {
  pluginId: string;
  chooser: TurnReasoningLevelChooser;
}

export interface PluginExecutionChooserBridge {
  getChooser(): PluginExecutionChooserRegistration | undefined;
  getTurnReasoningLevelChooser():
    | PluginTurnReasoningLevelChooserRegistration
    | undefined;
  invokeChooser<T>(
    registration: { pluginId: string },
    label: string,
    run: () => Promise<T>,
  ): Promise<PluginHookInvocation<T>>;
  readonly timeoutMs: number;
}

let bridge: PluginExecutionChooserBridge | undefined;

export function setPluginExecutionChooserBridge(
  next: PluginExecutionChooserBridge | undefined,
): void {
  bridge = next;
}

export function pluginExecutionChooserBridge():
  | PluginExecutionChooserBridge
  | undefined {
  return bridge;
}

export interface AskExecutionChooserArgs<TRequest, TChoice> {
  bridge: PluginExecutionChooserBridge;
  logger: AppDeps["logger"];
  registration: {
    pluginId: string;
    chooser: (
      request: TRequest,
      context: { signal: AbortSignal },
    ) => TChoice | null | Promise<TChoice | null>;
  };
  request: TRequest;
  validate: (value: unknown) => TChoice;
  refusalReason: (choice: TChoice) => string | null;
  label: string;
  fallback: string;
}

async function runWithinTimeBox<TRequest, TChoice>(
  args: AskExecutionChooserArgs<TRequest, TChoice>,
): Promise<TChoice | null> {
  const { timeoutMs } = args.bridge;
  const controller = new AbortController();
  try {
    return await raceTimeout(
      Promise.resolve().then(() =>
        args.registration.chooser(args.request, { signal: controller.signal }),
      ),
      timeoutMs,
      `timed out after ${timeoutMs}ms`,
    );
  } catch (error) {
    controller.abort();
    throw error;
  }
}

export async function askExecutionChooser<TRequest, TChoice>(
  args: AskExecutionChooserArgs<TRequest, TChoice>,
  onDecline?: () => Promise<TChoice | null>,
): Promise<TChoice | null> {
  const { pluginId } = args.registration;
  const invocation = await args.bridge.invokeChooser(
    args.registration,
    args.label,
    () => runWithinTimeBox(args),
  );
  if (!invocation.ok) {
    args.logger.warn(
      { pluginId, error: invocation.error },
      `The ${args.label} failed; ${args.fallback}`,
    );
    return null;
  }
  if (invocation.value === null) {
    return onDecline?.() ?? null;
  }
  const refuse = (reason: string): null => {
    args.logger.warn(
      { pluginId, reason },
      `The ${args.label} returned an unusable choice; ${args.fallback}`,
    );
    return null;
  };
  let choice: TChoice;
  try {
    choice = args.validate(invocation.value);
  } catch (error) {
    return refuse(errorMessage(error));
  }
  const reason = args.refusalReason(choice);
  return reason === null ? choice : refuse(reason);
}

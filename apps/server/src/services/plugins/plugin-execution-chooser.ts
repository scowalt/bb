import type {
  NewThreadExecutionChooser,
  TurnReasoningLevelChooser,
} from "@get-bb/plugin-sdk";
import type { PluginHookInvocation } from "./plugin-hook-registry.js";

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
    registration:
      | PluginExecutionChooserRegistration
      | PluginTurnReasoningLevelChooserRegistration,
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

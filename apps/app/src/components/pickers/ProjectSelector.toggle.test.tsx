// @vitest-environment jsdom

import { useLayoutEffect, useRef, type ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerActiveComposerCandidate } from "@/lib/active-composer";
import {
  PaneContext,
  type PaneContextValue,
} from "@/views/thread-detail/PaneContext";
import { ProjectSelector } from "./ProjectSelector";

type CapturedCommandHandler = (invocation: {
  target: EventTarget | null;
}) => boolean;

const commandHandlers = vi.hoisted(
  () => new Map<string, CapturedCommandHandler>(),
);
const openContexts = vi.hoisted(() => new Map<string, boolean>());

vi.mock("@/components/commands/AppCommandProvider", () => ({
  useAppCommandContext: (key: string, active: boolean) => {
    openContexts.set(key, active);
  },
  useAppCommandHandler: (
    command: string,
    handler: CapturedCommandHandler,
    _priority?: number,
    enabled = true,
  ) => {
    if (enabled) commandHandlers.set(command, handler);
  },
  useAppCommandRunner: () => ({
    dispatch: () => false,
    getShortcutCommand: () => null,
    isCommandAvailable: () => false,
  }),
  useAppCommandShortcut: () => ({
    label: "⌘⌥P",
    ariaKeyshortcuts: "Meta+Alt+P",
  }),
  useIsAppCommandModifierHeld: () => false,
}));

const PROJECTS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"].map(
  (name) => ({ id: `proj_${name}`, name }),
);

const splitPaneContext: PaneContextValue = {
  paneId: "test-pane",
  isFocused: true,
  isSplitPane: true,
  secondaryPanelHost: null,
  reservesWindowPanelToggle: false,
  onRequestClose: null,
  isMaximized: false,
  onToggleMaximize: null,
  isBoundedPane: true,
  isTopRow: true,
  ownsWindowTopLeft: true,
  navigateInPane: () => undefined,
};

function ComposerShell({ children }: { children: ReactNode }) {
  const shellRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(
    () =>
      registerActiveComposerCandidate({
        shell: () => shellRef.current,
        surface: null,
        host: null,
        handle: () => null,
      }),
    [],
  );
  return (
    <div ref={shellRef} data-app-composer>
      {children}
    </div>
  );
}

function renderSelector({
  registerToggleCommand,
  splitPane = true,
}: {
  registerToggleCommand: boolean;
  splitPane?: boolean;
}) {
  const selector = (
    <ComposerShell>
      <ProjectSelector
        projects={PROJECTS}
        value="proj_alpha"
        onChange={vi.fn()}
        registerToggleCommand={registerToggleCommand}
      />
    </ComposerShell>
  );
  render(
    splitPane ? (
      <PaneContext.Provider value={splitPaneContext}>
        {selector}
      </PaneContext.Provider>
    ) : (
      selector
    ),
  );
  return screen.getByRole("button", { name: /^Project: alpha/ });
}

afterEach(() => {
  cleanup();
  commandHandlers.clear();
  openContexts.clear();
});

describe("ProjectSelector projectPicker.toggle", () => {
  it("opens and closes the composer's project menu", () => {
    const trigger = renderSelector({ registerToggleCommand: true });
    const toggle = (): boolean => {
      let handled = false;
      act(() => {
        handled =
          commandHandlers.get("projectPicker.toggle")?.({ target: trigger }) ??
          false;
      });
      return handled;
    };

    expect(toggle()).toBe(true);
    expect(
      screen.getByRole("combobox", { name: "Search projects" }),
    ).toBeTruthy();
    expect(openContexts.get("projectPickerOpen")).toBe(true);

    expect(toggle()).toBe(true);
    expect(
      screen.queryByRole("combobox", { name: "Search projects" }),
    ).toBeNull();
    expect(openContexts.get("projectPickerOpen")).toBe(false);
  });

  it("declines the chord outside a split pane when the caret is elsewhere", () => {
    const trigger = renderSelector({
      registerToggleCommand: true,
      splitPane: false,
    });
    const elsewhere = document.body.appendChild(
      document.createElement("textarea"),
    );

    expect(
      commandHandlers.get("projectPicker.toggle")?.({ target: elsewhere }),
    ).toBe(false);
    expect(
      screen.queryByRole("combobox", { name: "Search projects" }),
    ).toBeNull();
    expect(trigger.getAttribute("aria-keyshortcuts")).toBe("Meta+Alt+P");
  });

  it("shows the shortcut in the trigger's label", () => {
    const trigger = renderSelector({ registerToggleCommand: true });

    expect(trigger.getAttribute("aria-label")).toBe("Project: alpha (⌘⌥P)");
  });

  it("does not register for a selector that did not opt in", () => {
    const trigger = renderSelector({ registerToggleCommand: false });

    expect(commandHandlers.has("projectPicker.toggle")).toBe(false);
    expect(openContexts.get("projectPickerOpen")).toBe(false);
    expect(trigger.getAttribute("aria-label")).toBe("Project: alpha");
    expect(trigger.getAttribute("aria-keyshortcuts")).toBeNull();
  });
});

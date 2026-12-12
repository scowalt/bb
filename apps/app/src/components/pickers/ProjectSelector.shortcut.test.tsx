// @vitest-environment jsdom

import { useLayoutEffect, useRef } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultAppSettings } from "@bb/domain";
import {
  AppCommandProvider,
  useAppCommandContext,
} from "@/components/commands/AppCommandProvider";
import { registerActiveComposerCandidate } from "@/lib/active-composer";
import { ProjectSelector } from "./ProjectSelector";

const projectPickerBinding = (when: { all: string[]; none: string[] }) => ({
  command: "projectPicker.toggle" as const,
  desktopOnly: false,
  shortcut: {
    key: "p",
    mod: true,
    meta: false,
    control: false,
    alt: true,
    shift: false,
  },
  when,
});

vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemConfig: () => ({
    data: {
      generalSettings: { ...defaultAppSettings, showKeyboardHints: true },
      keybindings: [
        projectPickerBinding({
          all: ["mainSurface", "promptAvailable"],
          none: ["modalOpen", "terminalFocus", "browserFocus"],
        }),
        projectPickerBinding({
          all: ["mainSurface", "projectPickerOpen"],
          none: [],
        }),
      ],
    },
  }),
}));

vi.mock("@/lib/bb-desktop", () => ({ getBbDesktopInfo: () => null }));
vi.mock("@/lib/native-shell", () => ({ isInsideNativeShell: () => false }));

const PROJECTS = ["alpha", "bravo"].map((name) => ({
  id: `proj_${name}`,
  name,
}));

function PromptAvailable() {
  useAppCommandContext("promptAvailable", true);
  return null;
}

function Composer() {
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
      <PromptAvailable />
      <textarea aria-label="Prompt" />
      <ProjectSelector
        projects={PROJECTS}
        value="proj_alpha"
        onChange={vi.fn()}
        registerToggleCommand
      />
    </div>
  );
}

function renderComposer() {
  render(
    <MemoryRouter>
      <AppCommandProvider>
        <Composer />
      </AppCommandProvider>
    </MemoryRouter>,
  );
  const prompt = screen.getByRole("textbox", { name: "Prompt" });
  prompt.focus();
  return prompt;
}

const isMenuOpen = () =>
  screen
    .getByRole("button", { name: /^Project: alpha/ })
    .getAttribute("aria-expanded") === "true";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ProjectSelector keyboard shortcut", () => {
  it("opens and closes on Option+Command+P when macOS sends π for the key", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const prompt = renderComposer();
    const press = () =>
      act(() => {
        fireEvent.keyDown(prompt, {
          key: "π",
          code: "KeyP",
          metaKey: true,
          altKey: true,
        });
      });

    press();
    expect(isMenuOpen()).toBe(true);

    press();
    expect(isMenuOpen()).toBe(false);
  });

  it("opens on Ctrl+Alt+P elsewhere and ignores Ctrl+Shift+P", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const prompt = renderComposer();

    fireEvent.keyDown(prompt, {
      key: "P",
      code: "KeyP",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(isMenuOpen()).toBe(false);

    fireEvent.keyDown(prompt, {
      key: "p",
      code: "KeyP",
      ctrlKey: true,
      altKey: true,
    });
    expect(isMenuOpen()).toBe(true);
  });
});

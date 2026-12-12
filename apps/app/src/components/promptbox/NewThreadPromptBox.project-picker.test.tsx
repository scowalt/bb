// @vitest-environment jsdom

import { useEffect, useState } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptDraftState } from "@bb/client-core";
import { makeHost } from "@bb/test-helpers/domain-fixtures";
import { TooltipProvider } from "@bb/shared-ui/tooltip";
import type { PluginComposerHost } from "@/components/plugin/plugin-composer-host";
import type { ProjectSelectorOpenRequest } from "@/components/pickers/ProjectSelector";
import { NewThreadPromptBoxUI } from "@/components/promptbox/NewThreadPromptBox";
import {
  requestComposerFocus,
  subscribeComposerFocusRequests,
} from "@/lib/composer-focus-requests";
import { resetPluginSlotStoreForTest } from "@/lib/plugin-slots";
import { registerComposerPlugin } from "@/test/fixtures/composer-plugin";
import { testTypeaheadConfig } from "@/test/fixtures/composer-search";
import { createInertScrollPositionKeeper } from "@/test/scroll-position-keeper";

vi.mock("@/components/promptbox/usePromptVoice", () => ({
  usePromptVoice: () => ({
    state: "idle",
    delivery: "insert",
    microphoneWarning: null,
    isSupported: false,
    levels: null,
    failedRecordings: [],
    start: () => {},
    stop: () => {},
    send: () => {},
    retry: () => {},
    discard: () => {},
    download: () => {},
    cancel: () => {},
  }),
}));

vi.mock("@/components/ui/bottom-anchored-scroll-body.js", () => ({
  useBottomAnchoredScroll: () => ({
    isAtBottom: true,
    scrollToBottom: () => {},
    scrollElementIntoView: () => {},
    positionKeeper: createInertScrollPositionKeeper(),
    holdContentPosition: () => {},
  }),
}));

vi.mock("@/components/promptbox/ExecutionControls", () => ({
  ExecutionControls: () => null,
}));

vi.mock("@/components/pickers/PermissionModePicker", () => ({
  PermissionModePicker: () => null,
}));

const PROJECTS = [
  { id: "proj_alpha", name: "Alpha Web", lastStartedAt: 600 },
  { id: "proj_bravo", name: "Bravo API", lastStartedAt: 500 },
  { id: "proj_charlie", name: "Charlie Docs", lastStartedAt: 400 },
  { id: "proj_delta", name: "Delta Mobile" },
  { id: "proj_echo", name: "Echo Infra" },
  { id: "proj_foxtrot", name: "Foxtrot Design" },
];

const STORAGE_KEY = "project-picker-test";

const draft = (): PluginComposerHost => {
  const state: PromptDraftState = { text: "", mentions: [], attachments: [] };
  return {
    scope: { kind: "new-thread", projectId: null },
    textEffectKey: STORAGE_KEY,
    getCurrent: () => state,
    subscribeDraft: () => () => {},
    setDraft: () => {},
    focus: () => requestComposerFocus(STORAGE_KEY),
    sendsOnEnter: true,
  };
};

const execution = {
  provider: { selectedId: "codex" },
  model: {
    selected: "gpt-5",
    options: [],
    moreOptions: [],
    isLoading: false,
    loadFailed: false,
    onChange: () => {},
  },
  reasoning: {
    value: "medium",
    options: [],
    isLoading: false,
    onChange: () => {},
  },
} as const;

const permission = {
  value: "accept-edits",
  options: [{ value: "accept-edits", label: "Accept Edits" }],
  onChange: () => {},
  supported: true,
} as const;

function NewThreadBox({
  openRequest,
  onChange,
}: {
  openRequest: ProjectSelectorOpenRequest | undefined;
  onChange: (projectId: string | null) => void;
}) {
  const [value, setValue] = useState<string | null>("proj_charlie");
  const host = useState(draft)[0];
  const [focusRequest, setFocusRequest] = useState(0);
  useEffect(
    () =>
      subscribeComposerFocusRequests(STORAGE_KEY, () => {
        window.requestAnimationFrame(() => setFocusRequest((n) => n + 1));
      }),
    [],
  );
  return (
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <NewThreadPromptBoxUI
            draft={host}
            onSubmit={() => {}}
            focusRequest={String(focusRequest)}
            isSubmitting={false}
            disabled={false}
            pluginComposerHost={host}
            history={{ entries: [], onSelectEntry: () => {} }}
            typeahead={testTypeaheadConfig()}
            attachments={{ projectId: "proj_charlie" }}
            mentionMenuPlacement="bottom"
            modeConfig={{
              environment: {
                value: "host:host_test:local",
                sources: [],
                host: makeHost({ id: "host_test" }),
                isLocal: true,
              },
              worktree: { options: [], value: null, onChange: () => {} },
              permission,
            }}
            project={{
              projects: PROJECTS,
              value,
              onChange: (projectId) => {
                onChange(projectId);
                setValue(projectId);
              },
              allowNoProject: true,
              openRequest,
            }}
            execution={execution}
          />
        </TooltipProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
}

function searchBox(): HTMLElement {
  return screen.getByRole("combobox", { name: "Search projects" });
}

function promptEditor(): HTMLElement {
  const editor = document.querySelector<HTMLElement>(".ProseMirror");
  if (editor === null) throw new Error("The prompt box has not mounted");
  return editor;
}

async function openNewThreadBox() {
  render(<NewThreadBox openRequest={undefined} onChange={vi.fn()} />);
  await waitFor(() => promptEditor());
}

async function renderWithRequest() {
  const onHandled = vi.fn();
  const onChange = vi.fn();
  render(<NewThreadBox openRequest={{ onHandled }} onChange={onChange} />);
  await waitFor(() => expect(document.activeElement).toBe(searchBox()));
  return { onHandled, onChange };
}

beforeEach(async () => {
  await registerComposerPlugin();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  resetPluginSlotStoreForTest();
});

describe("the new-thread box after a New thread action", () => {
  it("opens the project menu with the search box focused and the project highlighted", async () => {
    await renderWithRequest();
    const highlighted = screen
      .getAllByRole("option")
      .find((option) => option.getAttribute("aria-selected") === "true");
    expect(highlighted?.textContent).toContain("Charlie Docs");
  });

  it("puts the cursor in the prompt box after Enter keeps the project", async () => {
    const { onChange } = await renderWithRequest();
    fireEvent.keyDown(searchBox(), { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(promptEditor()));
    expect(onChange).toHaveBeenCalledWith("proj_charlie");
  });

  it("puts the cursor in the prompt box after typing a project and pressing Enter", async () => {
    const { onChange } = await renderWithRequest();
    fireEvent.change(searchBox(), { target: { value: "Echo" } });
    fireEvent.keyDown(searchBox(), { key: "Enter" });
    await waitFor(() => expect(document.activeElement).toBe(promptEditor()));
    expect(onChange).toHaveBeenCalledWith("proj_echo");
  });

  it("puts the cursor in the prompt box after Escape and keeps the project", async () => {
    const { onChange } = await renderWithRequest();
    fireEvent.keyDown(searchBox(), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(promptEditor()));
    expect(onChange).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: /^Project: Charlie Docs/ }),
    ).toBeTruthy();
  });

  it("does not open the menu without a request, and a click-opened menu keeps its focus behavior", async () => {
    await openNewThreadBox();
    expect(screen.queryByRole("combobox")).toBeNull();
    const trigger = screen.getByRole("button", { name: /^Project/ });
    fireEvent.click(trigger);
    fireEvent.keyDown(searchBox(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});

describe("the new-thread box after a New thread action on a coarse pointer", () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes("pointer: coarse"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  it("puts the cursor in the prompt box after Enter", async () => {
    const { onChange } = await renderWithRequest();
    fireEvent.keyDown(searchBox(), { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(promptEditor()));
    expect(onChange).toHaveBeenCalledWith("proj_charlie");
  });

  it("puts the cursor in the prompt box after a digit picks a recent project", async () => {
    const { onChange } = await renderWithRequest();
    fireEvent.keyDown(searchBox(), { key: "2" });
    await waitFor(() => expect(document.activeElement).toBe(promptEditor()));
    expect(onChange).toHaveBeenCalledWith("proj_bravo");
  });

  it("puts the cursor in the prompt box after Escape", async () => {
    const { onChange } = await renderWithRequest();
    fireEvent.keyDown(searchBox(), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(promptEditor()));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("still leaves the prompt box alone when anything else asks to focus it", async () => {
    await openNewThreadBox();
    requestComposerFocus(STORAGE_KEY);
    await new Promise((resolve) => window.setTimeout(resolve, 50));
    expect(document.activeElement).not.toBe(promptEditor());
  });
});

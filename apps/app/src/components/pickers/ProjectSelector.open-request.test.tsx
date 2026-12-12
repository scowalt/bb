// @vitest-environment jsdom

import { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProjectSelector,
  type ProjectSelectorOpenRequest,
  type ProjectSelectorOption,
} from "./ProjectSelector";

const PROJECTS: readonly ProjectSelectorOption[] = [
  { id: "proj_alpha", name: "Alpha Web", lastStartedAt: 600 },
  { id: "proj_bravo", name: "Bravo API", lastStartedAt: 500 },
  { id: "proj_charlie", name: "Charlie Docs", lastStartedAt: 400 },
  { id: "proj_delta", name: "Delta Mobile" },
  { id: "proj_echo", name: "Echo Infra" },
  { id: "proj_foxtrot", name: "Foxtrot Design" },
];

afterEach(cleanup);

interface PickerProps {
  initialValue?: string | null;
  openRequest?: ProjectSelectorOpenRequest;
  onCloseFocus?: () => void;
  isLoading?: boolean;
  disabled?: boolean;
  onChange?: (projectId: string | null) => void;
}

function Picker({
  initialValue = "proj_charlie",
  openRequest,
  onCloseFocus,
  isLoading,
  disabled,
  onChange,
}: PickerProps) {
  const [value, setValue] = useState<string | null>(initialValue);
  return (
    <ProjectSelector
      projects={PROJECTS}
      value={value}
      onChange={(projectId) => {
        onChange?.(projectId);
        setValue(projectId);
      }}
      allowNoProject
      openRequest={openRequest}
      onCloseFocus={onCloseFocus}
      isLoading={isLoading}
      disabled={disabled}
    />
  );
}

function searchBox(): HTMLElement {
  return screen.getByRole("combobox", { name: "Search projects" });
}

async function openedByRequest(props: PickerProps = {}) {
  const onHandled = vi.fn();
  const onCloseFocus = vi.fn();
  const onChange = vi.fn();
  render(
    <Picker
      openRequest={{ onHandled }}
      onCloseFocus={onCloseFocus}
      onChange={onChange}
      {...props}
    />,
  );
  await waitFor(() => expect(document.activeElement).toBe(searchBox()));
  return { onHandled, onCloseFocus, onChange };
}

function highlightedOption(): string | undefined {
  return screen
    .getAllByRole("option")
    .find((option) => option.getAttribute("aria-selected") === "true")
    ?.textContent?.replace(/\s+/gu, " ")
    .trim();
}

describe("ProjectSelector open request", () => {
  it("opens with the search box focused and the current project highlighted", async () => {
    const { onHandled } = await openedByRequest();
    expect(highlightedOption()).toContain("Charlie Docs");
    expect(onHandled).toHaveBeenCalledTimes(1);
  });

  it("highlights the no-project row when no project is the current choice", async () => {
    await openedByRequest({ initialValue: null });
    expect(highlightedOption()).toContain("Don't work in a project");
  });

  it("keeps the current project on Enter and hands focus back", async () => {
    const { onChange, onCloseFocus } = await openedByRequest();
    fireEvent.keyDown(searchBox(), { key: "Enter" });
    await waitFor(() => expect(onCloseFocus).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenCalledWith("proj_charlie");
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("picks the top match for typed text and hands focus back", async () => {
    const { onChange, onCloseFocus } = await openedByRequest();
    fireEvent.change(searchBox(), { target: { value: "Delt" } });
    fireEvent.keyDown(searchBox(), { key: "Enter" });
    await waitFor(() => expect(onCloseFocus).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenCalledWith("proj_delta");
  });

  it("moves with the arrow keys before Enter", async () => {
    const { onChange, onCloseFocus } = await openedByRequest({
      initialValue: "proj_alpha",
    });
    fireEvent.keyDown(searchBox(), { key: "ArrowDown" });
    fireEvent.keyDown(searchBox(), { key: "Enter" });
    await waitFor(() => expect(onCloseFocus).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenCalledWith("proj_bravo");
  });

  it("picks a recent project with its digit while the search box is empty", async () => {
    const { onChange, onCloseFocus } = await openedByRequest();
    fireEvent.keyDown(searchBox(), { key: "2" });
    await waitFor(() => expect(onCloseFocus).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenCalledWith("proj_bravo");
  });

  it("keeps the project on Escape and hands focus back", async () => {
    const { onChange, onCloseFocus } = await openedByRequest();
    fireEvent.keyDown(searchBox(), { key: "Escape" });
    await waitFor(() => expect(onCloseFocus).toHaveBeenCalledTimes(1));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("does not take focus back when the menu is dismissed by clicking elsewhere", async () => {
    const { onCloseFocus } = await openedByRequest();
    const outside = document.body.appendChild(document.createElement("button"));
    fireEvent.keyDown(searchBox(), { key: "a" });
    outside.focus();
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    expect(document.activeElement).toBe(outside);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(onCloseFocus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("keeps the menu open when the prompt box grabs focus before the first keystroke", async () => {
    const { onCloseFocus } = await openedByRequest();
    const outside = document.body.appendChild(document.createElement("button"));
    outside.focus();
    await waitFor(() => expect(document.activeElement).toBe(searchBox()));
    expect(screen.getByRole("combobox")).toBeTruthy();
    expect(onCloseFocus).not.toHaveBeenCalled();
    outside.remove();
  });

  it("waits for projects to load before opening", async () => {
    const onHandled = vi.fn();
    const request = { onHandled };
    const { rerender } = render(<Picker openRequest={request} isLoading />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(onHandled).not.toHaveBeenCalled();
    rerender(<Picker openRequest={request} />);
    await waitFor(() => expect(document.activeElement).toBe(searchBox()));
    expect(onHandled).toHaveBeenCalledTimes(1);
  });

  it("drops the request when the selector is disabled", async () => {
    const onHandled = vi.fn();
    render(<Picker openRequest={{ onHandled }} disabled />);
    await waitFor(() => expect(onHandled).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("opens once per request, not again after a pick", async () => {
    const { onCloseFocus } = await openedByRequest();
    fireEvent.keyDown(searchBox(), { key: "Enter" });
    await waitFor(() => expect(onCloseFocus).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByRole("combobox")).toBeNull();
  });
});

describe("ProjectSelector opened by clicking", () => {
  it("leaves focus to the default behavior on close", async () => {
    const onCloseFocus = vi.fn();
    render(<Picker onCloseFocus={onCloseFocus} />);
    const trigger = screen.getByRole("button", { name: /^Project/ });
    fireEvent.click(trigger);
    fireEvent.keyDown(searchBox(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(onCloseFocus).not.toHaveBeenCalled();
  });

  it("does not hand focus back when no focus target is given", async () => {
    render(<Picker />);
    const trigger = screen.getByRole("button", { name: /^Project/ });
    fireEvent.click(trigger);
    fireEvent.keyDown(searchBox(), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});

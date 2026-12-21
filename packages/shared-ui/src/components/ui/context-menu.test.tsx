// @vitest-environment jsdom

import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "./context-menu";

const LONG_PRESS_MS = 700;

function touchPointerDown(
  target: Element,
  {
    x = 100,
    y = 100,
    pointerId = 1,
    isPrimary = true,
    pointerType = "touch",
  }: {
    x?: number;
    y?: number;
    pointerId?: number;
    isPrimary?: boolean;
    pointerType?: string;
  } = {},
) {
  fireEvent.pointerDown(target, {
    pointerId,
    pointerType,
    isPrimary,
    button: 0,
    clientX: x,
    clientY: y,
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("stops a long context menu at the window edge and scrolls it instead of clipping the lower items", () => {
  render(
    <ContextMenu modal={false}>
      <ContextMenuTrigger>Task</ContextMenuTrigger>
      <ContextMenuContent aria-label="Move to project">
        {Array.from({ length: 40 }, (_, index) => (
          <ContextMenuItem key={index}>{`Project ${index}`}</ContextMenuItem>
        ))}
      </ContextMenuContent>
    </ContextMenu>,
  );

  fireEvent.contextMenu(screen.getByText("Task"));

  const menu = screen.getByRole("menu", { name: "Move to project" });
  expect(menu.className).toContain(
    "max-h-[min(var(--radix-context-menu-content-available-height),calc(100dvh-0.5rem))]",
  );
  expect(menu.className).toContain("overflow-y-auto");
  expect(menu.className).not.toContain("overflow-hidden");
});

describe("ContextMenu touch long-press", () => {
  it("opens after a touch long press even with small finger jitter and cancels past movement slop", () => {
    vi.useFakeTimers();
    const onOpenChange = vi.fn();
    render(
      <ContextMenu modal={false} onOpenChange={onOpenChange}>
        <ContextMenuTrigger asChild>
          <a href="#thread" data-testid="row">
            Thread row
          </a>
        </ContextMenuTrigger>
        <ContextMenuContent aria-label="Thread actions">
          <ContextMenuItem>Pin</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>,
    );
    const row = screen.getByTestId("row");

    touchPointerDown(row, { x: 100, y: 100 });
    fireEvent.pointerMove(row, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 100,
      clientY: 120,
    });
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(onOpenChange).not.toHaveBeenCalledWith(true);

    touchPointerDown(row, { x: 100, y: 100 });
    fireEvent.pointerMove(row, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 104,
      clientY: 103,
    });
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    });
    expect(onOpenChange).not.toHaveBeenCalledWith(true);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(screen.getByRole("menu", { name: "Thread actions" })).toBeTruthy();
  });

  it("swallows the trailing release click and touchend default so a non-modal trigger does not navigate", () => {
    vi.useFakeTimers();
    const onRowClick = vi.fn();
    render(
      <ContextMenu modal={false}>
        <ContextMenuTrigger asChild>
          <a
            href="#thread"
            data-testid="row"
            onClick={(event) => {
              event.preventDefault();
              onRowClick();
            }}
          >
            Thread row
          </a>
        </ContextMenuTrigger>
        <ContextMenuContent aria-label="Thread actions">
          <ContextMenuItem>Pin</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>,
    );
    const row = screen.getByTestId("row");

    touchPointerDown(row);
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(screen.getByRole("menu", { name: "Thread actions" })).toBeTruthy();

    fireEvent.pointerUp(row, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
    });
    const touchEndEvent = createEvent.touchEnd(row, { touches: [] });
    fireEvent(row, touchEndEvent);
    expect(touchEndEvent.defaultPrevented).toBe(true);

    fireEvent.click(row);
    expect(onRowClick).not.toHaveBeenCalled();
    expect(screen.getByRole("menu", { name: "Thread actions" })).toBeTruthy();
  });

  it("ignores the opening finger release on a menu item and activates it on a fresh tap", () => {
    vi.useFakeTimers();
    const onPin = vi.fn();
    render(
      <ContextMenu modal={false}>
        <ContextMenuTrigger asChild>
          <button type="button" data-testid="row">
            Thread row
          </button>
        </ContextMenuTrigger>
        <ContextMenuContent aria-label="Thread actions">
          <ContextMenuItem onSelect={onPin}>Pin</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>,
    );
    const row = screen.getByTestId("row");

    touchPointerDown(row);
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });

    const item = screen.getByRole("menuitem", { name: "Pin" });
    fireEvent.pointerUp(item, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
    });
    fireEvent.click(item);
    expect(onPin).not.toHaveBeenCalled();

    touchPointerDown(item, { pointerId: 2 });
    fireEvent.pointerUp(item, {
      pointerId: 2,
      pointerType: "touch",
      button: 0,
    });
    fireEvent.click(item);
    expect(onPin).toHaveBeenCalledOnce();
  });

  it("does not open from a fling-stop touch or when an ancestor scrolls mid-press", () => {
    vi.useFakeTimers();
    const onOpenChange = vi.fn();
    render(
      <div>
        <div data-testid="list">
          <ContextMenu modal={false} onOpenChange={onOpenChange}>
            <ContextMenuTrigger asChild>
              <button type="button" data-testid="row">
                Thread row
              </button>
            </ContextMenuTrigger>
            <ContextMenuContent aria-label="Thread actions">
              <ContextMenuItem>Pin</ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        </div>
        <div data-testid="unrelated" />
      </div>,
    );
    const list = screen.getByTestId("list");
    const row = screen.getByTestId("row");
    const unrelated = screen.getByTestId("unrelated");

    fireEvent.scroll(list);
    act(() => {
      vi.advanceTimersByTime(16);
    });
    touchPointerDown(row);
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(onOpenChange).not.toHaveBeenCalledWith(true);
    fireEvent.pointerUp(row, { pointerId: 1, pointerType: "touch" });

    touchPointerDown(row);
    fireEvent.scroll(list);
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(onOpenChange).not.toHaveBeenCalledWith(true);
    fireEvent.pointerUp(row, { pointerId: 1, pointerType: "touch" });

    touchPointerDown(row);
    fireEvent.scroll(unrelated);
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it("lets only the innermost menu open when nested across separately bundled copies", async () => {
    vi.useFakeTimers();
    const pluginBundleSpecifier = "./context-menu?plugin-bundle";
    const pluginCopy: typeof import("./context-menu") = await import(
      /* @vite-ignore */ pluginBundleSpecifier
    );
    expect(pluginCopy.ContextMenu).not.toBe(ContextMenu);

    const onProjectOpenChange = vi.fn();
    const onThreadOpenChange = vi.fn();
    const ProjectContextMenu = pluginCopy.ContextMenu;
    const ProjectContextMenuTrigger = pluginCopy.ContextMenuTrigger;
    const ProjectContextMenuContent = pluginCopy.ContextMenuContent;
    const ProjectContextMenuItem = pluginCopy.ContextMenuItem;

    render(
      <ProjectContextMenu onOpenChange={onProjectOpenChange}>
        <ProjectContextMenuTrigger asChild>
          <div data-testid="project">
            <span>Project</span>
            <ContextMenu modal={false} onOpenChange={onThreadOpenChange}>
              <ContextMenuTrigger asChild>
                <a href="#thread" data-testid="row">
                  Thread row
                </a>
              </ContextMenuTrigger>
              <ContextMenuContent aria-label="Thread actions">
                <ContextMenuItem>Rename thread</ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          </div>
        </ProjectContextMenuTrigger>
        <ProjectContextMenuContent aria-label="Project actions">
          <ProjectContextMenuItem>Rename project</ProjectContextMenuItem>
        </ProjectContextMenuContent>
      </ProjectContextMenu>,
    );

    touchPointerDown(screen.getByTestId("row"));
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(onThreadOpenChange).toHaveBeenCalledWith(true);
    expect(onProjectOpenChange).not.toHaveBeenCalledWith(true);

    touchPointerDown(screen.getByText("Project"), { pointerId: 2 });
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(onProjectOpenChange).toHaveBeenCalledWith(true);
  });

  it("ignores non-primary touches, mouse pointerDown, and disabled triggers", () => {
    vi.useFakeTimers();
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <ContextMenu modal={false} onOpenChange={onOpenChange}>
        <ContextMenuTrigger asChild>
          <button type="button" data-testid="row">
            Thread row
          </button>
        </ContextMenuTrigger>
        <ContextMenuContent aria-label="Thread actions">
          <ContextMenuItem>Pin</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>,
    );
    const row = screen.getByTestId("row");

    touchPointerDown(row, { isPrimary: false });
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(onOpenChange).not.toHaveBeenCalledWith(true);

    touchPointerDown(row, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(onOpenChange).not.toHaveBeenCalledWith(true);

    rerender(
      <ContextMenu modal={false} onOpenChange={onOpenChange}>
        <ContextMenuTrigger asChild disabled>
          <button type="button" data-testid="row">
            Thread row
          </button>
        </ContextMenuTrigger>
        <ContextMenuContent aria-label="Thread actions">
          <ContextMenuItem>Pin</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>,
    );
    touchPointerDown(row);
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    const event = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
    });
    fireEvent(row, event);
    expect(onOpenChange).not.toHaveBeenCalledWith(true);
    expect(event.defaultPrevented).toBe(false);
  });
});

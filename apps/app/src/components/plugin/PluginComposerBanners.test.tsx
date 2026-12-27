// @vitest-environment jsdom

import { Activity, useEffect, type ReactNode } from "react";
import { act, cleanup, screen } from "@testing-library/react";
import { render } from "@/test/render-with-query-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetPluginSlotStoreForTest,
  setPluginSlotRegistrations,
  type PluginRegistrationSet,
} from "@/lib/plugin-slots";
import { notifyComposerSubmitted } from "@/lib/composer-submissions";
import { ComposerBannersSlot } from "./PluginComposerBanners";
import { resetAllCrashedPluginSlotsForTest } from "./PluginSlotMount";
import {
  createComposerDraftStore,
  PluginComposerViewProvider,
  useOptionalPluginComposerView,
  type ComposerDraftStore,
  type PluginComposerStaticView,
} from "./plugin-composer-host";
import { makePluginRegistrationSet } from "@/test/fixtures/plugins";

function composerView(threadId: string): PluginComposerStaticView {
  return {
    scope: {
      kind: "thread",
      threadId,
      projectId: "proj_test",
      environmentId: null,
    },
    layout: "expanded",
    run: { isRunning: false, isSubmitting: false },
  };
}

function draftStore(text = ""): ComposerDraftStore {
  return createComposerDraftStore({ text, mentions: [], attachments: [] });
}

function inComposer(
  ui: ReactNode,
  view = composerView("t1"),
  draft = draftStore(),
) {
  return (
    <PluginComposerViewProvider view={view} draft={draft}>
      {ui}
    </PluginComposerViewProvider>
  );
}

function registrations(
  composerCustomizations: PluginRegistrationSet["composerCustomizations"],
): PluginRegistrationSet {
  return makePluginRegistrationSet({
    composerCustomizations,
  });
}

beforeEach(() => {
  resetPluginSlotStoreForTest();
  resetAllCrashedPluginSlotsForTest();
});

afterEach(() => {
  cleanup();
  resetPluginSlotStoreForTest();
  resetAllCrashedPluginSlotsForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ComposerBannersSlot", () => {
  it.each(["clear", "submit", "resize", "scope"])(
    "keeps the last visible follow-up row until %s",
    (reset) => {
      let width = 520;
      let height = 42;
      let resize: () => void;
      vi.stubGlobal(
        "ResizeObserver",
        class implements ResizeObserver {
          constructor(callback: ResizeObserverCallback) {
            resize = () => callback([], this);
          }
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      );
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect",
      ).mockImplementation(function (this: HTMLElement) {
        return new DOMRect(0, 0, width, this.textContent ? height : 0);
      });
      function Suggestion() {
        return useOptionalPluginComposerView()?.draft.isEmpty ? (
          <div>Suggestion</div>
        ) : null;
      }
      setPluginSlotRegistrations(
        "suggestions",
        registrations([
          {
            id: "follow-up",
            banners: [
              { id: "suggest", chrome: "bare", component: Suggestion },
              { id: "other", component: () => <div>Other card</div> },
            ],
          },
        ]),
      );
      const draft = draftStore();
      const renderSlot = (thread = "t1", hidden = false) => (
        <Activity mode={hidden ? "hidden" : "visible"}>
          {inComposer(
            <ComposerBannersSlot reserveOnInput={draft} />,
            composerView(thread),
            draft,
          )}
        </Activity>
      );
      const view = render(renderSlot());
      const row = screen.getByText("Suggestion").parentElement;
      height = 87.5;
      act(() => resize());
      const type = (text: string) =>
        act(() => draft.setDraft({ ...draft.getCurrent(), text }));
      type("x");
      expect(screen.queryByText("Suggestion")).toBeNull();
      expect(row?.style.minHeight).toBe("87.5px");
      expect(
        screen.getByText("Other card").closest("section")?.parentElement?.style
          .minHeight,
      ).toBe("");
      view.rerender(renderSlot("t1", true));
      view.rerender(renderSlot());
      width = 0;
      act(() => resize());
      width = 520;
      type("xy");
      expect(row?.style.minHeight).toBe("87.5px");
      switch (reset) {
        case "clear":
          type("");
          expect(screen.getByText("Suggestion")).toBeDefined();
          break;
        case "submit":
          act(() => notifyComposerSubmitted(composerView("t1").scope));
          break;
        case "resize":
          width = 400;
          act(() => resize());
          break;
        case "scope":
          view.rerender(renderSlot("t2"));
          expect(row?.isConnected).toBe(false);
          return;
      }
      expect(row?.style.minHeight).toBe("");
    },
  );

  it.each([true, false])(
    "holds space while a paused suggestion reloads (immediate input: %s)",
    (typeImmediately) => {
      vi.useFakeTimers();
      try {
        const draft = draftStore();
        let paint: FrameRequestCallback | undefined;
        vi.stubGlobal(
          "requestAnimationFrame",
          (callback: FrameRequestCallback) => {
            paint = callback;
            return 1;
          },
        );
        let ready = true;
        vi.spyOn(
          HTMLElement.prototype,
          "getBoundingClientRect",
        ).mockImplementation(
          () => new DOMRect(0, 0, ready ? 520 : 0, ready ? 64 : 0),
        );
        setPluginSlotRegistrations(
          "suggestions",
          registrations([
            {
              id: "follow-up",
              banners: [
                {
                  id: "suggest",
                  chrome: "bare",
                  component: () => <div>Suggestion</div>,
                },
              ],
            },
          ]),
        );
        const slot = (hidden: boolean) => (
          <Activity mode={hidden ? "hidden" : "visible"}>
            {inComposer(
              <ComposerBannersSlot reserveOnInput={draft} />,
              composerView("t1"),
              draft,
            )}
          </Activity>
        );
        const view = render(slot(false));
        const row = screen.getByText("Suggestion").parentElement;
        view.rerender(slot(true));
        ready = false;
        view.rerender(slot(false));
        act(() => vi.advanceTimersByTime(800));
        expect(row?.style.minHeight).toBe("64px");
        act(() => paint?.(performance.now()));
        if (typeImmediately)
          act(() => draft.setDraft({ ...draft.getCurrent(), text: "x" }));
        act(() => vi.advanceTimersByTime(1000));
        expect(row?.style.minHeight).toBe(typeImmediately ? "64px" : "");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("collapses only the crashing banner", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    function Crash(): never {
      throw new Error("banner exploded");
    }
    setPluginSlotRegistrations(
      "isolated-plugin",
      registrations([
        {
          id: "isolation",
          banners: [
            { id: "broken", component: Crash },
            { id: "healthy", component: () => <div>healthy banner</div> },
          ],
        },
      ]),
    );

    render(inComposer(<ComposerBannersSlot />));

    expect(screen.queryByText("plugin isolated-plugin crashed")).toBeNull();
    expect(screen.getByText("healthy banner")).toBeDefined();
  });

  it("remounts banners when the scope identity changes", () => {
    const mounted = vi.fn();
    const unmounted = vi.fn();
    function StatefulBanner() {
      useEffect(() => {
        mounted();
        return unmounted;
      }, []);
      return <div>stateful banner</div>;
    }
    setPluginSlotRegistrations(
      "stateful-plugin",
      registrations([
        {
          id: "stateful",
          banners: [{ id: "banner", component: StatefulBanner }],
        },
      ]),
    );

    const draft = draftStore();
    const view = render(
      inComposer(<ComposerBannersSlot />, composerView("t1"), draft),
    );
    view.rerender(
      inComposer(<ComposerBannersSlot />, composerView("t2"), draft),
    );

    expect(mounted).toHaveBeenCalledTimes(2);
    expect(unmounted).toHaveBeenCalledTimes(1);
  });

  it("preserves deterministic plugin and registration ordering", () => {
    setPluginSlotRegistrations(
      "zeta",
      registrations([
        {
          id: "last-plugin",
          banners: [{ id: "z", component: () => <div>zeta</div> }],
        },
      ]),
    );
    setPluginSlotRegistrations(
      "alpha",
      registrations([
        {
          id: "first-registration",
          banners: [
            { id: "a1", component: () => <div>alpha one</div> },
            { id: "a2", component: () => <div>alpha two</div> },
          ],
        },
        {
          id: "second-registration",
          banners: [{ id: "a3", component: () => <div>alpha three</div> }],
        },
      ]),
    );

    render(inComposer(<ComposerBannersSlot />));

    expect(
      screen
        .getAllByText(/^(alpha|zeta)/)
        .map((element) => element.textContent),
    ).toEqual(["alpha one", "alpha two", "alpha three", "zeta"]);
  });
});

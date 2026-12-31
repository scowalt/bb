// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { experimental_makeActionContext } from "@get-bb/plugin/bb-only/testing";
import { fakeService } from "@get-bb/plugin/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin/bb-only/testing/app";
import {
  BrowserAutomation,
  type PreviewFrame,
  type Session,
  type ViewerAction,
} from "./contracts.js";
import { closeLightbox } from "./lightbox-store.js";

const app = await loadPluginApp(() => import("./app"));
const directive = app.messageDirectives[0]!;
const overlay = app.appOverlays[0]!;
type Tab = (typeof app.tabs)[number];
const tab = app.tabs.find(
  (
    registration,
  ): registration is Extract<
    Tab,
    { context: { kind: "thread" }; availability: "action" }
  > =>
    registration.context.kind === "thread" &&
    registration.availability === "action",
)!;

afterEach(() => {
  cleanup();
  closeLightbox();
});

const session: Session = {
  id: "1a12a3f1-12de-4fbb-a011-df0905678757",
  threadId: "thr_1",
  hostId: "host",
  backend: "local",
  profile: "default",
  state: "ready",
  createdAt: 1,
  expiresAt: 4_000_000_000_000,
};
const frame = (
  sequence: number,
  title = "Cart",
  url = "https://shop.test/cart?step=2",
): PreviewFrame => ({
  sequence,
  mimeType: "image/jpeg",
  data: `bytes${sequence}`,
  width: 1280,
  height: 640,
  url,
  title,
  tabs: [{ id: "tab-1", title, url }],
  activeTabId: "tab-1",
});
const hang = () => new Promise<never>(() => {});
const props = (sessionId: string = session.id) => ({
  attributes: { session: sessionId },
  source: `::browser-preview{session="${sessionId}"}`,
  message: { id: "msg_1", threadId: "thr_1", turnId: "turn_1", projectId: "p" },
  openWorkspaceFile: null,
});
const previewInputs = (slot: {
  rpcCalls: { method: string; input: unknown }[];
}) =>
  slot.rpcCalls
    .filter((call) => call.method === "svc.browser-automation.preview")
    .map((call) => call.input);

describe("inline browser preview", () => {
  it("streams frames by resuming from the last sequence", async () => {
    let polls = 0;
    let deliverFirst!: () => void;
    const firstReady = new Promise<void>((resolve) => {
      deliverFirst = resolve;
    });
    let deliverSecond!: () => void;
    const secondReady = new Promise<void>((resolve) => {
      deliverSecond = resolve;
    });
    const slot = renderSlot(directive, props(), {
      services: [
        fakeService(BrowserAutomation, {
          preview: async () => {
            polls += 1;
            if (polls === 1) {
              await firstReady;
              return { session, frame: frame(4) };
            }
            if (polls === 2) {
              await secondReady;
              return { session, frame: frame(5, "Checkout") };
            }
            return hang();
          },
        }),
      ],
    });
    expect(await slot.findByRole("status")).toBeTruthy();
    expect(slot.getByText("Connecting")).toBeTruthy();
    deliverFirst();
    const first = await slot.findByAltText("Live view of Cart");
    expect(first.getAttribute("src")).toBe("data:image/jpeg;base64,bytes4");
    expect(slot.getByText("shop.test/cart")).toBeTruthy();
    expect(slot.getByText("Live")).toBeTruthy();
    deliverSecond();
    const second = await slot.findByAltText(
      "Live view of Checkout",
      {},
      { timeout: 3_000 },
    );
    expect(second.getAttribute("src")).toBe("data:image/jpeg;base64,bytes5");
    await waitFor(() =>
      expect(previewInputs(slot)).toEqual(
        [0, 4, 5].map((afterSequence) => ({
          threadId: "thr_1",
          sessionId: session.id,
          afterSequence,
          size: "thumbnail",
        })),
      ),
    );
  });

  it("gives up on a session it can never read, such as one copied into a fork", async () => {
    vi.useFakeTimers();
    try {
      const slot = renderSlot(directive, props(), {
        services: [
          fakeService(BrowserAutomation, {
            preview: () => {
              throw new Error("Session does not belong to this thread");
            },
          }),
        ],
      });
      for (let attempt = 0; attempt < 8; attempt++)
        await act(() => vi.advanceTimersByTimeAsync(16_000));
      expect(slot.getByText("Unavailable")).toBeTruthy();
      expect(previewInputs(slot)).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("expanded browser preview", () => {
  it("stays open and live when the inline card is paginated out of the timeline", async () => {
    let overlayPolls = 0;
    const card = renderSlot(directive, props(), {
      services: [
        fakeService(BrowserAutomation, {
          preview: () => ({ session, frame: frame(1) }),
        }),
      ],
    });
    const lightbox = renderSlot(
      overlay,
      {},
      {
        services: [
          fakeService(BrowserAutomation, {
            preview: () => {
              overlayPolls += 1;
              return { session, frame: frame(100 + overlayPolls) };
            },
          }),
        ],
      },
    );
    await card.findByAltText("Live view of Cart");
    fireEvent.click(
      card.getByRole("button", { name: "Expand browser preview" }),
    );
    await lightbox.findByRole("dialog");
    card.unmount();
    const before = overlayPolls;
    await waitFor(() => expect(overlayPolls).toBeGreaterThan(before + 1), {
      timeout: 3_000,
    });
    expect(lightbox.getByRole("dialog").querySelector("img")).toBeTruthy();
  });
});

describe("remote browser side panel", () => {
  const tabProps = { threadId: "thr_1", environment: null, params: null };
  const inputBatches = (slot: {
    rpcCalls: { method: string; input: unknown }[];
  }) =>
    slot.rpcCalls
      .filter((call) => call.method === "svc.browser-automation.input")
      .map((call) => {
        const input = call.input as {
          sessionId: string;
          actions: ViewerAction[];
        };
        expect(input.sessionId).toBe(session.id);
        return input.actions;
      });
  const renderViewer = async (input: () => null | Promise<null>) => {
    let polls = 0;
    const slot = renderSlot(tab, tabProps, {
      services: [
        fakeService(BrowserAutomation, {
          list: () => [session],
          preview: () => {
            polls += 1;
            return polls === 1 ? { session, frame: frame(1) } : hang();
          },
          input,
        }),
      ],
    });
    const image = await slot.findByAltText("Live view of Cart");
    vi.spyOn(image, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 10, y: 20, width: 640, height: 400 }),
    );
    const surface = slot.getByRole("application");
    return { slot, surface };
  };
  const pointer = (clientX: number, clientY: number) => ({
    clientX,
    clientY,
    button: 0,
    pointerId: 1,
  });

  it("starts a browser for the thread from the empty state", async () => {
    let finishStart!: (session: Session) => void;
    const slot = renderSlot(tab, tabProps, {
      services: [
        fakeService(BrowserAutomation, {
          list: () => [],
          openForThread: () =>
            new Promise<Session>((resolve) => {
              finishStart = resolve;
            }),
          preview: hang,
        }),
      ],
    });
    fireEvent.click(await slot.findByRole("button", { name: "Start browser" }));
    expect(await slot.findByText("Starting browser…")).toBeTruthy();
    expect(
      slot.rpcCalls.filter(
        (call) => call.method === "svc.browser-automation.openForThread",
      ),
    ).toEqual([
      {
        method: "svc.browser-automation.openForThread",
        input: { threadId: "thr_1" },
      },
    ]);
    act(() => finishStart(session));
    expect(
      await slot.findByRole("toolbar", { name: "Browser controls" }),
    ).toBeTruthy();
  });

  it("starts the browser when launched from the panel menu", async () => {
    const context = experimental_makeActionContext({
      panel: { ...experimental_makeActionContext().panel, openTab: () => true },
    });
    await tab.run?.({ ...context, ...tabProps });
    const slot = renderSlot(tab, tabProps, {
      services: [
        fakeService(BrowserAutomation, {
          list: () => [],
          openForThread: () => session,
          preview: hang,
        }),
      ],
    });
    await waitFor(() =>
      expect(slot.rpcCalls.map((call) => call.method)).toContain(
        "svc.browser-automation.openForThread",
      ),
    );
  });

  it("clicks the remote page at the point under the pointer, ignoring letterboxing", async () => {
    const { slot, surface } = await renderViewer(() => null);
    fireEvent.pointerDown(surface, pointer(110, 110));
    fireEvent.pointerUp(surface, pointer(110, 110));
    await waitFor(() => expect(inputBatches(slot).flat()).toHaveLength(2));
    expect(inputBatches(slot).flat()).toEqual([
      expect.objectContaining({ event: "down", x: 200, y: 100, clickCount: 1 }),
      expect.objectContaining({ event: "up", x: 200, y: 100, clickCount: 1 }),
    ]);
    fireEvent.pointerDown(surface, pointer(15, 30));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(inputBatches(slot).flat()).toHaveLength(2);
  });

  it("keeps one input request in flight and coalesces moves behind it", async () => {
    const replies: (() => void)[] = [];
    const { slot, surface } = await renderViewer(
      () =>
        new Promise<null>((resolve) => {
          replies.push(() => resolve(null));
        }),
    );
    fireEvent.pointerDown(surface, pointer(110, 110));
    await waitFor(() => expect(inputBatches(slot)).toHaveLength(1));
    for (const x of [120, 130, 140])
      fireEvent.pointerMove(surface, pointer(x, 110));
    fireEvent.pointerUp(surface, pointer(140, 110));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(inputBatches(slot)).toHaveLength(1);
    act(() => replies[0]!());
    await waitFor(() => expect(inputBatches(slot)).toHaveLength(2));
    expect(inputBatches(slot)[1]).toEqual([
      expect.objectContaining({ event: "move", x: 260, button: "left" }),
      expect.objectContaining({ event: "up", x: 260 }),
    ]);
  });

  it("opens from the chat card's side panel button", async () => {
    const openTab = vi.fn(() => true);
    const card = renderSlot(directive, props(), {
      services: [
        fakeService(BrowserAutomation, {
          preview: () => ({ session, frame: frame(1) }),
        }),
      ],
      experimental_panel: { openTab },
    });
    fireEvent.click(
      await card.findByRole("button", { name: "Open in side panel" }),
    );
    expect(card.experimental_panelCalls).toEqual([
      {
        method: "openTab",
        options: {
          tab: {
            id: "remote-browser",
            context: { kind: "thread" },
            availability: "action",
          },
        },
      },
    ]);
  });
});

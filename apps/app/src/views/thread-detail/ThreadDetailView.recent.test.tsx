// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import {
  createMemoryRouter,
  MemoryRouter,
  RouterProvider,
} from "react-router-dom";
import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyPromptDraftState } from "@bb/client-core";
import type { ThreadResponse } from "@bb/server-contract";
import { TooltipProvider } from "@bb/shared-ui/tooltip";
import { ScrollPositionKeeper } from "@/components/ui/scroll-position-keeper";
import {
  threadDetailBootstrapQueryKey,
  threadQueryKey,
  threadTimelineQueryKey,
} from "@/hooks/queries/query-keys";
import { getPromptDraftAccessor } from "@/hooks/usePromptDraftStorage";
import { resetPluginSlotStoreForTest } from "@/lib/plugin-slots";
import { getThreadLocationPath } from "@/lib/route-paths";
import { sdk } from "@/lib/sdk";
import { registerComposerPlugin } from "@/test/fixtures/composer-plugin";
import {
  makeThreadResponse,
  makeThreadTimelineResponse,
} from "@/test/fixtures/thread-responses";
import { conversationRow } from "@/test/fixtures/thread-timeline-rows";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import {
  DefaultPaneContextProvider,
  PaneContext,
  usePaneContext,
} from "./PaneContext";
import { ThreadDetailView } from "./ThreadDetailView";

vi.mock("./ThreadDetailHeader", () => ({
  ThreadDetailHeader: ({ thread }: { thread: ThreadResponse }) => (
    <h1>
      {thread.id}
      {thread.lastReadAt === null ? " unread" : ""}
    </h1>
  ),
}));

const projectId = "proj_recent";
function thread(id: string) {
  return makeThreadResponse({
    id,
    projectId,
    lastReadAt: 100,
    latestAttentionAt: 100,
    environmentId: null,
  });
}

function setup() {
  const { queryClient, wrapper: Wrapper } = createQueryClientTestHarness({
    queries: { staleTime: Infinity },
  });
  for (const id of ["A", "B", "C", "D"]) {
    queryClient.setQueryData(threadDetailBootstrapQueryKey(id), thread(id));
    queryClient.setQueryData(threadQueryKey(id), thread(id));
    queryClient.setQueryData(
      threadTimelineQueryKey(id),
      makeThreadTimelineResponse(),
    );
  }
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Wrapper>
      <TooltipProvider>
        <DefaultPaneContextProvider
          paneId="main"
          onRequestClose={null}
          navigateInPane={() => {}}
        >
          {children}
        </DefaultPaneContextProvider>
      </TooltipProvider>
    </Wrapper>
  );
  return { queryClient, wrapper };
}

type PaneMode = "single" | "split" | "maximized" | "disabled";

function ThreadPane({ threadId, mode }: { threadId: string; mode: PaneMode }) {
  const pane = usePaneContext();
  return (
    <PaneContext.Provider
      value={{
        ...pane,
        isSplitPane: mode === "split",
        isMaximized: mode === "maximized",
      }}
    >
      <ThreadDetailView
        surface="pane"
        projectId={projectId}
        threadId={threadId}
        timelineEnabled={mode !== "disabled"}
      />
    </PaneContext.Provider>
  );
}

function openPane(mode: PaneMode = "single") {
  const { queryClient, wrapper } = setup();
  const pane = (threadId: string) => (
    <MemoryRouter>
      <ThreadPane threadId={threadId} mode={mode} />
    </MemoryRouter>
  );
  const view = render(pane("A"), { wrapper });
  return { queryClient, open: (id: string) => view.rerender(pane(id)) };
}

beforeEach(() => {
  fireEvent.keyDown(window);
});

afterEach(() => {
  cleanup();
  getPromptDraftAccessor({ kind: "thread", projectId, threadId: "A" }).setDraft(
    emptyPromptDraftState(),
  );
  resetPluginSlotStoreForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("retains three pages in recency order and connects only the active page's desktop commands", async () => {
  const handlers = new Set<() => boolean>();
  vi.stubGlobal("bbDesktop", {
    onCloseWindowRequest(handler: () => boolean) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  });
  const { wrapper } = setup();
  const path = (threadId: string) =>
    getThreadLocationPath({ projectId, threadId });
  const router = createMemoryRouter(
    [{ path: "*", element: <ThreadDetailView surface="page" /> }],
    { initialEntries: [path("A")] },
  );
  render(<RouterProvider router={router} />, { wrapper });
  const open = (id: string) =>
    act(async () => {
      await router.navigate(path(id));
    });
  const first = screen.getByRole("heading", { name: "A" });
  await open("B");
  expect(first.closest("[inert]")).not.toBeNull();
  expect(screen.getByRole("heading").textContent).toBe("B");
  await open("C");
  await open("A");
  expect(screen.getByRole("heading")).toBe(first);
  await open("D");
  expect(
    screen
      .getAllByRole("heading", { hidden: true })
      .map((node) => node.textContent),
  ).toEqual(["D", "A", "C"]);
  expect(handlers.size).toBe(1);

  await act(async () => {
    await router.navigate(
      getThreadLocationPath({ projectId: "proj_other", threadId: "A" }),
    );
  });
  expect(screen.getByText("Not found")).toBeDefined();
  expect(first.isConnected).toBe(true);
});

it("restores the typed draft into the editor without remounting the prompt stack", async () => {
  await registerComposerPlugin();
  const { open } = openPane();
  const input = () =>
    document.querySelector<TiptapEditorHTMLElement>(
      "#thread-detail-follow-up-composer",
    );
  await waitFor(() => expect(input()?.editor).toBeTruthy());
  const editor = input()?.editor;
  const shell = input()?.closest("[data-promptbox-shell]");
  expect(shell).toBeTruthy();
  act(() => {
    editor?.commands.insertContent("Draft for A");
  });
  expect(input()?.textContent).toBe("Draft for A");
  open("B");
  await waitFor(() => expect(editor?.isDestroyed).toBe(true));
  await waitFor(() => expect(input()?.textContent).toBe(""));
  open("A");
  await waitFor(() => expect(input()?.textContent).toBe("Draft for A"));
  expect(input()?.closest("[data-promptbox-shell]")).toBe(shell);
  expect(
    document.querySelectorAll("#thread-detail-follow-up-composer"),
  ).toHaveLength(1);
});

it("disconnects the hidden pane and opens on new unread messages before marking them read", async () => {
  const markRead = vi.spyOn(sdk.threads, "markRead").mockResolvedValue({
    ...thread("A"),
    lastReadAt: 200,
    latestAttentionAt: 200,
  });
  const restore = vi.spyOn(ScrollPositionKeeper.prototype, "restore");
  const { queryClient, open } = openPane();
  const detail = queryClient
    .getQueryCache()
    .find({ queryKey: threadQueryKey("A") });
  expect(detail?.isActive()).toBe(true);
  open("B");
  expect(detail?.isActive()).toBe(false);
  await act(async () => {
    queryClient.setQueryData(threadQueryKey("A"), {
      ...thread("A"),
      latestAttentionAt: 200,
    });
    queryClient.setQueryData(
      threadTimelineQueryKey("A"),
      makeThreadTimelineResponse({
        maxSeq: 1,
        rows: [
          conversationRow({
            id: "msg_a",
            role: "assistant",
            threadId: "A",
            startedAt: 200,
            createdAt: 200,
            text: "New answer",
          }),
        ],
      }),
    );
    fireEvent.keyDown(window);
  });
  expect(markRead).not.toHaveBeenCalled();
  open("A");
  expect(detail?.isActive()).toBe(true);
  await screen.findByTestId("thread-unread-divider");
  expect(restore).toHaveBeenCalledWith(
    expect.objectContaining({ rowId: "thread-unread-divider" }),
  );
  await waitFor(() => expect(markRead).toHaveBeenCalledTimes(1));
  expect(markRead).toHaveBeenCalledWith(
    expect.objectContaining({ threadId: "A" }),
  );
  open("B");
  open("A");
  expect(screen.queryByTestId("thread-unread-divider")).toBeNull();
});

it("refreshes stale thread data when the original bootstrap observer reconnects", async () => {
  const { queryClient, open } = openPane();
  open("B");
  queryClient.setQueryData(threadDetailBootstrapQueryKey("A"), thread("A"), {
    updatedAt: 1,
  });
  queryClient.setQueryData(threadQueryKey("A"), thread("A"), { updatedAt: 1 });
  const get = vi.spyOn(sdk.threads, "get").mockResolvedValue(thread("A"));
  open("A");
  await waitFor(() =>
    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "A" }),
    ),
  );
});

it("respects manual unread while visible, then reads the same attention on return", async () => {
  const markRead = vi
    .spyOn(sdk.threads, "markRead")
    .mockResolvedValue(thread("A"));
  const { queryClient, open } = openPane();
  queryClient.setQueryData(threadQueryKey("A"), {
    ...thread("A"),
    lastReadAt: null,
  });
  await screen.findByRole("heading", { name: "A unread" });
  expect(markRead).not.toHaveBeenCalled();
  open("B");
  open("A");
  await waitFor(() => expect(markRead).toHaveBeenCalledTimes(1));
});

it.each(["split", "maximized", "disabled"] as const)(
  "does not cache a %s pane",
  (mode) => {
    const { open } = openPane(mode);
    open("B");
    expect(screen.getByRole("heading", { hidden: true }).textContent).toBe("B");
  },
);

// @vitest-environment jsdom

import { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectSelector, type ProjectSelectorOption } from "./ProjectSelector";
import { expectNonmodalPicker } from "@/test/nonmodal-picker";

const PROJECTS = [
  { id: "proj_alpha", name: "Alpha Web" },
  { id: "proj_bravo", name: "Bravo API" },
  { id: "proj_charlie", name: "Charlie Docs" },
  { id: "proj_delta", name: "Delta Mobile" },
  { id: "proj_echo", name: "Echo Infra" },
  { id: "proj_foxtrot", name: "Foxtrot Design" },
] as const;

afterEach(cleanup);

describe("ProjectSelector", () => {
  it("shows the project initial until the selected icon loads and resets it on selection", () => {
    const projects = [
      { id: "sidebar", name: "bb-sidebar", iconUrl: "/sidebar.svg" },
      { id: "dotfiles", name: "dotfiles", iconUrl: "/dotfiles.svg" },
    ];
    function Picker() {
      const [value, setValue] = useState<string | null>("sidebar");
      return (
        <ProjectSelector
          projects={projects}
          value={value}
          onChange={setValue}
        />
      );
    }
    render(<Picker />);
    const trigger = screen.getByRole("button", { name: "Project: bb-sidebar" });
    const initial = () =>
      trigger.querySelector("[data-letter]")?.getAttribute("data-letter");
    const icon = within(trigger).getByAltText<HTMLImageElement>("");
    expect(initial()).toBe("S");
    expect(icon.hidden).toBe(true);
    fireEvent.load(icon);
    expect(icon.hidden).toBe(false);
    expect(initial()).toBeUndefined();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: "dotfiles" }));
    const next = within(trigger).getByAltText<HTMLImageElement>("");
    expect(next.getAttribute("src")).toBe("/dotfiles.svg");
    expect(next.hidden).toBe(true);
    expect(initial()).toBe("D");
    fireEvent.error(next);
    expect(trigger.querySelector("img")).toBeNull();
    expect(initial()).toBe("D");
  });

  it("requests an icon only when its row comes into view", () => {
    const reveal = new Map<Element, () => void>();
    vi.stubGlobal(
      "IntersectionObserver",
      class extends IntersectionObserver {
        override readonly thresholds = [0];
        constructor(private readonly notify: IntersectionObserverCallback) {
          super(notify);
        }
        override observe(target: Element) {
          reveal.set(target, () => {
            const rect = target.getBoundingClientRect();
            this.notify(
              [
                {
                  target,
                  isIntersecting: true,
                  intersectionRatio: 1,
                  time: 0,
                  boundingClientRect: rect,
                  intersectionRect: rect,
                  rootBounds: null,
                },
              ],
              this,
            );
          });
        }
      },
    );
    try {
      render(
        <ProjectSelector
          projects={[
            { id: "sidebar", name: "bb-sidebar", iconUrl: "/sidebar.svg" },
            { id: "other", name: "other", iconUrl: "/other.svg" },
          ]}
          value={null}
          allowNoProject
          onChange={vi.fn()}
          defaultOpen
        />,
      );
      const row = screen.getByRole("option", { name: "bb-sidebar" });
      const mark = row.querySelector('[data-letter="S"]');
      expect(mark?.getAttribute("aria-hidden")).toBe("true");
      expect(document.querySelector("[cmdk-item] img")).toBeNull();
      act(() => {
        if (mark) reveal.get(mark)?.();
      });
      const icon = within(row).getByAltText<HTMLImageElement>("");
      expect(icon.getAttribute("src")).toBe("/sidebar.svg");
      fireEvent.load(icon);
      expect(icon.hidden).toBe(false);
      expect(document.querySelectorAll("[cmdk-item] img")).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps folders for stock options and uses initials without making a request for disabled icons", () => {
    render(
      <ProjectSelector
        projects={[
          { id: "stock", name: "stock" },
          { id: "sidebar", name: "bb-sidebar", iconUrl: null },
        ]}
        value="sidebar"
        onChange={vi.fn()}
        defaultOpen
      />,
    );
    const trigger = screen.getByRole("button", { name: "Project: bb-sidebar" });
    expect(trigger.querySelector('[data-letter="S"]')).not.toBeNull();
    expect(trigger.querySelector("img")).toBeNull();
    const row = screen.getByRole("option", { name: "stock" });
    expect(row.querySelector('[data-icon="Folder"]')).not.toBeNull();
  });

  it("keeps the page interactive and closes when focus leaves", async () => {
    render(
      <ProjectSelector projects={PROJECTS} value={null} onChange={vi.fn()} />,
    );
    const trigger = screen.getByRole("button", { name: /^Project/ });
    await expectNonmodalPicker({
      trigger,
      open: () => fireEvent.click(trigger),
      content: () =>
        screen.queryByRole("combobox", { name: "Search projects" }),
    });
  });

  it("selects a searched project and returns to all projects without falling back to the first project", () => {
    function Picker() {
      const [value, setValue] = useState<string | null>("all");
      return (
        <ProjectSelector
          projects={PROJECTS}
          value={value}
          onChange={setValue}
          allProjectsValue="all"
          variant="outline"
          defaultOpen
          modal={false}
        />
      );
    }
    render(<Picker />);
    expect(
      screen.getByRole("button", { name: "Project: All projects" }),
    ).toBeTruthy();
    fireEvent.change(
      screen.getByRole("combobox", { name: "Search projects" }),
      {
        target: { value: "Charlie" },
      },
    );
    fireEvent.keyDown(
      screen.getByRole("combobox", { name: "Search projects" }),
      {
        key: "Enter",
      },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Project: Charlie Docs" }),
    );
    fireEvent.click(screen.getByRole("option", { name: "All projects" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Project: All projects" }),
    );
    expect(
      screen
        .getByRole("option", { name: "All projects" })
        .getAttribute("aria-current"),
    ).toBe("true");
  });

  it("reflects choosing no project in both trigger labels and its accessible name", () => {
    function Picker() {
      const [value, setValue] = useState<string | null>("proj_alpha");
      return (
        <ProjectSelector
          projects={PROJECTS}
          value={value}
          onChange={setValue}
          allowNoProject
          defaultOpen
          modal={false}
        />
      );
    }
    render(<Picker />);
    fireEvent.click(
      screen.getByRole("option", { name: "Don't work in a project" }),
    );
    const trigger = screen.getByRole("button", { name: "Project: No project" });
    expect(trigger.querySelector('[data-icon="FolderMinus"]')).not.toBeNull();
    expect(
      trigger.querySelector("[data-promptbox-full-label]")?.textContent,
    ).toBe("No project");
    expect(
      trigger.querySelector("[data-promptbox-compact-label]")?.textContent,
    ).toBe("No project");
    fireEvent.click(trigger);
    expect(
      screen
        .getByRole("option", { name: "Don't work in a project" })
        .getAttribute("aria-current"),
    ).toBe("true");
  });

  it.each([
    {
      allowNoProject: false,
      value: null,
      projects: [],
      label: "Work in a project",
    },
    {
      allowNoProject: true,
      value: "missing",
      projects: PROJECTS,
      label: "Work in a project",
    },
    {
      allowNoProject: false,
      value: null,
      projects: PROJECTS,
      label: "Alpha Web",
    },
    {
      allowNoProject: true,
      value: null,
      projects: PROJECTS,
      label: "Loading projects…",
      isLoading: true,
    },
  ])(
    "preserves unresolved and loading labels: $label",
    ({ label, ...props }) => {
      render(<ProjectSelector {...props} onChange={() => {}} />);
      expect(
        screen.getByRole("button", { name: `Project: ${label}` }),
      ).toBeTruthy();
    },
  );

  it("exposes the current project separately from keyboard highlight", () => {
    render(
      <ProjectSelector
        projects={PROJECTS}
        value="proj_charlie"
        onChange={() => {}}
        defaultOpen
        modal={false}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Project: Charlie Docs" }),
    ).toBeTruthy();
    const search = screen.getByRole("combobox", { name: "Search projects" });
    const alpha = screen.getByRole("option", { name: "Alpha Web" });
    const bravo = screen.getByRole("option", { name: "Bravo API" });
    const charlie = screen.getByRole("option", { name: "Charlie Docs" });
    expect(screen.queryByRole("option", { selected: true })).toBeNull();
    expect(charlie.getAttribute("aria-selected")).toBe("false");
    expect(charlie.getAttribute("aria-current")).toBe("true");

    fireEvent.keyDown(search, { key: "ArrowDown" });

    expect(alpha.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(search, { key: "ArrowDown" });

    expect(bravo.getAttribute("aria-selected")).toBe("true");
    expect(charlie.getAttribute("aria-current")).toBe("true");
  });

  it("fuzzy-matches project names case-insensitively and selects the match", () => {
    const onChange = vi.fn();
    render(
      <ProjectSelector
        projects={PROJECTS}
        value="proj_alpha"
        onChange={onChange}
        defaultOpen
        modal={false}
      />,
    );

    fireEvent.change(
      screen.getByRole("combobox", { name: "Search projects" }),
      { target: { value: "CD" } },
    );

    expect(screen.queryByRole("option", { name: "Alpha Web" })).toBeNull();
    expect(screen.getByRole("option", { name: "Charlie Docs" })).toBeTruthy();
    fireEvent.keyDown(
      screen.getByRole("combobox", { name: "Search projects" }),
      { key: "Enter" },
    );

    expect(onChange).toHaveBeenCalledWith("proj_charlie");
    expect(screen.queryByRole("dialog", { name: "Project" })).toBeNull();
  });

  it("keeps keyboard selection for short project lists", () => {
    const onChange = vi.fn();
    render(
      <ProjectSelector
        projects={PROJECTS.slice(0, 5)}
        value="proj_alpha"
        onChange={onChange}
        defaultOpen
        modal={false}
      />,
    );

    const command = document.querySelector<HTMLElement>("[cmdk-root]");
    expect(command).not.toBeNull();
    expect(document.activeElement).toBe(command);

    if (command === null) return;
    expect(screen.queryByRole("option", { selected: true })).toBeNull();
    fireEvent.keyDown(command, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(command, { key: "ArrowDown" });
    fireEvent.keyDown(command, { key: "Enter" });

    expect(onChange).toHaveBeenCalledWith("proj_alpha");
  });

  it("keeps project actions visible and resets search after closing", () => {
    const onCreate = vi.fn();
    render(
      <ProjectSelector
        projects={PROJECTS}
        value={null}
        onChange={() => {}}
        allowNoProject
        createProject={{ onCreate }}
        defaultOpen
        modal={false}
      />,
    );

    expect(
      screen
        .getByRole("option", { name: "Don't work in a project" })
        .getAttribute("aria-current"),
    ).toBe("true");
    fireEvent.change(
      screen.getByRole("combobox", { name: "Search projects" }),
      { target: { value: "missing" } },
    );

    expect(screen.getByText("No projects found")).toBeTruthy();
    expect(screen.getByRole("option", { name: "New project" })).toBeTruthy();
    expect(
      screen.getByRole("option", { name: "Don't work in a project" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("option", { name: "New project" }));
    expect(onCreate).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole("button", { name: "Project: No project" }),
    );
    expect(
      screen.getByRole<HTMLInputElement>("combobox", {
        name: "Search projects",
      }).value,
    ).toBe("");
    expect(screen.getByRole("option", { name: "Alpha Web" })).toBeTruthy();
    expect(screen.queryByRole("option", { selected: true })).toBeNull();
  });

  it("keeps the search fixed while the project results scroll", () => {
    render(
      <ProjectSelector
        projects={Array.from({ length: 20 }, (_, index) => ({
          id: `proj_${index}`,
          name: `Project ${index}`,
        }))}
        value="proj_0"
        onChange={() => {}}
        defaultOpen
        modal={false}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Project" });
    expect(dialog.className).toContain(
      "max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-0.5rem))]",
    );
    expect(dialog.className).toContain("overflow-hidden");

    const list = screen
      .getByRole("group", { name: "Project" })
      .querySelector<HTMLElement>(".overflow-y-auto");
    expect(list).not.toBeNull();
    expect(list?.className).toContain("overflow-y-auto");
    expect(list?.className).toContain("overscroll-contain");

    if (list === null) return;
    list.scrollTop = 120;
    fireEvent.change(
      screen.getByRole("combobox", { name: "Search projects" }),
      { target: { value: "Project 19" } },
    );
    expect(list.scrollTop).toBe(0);
  });

  it("reads the no-project option and its trigger as the label and icon it is given", () => {
    function Picker() {
      const [value, setValue] = useState<string | null>("proj_alpha");
      return (
        <ProjectSelector
          projects={PROJECTS}
          value={value}
          onChange={setValue}
          allowNoProject
          noProjectLabel="Agent chooses"
          noProjectIcon="FolderSearch"
          defaultOpen
          modal={false}
        />
      );
    }
    render(<Picker />);

    expect(
      screen.queryByRole("option", { name: "Don't work in a project" }),
    ).toBeNull();
    const option = screen.getByRole("option", { name: "Agent chooses" });
    expect(option.querySelector('[data-icon="FolderSearch"]')).not.toBeNull();
    expect(option.querySelector('[data-icon="FolderMinus"]')).toBeNull();
    fireEvent.click(option);

    const trigger = screen.getByRole("button", {
      name: "Project: Agent chooses",
    });
    expect(
      ["full", "compact"].map(
        (layout) =>
          trigger.querySelector(`[data-promptbox-${layout}-label]`)
            ?.textContent,
      ),
    ).toEqual(["Agent chooses", "Agent chooses"]);
    expect(trigger.querySelector('[data-icon="FolderSearch"]')).not.toBeNull();
    fireEvent.click(trigger);
    expect(
      screen
        .getByRole("option", { name: "Agent chooses" })
        .getAttribute("aria-current"),
    ).toBe("true");
  });

  describe("recent-first menu", () => {
    const NOW = new Date("2026-12-12T12:00:00Z").getTime();
    const MINUTE = 60_000;
    const HOUR = 60 * MINUTE;
    const DAY = 24 * HOUR;
    const SKYLINE_FOLDERS = ["/home/scowalt/Code/skyline"];
    const SCOTT_PROJECTS: readonly ProjectSelectorOption[] = [
      { id: "bb", name: "bb", lastStartedAt: NOW - 4 * DAY },
      { id: "bb-next", name: "bb-plugin-next-prompt" },
      { id: "dataline", name: "dataline", lastStartedAt: NOW - 3 * DAY },
      {
        id: "finance",
        name: "finance",
        folders: ["/home/ScoBot/ScoBot/finance"],
      },
      { id: "fitness", name: "fitness", lastStartedAt: NOW - 5 * MINUTE },
      { id: "food", name: "food", lastStartedAt: NOW - 2 * DAY },
      {
        id: "mission",
        name: "mission-control",
        lastStartedAt: NOW - 3 * HOUR,
      },
      { id: "nailbiter", name: "nailbiter", lastStartedAt: NOW - 8 * DAY },
      {
        id: "scobot",
        name: "ScoBot",
        folders: ["/home/ScoBot/ScoBot"],
        lastStartedAt: NOW - 1 * DAY,
      },
      { id: "skyline-upper", name: "Skyline", folders: SKYLINE_FOLDERS },
      { id: "skyline-lower", name: "skyline", folders: SKYLINE_FOLDERS },
      { id: "travel", name: "travel", lastStartedAt: NOW - 20 * DAY },
    ];

    function renderMenu(
      projects: readonly ProjectSelectorOption[] = SCOTT_PROJECTS,
      onChange: (projectId: string | null) => void = vi.fn(),
    ) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW);
      render(
        <ProjectSelector
          projects={projects}
          value="finance"
          onChange={onChange}
          allowNoProject
          defaultOpen
          modal={false}
        />,
      );
      return screen.getByRole("combobox", { name: "Search projects" });
    }

    function rowNames(group: string): string[] {
      return within(screen.getByRole("group", { name: group }))
        .getAllByRole("option")
        .map((option) => option.textContent ?? "");
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it("opens on the six newest projects with their age and digit, then every other project once", () => {
      renderMenu();

      expect(rowNames("Recent")).toEqual([
        "fitness5m1",
        "mission-control3h2",
        "ScoBot1d3",
        "food2d4",
        "dataline3d5",
        "bb4d6",
      ]);
      expect(rowNames("All projects")).toEqual([
        "bb-plugin-next-prompt",
        "finance",
        "nailbiter",
        "Skyline",
        "skyline",
        "travel",
      ]);
      expect(
        screen.getByRole("option", { name: "Don't work in a project" }),
      ).toBeTruthy();
    });

    it("picks a recent project with its digit and ignores digits it has no row for", () => {
      const onChange = vi.fn();
      const search = renderMenu(SCOTT_PROJECTS.slice(0, 7), onChange);

      fireEvent.keyDown(search, { key: "6" });
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.keyDown(search, { key: "2", metaKey: true });
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.keyDown(search, { key: "2" });

      expect(onChange).toHaveBeenCalledExactlyOnceWith("mission");
      expect(screen.queryByRole("combobox")).toBeNull();
    });

    it("searches digits once the search box has text", () => {
      const onChange = vi.fn();
      const search = renderMenu(
        [...SCOTT_PROJECTS, { id: "p2", name: "project 2" }],
        onChange,
      );

      fireEvent.change(search, { target: { value: "project " } });
      fireEvent.keyDown(search, { key: "2" });
      fireEvent.change(search, { target: { value: "project 2" } });

      expect(onChange).not.toHaveBeenCalled();
      expect(screen.getByRole("option", { name: "project 2" })).toBeTruthy();
      expect(screen.queryByRole("group", { name: "Recent" })).toBeNull();
    });

    it("finds both skyline projects by their folder, with the folder shown", () => {
      const search = renderMenu();

      fireEvent.change(search, { target: { value: "code/sky" } });

      expect(
        screen.getAllByRole("option").map((option) => option.textContent),
      ).toEqual([
        "SkylineCode/skyline",
        "skylineCode/skyline",
        "Don't work in a project",
      ]);
    });

    it("matches only the last two folder segments", () => {
      const search = renderMenu();

      fireEvent.change(search, { target: { value: "home" } });

      expect(screen.getByText("No projects found")).toBeTruthy();
    });

    it("ranks name matches above folder-only matches", () => {
      const search = renderMenu([
        {
          id: "notes",
          name: "notes",
          folders: ["/home/scowalt/Code/finance-notes"],
        },
        { id: "finance", name: "finance", folders: ["/srv/ledger"] },
        ...SCOTT_PROJECTS.filter(({ id }) => id !== "finance").slice(0, 5),
      ]);

      fireEvent.change(search, { target: { value: "financ" } });

      expect(
        screen
          .getAllByRole("option")
          .slice(0, 2)
          .map((option) => option.textContent),
      ).toEqual(["financesrv/ledger", "notesCode/finance-notes"]);
    });

    it.each([
      [
        "no project carries a start time",
        PROJECTS.map(({ id, name }) => ({ id, name })),
      ],
      [
        "only folders are given",
        PROJECTS.map(({ id, name }) => ({ id, name, folders: ["/a/b"] })),
      ],
    ])("keeps today's flat menu when %s", (_label, projects) => {
      renderMenu(projects);

      expect(screen.queryByRole("group", { name: "Recent" })).toBeNull();
      expect(rowNames("Project")).toEqual(
        PROJECTS.map(({ name }) => expect.stringContaining(name)),
      );
    });
  });
});

import { describe, expect, it } from "vitest";
import {
  buildProjectSelectorOptions,
  projectLastStartedAt,
  type ProjectRecencyThread,
} from "./project-recency";

function thread(
  projectId: string,
  createdAt: number,
  overrides: Partial<ProjectRecencyThread> = {},
): ProjectRecencyThread {
  return {
    projectId,
    createdAt,
    parentThreadId: null,
    originKind: null,
    originPluginId: null,
    ...overrides,
  };
}

describe("projectLastStartedAt", () => {
  it("keeps the newest thread of each project", () => {
    const result = projectLastStartedAt([
      thread("bb", 100),
      thread("fitness", 300),
      thread("bb", 200),
      thread("fitness", 50),
    ]);
    expect(Object.fromEntries(result)).toEqual({ bb: 200, fitness: 300 });
  });

  it("ignores subagent children, forks, and threads that plugins or automations start", () => {
    const result = projectLastStartedAt([
      thread("bb", 100),
      thread("bb", 900, { parentThreadId: "thr_parent" }),
      thread("bb", 800, { originKind: "fork" }),
      thread("bb", 700, { originPluginId: "automations" }),
      thread("travel", 600, { originKind: "fork" }),
    ]);
    expect(Object.fromEntries(result)).toEqual({ bb: 100 });
  });

  it("counts archived threads the same as active ones", () => {
    const result = projectLastStartedAt([
      thread("fitness", 100),
      thread("fitness", 500),
    ]);
    expect(result.get("fitness")).toBe(500);
  });
});

describe("buildProjectSelectorOptions", () => {
  const projects = [
    { id: "travel", name: "travel", sources: [] },
    {
      id: "skyline",
      name: "skyline",
      sources: [{ path: "/home/scowalt/Code/skyline" }],
    },
    {
      id: "Skyline",
      name: "Skyline",
      sources: [{ path: "/home/scowalt/Code/skyline" }],
    },
    { id: "bb", name: "bb", sources: [{ path: "/home/scowalt/Code/bb" }] },
    { id: "fitness", name: "fitness", sources: [] },
  ];

  it("uses the sidebar icon route only when enabled and encodes the project id", () => {
    const project = { id: "proj_a+b&c", name: "bb-sidebar", sources: [] };
    expect(
      buildProjectSelectorOptions([project], [], {
        sidebarIconsEnabled: true,
      })[0]?.iconUrl,
    ).toBe(
      "/api/v1/plugins/bb-sidebar/http/project-icon?projectId=proj_a%2Bb%26c&revision=0",
    );
    expect(
      buildProjectSelectorOptions([project], [], {
        sidebarIconsEnabled: false,
      })[0]?.iconUrl,
    ).toBeNull();
  });

  it("lists projects A to Z regardless of case, with their folders", () => {
    const options = buildProjectSelectorOptions(projects, [], {
      sidebarIconsEnabled: false,
    });

    expect(options.map((option) => option.name)).toEqual([
      "bb",
      "fitness",
      "skyline",
      "Skyline",
      "travel",
    ]);
    expect(options.find((option) => option.id === "bb")?.folders).toEqual([
      "/home/scowalt/Code/bb",
    ]);
    expect(options.every((option) => option.lastStartedAt === undefined)).toBe(
      true,
    );
  });

  it("keeps a project whose only recent thread is archived in the recent group", () => {
    const activeThreads = [thread("bb", 100)];
    const archivedThreads = [thread("fitness", 500)];

    const options = buildProjectSelectorOptions(
      projects,
      [...activeThreads, ...archivedThreads],
      { sidebarIconsEnabled: false },
    );

    expect(
      Object.fromEntries(
        options.flatMap((option) =>
          option.lastStartedAt === undefined
            ? []
            : [[option.id, option.lastStartedAt]],
        ),
      ),
    ).toEqual({ bb: 100, fitness: 500 });
  });

  it("ignores threads of projects that are not offered", () => {
    const options = buildProjectSelectorOptions(
      projects,
      [thread("personal", 900)],
      { sidebarIconsEnabled: false },
    );

    expect(options.map((option) => option.id)).not.toContain("personal");
    expect(options.every((option) => option.lastStartedAt === undefined)).toBe(
      true,
    );
  });
});

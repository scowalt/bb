import type { ThreadListEntry } from "@bb/domain";
import type { ProjectSelectorOption } from "./ProjectSelector";

export type ProjectRecencyThread = Pick<
  ThreadListEntry,
  "projectId" | "createdAt" | "parentThreadId" | "originKind" | "originPluginId"
>;

export function projectLastStartedAt(
  threads: Iterable<ProjectRecencyThread>,
): ReadonlyMap<string, number> {
  const lastStartedAt = new Map<string, number>();
  for (const thread of threads) {
    if (
      thread.parentThreadId !== null ||
      thread.originKind !== null ||
      thread.originPluginId !== null
    ) {
      continue;
    }
    const known = lastStartedAt.get(thread.projectId);
    if (known === undefined || thread.createdAt > known) {
      lastStartedAt.set(thread.projectId, thread.createdAt);
    }
  }
  return lastStartedAt;
}

interface ProjectForSelector {
  id: string;
  name: string;
  sources: readonly { path: string }[];
}

export function buildProjectSelectorOptions(
  projects: readonly ProjectForSelector[],
  threads: Iterable<ProjectRecencyThread>,
  { sidebarIconsEnabled }: { sidebarIconsEnabled: boolean },
): ProjectSelectorOption[] {
  const lastStartedAt = projectLastStartedAt(threads);
  return projects
    .map((project): ProjectSelectorOption => {
      const started = lastStartedAt.get(project.id);
      return {
        id: project.id,
        name: project.name,
        iconUrl: sidebarIconsEnabled
          ? `/api/v1/plugins/bb-sidebar/http/project-icon?${new URLSearchParams({ projectId: project.id, revision: "0" })}`
          : null,
        folders: project.sources.map((source) => source.path),
        ...(started === undefined ? {} : { lastStartedAt: started }),
      };
    })
    .sort(
      (left, right) =>
        left.name.localeCompare(right.name, undefined, {
          sensitivity: "base",
        }) || left.name.localeCompare(right.name),
    );
}

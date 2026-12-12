import type { Projects, Storage } from "@get-bb/plugin";
import type { EnvironmentProviders } from "@get-bb/plugin/experimental";
import type { ServerContext } from "@get-bb/plugin/server";
import { z } from "zod";
import type { ProjectWorktreeSettingsStatus } from "./contract.js";

type DisabledProjectsContext = ServerContext<
  readonly [typeof EnvironmentProviders, typeof Projects, typeof Storage]
>;

const DISABLED_PROJECTS_KEY = "disabled-projects";
const PERSONAL_PROJECT_ID = "proj_personal";

const disabledProjectsKvSchema = z.array(z.string().min(1));

export const disabledProjectSummarySchema = z
  .object({
    projectId: z.string().min(1),
    projectName: z.string(),
  })
  .strict();

export const disabledProjectsListSchema = z
  .object({
    disabled: z.array(disabledProjectSummarySchema),
  })
  .strict();
export type DisabledProjectsList = z.infer<typeof disabledProjectsListSchema>;

export const projectWorktreeToggleResultSchema = z
  .object({
    projectId: z.string().min(1),
    projectName: z.string(),
    worktreesEnabled: z.boolean(),
    disabled: z.array(disabledProjectSummarySchema),
  })
  .strict();
export type ProjectWorktreeToggleResult = z.infer<
  typeof projectWorktreeToggleResultSchema
>;

export interface DisabledProjects {
  isDisabled(projectId: string): boolean;
  listDisabledIds(): string[];
  status(): Promise<ProjectWorktreeSettingsStatus>;
  setEnabled(
    projectId: string,
    enabled: boolean,
  ): Promise<ProjectWorktreeSettingsStatus>;
}

export async function createDisabledProjects(args: {
  ctx: DisabledProjectsContext;
  onDisableProject(projectId: string): Promise<void>;
  onChange(): void;
}): Promise<DisabledProjects> {
  const { ctx, onDisableProject, onChange } = args;
  const stored = disabledProjectsKvSchema.safeParse(
    await ctx.storage.kv.get<unknown>(DISABLED_PROJECTS_KEY),
  );
  const disabled = new Set(stored.success ? stored.data : []);
  let queue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  }

  function listDisabledIds(): string[] {
    return [...disabled].sort((left, right) => left.localeCompare(right));
  }

  async function status(): Promise<ProjectWorktreeSettingsStatus> {
    const projects = await ctx.projects.list();
    return {
      projects: projects.map((project) => ({
        projectId: project.id,
        projectName: project.name,
        worktreesEnabled: !disabled.has(project.id),
      })),
    };
  }

  return {
    isDisabled(projectId) {
      return disabled.has(projectId);
    },
    listDisabledIds,
    status,
    setEnabled(projectId, enabled) {
      return enqueue(async () => {
        if (projectId === PERSONAL_PROJECT_ID) {
          throw new Error("Personal does not use git worktrees.");
        }
        const project = await ctx.projects.get(projectId);
        if (project.kind === "personal") {
          throw new Error("Personal does not use git worktrees.");
        }
        const next = new Set(disabled);
        if (enabled) next.delete(projectId);
        else next.add(projectId);
        await ctx.storage.kv.set(
          DISABLED_PROJECTS_KEY,
          [...next].sort((left, right) => left.localeCompare(right)),
        );
        if (enabled) disabled.delete(projectId);
        else disabled.add(projectId);
        if (!enabled) {
          await onDisableProject(projectId);
        }
        await ctx.environmentProviders.recheck();
        onChange();
        return status();
      });
    },
  };
}

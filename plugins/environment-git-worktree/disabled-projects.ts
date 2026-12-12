import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { DISABLED_PROJECTS_CHANGED_CHANNEL } from "./channels.js";

const DISABLED_PROJECTS_KEY = "disabled-projects";
const PERSONAL_PROJECT_ID = "proj_personal";

const disabledProjectsKvSchema = z.array(z.string().min(1));

export const projectWorktreeSettingsStatusSchema = z
  .object({
    projects: z.array(
      z
        .object({
          projectId: z.string().min(1),
          projectName: z.string(),
          worktreesEnabled: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();
export type ProjectWorktreeSettingsStatus = z.infer<
  typeof projectWorktreeSettingsStatusSchema
>;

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
  bb: BbPluginApi;
  onDisableProject(projectId: string): Promise<void>;
}): Promise<DisabledProjects> {
  const { bb, onDisableProject } = args;
  const stored = disabledProjectsKvSchema.safeParse(
    await bb.storage.kv.get<unknown>(DISABLED_PROJECTS_KEY),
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
    const projects = await bb.sdk.projects.list({ includePersonal: false });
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
        const project = await bb.sdk.projects.get({ projectId });
        if (project.kind === "personal") {
          throw new Error("Personal does not use git worktrees.");
        }
        const next = new Set(disabled);
        if (enabled) next.delete(projectId);
        else next.add(projectId);
        await bb.storage.kv.set(
          DISABLED_PROJECTS_KEY,
          [...next].sort((left, right) => left.localeCompare(right)),
        );
        if (enabled) disabled.delete(projectId);
        else disabled.add(projectId);
        if (!enabled) {
          await onDisableProject(projectId);
        }
        await bb.experimental_environments.recheck();
        bb.realtime.publish(DISABLED_PROJECTS_CHANGED_CHANNEL, {});
        return status();
      });
    },
  };
}

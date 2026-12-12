import { useEffect, useRef, useState } from "react";
import {
  SettingsList,
  SettingsListItem,
  SettingsListMessage,
} from "@bb/shared-ui/settings-section";
import { Switch } from "@bb/shared-ui/switch";
import { useObserve, useService } from "@get-bb/plugin/app";
import { Worktrees, type ProjectWorktreeSettingsStatus } from "./contract.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function ProjectWorktreesSettingsContent(props: {
  status: ProjectWorktreeSettingsStatus | null;
  error: string | null;
  saving: ReadonlySet<string>;
  onToggle(projectId: string, enabled: boolean): void;
}) {
  const { status, error, saving, onToggle } = props;
  return (
    <div className="w-full space-y-2">
      <SettingsList label="Worktrees" dividers={false}>
        {status === null ? (
          <SettingsListMessage tone={error === null ? "muted" : "error"}>
            {error ?? "Loading projects…"}
          </SettingsListMessage>
        ) : status.projects.length === 0 ? (
          <SettingsListMessage>No projects yet.</SettingsListMessage>
        ) : (
          status.projects.map((project) => (
            <SettingsListItem
              key={project.projectId}
              title={project.projectName}
              control={
                <Switch
                  aria-label={`${project.projectName} worktrees`}
                  checked={project.worktreesEnabled}
                  disabled={saving.has(project.projectId)}
                  onCheckedChange={(enabled) => {
                    onToggle(project.projectId, enabled);
                  }}
                />
              }
            />
          ))
        )}
      </SettingsList>
      {status !== null && error !== null ? (
        <p className="text-xs text-destructive-text" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function ProjectWorktreesSettings() {
  const client = useService(Worktrees);
  const projects = useObserve(client.projectWorktreeSettings({}));
  const [status, setStatus] = useState<ProjectWorktreeSettingsStatus | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  const activeRef = useRef(true);

  useEffect(() => {
    if (projects.status === "ready") {
      setStatus(projects.data);
      setError(null);
    } else if (projects.status === "error") {
      setError(errorMessage(projects.error));
    }
  }, [projects]);

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  async function toggle(projectId: string, enabled: boolean): Promise<void> {
    setSaving((current) => new Set(current).add(projectId));
    setError(null);
    try {
      const updated = await client.setProjectWorktreesEnabled({
        projectId,
        enabled,
      });
      if (activeRef.current) setStatus(updated);
    } catch (saveError) {
      if (activeRef.current) setError(errorMessage(saveError));
    } finally {
      if (activeRef.current)
        setSaving((current) => {
          const remaining = new Set(current);
          remaining.delete(projectId);
          return remaining;
        });
    }
  }

  return (
    <ProjectWorktreesSettingsContent
      status={status}
      error={error}
      saving={saving}
      onToggle={(projectId, enabled) => {
        void toggle(projectId, enabled);
      }}
    />
  );
}

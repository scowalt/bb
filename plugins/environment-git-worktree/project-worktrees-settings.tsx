import { useCallback, useEffect, useRef, useState } from "react";
import {
  SettingsList,
  SettingsListItem,
  SettingsListMessage,
} from "@bb/shared-ui/settings-section";
import { Switch } from "@bb/shared-ui/switch";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { DISABLED_PROJECTS_CHANGED_CHANNEL } from "./channels.js";
import type { ProjectWorktreeSettingsStatus } from "./disabled-projects.js";
import type { worktreeRpcContract } from "./server.js";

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
  const rpc = useRpc<typeof worktreeRpcContract>();
  const [status, setStatus] = useState<ProjectWorktreeSettingsStatus | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  const activeRef = useRef(true);

  const refetch = useCallback(() => {
    rpc.call("projectWorktreeSettings", {}).then(
      (next) => {
        if (!activeRef.current) return;
        setStatus(next);
        setError(null);
      },
      (fetchError: unknown) => {
        if (activeRef.current) setError(errorMessage(fetchError));
      },
    );
  }, [rpc]);

  useEffect(() => {
    activeRef.current = true;
    refetch();
    return () => {
      activeRef.current = false;
    };
  }, [refetch]);
  useRealtime(DISABLED_PROJECTS_CHANGED_CHANNEL, refetch);

  async function toggle(projectId: string, enabled: boolean): Promise<void> {
    setSaving((current) => new Set(current).add(projectId));
    setError(null);
    try {
      const updated = await rpc.call("setProjectWorktreesEnabled", {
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

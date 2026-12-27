import { useState } from "react";
import { ProjectSelector, type ProjectSelectorOption } from "./ProjectSelector";
import { StoryCard, StoryRow } from "../../../.ladle/story-card";

export default {
  title: "pickers/Project Selector",
};

const projects: readonly ProjectSelectorOption[] = [
  { id: "proj_bb", name: "bb", iconUrl: null },
  { id: "proj_pierre", name: "pierre", iconUrl: null },
];

const noop = () => {};

export function Overview() {
  return (
    <StoryCard>
      <StoryRow
        label="project selected"
        hint="Compose shows the project initial beside its name when no icon is available"
      >
        <ProjectSelector projects={projects} value="proj_bb" onChange={noop} />
      </StoryRow>
      <StoryRow
        label="no project selected — required mode"
        hint="allowNoProject=false (default): trigger falls back to the first project so it is never blank"
      >
        <ProjectSelector projects={projects} value={null} onChange={noop} />
      </StoryRow>
      <StoryRow
        label="no project selected — optional mode"
        hint='allowNoProject=true: trigger shows "No project" + FolderMinus icon, menu adds "Don&apos;t work in a project" item'
      >
        <ProjectSelector
          projects={projects}
          value={null}
          onChange={noop}
          allowNoProject
        />
      </StoryRow>
      <StoryRow
        label="no project selected — its own label and icon"
        hint='noProjectLabel + noProjectIcon: what a provider that runs in the bb server shows, "Agent chooses" + FolderSearch icon'
      >
        <ProjectSelector
          projects={projects}
          value={null}
          onChange={noop}
          allowNoProject
          noProjectLabel="Agent chooses"
          noProjectIcon="FolderSearch"
        />
      </StoryRow>
      <StoryRow
        label="open menu"
        hint="defaultOpen + modal=false (allowNoProject=true — shows the no-project item below a separator)"
      >
        <ProjectSelectorInteractive allowNoProject />
      </StoryRow>
      <StoryRow
        label="open menu with actions"
        hint="createProject + allowNoProject share one separator below the project list"
      >
        <ProjectSelectorInteractive allowNoProject createProject />
      </StoryRow>
      <StoryRow
        label="no projects"
        hint='empty project list with allowNoProject=true — menu adds a "New project" item'
      >
        <ProjectSelector
          projects={[]}
          value={null}
          onChange={noop}
          allowNoProject
          createProject={{ onCreate: noop }}
          defaultOpen
          modal={false}
        />
      </StoryRow>
    </StoryCard>
  );
}

function ProjectSelectorInteractive({
  allowNoProject = false,
  createProject = false,
}: {
  allowNoProject?: boolean;
  createProject?: boolean;
}) {
  const [value, setValue] = useState<string | null>("proj_bb");
  return (
    <ProjectSelector
      projects={projects}
      value={value}
      onChange={setValue}
      allowNoProject={allowNoProject}
      createProject={createProject ? { onCreate: noop } : undefined}
      defaultOpen
      modal={false}
    />
  );
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const storyNow = Date.now();

const recentFirstProjects: readonly ProjectSelectorOption[] = [
  {
    id: "proj_bb",
    name: "bb",
    folders: ["/home/scowalt/Code/bb"],
    lastStartedAt: storyNow - 4 * DAY_MS,
  },
  {
    id: "proj_bb_plugin_next_prompt",
    name: "bb-plugin-next-prompt",
    folders: ["/home/scowalt/Code/bb-plugin-next-prompt"],
  },
  {
    id: "proj_dataline",
    name: "dataline",
    folders: ["/home/scowalt/Code/dataline"],
    lastStartedAt: storyNow - 3 * DAY_MS,
  },
  {
    id: "proj_finance",
    name: "finance",
    folders: ["/home/ScoBot/ScoBot/finance"],
  },
  {
    id: "proj_fitness",
    name: "fitness",
    folders: ["/home/ScoBot/ScoBot/fitness"],
    lastStartedAt: storyNow - 5 * MINUTE_MS,
  },
  {
    id: "proj_food",
    name: "food",
    folders: ["/home/ScoBot/ScoBot/food"],
    lastStartedAt: storyNow - 2 * DAY_MS,
  },
  {
    id: "proj_mission_control",
    name: "mission-control",
    folders: ["/home/scowalt/Code/mission-control"],
    lastStartedAt: storyNow - 3 * HOUR_MS,
  },
  {
    id: "proj_nailbiter",
    name: "nailbiter",
    folders: ["/home/scowalt/Code/nailbiter"],
    lastStartedAt: storyNow - 8 * DAY_MS,
  },
  {
    id: "proj_scobot",
    name: "ScoBot",
    folders: ["/home/ScoBot/ScoBot"],
    lastStartedAt: storyNow - 1 * DAY_MS,
  },
  {
    id: "proj_skyline_upper",
    name: "Skyline",
    folders: ["/home/scowalt/Code/skyline"],
  },
  {
    id: "proj_skyline_lower",
    name: "skyline",
    folders: ["/home/scowalt/Code/skyline"],
  },
  {
    id: "proj_travel",
    name: "travel",
    folders: ["/home/ScoBot/ScoBot/travel"],
    lastStartedAt: storyNow - 20 * DAY_MS,
  },
];

export function RecentFirst() {
  const [value, setValue] = useState<string | null>("proj_finance");
  return (
    <StoryCard>
      <StoryRow
        label="recent-first menu"
        hint="Recent lists the six projects with the newest thread, with age and digit 1–6; All projects lists the rest A–Z. Search matches folders too: try code/sky"
      >
        <ProjectSelector
          projects={recentFirstProjects}
          value={value}
          onChange={setValue}
          allowNoProject
          createProject={{ onCreate: noop }}
          registerToggleCommand
          defaultOpen
          modal={false}
        />
      </StoryRow>
    </StoryCard>
  );
}

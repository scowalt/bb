import type { SystemEnvironmentProvider } from "@bb/server-contract";
import modalLogoUrl from "../../../../../plugins/environment-modal-sandbox/modal-logo.svg?url";
import { EnvironmentPickerUI } from "./EnvironmentPicker";
import { ProjectSelector } from "./ProjectSelector";
import { StoryCard, StoryRow } from "../../../.ladle/story-card";
import {
  HOST_IDS,
  makeHost,
  STORY_ENVIRONMENT_PROVIDERS,
  STORY_PROJECT_SOURCES,
} from "../../../.ladle/story-fixtures";

export default {
  title: "pickers/Environment Picker",
};

const localHost = makeHost({ id: HOST_IDS.local });
const remoteHost = makeHost({ id: HOST_IDS.remote, name: "studio-mac-mini" });
const noop = () => {};
const picker = {
  value: "provider:project-checkout",
  sources: STORY_PROJECT_SOURCES,
  host: localHost,
  isLocal: true,
  providers: STORY_ENVIRONMENT_PROVIDERS,
  selectedProviderHostId: localHost.id,
  onSelectProvider: noop,
  onSelectReuse: noop,
};

export function Overview() {
  return (
    <StoryCard>
      <StoryRow label="loading" hint="waiting for environment availability">
        <EnvironmentPickerUI {...picker} value="" isLoading muted />
      </StoryRow>
      <StoryRow label="local checkout">
        <EnvironmentPickerUI {...picker} />
      </StoryRow>
      <StoryRow label="muted" hint="prompt-box treatment">
        <EnvironmentPickerUI {...picker} muted />
      </StoryRow>
      <StoryRow label="local worktree">
        <EnvironmentPickerUI {...picker} value="provider:git-worktree" />
      </StoryRow>
      <StoryRow label="remote worktree">
        <EnvironmentPickerUI
          {...picker}
          value="provider:git-worktree"
          host={remoteHost}
          selectedProviderHostId={remoteHost.id}
          isLocal={false}
        />
      </StoryRow>
      <StoryRow
        label="reuse selected"
        hint="the adjacent picker identifies the existing environment"
      >
        <EnvironmentPickerUI
          {...picker}
          value="reuse:env_alpha"
          selectedProviderHostId={null}
        />
      </StoryRow>
      <StoryRow label="open menu">
        <EnvironmentPickerUI {...picker} defaultOpen />
      </StoryRow>
    </StoryCard>
  );
}

export function OfflineMachine() {
  return (
    <StoryCard>
      <StoryRow label="offline machine" hint="reuse remains available">
        <EnvironmentPickerUI
          {...picker}
          host={{ ...remoteHost, status: "disconnected" }}
          selectedProviderHostId={remoteHost.id}
          isLocal={false}
          defaultOpen
        />
      </StoryRow>
    </StoryCard>
  );
}

export function MachineNeedsSetup() {
  return (
    <StoryCard>
      <StoryRow
        label="machine needs setup"
        hint="connected, but this project has no source on the machine"
      >
        <EnvironmentPickerUI
          {...picker}
          sources={[]}
          host={remoteHost}
          selectedProviderHostId={remoteHost.id}
          isLocal={false}
          providersByHostId={new Map([[remoteHost.id, []]])}
          onRequestMachineSetup={noop}
          defaultOpen
        />
      </StoryRow>
    </StoryCard>
  );
}

const modalComposition: SystemEnvironmentProvider = {
  machineProviderId: "modal-sandbox",
  id: "modal-composition",
  displayName: "Modal Sandbox",
  description: "Create a project checkout in a new Modal sandbox.",
  icon: "Box",
  logoUrl: modalLogoUrl,
  pluginId: "environment-modal-sandbox",
  acceptsEmptyInputs: true,
  machineAvailability: {},
  availability: null,
  requires: {
    projectCheckout: false,
    gitCheckout: false,
    gitRemote: true,
    projectless: false,
  },
  inputs: null,
};

export function IconAlignment() {
  return (
    <StoryCard>
      <StoryRow label="Project selector reference">
        <ProjectSelector
          projects={[{ id: "proj_demo", name: "bb" }]}
          value="proj_demo"
          onChange={noop}
        />
      </StoryRow>
      {[
        ["Persistent host · checkout", "project-checkout"],
        ["Persistent host · worktree", "git-worktree"],
        ["Modal sandbox", modalComposition.id],
      ].map(([label, providerId]) => (
        <StoryRow key={providerId} label={label}>
          <EnvironmentPickerUI
            {...picker}
            value={`provider:${providerId}`}
            providers={[...STORY_ENVIRONMENT_PROVIDERS, modalComposition]}
            selectedProviderHostId={
              providerId === modalComposition.id ? null : localHost.id
            }
            muted
          />
        </StoryRow>
      ))}
    </StoryCard>
  );
}

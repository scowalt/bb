// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Host } from "@bb/domain";
import { makeHost } from "@bb/test-helpers/domain-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SystemEnvironmentProvider } from "@bb/server-contract";
import { EnvironmentSlot } from "./NewThreadPromptBox";

const host = makeHost({
  id: "host_test",
  name: "Local host",
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("EnvironmentSlot", () => {
  const secondHost: Host = {
    ...host,
    id: "host_second",
    name: "Mac Studio",
  };

  const personalProvider: SystemEnvironmentProvider = {
    machineProviderId: null,
    id: "personal-workspace",
    displayName: "Personal folder",
    description: "Prepare a workspace for this thread.",
    icon: "Folder",
    logoUrl: null,
    pluginId: "environment-personal-workspace",
    acceptsEmptyInputs: true,
    machineAvailability: {},
    availability: null,
    requires: {
      projectCheckout: false,
      gitCheckout: false,
      gitRemote: false,
      projectless: true,
    },
    inputs: null,
  };

  const sandboxProvider: SystemEnvironmentProvider = {
    machineProviderId: null,
    id: "modal-sandbox",
    displayName: "Modal sandbox",
    description: "Prepare a workspace for this thread.",
    icon: "Cloud",
    logoUrl: null,
    pluginId: "environment-modal-sandbox",
    acceptsEmptyInputs: true,
    machineAvailability: {},
    availability: null,
    requires: {
      projectCheckout: false,
      gitCheckout: false,
      gitRemote: false,
      projectless: false,
    },
    inputs: null,
  };

  function makeEnvironment(overrides: {
    isLoading?: boolean;
    value?: string;
    providers?: readonly SystemEnvironmentProvider[];
    onSelectProvider?: (
      provider: SystemEnvironmentProvider,
      hostId: string | null,
    ) => void;
  }) {
    return {
      value: overrides.value ?? "provider:personal-workspace",
      sources: [],
      host,
      isLocal: true,
      machines: {
        hosts: [host, secondHost],
        localDaemonHostId: host.id,
      },
      isLoading: overrides.isLoading ?? false,
      providers: overrides.providers ?? [personalProvider],
      selectedProviderHostId: host.id,
      onSelectProvider: overrides.onSelectProvider ?? vi.fn(),
      onSelectHost: vi.fn(),
      onSelectReuse: vi.fn(),
    };
  }

  function makeWorktree(value: string | null = null) {
    return {
      options: [
        {
          environmentId: "env_personal",
          branchName: null,
          name: "Scratch space",
          host: secondHost,
          path: null,
          environmentProviderId: "personal-workspace",
          threads: [{ id: "thr_1", title: "Earlier personal thread" }],
        },
      ],
      value,
      onChange: vi.fn(),
      disabled: false,
    };
  }

  it("picks the machine separately and offers only its environments beside the branch", () => {
    const worktree = {
      ...sandboxProvider,
      id: "git-worktree",
      displayName: "Worktree",
      inputs: { type: "object" },
    };
    const environment = {
      ...makeEnvironment({
        value: "provider:git-worktree",
        providers: [worktree, sandboxProvider],
      }),
      machines: {
        hosts: [
          host,
          secondHost,
          makeHost({ id: "temp", name: "Sandbox VM", type: "ephemeral" }),
        ],
        localDaemonHostId: host.id,
      },
      providersByHostId: new Map([
        [host.id, [worktree]],
        [secondHost.id, [worktree, sandboxProvider]],
      ]),
    };
    const { rerender } = render(
      <EnvironmentSlot
        projectless={false}
        environment={environment}
        worktree={makeWorktree()}
        environmentProviderInputsSlot={<button>Branch from: main</button>}
      />,
    );
    const machine = screen.getByRole("button", { name: "Host" });
    const mode = screen.getByRole("button", { name: "Workspace" });
    expect(machine.textContent).toContain(host.name);
    expect(mode.textContent).toContain("Worktree");
    expect(mode.textContent).not.toContain(host.name);
    expect(
      screen.getByRole("button", { name: "Branch from: main" }),
    ).toBeTruthy();
    fireEvent.click(mode);
    expect(
      screen.getAllByRole("option").map((item) => item.textContent),
    ).toEqual(["Worktree", "Reuse existing"]);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(machine);
    expect(
      screen.queryByRole("combobox", { name: "Search machines" }),
    ).toBeNull();
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(screen.queryByText("Sandbox VM")).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /Mac Studio/u }));
    expect(environment.onSelectHost).toHaveBeenCalledWith(secondHost.id);
    expect(screen.queryByRole("dialog")).toBeNull();
    rerender(
      <EnvironmentSlot
        projectless={false}
        environment={{
          ...environment,
          host: secondHost,
          isLocal: false,
          selectedProviderHostId: secondHost.id,
        }}
        worktree={makeWorktree()}
      />,
    );
    expect(machine.textContent).toContain(secondHost.name);
    fireEvent.click(mode);
    fireEvent.click(screen.getByRole("option", { name: "Modal sandbox" }));
    expect(environment.onSelectProvider).toHaveBeenCalledWith(
      sandboxProvider,
      secondHost.id,
    );
  });

  it("does not add a machine menu for a single persistent host", () => {
    const environment = makeEnvironment({
      value: "provider:modal-sandbox",
      providers: [sandboxProvider],
    });
    render(
      <EnvironmentSlot
        projectless={false}
        environment={{
          ...environment,
          machines: { ...environment.machines, hosts: [host] },
        }}
        worktree={makeWorktree()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Host" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Workspace" }).textContent,
    ).toContain("Modal sandbox");
  });

  it("changes machines without offering project-only providers in a projectless thread", () => {
    const environment = makeEnvironment({
      value: "provider:personal-workspace",
      providers: [personalProvider, sandboxProvider],
    });
    render(
      <EnvironmentSlot
        projectless
        environment={environment}
        worktree={makeWorktree()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Workspace" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Host" }));
    expect(screen.queryByText("Modal sandbox")).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /Mac Studio/u }));
    expect(environment.onSelectHost).toHaveBeenCalledWith(secondHost.id);
  });

  it("keeps reuse cross-machine and lets a machine selection return to a provider", () => {
    const environment = makeEnvironment({
      value: "reuse:env_personal",
      providers: [sandboxProvider],
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <EnvironmentSlot
          projectless={false}
          environment={environment}
          worktree={makeWorktree("env_personal")}
        />
      </QueryClientProvider>,
    );
    const machine = screen.getByRole("button", { name: "Host" });
    expect(machine.textContent).toContain(secondHost.name);
    expect(screen.getByText("Reuse existing")).toBeTruthy();
    expect(screen.getByText("Scratch space")).toBeTruthy();
    fireEvent.click(machine);
    expect(screen.getByRole("option", { current: true }).textContent).toContain(
      secondHost.name,
    );
    fireEvent.click(screen.getByRole("option", { name: /Local host/u }));
    expect(environment.onSelectHost).toHaveBeenCalledWith(host.id);
  });

  it("does not attach a host to a hosted provider or hide its plugin controls", () => {
    const provider = {
      ...sandboxProvider,
      machineProviderId: "modal",
      machineInputs: { type: "object" },
    };
    const environment = makeEnvironment({
      value: "provider:modal-sandbox",
      providers: [
        provider,
        { ...sandboxProvider, id: "git-worktree", displayName: "Worktree" },
      ],
    });
    render(
      <EnvironmentSlot
        projectless={false}
        environment={{ ...environment, selectedProviderHostId: null }}
        worktree={makeWorktree()}
        machineProviderInputsSlot={<button>Sandbox size</button>}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Host" }).textContent,
    ).not.toContain(host.name);
    expect(screen.getByRole("button", { name: "Sandbox size" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Workspace" }));
    const option = screen.getByRole("option", { name: "Modal sandbox" });
    expect(option.getAttribute("aria-current")).toBe("true");
    fireEvent.click(option);
    expect(environment.onSelectProvider).toHaveBeenCalledWith(provider, null);
  });

  it("keeps an open environment menu mounted while project scope replays", () => {
    const projectProvider = {
      ...sandboxProvider,
      requires: {
        ...sandboxProvider.requires,
        projectless: false,
      },
    };
    const environment = makeEnvironment({
      value: "reuse:env_personal",
      providers: [personalProvider, projectProvider],
    });
    const queryClient = new QueryClient();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <EnvironmentSlot
          projectless={false}
          environment={environment}
          worktree={makeWorktree("env_personal")}
        />
      </QueryClientProvider>,
    );
    const trigger = screen.getByRole("button", { name: "Workspace" });
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Workspace" })).toBeTruthy();

    rerender(
      <QueryClientProvider client={queryClient}>
        <EnvironmentSlot
          projectless
          environment={environment}
          worktree={makeWorktree("env_personal")}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("dialog", { name: "Workspace" })).toBeTruthy();
    expect(document.querySelector('button[aria-label="Workspace"]')).toBe(
      trigger,
    );
  });

  it("keeps an open environment menu mounted while projectless options settle", () => {
    const loadingEnvironment = makeEnvironment({
      providers: [personalProvider],
      isLoading: true,
    });
    const queryClient = new QueryClient();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <EnvironmentSlot
          projectless
          environment={loadingEnvironment}
          worktree={makeWorktree()}
        />
      </QueryClientProvider>,
    );
    const trigger = screen.getByRole("button", { name: "Workspace" });
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Workspace" })).toBeTruthy();

    rerender(
      <QueryClientProvider client={queryClient}>
        <EnvironmentSlot
          projectless
          environment={{ ...loadingEnvironment, isLoading: false }}
          worktree={makeWorktree()}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("dialog", { name: "Workspace" })).toBeTruthy();
    expect(document.querySelector('button[aria-label="Workspace"]')).toBe(
      trigger,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Workspace" })).toBeNull();
    expect(screen.getByRole("button", { name: "Host" })).toBeTruthy();
  });
});

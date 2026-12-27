// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ProjectSource } from "@bb/domain";
import { makeHost } from "@bb/test-helpers/domain-fixtures";
import type { SystemEnvironmentProvider } from "@bb/server-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EnvironmentPickerUI,
  type EnvironmentPickerUIProps,
  PROVIDER_INPUTS_CONTROL_MISSING_REASON,
} from "./EnvironmentPicker";

const checkoutProvider: SystemEnvironmentProvider = {
  machineProviderId: null,
  id: "project-checkout",
  displayName: "Project checkout",
  description: "Work in this project checkout.",
  icon: "Laptop",
  logoUrl: null,
  pluginId: "environment-project-checkout",
  acceptsEmptyInputs: true,
  machineAvailability: {},
  availability: null,
  requires: {
    projectCheckout: true,
    gitCheckout: false,
    gitRemote: false,
    projectless: false,
  },
  inputs: null,
};

const branchProvider: SystemEnvironmentProvider = {
  ...checkoutProvider,
  id: "git-worktree",
  displayName: "Worktree",
  icon: "GitBranch",
  pluginId: "environment-git-worktree",
  requires: { ...checkoutProvider.requires, gitCheckout: true },
};

const sandboxProvider: SystemEnvironmentProvider = {
  ...checkoutProvider,
  id: "container",
  displayName: "Docker container",
  icon: "Container",
  pluginId: "docker-sandbox",
  acceptsEmptyInputs: false,
  requires: { ...checkoutProvider.requires, projectCheckout: false },
  inputs: {
    type: "object",
    properties: { image: { type: "string" } },
    required: ["image"],
  },
};

const optionalInputsProvider: SystemEnvironmentProvider = {
  ...sandboxProvider,
  acceptsEmptyInputs: true,
  inputs: { type: "object", properties: { image: { type: "string" } } },
};

const host = makeHost({ id: "host_test", name: "Local host" });
const sources: readonly ProjectSource[] = [
  {
    id: "src_test",
    projectId: "proj_test",
    type: "local_path",
    hostId: host.id,
    path: "/tmp/project",
    isDefault: true,
    createdAt: 0,
    updatedAt: 0,
  },
];

afterEach(cleanup);

function openPicker(overrides: Partial<EnvironmentPickerUIProps> = {}) {
  const props = {
    value: "provider:project-checkout",
    sources,
    host,
    isLocal: true,
    providers: [checkoutProvider, branchProvider],
    selectedProviderHostId: host.id,
    onSelectProvider: vi.fn(),
    ...overrides,
  };
  const { rerender } = render(<EnvironmentPickerUI {...props} />);
  const trigger = screen.getByRole("button", { name: "Environment" });
  fireEvent.click(trigger);
  return { trigger, props, rerender };
}

describe("EnvironmentPickerUI", () => {
  it("does not expose an ephemeral host through the single-machine fallback", () => {
    openPicker({
      host: {
        ...host,
        name: "Modal sandbox 3f9a",
        type: "ephemeral",
        machineProviderId: "modal-sandbox",
      },
      isLocal: false,
    });
    expect(screen.queryByText("Modal sandbox 3f9a")).toBeNull();
    expect(
      screen.getByRole("option", { name: "No host connected" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("option", { name: /Project checkout/u }),
    ).toBeNull();
  });

  it("omits providers absent from scoped eligibility and uses the host's setup status", () => {
    const setupProvider: SystemEnvironmentProvider = {
      ...optionalInputsProvider,
      availability: {
        status: "setup-required",
        message: "Configure credentials",
      },
    };
    const { props } = openPicker({
      providers: [checkoutProvider, branchProvider, optionalInputsProvider],
      providersByHostId: new Map([
        [host.id, [checkoutProvider, setupProvider]],
      ]),
    });
    expect(screen.queryByRole("option", { name: "Worktree" })).toBeNull();
    const item = screen.getByRole("option", { name: /Docker container/u });
    expect(item.getAttribute("aria-disabled")).toBe("false");
    expect(screen.getByText("Configure credentials")).toBeTruthy();
    fireEvent.click(item);
    expect(props.onSelectProvider).toHaveBeenCalledWith(setupProvider, host.id);
  });

  it("omits a projectless-only provider from a project picker", () => {
    openPicker({
      providers: [
        checkoutProvider,
        {
          ...optionalInputsProvider,
          id: "personal-workspace",
          displayName: "Personal folder",
          requires: { ...optionalInputsProvider.requires, projectless: true },
        },
      ],
    });
    expect(
      screen.getByRole("option", { name: "Project checkout" }),
    ).toBeTruthy();
    expect(screen.queryByText("Personal folder")).toBeNull();
  });

  it("hides unavailable alternatives and explains a selected unavailable provider", () => {
    const unavailable: SystemEnvironmentProvider = {
      ...branchProvider,
      availability: { status: "unavailable", message: "No reflink support" },
    };
    const { props, rerender } = openPicker({
      providersByHostId: new Map([[host.id, [checkoutProvider, unavailable]]]),
    });
    expect(screen.queryByRole("option", { name: /Worktree/u })).toBeNull();
    expect(
      screen
        .getByRole("option", { name: "Project checkout" })
        .getAttribute("aria-disabled"),
    ).toBe("false");
    rerender(<EnvironmentPickerUI {...props} value="provider:git-worktree" />);
    const item = screen.getByRole("option", {
      name: /Worktree.*No reflink support/u,
    });
    expect(item.getAttribute("aria-current")).toBe("true");
    expect(item.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(item);
    expect(props.onSelectProvider).not.toHaveBeenCalled();
  });

  it("selects a setup-required hosted provider without targeting a machine", () => {
    const provider: SystemEnvironmentProvider = {
      ...optionalInputsProvider,
      machineProviderId: "modal-sandbox",
      availability: {
        status: "setup-required",
        message: "Add Modal credentials",
      },
    };
    const { props } = openPicker({ providers: [provider], host: null });
    const item = screen.getByRole("option", { name: /Docker container/u });
    expect(item.getAttribute("href")).toBeNull();
    expect(item.getAttribute("aria-disabled")).toBe("false");
    expect(screen.getByText("Add Modal credentials")).toBeTruthy();
    fireEvent.click(item);
    expect(props.onSelectProvider).toHaveBeenCalledWith(provider, null);
  });

  it("disables a provider that requires inputs until its plugin registers a control", () => {
    const { props, rerender } = openPicker({ providers: [sandboxProvider] });
    const disabledItem = screen.getByRole("option", {
      name: /Docker container/u,
    });
    expect(disabledItem.getAttribute("aria-disabled")).toBe("true");
    expect(
      screen.getByText(PROVIDER_INPUTS_CONTROL_MISSING_REASON),
    ).toBeTruthy();
    rerender(
      <EnvironmentPickerUI
        {...props}
        inputsControlProviderIds={new Set([sandboxProvider.id])}
      />,
    );
    const enabledItem = screen.getByRole("option", {
      name: /Docker container/u,
    });
    expect(enabledItem.getAttribute("aria-disabled")).toBe("false");
    fireEvent.click(enabledItem);
    expect(props.onSelectProvider).toHaveBeenCalledWith(
      sandboxProvider,
      host.id,
    );
  });

  it("keeps providers with optional inputs selectable without a control", () => {
    const { props } = openPicker({ providers: [optionalInputsProvider] });
    const item = screen.getByRole("option", { name: "Docker container" });
    expect(item.getAttribute("aria-disabled")).toBe("false");
    fireEvent.click(item);
    expect(props.onSelectProvider).toHaveBeenCalledWith(
      optionalInputsProvider,
      host.id,
    );
  });

  it("offers project setup for a connected host without a checkout", () => {
    const onRequestMachineSetup = vi.fn();
    openPicker({
      sources: [],
      providersByHostId: new Map([[host.id, []]]),
      onRequestMachineSetup,
    });
    expect(
      screen.queryByRole("option", { name: "Project checkout" }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("option", { name: "Set up on Local host…" }),
    );
    expect(onRequestMachineSetup).toHaveBeenCalledWith(host);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("explains an empty scope rather than offering providers from another machine", () => {
    openPicker({ providersByHostId: new Map([["other", [checkoutProvider]]]) });
    expect(
      screen
        .getByRole("option", { name: "No environments available" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      screen.queryByRole("option", { name: "Project checkout" }),
    ).toBeNull();
  });

  it.each([
    { ...host, status: "disconnected" as const },
    { ...host, lifecycle: { ...host.lifecycle, phase: "removing" as const } },
    { ...host, lifecycle: { ...host.lifecycle, phase: "resuming" as const } },
  ])(
    "keeps reuse available but not setup or providers on an unavailable machine",
    (unavailable) => {
      const onSelectReuse = vi.fn();
      openPicker({
        host: unavailable,
        sources: [],
        onRequestMachineSetup: vi.fn(),
        onSelectReuse,
      });
      expect(
        screen.queryByRole("option", {
          name: /Set up|Project checkout|Worktree/u,
        }),
      ).toBeNull();
      fireEvent.click(screen.getByRole("option", { name: "Reuse existing" }));
      expect(onSelectReuse).toHaveBeenCalledOnce();
    },
  );
});

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Host } from "@bb/domain";
import { makeHost } from "@bb/test-helpers/domain-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MachinePickerUI } from "./MachinePicker";

const HOUR_MS = 60 * 60 * 1000;

const thisMachine = makeHost({
  id: "host_local",
  name: "MacBook Pro",
});
const studio = makeHost({
  ...thisMachine,
  id: "host_studio",
  name: "Mac Studio",
});
const devVm = makeHost({
  ...thisMachine,
  id: "host_vm",
  name: "dev-vm",
  status: "disconnected",
  lastSeenAt: Date.now() - 2 * HOUR_MS,
});
const manyHosts = [
  thisMachine,
  studio,
  devVm,
  makeHost({ ...thisMachine, id: "host_build", name: "Build server" }),
  makeHost({ ...thisMachine, id: "host_office", name: "Office Mac Studio" }),
  makeHost({ ...thisMachine, id: "host_travel", name: "Travel laptop" }),
] as const;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderMachineMenu(overrides?: {
  hosts?: readonly Host[];
  onChange?: (hostId: string) => void;
}) {
  render(
    <MachinePickerUI
      hosts={overrides?.hosts ?? [thisMachine, studio, devVm]}
      localDaemonHostId={thisMachine.id}
      selectedHostId={thisMachine.id}
      onChange={overrides?.onChange ?? vi.fn()}
      modal={false}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Machine" }));
}

describe("MachinePickerUI", () => {
  it("shows a search field starting at three machines", () => {
    renderMachineMenu();
    const search = screen.getByRole("combobox", { name: "Search machines" });
    fireEvent.change(search, { target: { value: "missing" } });
    expect(screen.getByText("No machines found")).toBeTruthy();
    expect(screen.queryByRole("option")).toBeNull();
  });

  it.each(["removing", "resuming"] as const)(
    "does not select a machine that is %s",
    (phase) => {
      const onChange = vi.fn();
      renderMachineMenu({
        hosts: [
          thisMachine,
          { ...studio, lifecycle: { ...studio.lifecycle, phase } },
        ],
        onChange,
      });
      const item = screen.getByRole("option", { name: /Mac Studio/u });
      expect(item.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(item);
      expect(onChange).not.toHaveBeenCalled();
    },
  );

  it("fuzzy-searches machine names and host ids, then resets after selection", () => {
    const onChange = vi.fn();
    renderMachineMenu({ hosts: manyHosts, onChange });
    const search = screen.getByRole("combobox", { name: "Search machines" });

    fireEvent.change(search, { target: { value: "OMS" } });
    expect(screen.queryByRole("option", { name: /^Mac Studio$/u })).toBeNull();
    expect(
      screen.getByRole("option", { name: /Office Mac Studio/u }),
    ).toBeTruthy();

    fireEvent.change(search, { target: { value: "host_travel" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("host_travel");

    fireEvent.click(screen.getByRole("button", { name: "Machine" }));
    expect(
      screen.getByRole<HTMLInputElement>("combobox", {
        name: "Search machines",
      }).value,
    ).toBe("");
  });

  it("disables an offline machine and shows when it was last seen", () => {
    renderMachineMenu();

    const offlineItem = screen.getByRole("option", { name: /dev-vm/u });
    expect(offlineItem.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText(/last seen 2h ago/u)).toBeTruthy();
  });
});

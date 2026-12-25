// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReasoningSlider } from "./ReasoningSlider";

afterEach(cleanup);

function renderSlider() {
  const onSelect = vi.fn();
  render(
    <ReasoningSlider
      choices={{
        steps: [
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
        ],
        mode: undefined,
      }}
      value="medium"
      previousEffort={undefined}
      triggerRef={createRef<HTMLButtonElement>()}
      disabled={false}
      onSelect={onSelect}
      onOpen={vi.fn()}
    />,
  );
  const slider = screen.getByRole("slider", { name: "Reasoning effort" });
  Object.defineProperty(slider, "setPointerCapture", { value: vi.fn() });
  return { onSelect, slider };
}

describe("ReasoningSlider", () => {
  it("reports a press on the level that is already selected, so it counts as a pick", () => {
    const { onSelect, slider } = renderSlider();
    fireEvent.pointerDown(slider, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(slider, { button: 0, pointerId: 1 });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("medium");
  });

  it("reports nothing when a press is cancelled", () => {
    const { onSelect, slider } = renderSlider();
    fireEvent.pointerDown(slider, { button: 0, pointerId: 1 });
    fireEvent.pointerCancel(slider, { pointerId: 1 });
    expect(onSelect).not.toHaveBeenCalled();
  });
});

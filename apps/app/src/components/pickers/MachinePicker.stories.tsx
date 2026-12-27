import { useState } from "react";
import { MachinePickerUI } from "./MachinePicker";
import { StoryCard, StoryRow } from "../../../.ladle/story-card";
import { HOST_IDS, makeHost } from "../../../.ladle/story-fixtures";

export default {
  title: "pickers/Machine Picker",
};

const hosts = [
  makeHost({ id: HOST_IDS.local, name: "Michael’s MacBook Pro" }),
  makeHost({ id: HOST_IDS.remote, name: "Studio Mac mini" }),
  makeHost({ id: "host_build", name: "Build server" }),
  makeHost({ id: "host_office", name: "Office Mac Studio" }),
  makeHost({ id: "host_travel", name: "Travel laptop" }),
  makeHost({ id: "host_dev_vm", name: "Development VM" }),
];

function MachineMenu({ count }: { count: number }) {
  const [selected, setSelected] = useState<string>(HOST_IDS.local);
  return (
    <MachinePickerUI
      hosts={hosts.slice(0, count)}
      localDaemonHostId={HOST_IDS.local}
      selectedHostId={selected}
      onChange={setSelected}
      muted
    />
  );
}

export function Overview() {
  return (
    <StoryCard>
      <StoryRow label="two machines">
        <MachineMenu count={2} />
      </StoryRow>
      <StoryRow label="three machines" hint="search by machine name or ID">
        <MachineMenu count={3} />
      </StoryRow>
      <StoryRow label="six machines">
        <MachineMenu count={hosts.length} />
      </StoryRow>
    </StoryCard>
  );
}

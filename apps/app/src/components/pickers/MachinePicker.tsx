import { useMemo, useRef, useState } from "react";
import type { Host } from "@bb/domain";
import { Icon } from "@bb/shared-ui/icon";
import { Button } from "@bb/shared-ui/button";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@bb/shared-ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@bb/shared-ui/popover";
import {
  COARSE_POINTER_COMPACT_ICON_SIZE_CLASS,
  COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS,
  COARSE_POINTER_ICON_SIZE_CLASS,
} from "@bb/shared-ui/coarse-pointer-sizing";
import { LIST_HOVER_TRANSITION } from "@bb/shared-ui/motion";
import { PICKER_MOBILE_CLASS_NAME } from "@bb/shared-ui/picker-layout";
import { MachineStatusDot } from "@/components/machines/MachineStatusDot";
import {
  machinePhaseLabel,
  machineStatusTone,
} from "@/components/machines/machine-status";
import { selectHosts } from "@/hooks/queries/host-queries";
import { formatRelativeTime } from "@/lib/relative-time";
import { cn } from "@bb/shared-ui/lib/utils";
import { formatHostUpdateStatus } from "@/lib/host-update-status";
import { MachineLabel } from "@/components/machines/MachineLabel";
import {
  OPTION_BASE_CLASS_NAME,
  OPTION_INTERACTIVE_CLASS_NAME,
  OPTION_MUTED_CLASS_NAME,
  OPTION_TRIGGER_CONTENT_CLASS_NAME,
} from "@bb/shared-ui/option-display";
import {
  MACHINE_SEARCH_MIN_OPTIONS,
  searchMachineHosts,
} from "./machine-picker-search";
import { useResetPickerScroll } from "@bb/shared-ui/hooks/use-reset-picker-scroll";

const MACHINE_BADGE_CLASS_NAME =
  "shrink-0 rounded-sm border border-border bg-muted/40 px-1.5 py-0.5 text-2xs leading-none text-subtle-foreground";

function orderLocalHostFirst(
  hosts: readonly Host[],
  localDaemonHostId: string | null,
): Host[] {
  return [...hosts].sort(
    (left, right) =>
      Number(left.id !== localDaemonHostId) -
      Number(right.id !== localDaemonHostId),
  );
}

export interface MachinePickerHosts {
  hosts: readonly Host[];
  localDaemonHostId: string | null;
}

interface MachinePickerUIProps extends MachinePickerHosts {
  selectedHostId: string | null;
  onChange: (hostId: string) => void;
  muted?: boolean;
  disabled?: boolean;
  className?: string;
  modal?: boolean;
}

export function MachinePickerUI({
  hosts,
  localDaemonHostId,
  selectedHostId,
  onChange,
  muted,
  disabled = false,
  className,
  modal = false,
}: MachinePickerUIProps) {
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const commandRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useResetPickerScroll<HTMLDivElement>(searchQuery);
  const availableHosts = useMemo(
    () => selectHosts(hosts, "persistent"),
    [hosts],
  );
  const selectedHost = availableHosts.find(
    (host) => host.id === selectedHostId,
  );
  const orderedHosts = useMemo(
    () => orderLocalHostFirst(availableHosts, localDaemonHostId),
    [availableHosts, localDaemonHostId],
  );
  const showSearch = availableHosts.length >= MACHINE_SEARCH_MIN_OPTIONS;
  const filteredHosts = useMemo(
    () =>
      showSearch ? searchMachineHosts(orderedHosts, searchQuery) : orderedHosts,
    [orderedHosts, searchQuery, showSearch],
  );
  const [hostClock, setHostClock] = useState(() => ({
    open,
    hosts: availableHosts,
    now: Date.now(),
  }));
  if (hostClock.open !== open || hostClock.hosts !== availableHosts) {
    setHostClock(() => ({ open, hosts: availableHosts, now: Date.now() }));
  }
  const now = hostClock.now;
  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      setSearchQuery("");
    }
  };

  if (availableHosts.length < 2) return null;

  return (
    <Popover open={open} onOpenChange={handleOpenChange} modal={modal}>
      <PopoverTrigger asChild disabled={disabled}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Machine"
          aria-description={selectedHost?.name}
          disabled={disabled}
          data-promptbox-shrinkable-control="machine"
          className={cn(
            OPTION_BASE_CLASS_NAME,
            !disabled && OPTION_INTERACTIVE_CLASS_NAME,
            !disabled && LIST_HOVER_TRANSITION,
            muted && OPTION_MUTED_CLASS_NAME,
            disabled && "cursor-default disabled:opacity-100",
            className,
          )}
        >
          <span
            className={OPTION_TRIGGER_CONTENT_CLASS_NAME}
            title={selectedHost?.name}
          >
            {selectedHost == null ? (
              <>
                <Icon
                  name="Laptop"
                  className={COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS}
                />
                <span className="min-w-0 truncate">Machine</span>
              </>
            ) : (
              <MachineLabel
                host={selectedHost}
                iconClassName={COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS}
              />
            )}
          </span>
          {disabled ? null : (
            <Icon
              name="ChevronDown"
              className={cn(
                "shrink-0 text-muted-foreground",
                COARSE_POINTER_COMPACT_ICON_SIZE_CLASS,
              )}
            />
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Machine"
        mobileTitle="Machine"
        mobileClassName={showSearch ? PICKER_MOBILE_CLASS_NAME : undefined}
        autoFocusRef={showSearch ? searchInputRef : commandRef}
        className="flex w-72 flex-col overflow-hidden p-0 max-md:min-h-0 max-md:w-full max-md:flex-1"
      >
        <Command
          ref={commandRef}
          label="Search machines"
          shouldFilter={false}
          className="min-h-0"
        >
          {showSearch ? (
            <CommandInput
              ref={searchInputRef}
              aria-label="Search machines"
              placeholder="Search machines"
              value={searchQuery}
              onValueChange={setSearchQuery}
              className="h-8 text-xs"
            />
          ) : null}
          <CommandList
            ref={listRef}
            className="min-h-0 max-h-none flex-1 overscroll-contain"
          >
            <CommandGroup>
              {filteredHosts.map((host) => {
                const connected = host.status === "connected";
                const selectable =
                  connected && host.lifecycle.phase === "active";
                const status =
                  formatHostUpdateStatus(host) ??
                  machinePhaseLabel(host.lifecycle);
                return (
                  <CommandItem
                    key={host.id}
                    value={host.id}
                    disabled={!selectable}
                    aria-current={
                      host.id === selectedHost?.id ? "true" : undefined
                    }
                    onSelect={() => {
                      if (!selectable) return;
                      onChange(host.id);
                      handleOpenChange(false);
                    }}
                    className={cn(
                      "flex items-center justify-between gap-3 py-[0.3125rem] text-xs max-md:pointer-coarse:py-2",
                      LIST_HOVER_TRANSITION,
                    )}
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <MachineStatusDot tone={machineStatusTone(host)} />
                      <MachineLabel
                        host={host}
                        iconClassName="size-3"
                        nameClassName="text-xs"
                      />
                      {host.id === localDaemonHostId ? (
                        <span className={MACHINE_BADGE_CLASS_NAME}>
                          this machine
                        </span>
                      ) : null}
                    </span>
                    {status !== null ? (
                      <span className="text-2xs text-warning-foreground">
                        {status}
                      </span>
                    ) : !connected && host.lastSeenAt !== null ? (
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        last seen{" "}
                        {formatRelativeTime({
                          timestamp: host.lastSeenAt,
                          now,
                        })}
                      </span>
                    ) : null}
                    <Icon
                      name="Check"
                      className={cn(
                        COARSE_POINTER_ICON_SIZE_CLASS,
                        "shrink-0",
                        host.id === selectedHost?.id
                          ? "opacity-100"
                          : "opacity-0",
                      )}
                    />
                  </CommandItem>
                );
              })}
              {showSearch && filteredHosts.length === 0 ? (
                <div className="px-2 py-1.5 text-xs text-muted-foreground max-md:pointer-coarse:py-2">
                  No machines found
                </div>
              ) : null}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

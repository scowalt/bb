import { useRef, useState } from "react";
import {
  type Host,
  type ProjectSource,
  findLocalPathProjectSourceForHost,
} from "@bb/domain";
import type { SystemEnvironmentProvider } from "@bb/server-contract";
import { ActivityMotion } from "@bb/shared-ui/activity-motion";
import { Icon, type IconName } from "@bb/shared-ui/icon";
import { Button } from "@bb/shared-ui/button";
import { Skeleton } from "@bb/shared-ui/skeleton";
import {
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@bb/shared-ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@bb/shared-ui/popover";
import {
  COARSE_POINTER_COMPACT_ICON_SIZE_CLASS,
  COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS,
  COARSE_POINTER_ICON_SIZE_CLASS,
} from "@bb/shared-ui/coarse-pointer-sizing";
import { LIST_HOVER_TRANSITION } from "@bb/shared-ui/motion";
import { PICKER_MOBILE_CLASS_NAME } from "@bb/shared-ui/picker-layout";
import { ListLoadingPlaceholder } from "@bb/shared-ui/list-loading-placeholder";
import { cn } from "@bb/shared-ui/lib/utils";
import {
  OPTION_BASE_CLASS_NAME,
  OPTION_INTERACTIVE_CLASS_NAME,
  OPTION_MUTED_CLASS_NAME,
  OPTION_TRIGGER_CONTENT_CLASS_NAME,
} from "@bb/shared-ui/option-display";
import { EnvironmentProviderIcon } from "@/components/plugin/EnvironmentProviderIcon";
import { machinePhaseLabel } from "@/components/machines/machine-status";
import { REUSE_ENVIRONMENT_ICON_NAME } from "@/lib/environment-workspace-display";
import {
  encodeProviderValue,
  parseEnvironmentValue,
} from "./environment-picker-value";
import { providerInputsControlRequired } from "./environment-provider-inputs";

export interface EnvironmentPickerUIProps {
  value: string;
  sources: readonly ProjectSource[];
  host: Host | null;
  isLocal: boolean;
  muted?: boolean;
  disabled?: boolean;
  isLoading?: boolean;
  className?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  defaultOpen?: boolean;
  modal?: boolean;
  onRequestMachineSetup?: (host: Host) => void;
  providers?: readonly SystemEnvironmentProvider[];
  projectless?: boolean;
  providersByHostId?: ReadonlyMap<
    string,
    readonly SystemEnvironmentProvider[] | undefined
  >;
  selectedProviderHostId?: string | null;
  inputsControlProviderIds?: ReadonlySet<string>;
  onSelectProvider?: (
    provider: SystemEnvironmentProvider,
    hostId: string | null,
  ) => void;
  onSelectReuse?: () => void;
}

export const PROVIDER_INPUTS_CONTROL_MISSING_REASON =
  "Needs its plugin's control";

const NO_INPUTS_CONTROL_PROVIDER_IDS: ReadonlySet<string> = new Set();
const REUSE_ENVIRONMENT_OPTION_LABEL = "Reuse existing";

function providerDisabledReason(
  provider: SystemEnvironmentProvider,
  inputsControlProviderIds: ReadonlySet<string>,
): string | null {
  if (provider.availability?.status === "unavailable") {
    return provider.availability.message;
  }
  if (
    !inputsControlProviderIds.has(provider.id) &&
    providerInputsControlRequired(provider)
  ) {
    return PROVIDER_INPUTS_CONTROL_MISSING_REASON;
  }
  return null;
}

function hostUnavailableReason(host: Host | null): string | null {
  if (host === null) return "No host connected";
  if (host.status !== "connected") return "Host is offline";
  return host.lifecycle.phase === "active"
    ? null
    : (machinePhaseLabel(host.lifecycle) ?? "Host unavailable");
}

export function EnvironmentPickerUI({
  value,
  sources,
  host,
  isLocal,
  muted,
  disabled = false,
  isLoading = false,
  className,
  open,
  onOpenChange,
  defaultOpen,
  modal = false,
  onRequestMachineSetup,
  providers = [],
  projectless = false,
  providersByHostId,
  selectedProviderHostId = null,
  inputsControlProviderIds = NO_INPUTS_CONTROL_PROVIDER_IDS,
  onSelectProvider,
  onSelectReuse,
}: EnvironmentPickerUIProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(
    defaultOpen ?? false,
  );
  const commandRef = useRef<HTMLDivElement>(null);
  const handleOpenChange = (nextOpen: boolean) => {
    setUncontrolledOpen(nextOpen);
    onOpenChange?.(nextOpen);
  };
  const availableHost = host?.type === "ephemeral" ? null : host;
  const hostId = availableHost?.id ?? null;
  const unavailable = hostUnavailableReason(availableHost);
  const missingCheckout =
    !projectless &&
    hostId !== null &&
    !findLocalPathProjectSourceForHost(sources, hostId);
  const parsed = parseEnvironmentValue(value);
  const reuse = parsed?.type === "reuse";
  const scope = providers.filter(
    (provider) => provider.requires.projectless === projectless,
  );
  const selectedProvider =
    parsed?.type === "provider"
      ? scope.find((provider) => provider.id === parsed.environmentProviderId)
      : undefined;
  const hostlessProviders = scope.filter(
    (provider) => provider.machineProviderId,
  );
  const resolvedProviders =
    providersByHostId && hostId !== null
      ? new Map(
          providersByHostId
            .get(hostId)
            ?.map((provider) => [provider.id, provider]),
        )
      : null;
  const hostProviders =
    unavailable === null
      ? scope.flatMap((provider) => {
          if (provider.machineProviderId) return [];
          const resolved =
            resolvedProviders === null
              ? provider
              : resolvedProviders.get(provider.id);
          if (resolved === undefined) return [];
          const selected =
            selectedProviderHostId === hostId &&
            selectedProvider?.id === resolved.id;
          return selected || resolved.availability?.status !== "unavailable"
            ? [resolved]
            : [];
        })
      : [];
  const triggerProvider =
    selectedProvider?.machineProviderId || unavailable === null
      ? selectedProvider
      : undefined;
  const label = reuse
    ? REUSE_ENVIRONMENT_OPTION_LABEL
    : (triggerProvider?.displayName ?? unavailable ?? "Choose environment");
  const setupHost =
    unavailable === null && missingCheckout && onRequestMachineSetup
      ? availableHost
      : null;
  const emptyReason =
    unavailable ??
    (hostProviders.length === 0 && !setupHost && hostlessProviders.length === 0
      ? missingCheckout
        ? "Not set up for this project"
        : "No environments available"
      : null);
  const showHostSection =
    emptyReason !== null || hostProviders.length > 0 || setupHost !== null;
  const providerItem = (
    provider: SystemEnvironmentProvider,
    providerHostId: string | null,
  ) => {
    const reason = providerDisabledReason(provider, inputsControlProviderIds);
    return (
      <EnvironmentMenuItem
        key={provider.id}
        value={encodeProviderValue(provider.id)}
        label={provider.displayName}
        description={
          provider.availability?.status === "setup-required"
            ? provider.availability.message
            : (reason ?? undefined)
        }
        icon={provider}
        selected={
          selectedProvider?.id === provider.id &&
          selectedProviderHostId === providerHostId
        }
        disabled={reason !== null}
        onSelect={() => {
          onSelectProvider?.(provider, providerHostId);
          handleOpenChange(false);
        }}
      />
    );
  };

  return (
    <Popover
      open={open ?? uncontrolledOpen}
      onOpenChange={handleOpenChange}
      modal={modal}
    >
      <PopoverTrigger asChild disabled={disabled}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Environment"
          aria-description={isLoading ? "Loading environments" : label}
          aria-busy={isLoading}
          disabled={disabled}
          className={cn(
            OPTION_BASE_CLASS_NAME,
            !disabled && OPTION_INTERACTIVE_CLASS_NAME,
            !disabled && LIST_HOVER_TRANSITION,
            muted && OPTION_MUTED_CLASS_NAME,
            disabled && "cursor-default disabled:opacity-100",
            className,
          )}
        >
          <span className={OPTION_TRIGGER_CONTENT_CLASS_NAME}>
            {isLoading ? (
              <>
                <ActivityMotion
                  motion="spin"
                  icon="Spinner"
                  iconClassName={COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS}
                />
                <span className="sr-only">Loading environments</span>
                <Skeleton
                  aria-hidden
                  data-environment-loading-placeholder="trigger"
                  className="h-3 w-20 rounded-sm"
                />
              </>
            ) : (
              <>
                {triggerProvider ? (
                  <EnvironmentProviderIcon
                    provider={triggerProvider}
                    className={COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS}
                  />
                ) : (
                  <Icon
                    name={
                      reuse
                        ? REUSE_ENVIRONMENT_ICON_NAME
                        : unavailable
                          ? "AlertTriangle"
                          : "Laptop"
                    }
                    className={COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS}
                  />
                )}
                <span className="min-w-0 truncate" title={label}>
                  {label}
                </span>
              </>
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
        mobileClassName={PICKER_MOBILE_CLASS_NAME}
        align="start"
        aria-label="Environment"
        mobileTitle="Environment"
        autoFocusRef={isLoading ? undefined : commandRef}
        className="flex w-auto max-w-80 min-w-52 flex-col overflow-hidden p-0 max-md:min-h-0 max-md:w-full max-md:flex-1"
      >
        {isLoading ? (
          <ListLoadingPlaceholder label="Loading environments" />
        ) : (
          <Command
            ref={commandRef}
            label="Environment"
            shouldFilter={false}
            defaultValue={reuse ? "reuse" : value}
            className="min-h-0"
          >
            <CommandList className="min-h-0 max-h-none flex-1 overscroll-contain">
              {showHostSection ? (
                <CommandGroup
                  heading={
                    isLocal && !reuse && !selectedProvider?.machineProviderId
                      ? undefined
                      : availableHost?.name
                  }
                >
                  {emptyReason ? (
                    <CommandItem
                      value="unavailable"
                      disabled
                      className="whitespace-normal break-words text-xs text-muted-foreground"
                    >
                      {emptyReason}
                    </CommandItem>
                  ) : null}
                  {onSelectProvider
                    ? hostProviders.map((provider) =>
                        providerItem(provider, hostId),
                      )
                    : null}
                  {setupHost ? (
                    <EnvironmentMenuItem
                      value="setup"
                      label={`Set up on ${setupHost.name}…`}
                      icon="Plus"
                      selected={false}
                      onSelect={() => {
                        onRequestMachineSetup?.(setupHost);
                        handleOpenChange(false);
                      }}
                    />
                  ) : null}
                </CommandGroup>
              ) : null}
              {onSelectProvider && hostlessProviders.length > 0 ? (
                <>
                  {showHostSection ? (
                    <CommandSeparator className="mx-0 shrink-0" />
                  ) : null}
                  <CommandGroup>
                    {hostlessProviders.map((provider) =>
                      providerItem(provider, null),
                    )}
                  </CommandGroup>
                </>
              ) : null}
              {onSelectReuse ? (
                <>
                  <CommandSeparator className="mx-0 shrink-0" />
                  <CommandGroup>
                    <EnvironmentMenuItem
                      value="reuse"
                      label={REUSE_ENVIRONMENT_OPTION_LABEL}
                      icon={REUSE_ENVIRONMENT_ICON_NAME}
                      selected={reuse}
                      onSelect={() => {
                        onSelectReuse();
                        handleOpenChange(false);
                      }}
                    />
                  </CommandGroup>
                </>
              ) : null}
            </CommandList>
          </Command>
        )}
      </PopoverContent>
    </Popover>
  );
}

interface EnvironmentMenuItemProps {
  value: string;
  label: string;
  description?: string;
  icon: IconName | SystemEnvironmentProvider;
  selected: boolean;
  onSelect: () => void;
  disabled?: boolean;
}

function EnvironmentMenuItem({
  value,
  label,
  description,
  icon,
  selected,
  onSelect,
  disabled,
}: EnvironmentMenuItemProps) {
  const iconClassName = cn(
    "mt-px text-muted-foreground max-md:pointer-coarse:mt-0",
    COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS,
  );
  return (
    <CommandItem
      value={value}
      disabled={disabled}
      aria-current={selected ? "true" : undefined}
      onSelect={onSelect}
      className={cn(
        "flex items-start justify-between gap-3 whitespace-normal",
        "py-[0.3125rem] text-xs max-md:pointer-coarse:py-2",
        LIST_HOVER_TRANSITION,
      )}
    >
      <span className="flex min-w-0 flex-1 items-start gap-2">
        {typeof icon === "string" ? (
          <Icon name={icon} className={iconClassName} />
        ) : (
          <EnvironmentProviderIcon provider={icon} className={iconClassName} />
        )}
        <span className="flex min-w-0 flex-col">
          <span className="whitespace-normal break-words text-xs">{label}</span>
          {description ? (
            <span className="mt-0.5 whitespace-normal break-words text-xs leading-snug text-muted-foreground">
              {description}
            </span>
          ) : null}
        </span>
      </span>
      <Icon
        name="Check"
        className={cn(
          COARSE_POINTER_ICON_SIZE_CLASS,
          "shrink-0",
          selected ? "opacity-100" : "opacity-0",
        )}
      />
    </CommandItem>
  );
}

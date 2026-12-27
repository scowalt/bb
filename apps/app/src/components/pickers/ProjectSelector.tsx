import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { useComposedRefs } from "@radix-ui/react-compose-refs";
import { Button } from "@bb/shared-ui/button";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@bb/shared-ui/command";
import { Icon } from "@bb/shared-ui/icon";
import { formatCompactRelativeTime } from "@bb/shared-ui/info-list-row";
import { cn } from "@bb/shared-ui/lib/utils";
import {
  OPTION_BASE_CLASS_NAME,
  OPTION_INTERACTIVE_CLASS_NAME,
  OPTION_MUTED_CLASS_NAME,
  OPTION_TRIGGER_CONTENT_CLASS_NAME,
} from "@bb/shared-ui/option-display";
import { Popover, PopoverContent, PopoverTrigger } from "@bb/shared-ui/popover";
import { useScrollOverflowState } from "@bb/shared-ui/use-scroll-overflow-state";
import { searchPickerOptions } from "@bb/fuzzy-match";
import { useResetPickerScroll } from "@bb/shared-ui/hooks/use-reset-picker-scroll";
import {
  useAppCommandContext,
  useAppCommandHandler,
  useAppCommandRunner,
  useAppCommandShortcut,
} from "@/components/commands/AppCommandProvider";
import { AppCommandShortcutHint } from "@/components/commands/AppCommandShortcutHint";
import {
  APP_COMPOSER_SELECTOR,
  composerHoldsCaret,
  isActiveComposerShell,
} from "@/lib/active-composer";
import { isEditableKeyboardTarget } from "@/lib/app-keybindings";
import { useOptionalPaneContext } from "@/views/thread-detail/PaneContext";
import {
  resolveModelPickerToggle,
  type ModelPickerScope,
} from "./modelPickerToggle";
import { ProjectMark } from "./ProjectMark";

const PROJECT_SEARCH_MIN_OPTIONS = 5;
const NO_HIGHLIGHT_VALUE = "__project-picker-idle__";
const NO_PROJECT_VALUE = "no-project";
const PROJECT_PICKER_ITEM_CLASS_NAME =
  "py-[0.3125rem] text-xs max-md:pointer-coarse:py-2";
const RECENT_PROJECT_LIMIT = 6;
const RECENT_PROJECT_GROUP_CLASS_NAME = "p-1 [&_[cmdk-group-heading]]:py-1";

export interface ProjectSelectorOption {
  id: string;
  name: string;
  iconUrl?: string | null;
  folders?: readonly string[];
  lastStartedAt?: number;
}

function shortFolderPath(folder: string): string {
  return folder
    .split(/[\\/]+/u)
    .filter(Boolean)
    .slice(-2)
    .join("/");
}

function recentProjectsOf(
  projects: readonly ProjectSelectorOption[],
): readonly ProjectSelectorOption[] {
  return projects
    .filter((project) => project.lastStartedAt !== undefined)
    .sort(
      (left, right) => (right.lastStartedAt ?? 0) - (left.lastStartedAt ?? 0),
    )
    .slice(0, RECENT_PROJECT_LIMIT);
}

export interface ProjectSelectorCreateProjectConfig {
  onCreate: () => void;
  disabled?: boolean;
  isCreating?: boolean;
}

export interface ProjectSelectorOpenRequest {
  onHandled: () => void;
}

interface ProjectSelectorProps {
  projects: readonly ProjectSelectorOption[];
  value: string | null;
  onChange: (projectId: string | null) => void;
  allowNoProject?: boolean;
  noProjectLabel?: string;
  noProjectIcon?: string;
  allProjectsValue?: string;
  variant?: "ghost" | "outline";
  createProject?: ProjectSelectorCreateProjectConfig;
  disabled?: boolean;
  isLoading?: boolean;
  showChevronWhenDisabled?: boolean;
  className?: string;
  defaultOpen?: boolean;
  modal?: boolean;
  registerToggleCommand?: boolean;
  openRequest?: ProjectSelectorOpenRequest;
  onCloseFocus?: () => void;
}

interface ScrollableProjectListProps {
  listRef: Ref<HTMLDivElement>;
  belowOverflow: boolean;
  children: ReactNode;
}

function ScrollableProjectList({
  listRef,
  belowOverflow,
  children,
}: ScrollableProjectListProps) {
  return (
    <div
      ref={listRef}
      className={cn(
        "min-h-0 max-h-[calc(4.5*(1lh+0.625rem)+0.25rem)] overflow-y-auto overscroll-contain text-xs max-md:pointer-coarse:max-h-[calc(4.5*(1lh+1rem)+0.25rem)] md:max-h-[calc(7.5*1.625rem)]",
        belowOverflow &&
          "[mask-image:linear-gradient(to_bottom,black_calc(100%_-_0.25rem),transparent)] md:[mask-image:linear-gradient(to_bottom,black_calc(100%_-_0.5rem),transparent)]",
      )}
    >
      {children}
    </div>
  );
}

interface ProjectItemProps {
  project: ProjectSelectorOption;
  selected: boolean;
  onSelect: (projectId: string) => void;
  recentRank?: number;
  now?: number;
  showFolder?: boolean;
}

function ProjectItem({
  project,
  selected,
  onSelect,
  recentRank,
  now,
  showFolder = false,
}: ProjectItemProps) {
  const folder = showFolder ? project.folders?.[0] : undefined;
  return (
    <CommandItem
      value={project.id}
      keywords={[project.name]}
      aria-current={selected ? "true" : undefined}
      onSelect={() => onSelect(project.id)}
      className={PROJECT_PICKER_ITEM_CLASS_NAME}
    >
      {project.iconUrl === undefined ? (
        <Icon
          name="Folder"
          className="size-4 text-muted-foreground"
          aria-hidden
        />
      ) : (
        <ProjectMark
          key={project.iconUrl}
          name={project.name}
          iconUrl={project.iconUrl}
          placement="row"
        />
      )}
      <span className="min-w-0 flex-1 truncate">{project.name}</span>
      {folder === undefined ? null : (
        <span className="max-w-28 shrink-0 truncate font-mono text-2xs text-muted-foreground">
          {shortFolderPath(folder)}
        </span>
      )}
      {recentRank !== undefined &&
      project.lastStartedAt !== undefined &&
      now !== undefined ? (
        <>
          <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
            {formatCompactRelativeTime({
              timestamp: project.lastStartedAt,
              now,
            })}
          </span>
          <CommandShortcut className="w-3 text-center tracking-normal">
            {recentRank}
          </CommandShortcut>
        </>
      ) : null}
      <Icon
        name="Check"
        className={cn("ml-auto size-4", selected ? "opacity-100" : "opacity-0")}
        aria-hidden
      />
    </CommandItem>
  );
}

export function ProjectSelector({
  projects,
  value,
  onChange,
  allowNoProject = false,
  noProjectLabel,
  noProjectIcon = "FolderMinus",
  allProjectsValue,
  variant = "ghost",
  createProject,
  disabled: disabledProp = false,
  isLoading = false,
  showChevronWhenDisabled = false,
  className,
  defaultOpen,
  modal = false,
  registerToggleCommand = false,
  openRequest,
  onCloseFocus,
}: ProjectSelectorProps) {
  const [open, setOpen] = useState(defaultOpen ?? false);
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedValue, setHighlightedValue] = useState(NO_HIGHLIGHT_VALUE);
  const commandRef = useRef<HTMLDivElement>(null);
  const keyboardNavigationRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const openedWithoutPointerRef = useRef(false);
  const focusSearchOnOpenRef = useRef(false);
  const closedByOutsideInteractionRef = useRef(false);
  const holdFocusUntilUsedRef = useRef(false);
  const handledOpenRequestRef = useRef<ProjectSelectorOpenRequest | undefined>(
    undefined,
  );
  const listRef = useResetPickerScroll<HTMLDivElement>(searchQuery);
  const [listElement, setListElement] = useState<HTMLDivElement | null>(null);
  const { scrollRef, belowOverflow } = useScrollOverflowState<HTMLDivElement>({
    enabled: listElement !== null,
    measureOverflow: true,
  });
  const composedListRef = useComposedRefs(listRef, scrollRef, setListElement);
  useLayoutEffect(() => {
    if (!keyboardNavigationRef.current) return;
    const items =
      commandRef.current?.querySelectorAll<HTMLElement>("[cmdk-item]");
    const highlightedItem = Array.from(items ?? []).find(
      (item) => item.dataset.value === highlightedValue,
    );
    highlightedItem?.scrollIntoView({ block: "nearest" });
  }, [highlightedValue]);
  const disabled = disabledProp || isLoading;
  const showSearch = projects.length > PROJECT_SEARCH_MIN_OPTIONS;
  const filteredProjects = useMemo(
    () =>
      showSearch
        ? searchPickerOptions({
            options: projects,
            query: searchQuery,
            getLabel: (project) => project.name,
            getAliases: (project) =>
              project.folders?.map(shortFolderPath) ?? [],
          })
        : projects,
    [projects, searchQuery, showSearch],
  );
  const searching = searchQuery !== "";
  const hasFolders = projects.some((project) => project.folders?.length);
  const recentProjects = useMemo(
    () => (showSearch ? recentProjectsOf(projects) : []),
    [projects, showSearch],
  );
  const showRecent = !searching && recentProjects.length > 0;
  const otherProjects = useMemo(
    () =>
      showRecent
        ? projects.filter((project) => !recentProjects.includes(project))
        : projects,
    [projects, recentProjects, showRecent],
  );
  const [now, setNow] = useState(() => Date.now());
  const selected = value !== null ? projects.find((p) => p.id === value) : null;
  const allProjectsSelected =
    allProjectsValue !== undefined && value === allProjectsValue;
  const fallback =
    !allowNoProject && !allProjectsSelected && !selected ? projects[0] : null;
  const noProjectSelected = allowNoProject && value === null;
  const triggerLabel = isLoading
    ? "Loading projects…"
    : (selected?.name ??
      fallback?.name ??
      (allProjectsSelected ? "All projects" : undefined) ??
      (noProjectSelected
        ? (noProjectLabel ?? "No project")
        : "Work in a project"));
  const compactTriggerLabel = isLoading
    ? "Loading…"
    : (selected?.name ??
      fallback?.name ??
      (allProjectsSelected
        ? "All projects"
        : noProjectSelected && noProjectLabel !== undefined
          ? noProjectLabel
          : "No project"));
  const triggerProject = isLoading ? null : (selected ?? fallback);
  const triggerIcon =
    isLoading || triggerProject || allProjectsSelected
      ? "Folder"
      : noProjectSelected
        ? noProjectIcon
        : "FolderPlus";
  const createProjectAction = createProject;
  const createProjectLabel = createProjectAction?.isCreating
    ? "Creating..."
    : "New project";
  const showActionSeparator =
    projects.length > 0 &&
    (Boolean(createProjectAction) ||
      allowNoProject ||
      allProjectsValue !== undefined);
  const currentRowValue =
    selected?.id ??
    fallback?.id ??
    (noProjectSelected
      ? NO_PROJECT_VALUE
      : allProjectsSelected
        ? allProjectsValue
        : undefined) ??
    NO_HIGHLIGHT_VALUE;
  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setNow(Date.now());
      closedByOutsideInteractionRef.current = false;
    } else {
      focusSearchOnOpenRef.current = false;
      holdFocusUntilUsedRef.current = false;
    }
    setOpen(nextOpen);
    setHighlightedValue(NO_HIGHLIGHT_VALUE);
    if (!nextOpen) {
      setSearchQuery("");
    }
  };
  const handlePointerOpenChange = (nextOpen: boolean) => {
    if (nextOpen) openedWithoutPointerRef.current = false;
    handleOpenChange(nextOpen);
  };
  useEffect(() => {
    if (
      openRequest === undefined ||
      handledOpenRequestRef.current === openRequest ||
      (isLoading && !disabledProp)
    ) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      handledOpenRequestRef.current = openRequest;
      if (!disabledProp) {
        openedWithoutPointerRef.current = true;
        focusSearchOnOpenRef.current = true;
        holdFocusUntilUsedRef.current = true;
        keyboardNavigationRef.current = true;
        closedByOutsideInteractionRef.current = false;
        setNow(Date.now());
        setSearchQuery("");
        setHighlightedValue(currentRowValue);
        setOpen(true);
      }
      openRequest.onHandled();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [currentRowValue, disabledProp, isLoading, openRequest]);
  useEffect(() => {
    if (!open || !focusSearchOnOpenRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      if (!focusSearchOnOpenRef.current) return;
      (showSearch ? searchInputRef : commandRef).current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, showSearch]);
  const selectProject = (projectId: string | null) => {
    onChange(projectId);
    handleOpenChange(false);
  };
  const commandRunner = useAppCommandRunner();
  const handleToggleShortcut = (event: KeyboardEvent): boolean => {
    if (!registerToggleCommand) return false;
    const command = commandRunner.getShortcutCommand(event.nativeEvent, [
      "projectPicker.toggle",
    ]);
    if (command === null || !commandRunner.dispatch(command, event.target)) {
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    return true;
  };
  const handleRecentDigit = (event: KeyboardEvent): void => {
    if (!showRecent || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.nativeEvent.isComposing || !/^[1-6]$/u.test(event.key)) return;
    const project = recentProjects[Number(event.key) - 1];
    if (project === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    selectProject(project.id);
  };

  const registeredToggleShortcut = useAppCommandShortcut(
    "projectPicker.toggle",
  );
  const toggleShortcut = registerToggleCommand
    ? registeredToggleShortcut
    : null;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const paneContext = useOptionalPaneContext();
  const isFocusedPane = paneContext?.isFocused ?? true;
  const isSplitPane = paneContext?.isSplitPane ?? false;
  const resolveCommandScope = useCallback(
    (target: EventTarget | null): ModelPickerScope => {
      const composer =
        triggerRef.current?.closest(APP_COMPOSER_SELECTOR) ?? null;
      return {
        disabled,
        isFocusedPane,
        isSplitPane,
        isActiveComposer: isActiveComposerShell(composer, target),
        caretInThisComposer: composerHoldsCaret(composer, target),
        editableOutsideComposer:
          isEditableKeyboardTarget(target) &&
          !(
            target instanceof Element &&
            target.closest(APP_COMPOSER_SELECTOR) !== null
          ),
      };
    },
    [disabled, isFocusedPane, isSplitPane],
  );
  useAppCommandContext(
    "projectPickerOpen",
    registerToggleCommand && open && !disabled,
  );
  useAppCommandHandler(
    "projectPicker.toggle",
    ({ target }) => {
      const action = resolveModelPickerToggle({
        open,
        ...resolveCommandScope(target),
      });
      if (action === "ignore") return false;
      if (action === "open") openedWithoutPointerRef.current = true;
      handleOpenChange(action === "open");
      return true;
    },
    50,
    registerToggleCommand,
  );

  return (
    <Popover open={open} onOpenChange={handlePointerOpenChange} modal={modal}>
      <PopoverTrigger asChild disabled={disabled}>
        <Button
          ref={triggerRef}
          type="button"
          variant={variant}
          size="sm"
          aria-label={
            toggleShortcut
              ? `Project: ${triggerLabel} (${toggleShortcut.label})`
              : `Project: ${triggerLabel}`
          }
          aria-keyshortcuts={toggleShortcut?.ariaKeyshortcuts}
          aria-busy={isLoading || undefined}
          disabled={disabled}
          data-promptbox-project-control=""
          className={cn(
            OPTION_BASE_CLASS_NAME,
            variant === "ghost" && !disabled && OPTION_INTERACTIVE_CLASS_NAME,
            disabled && "cursor-default disabled:opacity-100",
            variant === "ghost" && OPTION_MUTED_CLASS_NAME,
            className,
          )}
        >
          <span className={OPTION_TRIGGER_CONTENT_CLASS_NAME}>
            {triggerProject?.iconUrl === undefined ? (
              <Icon
                name={triggerIcon}
                className="size-3.5 shrink-0"
                aria-hidden
              />
            ) : (
              <ProjectMark
                key={triggerProject.iconUrl}
                name={triggerProject.name}
                iconUrl={triggerProject.iconUrl}
                placement="trigger"
              />
            )}
            <span className="min-w-0 truncate" data-promptbox-full-label="">
              {triggerLabel}
            </span>
            <span className="min-w-0 truncate" data-promptbox-compact-label="">
              {compactTriggerLabel}
            </span>
          </span>
          {disabled && !showChevronWhenDisabled ? null : (
            <Icon
              name="ChevronDown"
              className="size-3.5 shrink-0 text-muted-foreground"
              aria-hidden
            />
          )}
          <AppCommandShortcutHint
            shortcut={disabled ? null : toggleShortcut}
            className="ml-1"
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Project"
        mobileTitle="Project"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (showSearch) {
            searchInputRef.current?.focus();
          } else {
            commandRef.current?.focus();
          }
        }}
        onFocusOutside={(event) => {
          if (!holdFocusUntilUsedRef.current) return;
          event.preventDefault();
          (showSearch ? searchInputRef : commandRef).current?.focus();
        }}
        onInteractOutside={(event) => {
          if (!event.defaultPrevented) {
            closedByOutsideInteractionRef.current = true;
          }
        }}
        onCloseAutoFocus={(event) => {
          if (
            onCloseFocus === undefined ||
            !openedWithoutPointerRef.current ||
            closedByOutsideInteractionRef.current
          ) {
            return;
          }
          event.preventDefault();
          onCloseFocus();
        }}
        className="flex w-64 flex-col overflow-hidden p-0 max-md:min-h-0 max-md:flex-1"
      >
        <Command
          ref={commandRef}
          label="Search projects"
          shouldFilter={false}
          value={highlightedValue}
          onValueChange={setHighlightedValue}
          onPointerDownCapture={() => {
            holdFocusUntilUsedRef.current = false;
          }}
          onKeyDownCapture={(event) => {
            holdFocusUntilUsedRef.current = false;
            keyboardNavigationRef.current = true;
            if (handleToggleShortcut(event)) return;
            handleRecentDigit(event);
          }}
          onPointerMoveCapture={() => {
            keyboardNavigationRef.current = false;
          }}
          className="min-h-0"
        >
          {showSearch ? (
            <CommandInput
              ref={searchInputRef}
              aria-label="Search projects"
              placeholder={
                hasFolders ? "Search name or folder" : "Search projects"
              }
              value={searchQuery}
              onValueChange={setSearchQuery}
              className="h-8 text-xs"
            />
          ) : null}
          <CommandList className="flex min-h-0 flex-1 flex-col overflow-hidden [&>[cmdk-list-sizer]]:flex [&>[cmdk-list-sizer]]:min-h-0 [&>[cmdk-list-sizer]]:flex-col">
            {projects.length > 0 ? (
              showRecent ? (
                <ScrollableProjectList
                  listRef={composedListRef}
                  belowOverflow={belowOverflow}
                >
                  <CommandGroup
                    heading="Recent"
                    className={RECENT_PROJECT_GROUP_CLASS_NAME}
                  >
                    {recentProjects.map((project, index) => (
                      <ProjectItem
                        key={project.id}
                        project={project}
                        selected={project.id === value}
                        onSelect={selectProject}
                        recentRank={index + 1}
                        now={now}
                      />
                    ))}
                  </CommandGroup>
                  {otherProjects.length > 0 ? (
                    <CommandGroup
                      heading="All projects"
                      className={RECENT_PROJECT_GROUP_CLASS_NAME}
                    >
                      {otherProjects.map((project) => (
                        <ProjectItem
                          key={project.id}
                          project={project}
                          selected={project.id === value}
                          onSelect={selectProject}
                        />
                      ))}
                    </CommandGroup>
                  ) : null}
                </ScrollableProjectList>
              ) : (
                <CommandGroup
                  heading="Project"
                  className="flex min-h-0 flex-col pb-0 [&>[cmdk-group-heading]]:shrink-0 [&>[cmdk-group-items]]:flex [&>[cmdk-group-items]]:min-h-0 [&>[cmdk-group-items]]:flex-col"
                >
                  <ScrollableProjectList
                    listRef={composedListRef}
                    belowOverflow={belowOverflow}
                  >
                    {filteredProjects.map((project) => (
                      <ProjectItem
                        key={project.id}
                        project={project}
                        selected={project.id === value}
                        onSelect={selectProject}
                        showFolder={searching}
                      />
                    ))}
                    {showSearch && filteredProjects.length === 0 ? (
                      <div className="px-2 py-1.5 text-xs text-muted-foreground max-md:pointer-coarse:py-2">
                        No projects found
                      </div>
                    ) : null}
                  </ScrollableProjectList>
                </CommandGroup>
              )
            ) : null}
            {createProjectAction ||
            allowNoProject ||
            allProjectsValue !== undefined ? (
              <div className="shrink-0">
                {showActionSeparator ? <CommandSeparator /> : null}
                <CommandGroup
                  heading={projects.length === 0 ? "Project" : undefined}
                >
                  {allProjectsValue !== undefined ? (
                    <CommandItem
                      value={allProjectsValue}
                      aria-current={allProjectsSelected ? "true" : undefined}
                      onSelect={() => selectProject(allProjectsValue)}
                      className={PROJECT_PICKER_ITEM_CLASS_NAME}
                    >
                      <Icon
                        name="Folder"
                        className="text-muted-foreground"
                        aria-hidden
                      />
                      <span className="min-w-0 flex-1">All projects</span>
                      {allProjectsSelected ? (
                        <Icon name="Check" aria-hidden />
                      ) : null}
                    </CommandItem>
                  ) : null}
                  {createProjectAction ? (
                    <CommandItem
                      disabled={createProjectAction.disabled}
                      value="new-project"
                      onSelect={() => {
                        createProjectAction.onCreate();
                        handleOpenChange(false);
                      }}
                      className={PROJECT_PICKER_ITEM_CLASS_NAME}
                    >
                      <Icon
                        name="FolderPlus"
                        className="size-4 text-muted-foreground"
                        aria-hidden
                      />
                      {createProjectLabel}
                    </CommandItem>
                  ) : null}
                  {allowNoProject ? (
                    <CommandItem
                      value={NO_PROJECT_VALUE}
                      aria-current={value === null ? "true" : undefined}
                      onSelect={() => selectProject(null)}
                      className={PROJECT_PICKER_ITEM_CLASS_NAME}
                    >
                      <Icon
                        name={noProjectIcon}
                        className="size-4 text-muted-foreground"
                        aria-hidden
                      />
                      {noProjectLabel ?? "Don't work in a project"}
                      <Icon
                        name="Check"
                        className={cn(
                          "ml-auto size-4",
                          value === null ? "opacity-100" : "opacity-0",
                        )}
                        aria-hidden
                      />
                    </CommandItem>
                  ) : null}
                </CommandGroup>
              </div>
            ) : null}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

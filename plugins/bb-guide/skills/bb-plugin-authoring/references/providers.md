# Agent provider API

### bb.providers.register — agent providers

A plugin can contribute a full agent provider: a picker entry whose threads
run on a **provider bridge** the plugin ships. The working reference is
`examples/plugins/echo-provider` — declaration, bridge, and conformance test
in one small package.

If the plugin links existing conversations rather than starting new ones from
the picker, register it with `visibility: "linked"` (`experimental_visibility`
in the V1 example below). Explicit provider IDs still resolve. Verify the
binding at thread start: discovery is not access control.

The contract lives in two documents in the bb repository (see
distribution.md for getting a checkout): `docs/provider-plugin-api.md` (the
declaration fields and their limits, handshake, vocabulary, presentation,
interactions, rendering, and delivery) and `docs/provider-bridge-protocol.md`
(the JSON-RPC wire grammar). This reference covers how to build, test, and
ship a provider plugin.

```ts
bb.providers.register({
  id: "echo-agent", // stable public id; thread rows persist it
  displayName: "Echo Agent", // 1-80 chars, shown in the picker
  icon: "./icons/echo.svg", // optional; see "The icon" below
  family: "echo", // optional grouping key for related providers
  // Copy core surfaces render (usage banners, pickers, the guide).
  strings: {
    signInHint: "Run `echo-agent login` on the machine to sign in.",
    expiredHint:
      "Your Echo session expired. Run `echo-agent login`, then reload.",
    installUrl: "https://example.com/echo-agent",
    brandPrefix: "Echo ", // optional; stripped from model display names
    planModeCopy: "Echo will plan without executing.", // optional
    iconTint: { light: "#334155", dark: "#CBD5E1" }, // optional
  },
  experimental_bridgeOptions: { launch: { command: "echo-agent" } },
  experimental_visibility: "always", // default; "installed" needs health
  // Which sessionless provider/* methods the bridge supports.
  maintenance: { health: false, usage: false, installation: false },
  capabilities: {
    supportsServiceTier: false,
    supportsNativeUserQuestion: false,
    fork: "none", // "none" | "tip" | "checkpoint"
    supportsManualCompaction: false,
    supportsThreadArchive: false, // bb mirrors archive/unarchive onto it
    supportsThreadRename: false, // bb forwards renames to it
    permissionModes: ["full"], // non-empty, no duplicates
    reasoningLevels: ["medium"], // coarse fallback ladder
  },
  reasoningLevels: [{ id: "medium", label: "Medium" }], // labelled picker options
  serviceTiers: undefined, // e.g. [{ id: "default", label: "Default" }, { id: "fast", label: "Fast" }]; experimental_icon (a host glyph or a declared "<pluginId>/<name>" icon) overrides the selected tier's default Zap glyph
  composerActions: [], // skills typeahead is implicit; ["plan"] opts into plan mode
  models: { fallback: [], scope: "workspace" },
  env: { passthrough: ["BB_ECHO_AGENT_EXECUTABLE"] },
  deriveProviderOptions(ctx) {
    return {
      verbose: ctx.settings.verbose === true,
      plan: ctx.promptMode === "plan",
    };
  },
});
```

Put the provider's own knobs in the plugin's `bb.settings.define` values and
pass them to the bridge through `deriveProviderOptions`. Use
`experimental_bridgeOptions` for immutable launch facts, `extensionKinds` for
provider-specific item or state payloads (your app reads the latest state with
`experimental_useThreadExtensionState`), and `completedTurnDisplay: "flat"`
when your agent narrates its work in text the user should keep reading. Each
field's contract and limits are in `docs/provider-plugin-api.md` §1.

Bridges that reconcile bb-injected skills with the agent's own catalog use the
same skills index as core. `experimental_scanSkillFiles` walks one root (links
followed for user roots, bounded by `boundaryPath` for project roots) and
returns each `SKILL.md` with its bytes and SHA-256 digest.
`experimental_selectedSkillMentions` returns the skill mentions the user picked
in the composer, validated against their exact text ranges, so a typed `/name`
is never mistaken for a selection.

**The icon.** `icon` takes the two shapes of `bb.branding.icon` — a named
host glyph (`"Zap"`) or a plugin-relative SVG path (`"./icons/echo.svg"`) —
plus one `bb.branding.icon` itself refuses: one of the plugin's declared
icons by its namespaced glyph (`"<pluginId>/<name>"`, an entry of
`bb.branding.icons`; the plugin id must be this plugin's and
the name declared, else the plugin fails to load). A path-shaped SVG is
served as declared behind `nosniff` and a `default-src 'none'` CSP; it is
not in the manifest, so `bb plugin build` cannot check it — keep it free of
the script vectors the build refuses in a logo. A path or a declared icon is
served to clients as a `logoUrl` and drawn as a `currentColor` mask, so a
monochrome mark follows the bb theme (and the declared `strings.iconTint`)
with no frontend bundle; a full-colour logo renders as a silhouette. A glyph
name carries no bytes, so there is no `logoUrl` and clients draw the glyph
from the shared icon set.

With `@get-bb/plugin` and bb SDK 0.6.356 or later, inject `Shell` in the app
and use `ctx.shell.agentPresentation.add({ providerId, icon, threadHeader, activity: "compact" })`
for an agent. Both `threadHeader` and `activity` are optional. Compact activity
folds reasoning and tools, leaving messages alone. For an icon alone, use
`ctx.shell.providerIcon.add({ providerKind, providerId, icon })`. Register only
one of the two for the same agent.

With `@get-bb/plugin` 1.0.0-rc.16 and SDK 0.6.360, pass
`message: ChatMessage` to `agentPresentation.add` to render the conversation in
your agent's threads: assistant replies and people's messages, whether sent from
bb or imported by the provider. Messages from other agents, automations and bb
itself keep bb's layout. For transient content like a typing
indicator, `timelineFooter` receives the thread ID after the messages.

With `@get-bb/plugin` 1.0.0-rc.17 and SDK 0.6.361, `activity: "hidden"`
omits reasoning, tools (including failed and interrupted calls) and the native
working indicator. Use `completedTurnDisplay: "flat"` so the app can distinguish
individual rows. Background jobs, workflows, subagents and to-dos are hidden too, in the timeline
and above the composer, so your agent should say when work is still running.
So are bb's own messages to the agent, such as a child thread finishing. Messages from people and other agents, turn failures and requests for input stay visible. This changes presentation, not stored history
or permissions. The footer receives
`{ threadId, working, action }`: use `working` for bb's normal in-progress state and
the provider's own state for remote typing or quiet background turns. `action`
(from `@get-bb/plugin` 1.0.0-rc.18 and SDK 0.6.363) is what the agent says it is
doing, such as "Reading the docs". It is the description of its latest code mode
script since the last message from a person, and null when there is none.

In a component typed with `AgentMessageProps` from `@get-bb/plugin/ui`,
use `threadId` and `messageSeq` to look up provider data. Return
`<Original />` for bb’s normal message or `<Original>{body}</Original>`
to replace the body while keeping the native layout and actions. For
a custom layout, render `content` (native Markdown and attachments)
and `actions` (native controls and metadata, with time in the menu).
Use `message`, `previousMessage` and `nextMessage` for layout. Each has an
`id`, `role` and millisecond `createdAt`; a missing neighbor is null. Neighbors
follow the loaded conversation across work rows and turn boundaries. Don't
render the message body from scratch. The host keeps the native layout on a
render error and for generated messages and controls.

For custom inline React on V1, register
`app.slots.experimental_providerIcon({ providerKind, providerId, icon })`
from an `app.tsx`:

```tsx
// app.tsx
import { definePluginApp } from "@get-bb/plugin-sdk/app";

function EchoIcon({ className }: { className?: string }) {
  return (
    <svg fill="currentColor" viewBox="0 0 24 24" className={className}>
      <path d="…" />
    </svg>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_providerIcon({
    providerKind: "agent",
    providerId: "echo-agent",
    icon: EchoIcon,
  });
});
```

A provider plugin's `app.tsx` loads in the deferred boot pass like every
other plugin's (`docs/provider-plugin-api.md` §5), so keep it small.

### `bb.providers.experimental_contributeEnv` — per-command provider environment

A plugin can contribute environment variables to any provider, including one
registered by another plugin. Register one resolver per provider id:

```ts
bb.providers.experimental_contributeEnv("claude-code", async (context) => [
  {
    name: "ANTHROPIC_BASE_URL",
    value: { serverPath: `/plugins/my-proxy/${context.hostId}` },
    reason: "Route Claude through the plugin's authenticated proxy",
  },
]);
```

The server calls the resolver for every matching start, resume, fork, and turn
command, and when it lists the provider's models or commands, checks its
health or installation, or runs an install or update on a host. Its `ExperimentalPluginProviderEnvContext` has
`threadId`, `projectId`, and `hostId`; `threadId` and `projectId` are `null`
for these host-scoped requests, which serve no thread.
First-party bridges start their CLI with these values, so a contributed
executable path or home directory (`BB_CLAUDE_CODE_EXECUTABLE`,
`BB_CODEX_BRIDGE_APP_SERVER_COMMAND`, `CODEX_HOME`, `BB_PI_BRIDGE_COMMAND`)
selects the CLI that threads, the model picker, and the installation status
all use. Return at most 32 `ExperimentalPluginProviderEnvEntry` values.
Names must match `[A-Z_][A-Z0-9_]*`; `reason` is required. A
literal `value` is forwarded as-is. `{ serverPath: "/..." }` is expanded by
the selected host against its authenticated `BB_SERVER_URL`, which is the
right form for a server route that must work from enrolled machines.

Contributions override the host shell environment. If multiple plugins return
the same name, the earlier registration wins and BB logs the conflict. When a
resolver throws, returns invalid entries or takes longer than 20 seconds for a
thread, BB does not start the turn, because the missing entries may select the
account. The sender gets a retryable error that names the plugin, not the
cause, which goes to the plugin's log; BB retries queued messages itself. The
same happens while an enabled plugin that supplied entries before is not
running. Throw to refuse a turn; return `[]` to leave the machine's own setup
in use. For a host-scoped request, a resolver that fails or takes longer than
five seconds contributes nothing. BB passes values to the provider.
`provider.env-resolved` timeline events record each entry's name, source and
reason, and leave the value out. Set `recordValue: true` on an entry to record
its value too, after any `serverPath` expansion; use it only for values that
are not secret, such as URLs, paths and flags. Shell and core entries never
record a value. The provider can still print a value in its own output.

When the contributed environment supplies credentials that replace a local
login, pair the resolver with
`bb.providers.experimental_contributeEnvHealth(providerId, resolve)`. Its
host-scoped `ExperimentalPluginProviderEnvHealthContext` contains `hostId`.
Return an `ExperimentalPluginProviderEnvHealth` `{ label, statusMessage }` only
while the proxy is usable, or `null` otherwise. BB uses it only when the
provider bridge reports `unauthenticated` or `expired`, and only when the same
plugin registered an env resolver for that provider. Installation and unknown
failures are preserved.

### `bb.providers.experimental_chooseNewThreadExecution` — choosing a new thread's model

A plugin can pick the provider, model, and reasoning level of every new
thread. Register the chooser once; bb allows one chooser per server, and a
second registration throws and names the plugin that holds it:

```ts
bb.providers.experimental_chooseNewThreadExecution(async (request) => {
  if (request.requested.model !== null) return null;
  return {
    providerId: "pi",
    model: "claude-bridge/claude-opus-5-5",
    reasoningLevel: "high",
    reason: "Opus has the lower weekly pace",
  };
});
```

bb calls the chooser once per thread create, after it resolves the thread's
environment and before it resolves provider and model defaults. Forks and
handoffs skip it. The `NewThreadExecutionRequest` has `projectId`, `hostId`
(the machine, or `null`), `origin`, `originPluginId`, `parentThreadId`,
`requested` (what the request named, `null` per field where it named nothing),
and `sources` (`"explicit"` for a user's choice, `"client-preference"` for a
remembered client default). Return a `NewThreadExecutionChoice`
(`providerId`, `model`, `reasoningLevel`, `reason`) to replace what the request
named, or `null` to leave the create alone. A choice that moves the thread to a
provider other than the one the request named, or the request named none,
drops the request's session options and service tier and lowers its permission
mode to one the new provider supports.

The chooser has 3 seconds; its second argument's `signal` aborts at the limit. A throw, a timeout,
`null`, a malformed choice, a provider that is unknown, disabled, or
unavailable, or a reasoning level the provider does not support creates the
thread as if no chooser were registered, and bb never fails a create because
of it. bb logs each applied choice with its `reason`. Pair the chooser with
the Hide the model picker general setting so people stop choosing by hand.

### `bb.providers.experimental_chooseTurnReasoningLevel` — choosing each turn's reasoning level

A plugin can pick the reasoning level of every later turn of a thread. Register
the chooser once; bb allows one per server, apart from the new-thread chooser:

```ts
bb.providers.experimental_chooseTurnReasoningLevel((request) => {
  if (request.source !== "chooser") return null;
  return { reasoningLevel: "high", reason: "the weekly pace is low" };
});
```

bb calls it when a message or an edited message is about to start a turn on an
idle thread, including a queued message that became eligible and bb's own
notices. If the provider declares
`capabilities.appliesReasoningLevelMidTurn` (bb's Pi and Claude Code providers
do), it also calls it about once a minute during a turn whose level you picked.
The next message on the thread brings your answer along if it joins the turn and
names no level, and the rest of the turn runs at it (some Claude models on Pi keep the old
level until their next turn). It also calls it to show the level the next turn
would use (a thread's default execution options, and the level a fork copies),
so a chooser must not treat every call as a turn. It does not call it for a
thread's first message, a message that joins a running turn or waits for one, a
retry, or compaction.

The `TurnReasoningLevelRequest` has `threadId`, `projectId`, `hostId` (the
machine, or `null`), `providerId`, `model`, `reasoningLevel` (what the turn
runs at if you answer `null`), and `source`:

- `"explicit"`: the message, or the thread's reasoning level override, names the
  level.
- `"chooser"`: your plugin's chooser picked the level, for the new thread or for
  an earlier turn, and nobody has named one since. The example above moves only
  these threads, so a level someone names always stays.
- `null`: any other level, such as one that carries over from a turn your
  chooser did not pick for.

Return a `TurnReasoningLevelChoice` (`reasoningLevel`, `reason`) or `null`.

bb keeps track of this for you, also while your plugin is off or fails to
answer. Each turn request records `reasoningLevelChosenBy`, the id of the plugin
whose chooser picked its level, until someone names a level. A thread's default
execution options and `bb thread show --json` show it too. A fork does not
inherit it.

The chooser has 3 seconds; its second argument's `signal` aborts at the limit.
A throw, a timeout, `null`, or a malformed choice leaves the level as it was,
and so does a standard level the thread's provider does not list. bb accepts any
other string, as it does for a message. bb never fails a message because of the
chooser, and logs each level it changes with its `reason`.

### Native skill and command roots

Declare fixed host-home or folder-relative roots with
`experimental_nativeSkillRoots` and `experimental_nativeCommandRoots`. When
only the host can find them (a moved config directory, installed vendor
plugins), set `experimental_resolvesNativeRoots` and implement
`experimental_nativeRootsHostContract` from `@get-bb/plugin-sdk/host` in the
host entry. Return absolute paths with a `user` or `project` origin, and run
`experimental_filterResolvedNativeRoots` before returning so one bad root does
not reject the complete answer; it limits each side and applies the correct
skill or command shape. Root semantics and precedence are in
`docs/provider-plugin-api.md` §1.

### The bridge

A provider bridge ships inside the plugin's `bb.host` artifact — the same
artifact a host RPC entry ships in, and a plugin may have both. Export it by
name:

```ts
// host.ts (bb.host)
import { experimental_defineProviderBridge } from "@get-bb/plugin-sdk/provider-bridge";

export const providerBridge = experimental_defineProviderBridge({
  handleLine(line) {
    /* one JSON-RPC line from the runtime */
  },
  // Optional; called once before the first line, with this plugin's
  // persistent dataDir and this process's own tempDir.
  start({ pluginId, dataDir, tempDir }) {},
  onClose() {}, // stdin closed: the runtime is gone
  onSigterm() {},
  onSigint() {},
});
```

Do not start the bridge yourself: the server builds and delivers the
artifact, and the daemon imports this export and owns the process
(`docs/provider-plugin-api.md` §2, §6). Importing the module must start
nothing, which is also what lets your conformance test drive `handleLine`
in-process. A bridge runs only for an installed, enabled plugin.

Everything a bridge compiles against is published at
`@get-bb/plugin-sdk/provider-bridge` — protocol schemas including the
`thread/delta` grammar, method maps, and the bridge kit — so list
`@get-bb/plugin-sdk` under `dependencies`, not just `devDependencies` (see
the host-entry dependency rule in backend-foundation.md; the echo example's
`package.json` shows the shape). A `bb.host` artifact cannot import bb's
private `@bb/*` workspace packages; an installed plugin could not resolve
them.

The bridge speaks the Provider Bridge Protocol, line-delimited JSON-RPC 2.0
over stdio. It emits parsed semantic deltas keyed by provider-native ids; the
runtime's delta assembler, never the bridge, mints every bb turn and item id.
Implement, following `docs/provider-bridge-protocol.md`:

- the `initialize` handshake ("Versioning and capabilities");
- `thread/start` / `thread/resume` / `thread/fork` with `thread/identity` and
  `session.reset` ("Identifiers", "Sessions");
- `turn/start` driving `thread/delta` batches ("The timeline lane", "Turn
  lifecycle", "Item lifecycle");
- `thread/stop` for both intents ("Turn lifecycle");
- reply hygiene for unknown methods and invalid params ("Transport");
- recovery hints where your provider fails recoverably ("Recovery hints").

The bridge package also exports helpers for JSON-RPC transport, child process
and environment setup, installation and version checks, tool presentation,
bounded output, and recording. Build every provider CLI's environment with
`experimental_buildProviderCliEnv(envVars)`: the bridge's own environment
without bridge-only runtime variables, plus the request's `envVars` (thread
identity, `BB_*`, and plugin contributions). Pass the same env to the launch
lookup and to the maintenance probes (`experimental_resolveExecutablePath`,
`experimental_readCliVersion`, `experimental_commandOutput`, which take it as
an optional last argument and otherwise use the bridge's own environment). Launch the provider CLI by name with
`experimental_spawnPortableProcess` (it resolves `PATH`/`PATHEXT` and npm
`.cmd` shims on Windows) and end it with `experimental_killPortableProcess`
(it terminates the whole process tree on Windows). Read
`provider-bridge-api-index.md` for every symbol, then read the installed
declaration for its exact signature.

For an ACP agent, use `@get-bb/plugin-sdk/provider-bridge/acp`. Re-export
`experimental_acpProviderBridge` as `providerBridge`. Supply a
validated `acpLaunchSpec` and an ACP dialect in the static bridge options. The
public ACP entrypoint includes the bridge, launch schema, agent probe, model
catalog, tool, and dialect contracts. It ships the `acp` (generic), `grok`,
`omp`, `opencode`, and `fx` dialects. To read another agent's own side
channels, call `experimental_registerAcpDialect({ id, ...hooks })` at module
load in the host artifact and name that id as `acpDialect`; a built-in id
cannot be replaced. `@get-bb/plugin-sdk/provider-bridge/acp-next` is a
deprecated alias of the same entrypoint; import every member from one subpath,
since a dialect registered through one is not seen by the other's bridge.

Set `modelCatalogUpdateTimeoutMs` for a dialect whose agent can publish a
replacement model list after session setup. Discovery waits for a
`config_option_update` that changes the model IDs, up to the timeout. This
hook replaces `modelCatalogSettle`.

### Testing a bridge

**Conformance.** Ship a test that drives the published kit,
`@get-bb/plugin-sdk/provider-bridge/testing`, against your bridge
in-process: export the bridge surface, wire `experimental_runBridgeConformance`
with your provider id and a transport whose `send` calls it and whose
`takeMessages` drains captured stdout
(`experimental_captureBridgeJsonRpcOutput().takeMessages`; the kit assembles
your `thread/delta` batches itself, through the runtime's real assembler), and
assert every scenario passes (see
`examples/plugins/echo-provider/provider-bridge.conformance.test.ts`). The
same kit assembles your deltas into canonical events, so a second test can
assert what each row becomes
(`examples/plugins/echo-provider/provider-bridge.stream.test.ts`). The kit
also provides the JSON-RPC harness, calibration checks, and recorded-cell
checks for parsing, request replies, semantic timeline output, and error
cases.

**Recorded replay.** Record a real session: start the host daemon with
`BB_PROVIDER_BRIDGE_RECORD_DIR=<dir>` in its environment and run a thread on
your provider (a bridge that spawns a CLI also calls
`experimental_recordProviderChildIo` right after `spawn()`); the layout is in
`docs/provider-bridge-protocol.md`, "Record mode". Redact and commit the lanes
under your plugin, then replay them in a test:
`experimental_resolveProviderBridgeLaunch({ modulePath, pluginId })` builds
the bridge process exactly as the runtime spawns it,
`experimental_replayRecording` drives the recorded runtime lane into it and
answers its requests with the recorded answers, and
`experimental_compareParity` diffs the assembled events against the
recording's own (`experimental_assembleRecordedEvents`);
`experimental_checkRecordedCellReplay` adds the recorded-cell conformance
verdicts. A bridge with a provider child passes a `ReplayProviderProfile`
whose `env` (or `rewriteRuntimeLine`) points the child at the kit's replay
script. When a deliberate bridge change alters the stream,
`experimental_rerecordCurrentBridgeLane` writes the new expectation beside
the recording (`bridge→runtime.current.ndjson`); the recording itself is
never rewritten. See
`examples/plugins/echo-provider/provider-bridge.parity.test.ts`.

import {
  Agents,
  Background,
  Cli,
  Environments,
  Files,
  Hosts,
  People,
  Storage,
  Threads,
  type Implementation,
} from "@get-bb/plugin";
import {
  definePlugin,
  resolveHostPath,
  type CliContext,
  type ServerContext,
} from "@get-bb/plugin/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  BrowserAutomation,
  BrowserHost,
  DEFAULT_PROFILE,
  idSchema,
  inputSchema,
  listSchema,
  openSchema,
  outputSchema,
  ownedSchema,
  previewOutputSchema,
  previewSchema,
  runSchema,
  screenshotSchema,
  sessionSchema,
  type PreviewOutput,
  type RunOutput,
  type Session,
} from "./contracts.js";
import {
  browserCliFailure,
  createBrowserAutomationCli,
  type BrowserCliMethod,
  type BrowserCliRequest,
} from "./cli.js";
import { previewDirective } from "./preview-directive.js";

const recordSchema = z
  .object({
    session: sessionSchema,
    lastUsed: z.number(),
    cleanupPending: z.boolean(),
  })
  .strict();
type RecordEntry = z.infer<typeof recordSchema>;
const legacyRecordSchema = z
  .object({
    session: sessionSchema.extend({
      backend: z.enum(["desktop", "local", "chrome"]).default("local"),
      profile: sessionSchema.shape.profile.default(null),
    }),
    desktop: z.unknown().optional(),
    lastUsed: z.number(),
    cleanupPending: z.boolean(),
  })
  .strict();
const idleTimeoutMs = 30 * 60_000;
const maxLifetimeMs = 8 * 60 * 60_000;
const hardDeadline = (session: Session) =>
  session.backend !== "local"
    ? Math.min(session.expiresAt, session.createdAt + maxLifetimeMs)
    : session.createdAt + maxLifetimeMs;
const previewWaitMs = 5_000;
const runCallGraceMs = 10_000;
const threadSchema = z.object({ threadId: idSchema });
const keyFor = (threadId: string, sessionId: string) =>
  `sessions/${encodeURIComponent(threadId)}/${sessionId}`;

const inject = [
  Agents,
  Background,
  BrowserHost,
  Cli,
  Environments,
  Files,
  Hosts,
  People,
  Storage,
  Threads,
] as const;
const provides = [BrowserAutomation] as const;

export default definePlugin({ inject, provides, apply: browserAutomation });

async function browserAutomation(
  ctx: ServerContext<typeof inject, typeof provides>,
) {
  const host = ctx.browserAutomationHost;
  const active = new Map<string, RecordEntry>();
  const busy = new Map<string, number>();
  const pending = new Set<Promise<void>>();
  const cleanup = new Map<
    string,
    { state: "stopped" | "closed"; work: Promise<Session> }
  >();
  const opening = new Map<string, AbortController>();
  const threadLifecycles = new Map<string, AbortController>();
  const save = (record: RecordEntry) =>
    ctx.storage.kv.set(
      keyFor(record.session.threadId, record.session.id),
      record,
    );
  async function owned(threadId: string, sessionId: string) {
    const record = recordSchema.parse(
      await ctx.storage.kv.get(keyFor(threadId, sessionId)),
    );
    if (record.session.threadId !== threadId || record.session.id !== sessionId)
      throw new Error("Session does not belong to this thread");
    return active.get(sessionId) ?? record;
  }
  async function finish(
    record: RecordEntry,
    requested: "stopped" | "closed",
  ): Promise<Session> {
    const existing = cleanup.get(record.session.id);
    if (existing) {
      if (existing.state === "closed" || existing.state === requested)
        return existing.work;
      await existing.work.catch(() => {});
      return finish(record, requested);
    }
    const previous = recordSchema.safeParse(
      await ctx.storage.kv.get(
        keyFor(record.session.threadId, record.session.id),
      ),
    );
    if (cleanup.has(record.session.id)) return finish(record, requested);
    const closed =
      record.session.state === "closed" ||
      (previous.success && previous.data.session.state === "closed");
    if (
      previous.success &&
      previous.data.session.state === "closed" &&
      !previous.data.cleanupPending
    )
      return previous.data.session;
    const state = closed ? "closed" : requested;
    const work = (async () => {
      const { session } = record;
      opening.get(session.id)?.abort();
      if (state === "closed") active.delete(session.id);
      else active.set(session.id, record);
      session.state = state;
      record.cleanupPending = true;
      await save(record);
      const failure = await host
        .close(
          session.hostId,
          { sessionId: session.id },
          { signal: AbortSignal.timeout(10_000) },
        )
        .then(
          () => null,
          (reason: unknown) => ({ reason }),
        );
      record.cleanupPending = failure !== null;
      await save(record);
      if (failure) {
        const reasons =
          failure.reason instanceof Error
            ? failure.reason.message
            : String(failure.reason);
        ctx.log.warn(
          `Browser Automation cleanup on host ${session.hostId} failed: ${reasons}`,
        );
        throw new Error(
          `Browser session ${state}, but cleanup on host ${session.hostId} failed: ${reasons}. Run close to retry.`,
        );
      }
      return session;
    })();
    cleanup.set(record.session.id, { state, work });
    try {
      return await work;
    } finally {
      cleanup.delete(record.session.id);
    }
  }
  async function readStored(key: string): Promise<RecordEntry | null> {
    const stored = await ctx.storage.kv.get(key);
    const current = recordSchema.safeParse(stored);
    if (current.success) return current.data;
    const legacy = legacyRecordSchema.safeParse(stored);
    if (!legacy.success) return null;
    const { session, lastUsed, cleanupPending } = legacy.data;
    const { backend } = session;
    if (backend === "desktop") {
      await ctx.storage.kv.delete(key);
      return null;
    }
    const record: RecordEntry = {
      session: { ...session, backend },
      lastUsed,
      cleanupPending,
    };
    await ctx.storage.kv.set(key, record);
    return record;
  }
  const unfinished: RecordEntry[] = [];
  for (const key of await ctx.storage.kv.list("sessions/")) {
    const record = await readStored(key);
    if (!record) continue;
    if (record.session.state === "closed" && !record.cleanupPending) continue;
    unfinished.push(record);
  }
  ctx.background.service("restart-cleanup", async () => {
    for (const record of unfinished.splice(0))
      await finish(record, "closed").catch(() =>
        ctx.log.warn(
          "Browser Automation restart cleanup will need the browser host to reconnect",
        ),
      );
  });
  async function open(
    input: z.output<typeof openSchema>,
    signal: AbortSignal,
  ): Promise<Session> {
    let threadLifecycle = threadLifecycles.get(input.threadId);
    if (!threadLifecycle) {
      threadLifecycle = new AbortController();
      threadLifecycles.set(input.threadId, threadLifecycle);
    }
    signal = AbortSignal.any([signal, threadLifecycle.signal]);
    signal.throwIfAborted();
    await ctx.threads.get(input.threadId);
    const target =
      "selection" in input
        ? {
            backend: "chrome" as const,
            hostId: input.selection.hostId,
            profile: null,
            connection: { chromePort: input.selection.port },
          }
        : {
            backend: "local" as const,
            hostId: input.hostId ?? (await threadHost(input.threadId)),
            profile: input.profile,
            connection:
              input.profile === null ? {} : { profile: input.profile },
          };
    await ctx.people.require(target.backend === "local" ? "editor" : "admin", {
      machine: target.hostId,
    });
    if (active.size >= 64)
      throw new Error(
        "Browser session limit reached; close an existing session",
      );
    const now = Date.now();
    const session: Session = {
      id: randomUUID(),
      threadId: input.threadId,
      hostId: target.hostId,
      backend: target.backend,
      profile: target.profile,
      state: "ready",
      createdAt: now,
      expiresAt: now + idleTimeoutMs,
    };
    const record: RecordEntry = {
      session,
      lastUsed: now,
      cleanupPending: false,
    };
    const retirement = new AbortController();
    opening.set(session.id, retirement);
    signal = AbortSignal.any([signal, retirement.signal]);
    try {
      await save(record);
      active.set(session.id, record);
      while (true) {
        const runtime = await host.prepare(session.hostId, {}, { signal });
        if (runtime.status === "ready") break;
        ctx.log.info(
          `DevBrowser runtime on host ${session.hostId}: ${runtime.detail}`,
        );
      }
      await host.open(
        session.hostId,
        {
          sessionId: session.id,
          ...target.connection,
          expiresAt: hardDeadline(session),
          idleTimeoutMs,
        },
        session.backend === "chrome"
          ? { signal, timeoutMs: 100_000 }
          : { signal },
      );
      signal.throwIfAborted();
      return session;
    } catch (error) {
      await finish(record, "closed").catch(() => {});
      throw error;
    } finally {
      opening.delete(session.id);
    }
  }
  async function touch(record: RecordEntry) {
    record.lastUsed = Date.now();
    record.session.expiresAt = Math.min(
      record.lastUsed + idleTimeoutMs,
      hardDeadline(record.session),
    );
    try {
      await save(record);
    } catch (error) {
      ctx.log.warn(
        `Browser Automation could not persist session activity: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  async function run(
    input: z.output<typeof runSchema>,
    signal: AbortSignal,
  ): Promise<RunOutput> {
    const record = await owned(input.threadId, input.sessionId);
    if (
      record.session.state !== "ready" ||
      Date.now() >= hardDeadline(record.session) ||
      (!busy.get(input.sessionId) && Date.now() >= record.session.expiresAt)
    )
      throw new Error("Session stopped or expired; open a new session");
    if (record.session.backend === "chrome")
      await ctx.people.require("admin", { machine: record.session.hostId });
    busy.set(input.sessionId, (busy.get(input.sessionId) ?? 0) + 1);
    try {
      await touch(record);
      const result = await host.run(
        record.session.hostId,
        {
          sessionId: input.sessionId,
          script: input.script,
          timeoutMs: input.timeoutMs,
        },
        {
          signal,
          timeoutMs: input.timeoutMs + runCallGraceMs,
        },
      );
      if (result.exitCode === 124)
        await finish(record, "stopped").catch(() => {});
      return result;
    } catch (error) {
      await finish(record, "stopped").catch(() => {});
      throw error;
    } finally {
      const remaining = (busy.get(input.sessionId) ?? 1) - 1;
      if (remaining > 0) busy.set(input.sessionId, remaining);
      else busy.delete(input.sessionId);
      const current = active.get(input.sessionId);
      if (current?.session.state === "ready") await touch(current);
    }
  }
  const viewable = (session: Session) =>
    session.backend === "local" &&
    session.state === "ready" &&
    Date.now() < session.expiresAt;
  async function preview(
    input: z.output<typeof previewSchema>,
    signal: AbortSignal,
  ): Promise<PreviewOutput> {
    const record = await owned(input.threadId, input.sessionId);
    const { session } = record;
    if (!viewable(session)) return { session, frame: null };
    if (input.size === "full") await touch(record);
    const { frame } = await host.preview(
      session.hostId,
      {
        sessionId: session.id,
        afterSequence: input.afterSequence,
        waitMs: previewWaitMs,
        size: input.size,
      },
      { signal },
    );
    return { session, frame };
  }
  async function input(
    request: z.output<typeof inputSchema>,
    signal: AbortSignal,
  ): Promise<null> {
    const record = await owned(request.threadId, request.sessionId);
    if (!viewable(record.session))
      throw new Error(
        record.session.backend === "local"
          ? "Browser session is not ready; open a new session"
          : "Viewer input is unavailable for approved Chrome sessions",
      );
    await touch(record);
    return host.input(
      record.session.hostId,
      { sessionId: request.sessionId, actions: request.actions },
      { signal },
    );
  }
  const openingForThread = new Map<string, Promise<Session>>();
  async function threadHost(threadId: string) {
    const { environmentId } = await ctx.threads.get(threadId);
    const hostId =
      environmentId === null
        ? null
        : (await ctx.environments.get(environmentId)).hostId;
    if (!hostId)
      throw new Error(
        "This thread has no environment host; choose one with `bb browser-automation open --machine <name-or-id>`",
      );
    return hostId;
  }
  function openForThread(threadId: string, signal: AbortSignal) {
    const inFlight = openingForThread.get(threadId);
    if (inFlight) return inFlight;
    const reusable = [...active.values()]
      .map((record) => record.session)
      .filter(
        (session) =>
          session.threadId === threadId &&
          viewable(session) &&
          Date.now() < hardDeadline(session),
      )
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (reusable) return Promise.resolve(reusable);
    const work = open({ threadId, profile: DEFAULT_PROFILE }, signal).finally(
      () => openingForThread.delete(threadId),
    );
    openingForThread.set(threadId, work);
    return work;
  }
  function handlers(signal: AbortSignal) {
    return {
      open: (input) => open(input, signal),
      async list({ threadId }) {
        const records = await Promise.all(
          (
            await ctx.storage.kv.list(
              `sessions/${encodeURIComponent(threadId)}/`,
            )
          )
            .slice(-64)
            .map(
              async (key) =>
                recordSchema.parse(await ctx.storage.kv.get(key)).session,
            ),
        );
        return records.sort(
          (a, b) =>
            Number(b.state === "ready") - Number(a.state === "ready") ||
            b.createdAt - a.createdAt,
        );
      },
      run: (input) => run(input, signal),
      pages: (input) =>
        run(
          { ...input, script: "await browser.listPages()", timeoutMs: 30_000 },
          signal,
        ),
      screenshot: (input) =>
        run(
          {
            ...input,
            script: `const page = await browser.getPage(${JSON.stringify(input.page)}); await page.shot({ type: "jpeg", maxEdge: 960, quality: 70 }); undefined`,
            timeoutMs: 30_000,
          },
          signal,
        ),
      preview: (request) => preview(request, signal),
      input: (request) => input(request, signal),
      openForThread: ({ threadId }) => openForThread(threadId, signal),
      stop: async (input) =>
        finish(await owned(input.threadId, input.sessionId), "stopped"),
      close: async (input) =>
        finish(await owned(input.threadId, input.sessionId), "closed"),
    } satisfies Implementation<typeof BrowserAutomation>;
  }
  ctx.provide(BrowserAutomation, handlers(ctx.signal));
  async function dispatch(
    method: BrowserCliMethod,
    input: unknown,
    signal: AbortSignal,
  ) {
    const h = handlers(signal);
    const { threadId } = threadSchema.parse(input);
    await ctx.people.require(
      method === "list" || method === "preview" ? "viewer" : "editor",
      { thread: threadId },
    );
    switch (method) {
      case "open":
        return h.open(openSchema.parse(input));
      case "list":
        return h.list(listSchema.parse(input));
      case "run":
        return h.run(runSchema.parse(input));
      case "pages":
        return h.pages(ownedSchema.parse(input));
      case "screenshot":
        return h.screenshot(screenshotSchema.parse(input));
      case "preview":
        return h.preview(previewSchema.parse(input));
      case "stop":
        return h.stop(ownedSchema.parse(input));
      case "close":
        return h.close(ownedSchema.parse(input));
    }
  }
  ctx.on("agents/configure", () => ({
    tools: [],
    skills: ["browser-automation"],
    instructions:
      "Use `bb browser-automation` by default for web browsing and whenever you need the shared Remote browser tab. " +
      "For tasks that don't require that tab, use the tool the user explicitly requests. Otherwise, follow any applicable project preference. " +
      "Use another tool only if it is available and permitted. If you can't use the requested tool, explain why and ask before switching tools. " +
      "In the side panel's Remote browser tab, the user sees and controls the same signed-in browser on this thread's host. " +
      "When using `bb browser-automation`, run `bb browser-automation list --json` first and reuse a ready local session, which the user may have opened from the side panel; otherwise run `bb browser-automation open --json`. " +
      "Pass `--temporary` only when a task needs a clean, signed-out browser. " +
      "When the user asks to use their own running, signed-in Chrome, use `bb browser-automation open --backend chrome --machine <host> --port <number> --json` for a new page without copying cookies. " +
      "Confirm the machine and port from `chrome://inspect/#remote-debugging` with them first, then ask them to click Allow. Never scan ports or retry without permission. " +
      "Copy the previewDirective that `open` returns into your next response exactly once as a standalone line, not in backticks or a code fence, and never invent or edit the session ID; it shows the user a live view. User-approved Chrome sessions return no directive. " +
      "Never drive the user's desktop in-app browser with `bb browser` commands; those are for the user's own use.",
  }));
  async function executeCli(request: BrowserCliRequest, context: CliContext) {
    try {
      const input = { ...request.input };
      const machine = input.selection?.hostId ?? input.hostId;
      if (request.method === "open" && machine !== undefined) {
        const target = machine.trim();
        const hosts = await ctx.hosts.list({ signal: context.signal });
        const idMatch = hosts.find((candidate) => candidate.id === target);
        const matches = idMatch
          ? [idMatch]
          : hosts.filter((candidate) => candidate.name === target);
        if (matches.length === 0)
          throw new Error(`Machine '${target}' was not found`);
        if (matches.length > 1)
          throw new Error(
            `Machine name '${target}' is ambiguous; use an exact host ID`,
          );
        const hostId = matches[0].id;
        if (input.selection) input.selection = { ...input.selection, hostId };
        else input.hostId = hostId;
      }
      if (request.scriptFile) {
        if (!request.scriptHost)
          throw new Error("Script file requires an explicit source host");
        const path = resolveHostPath({
          rootPath: context.cwd ?? "",
          path: request.scriptFile,
        });
        if (path === null)
          throw new Error(
            "Invalid script file path; relative paths require the invoking CLI working directory",
          );
        const file = await ctx.files.onHost(request.scriptHost).read({
          path,
          signal: context.signal,
        });
        if (file.contentEncoding !== "utf8")
          throw new Error("Script file must be UTF-8 text");
        input.script = file.content;
      }
      const result = await dispatch(
        request.method,
        input,
        AbortSignal.any([
          context.signal ?? new AbortController().signal,
          ctx.signal,
        ]),
      );
      const output = outputSchema.safeParse(result);
      const previewed = previewOutputSchema.safeParse(result);
      const opened =
        request.method === "open" ? sessionSchema.safeParse(result) : null;
      const printable = opened?.success
        ? {
            ...opened.data,
            ...(opened.data.backend === "local"
              ? { previewDirective: previewDirective(opened.data.id) }
              : {}),
          }
        : output.success
          ? {
              ...output.data,
              hostId: (await owned(input.threadId, input.sessionId ?? ""))
                .session.hostId,
            }
          : previewed.success
            ? {
                session: previewed.data.session,
                frame: previewed.data.frame && {
                  sequence: previewed.data.frame.sequence,
                  mimeType: previewed.data.frame.mimeType,
                  width: previewed.data.frame.width,
                  height: previewed.data.frame.height,
                  url: previewed.data.frame.url,
                  title: previewed.data.frame.title,
                  activeTabId: previewed.data.frame.activeTabId,
                  tabs: previewed.data.frame.tabs,
                  bytes: Buffer.byteLength(previewed.data.frame.data, "base64"),
                },
              }
            : result;
      return {
        exitCode: output.success ? output.data.exitCode : 0,
        stdout: JSON.stringify(printable),
      };
    } catch (error) {
      throw browserCliFailure(error);
    }
  }
  ctx.cli.register(createBrowserAutomationCli({ execute: executeCli }));
  for (const event of [
    "threads/archived",
    "threads/deleted",
    "threads/failed",
  ] as const) {
    ctx.on(event, async ({ thread }: { thread: { id: string } }) => {
      threadLifecycles.get(thread.id)?.abort();
      threadLifecycles.delete(thread.id);
      const results = await Promise.allSettled(
        [...active.values()]
          .filter((record) => record.session.threadId === thread.id)
          .map((record) => finish(record, "closed")),
      );
      if (results.some((result) => result.status === "rejected")) {
        ctx.log.warn(
          `Browser Automation cleanup for thread ${thread.id} needs its host to reconnect`,
        );
      }
    });
  }
  ctx.on("browser-automation/host/exited", async ({ hostId }) => {
    await Promise.allSettled(
      [...active.values()]
        .filter((record) => record.session.hostId === hostId)
        .map((record) => finish(record, "closed")),
    );
  });
  ctx.effect(() => {
    const timer = setInterval(() => {
      for (const record of active.values()) {
        if (
          Date.now() < hardDeadline(record.session) &&
          (busy.get(record.session.id) ||
            Date.now() - record.lastUsed < idleTimeoutMs)
        )
          continue;
        const work = finish(record, "closed").then(
          () => {},
          () => {},
        );
        pending.add(work);
        void work.finally(() => pending.delete(work));
      }
    }, 1000);
    timer.unref();
    return async () => {
      clearInterval(timer);
      await Promise.allSettled(
        [...active.values()].map((record) => finish(record, "closed")),
      );
      await Promise.allSettled(pending);
    };
  });
}

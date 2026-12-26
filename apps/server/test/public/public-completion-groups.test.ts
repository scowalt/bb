import {
  getCompletionGroupMembership,
  listCompletionGroupMembers,
  listQueuedThreadMessages,
} from "@bb/db";
import { threadSchema } from "@bb/domain";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readJson } from "../helpers/json.js";
import { textInput } from "../helpers/prompt-input.js";
import {
  seedThread,
  seedThreadFixture,
  seedThreadRuntimeState,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

function setup(harness: TestAppHarness, status: "idle" | "active" = "idle") {
  const { thread: parent, project, environment } = seedThreadFixture(harness);
  const child = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    parentThreadId: parent.id,
    status,
  });
  for (const thread of [parent, child]) {
    seedThreadRuntimeState(harness.deps, {
      threadId: thread.id,
      environmentId: environment.id,
      providerThreadId: `provider-${thread.id}`,
    });
  }
  const post = (path: string, body?: object, caller = parent.id) =>
    harness.app.request(`/api/v1/threads${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bb-cli": "1",
        "x-bb-caller-thread": caller,
        "x-bb-caller-thread-token": harness.deps.threadTokens.issue(caller),
      },
      body: JSON.stringify(body),
    });
  const open = async () => {
    const response = await post(`/${parent.id}/completion-groups`);
    expect(response.status).toBe(200);
    return z.object({ id: z.string() }).parse(await readJson(response)).id;
  };
  const spawn = (completionGroupId: string, extra: object = {}) =>
    post("", {
      completionGroupId,
      projectId: project.id,
      parentThreadId: parent.id,
      providerId: "codex",
      origin: "app",
      model: "gpt-5",
      input: textInput("Check links"),
      environment: { type: "reuse", environmentId: environment.id },
      ...extra,
    });
  const tell = (completionGroupId: string, extra: object = {}) =>
    post(`/${child.id}/send`, {
      completionGroupId,
      senderThreadId: parent.id,
      model: "gpt-5",
      mode: "queue-if-active",
      input: textInput("Check dates"),
      ...extra,
    });
  const seal = (groupId: string) =>
    post(`/${parent.id}/completion-groups/${groupId}/seal`);
  return { parent, child, post, open, spawn, tell, seal };
}

describe("thread completion group API", () => {
  it("collects a spawn and a tell, seals once, and rejects new members without sending", async () => {
    await withTestHarness(async (harness) => {
      const { parent, child, open, spawn, tell, seal } = setup(harness);
      const id = await open();
      const started = await spawn(id);
      expect(started.status, await started.clone().text()).toBe(201);
      const created = threadSchema.parse(await readJson(started));
      const sent = await tell(id);
      expect(sent.status, await sent.clone().text()).toBe(200);
      expect(listCompletionGroupMembers(harness.db, id)).toEqual(
        expect.arrayContaining([
          {
            threadId: created.id,
            groupId: id,
            afterSequence: 0,
            notifiedSequence: null,
          },
          {
            threadId: child.id,
            groupId: id,
            afterSequence: 2,
            notifiedSequence: null,
          },
        ]),
      );
      expect(await readJson(await seal(id))).toEqual({
        ok: true,
        progress: "complete",
      });
      expect((await seal(id)).status).toBe(200);
      expect((await spawn(id)).status).toBe(409);
      expect((await tell(id)).status).toBe(409);
      expect(listQueuedThreadMessages(harness.db, parent.id)).toEqual([]);
      expect(listQueuedThreadMessages(harness.db, child.id)).toEqual([]);
    });
  });

  it("does not swallow future notifications after a rejected send", async () => {
    await withTestHarness(async (harness) => {
      const { child, open, tell } = setup(harness, "active");
      const group = await open();
      const rejected = await tell(group, { mode: "start" });
      expect(rejected.status, await rejected.clone().text()).toBe(409);
      expect(
        getCompletionGroupMembership(harness.db, child.id),
      ).toBeUndefined();
    });
  });

  it("keeps an overlapping follow-up with the first group", async () => {
    await withTestHarness(async (harness) => {
      const { child, open, seal, tell } = setup(harness);
      const first = await open();
      const second = await open();
      expect((await tell(first)).status).toBe(200);
      await seal(first);
      expect((await tell(second)).status).toBe(200);
      expect(getCompletionGroupMembership(harness.db, child.id)?.groupId).toBe(
        first,
      );
      expect(listCompletionGroupMembers(harness.db, second)).toEqual([]);
    });
  });

  it("does not accept another parent's group or non-reporting work", async () => {
    await withTestHarness(async (harness) => {
      const { parent, child, post, open, tell, spawn } = setup(harness);
      const id = await open();
      expect(
        (await post(`/${parent.id}/completion-groups`, undefined, child.id))
          .status,
      ).toBe(403);
      expect(
        (
          await post(
            `/${parent.id}/completion-groups/${id}/seal`,
            undefined,
            child.id,
          )
        ).status,
      ).toBe(403);
      const other = await post(
        `/${child.id}/completion-groups`,
        undefined,
        child.id,
      );
      const otherId = z
        .object({ id: z.string() })
        .parse(await readJson(other)).id;
      expect((await tell(otherId)).status).toBe(404);
      expect((await spawn(otherId)).status).toBe(404);
      expect((await tell(id, { input: textInput("/clear") })).status).toBe(400);
      expect((await spawn(id, { parentNotifications: "off" })).status).toBe(
        400,
      );
      expect(listCompletionGroupMembers(harness.db, id)).toEqual([]);
    });
  });
});

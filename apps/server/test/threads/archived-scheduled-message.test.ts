import { listQueuedThreadMessages } from "@bb/db";
import { describe, expect, it } from "vitest";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import { textInput } from "../helpers/prompt-input.js";
import { seedThreadFixture, seedThreadRuntimeState } from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

describe("scheduled messages on archived threads", () => {
  it("holds a due message while its thread is archived and sends it after unarchive", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedThreadFixture(harness, {
        session: { id: "host-archived-scheduled" },
        environment: { path: "/tmp/archived-scheduled" },
        thread: { status: "idle" },
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        providerThreadId: "provider-archived-scheduled",
        threadId: thread.id,
      });
      const post = async (action: string, body?: unknown) => {
        const response = await harness.app.request(
          `/api/v1/threads/${thread.id}/${action}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          },
        );
        expect(response.status).toBe(200);
      };
      const sendDueMessages = () =>
        runQueuedMessageDispatch(harness.deps, {
          kind: "time-reached",
          now: Date.now() + 120_000,
        });
      await post("send", {
        input: textInput("Check the deploy"),
        mode: "steer-if-active",
        sendAt: Date.now() + 60_000,
      });

      await post("archive-all");
      await sendDueMessages();
      expect(listQueuedThreadMessages(harness.db, thread.id)).toMatchObject([
        { state: "scheduled", failureReason: null },
      ]);

      await post("unarchive");
      await sendDueMessages();
      expect(listQueuedThreadMessages(harness.db, thread.id)).toEqual([]);
    });
  });
});

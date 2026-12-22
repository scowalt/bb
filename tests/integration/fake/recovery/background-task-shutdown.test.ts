import { updateThread } from "@bb/db";
import { threadBackgroundTasksResponseSchema } from "@bb/server-contract";
import { describe, expect, it } from "vitest";
import { sendTextMessage } from "../../helpers/api.js";
import {
  waitForHostDisconnected,
  waitForThreadOutputContaining,
  waitForThreadStatus,
} from "../../helpers/assertions.js";
import { createReadyHostThread } from "../../helpers/fixtures.js";
import { withHarness, type IntegrationHarness } from "../../helpers/harness.js";
import {
  createRecoveryThread,
  HOST_OFFLINE_TIMEOUT_MS,
  RECOVERY_TEST_TIMEOUT_MS,
  TURN_TIMEOUT_MS,
} from "./shared.js";
import { listEvents } from "@bb/db/testing";

function backgroundTaskStates(harness: IntegrationHarness, threadId: string) {
  return listEvents(harness.db, { threadId }).flatMap((row) => {
    if (row.itemKind !== "backgroundTask") {
      return [];
    }
    const { item } = JSON.parse(row.data) as {
      item: { status: string; taskStatus: string };
    };
    return [
      { type: row.type, status: item.status, taskStatus: item.taskStatus },
    ];
  });
}

describe("fake provider background task shutdown integration", () => {
  it(
    "settles a command when the next turn releases its old environment",
    () =>
      withHarness(
        { builtinPlugins: ["environment-git-worktree"] },
        async (harness) => {
          const { thread } = await createRecoveryThread(
            harness,
            "Move with background work",
            "managed-worktree",
          );
          const target = await createReadyHostThread(harness, {
            projectId: thread.projectId,
            workspace: { type: "unmanaged", path: harness.repoDir },
          });
          await sendTextMessage(harness.api, thread.id, { text: "bg_task" });
          await waitForThreadStatus(
            harness.api,
            thread.id,
            "idle",
            TURN_TIMEOUT_MS,
          );
          const runningTasks = async () => {
            const response = await harness.api.threads[":id"][
              "background-tasks"
            ].$get({
              param: { id: thread.id },
            });
            return threadBackgroundTasksResponseSchema.parse(
              await response.json(),
            ).backgroundTasks;
          };
          const before = await runningTasks();
          expect(before).toHaveLength(1);

          updateThread(harness.db, harness.hub, thread.id, {
            environmentId: target.environment.id,
          });
          await sendTextMessage(harness.api, thread.id, {
            text: "after move bg_task",
          });
          await waitForThreadOutputContaining(
            harness.api,
            thread.id,
            "Response to: after move bg_task",
            TURN_TIMEOUT_MS,
          );
          const after = await runningTasks();
          expect(after).toHaveLength(1);
          expect(after[0]?.itemId).not.toBe(before[0]?.itemId);
          expect(
            backgroundTaskStates(harness, thread.id).map(
              (item) => item.taskStatus,
            ),
          ).toEqual(["running", "stopped", "running"]);
        },
      ),
    RECOVERY_TEST_TIMEOUT_MS,
  );

  it(
    "records an idle thread's open background task as stopped when the daemon shuts down",
    () =>
      withHarness(async (harness) => {
        const { thread } = await createRecoveryThread(
          harness,
          "Background Task Shutdown",
        );
        await sendTextMessage(harness.api, thread.id, { text: "bg_task" });
        await waitForThreadStatus(
          harness.api,
          thread.id,
          "idle",
          TURN_TIMEOUT_MS,
        );
        expect(backgroundTaskStates(harness, thread.id)).toEqual([
          { type: "item/started", status: "pending", taskStatus: "running" },
        ]);

        await harness.shutdownDaemon("machine-shutdown");
        await waitForHostDisconnected(
          harness.api,
          harness.hostId,
          HOST_OFFLINE_TIMEOUT_MS,
        );

        expect(backgroundTaskStates(harness, thread.id)).toEqual([
          { type: "item/started", status: "pending", taskStatus: "running" },
          {
            type: "item/backgroundTask/completed",
            status: "interrupted",
            taskStatus: "stopped",
          },
        ]);
      }),
    RECOVERY_TEST_TIMEOUT_MS,
  );
});

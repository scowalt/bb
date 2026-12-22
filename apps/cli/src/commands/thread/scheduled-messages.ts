import type { PromptInput } from "@bb/domain";
import type { BbSdk } from "@bb/sdk/node";
import { truncateCell } from "../../table.js";
import { getErrorMessage } from "../helpers.js";

const MAX_MESSAGE_WIDTH = 60;

export function queuedMessagePreview(content: PromptInput[]): string {
  const text = content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join(" ");
  return text.trim() === "" ? "(no text)" : text;
}

export async function reportUnsentScheduledMessages(
  sdk: BbSdk,
  archivedThreadIds: readonly string[],
): Promise<void> {
  try {
    const messages = await Promise.all(
      archivedThreadIds.map((threadId) =>
        sdk.threads.queuedMessages.list({ threadId }),
      ),
    );
    const lines = messages
      .flat()
      .flatMap(({ content, id, sendAt, systemNotice, threadId }) =>
        sendAt === null || systemNotice !== null
          ? []
          : `  ${id} on ${threadId}, scheduled for ${new Date(sendAt).toLocaleString()}: ${truncateCell(queuedMessagePreview(content), MAX_MESSAGE_WIDTH)}`,
      );
    if (lines.length === 0) return;
    console.error(
      lines.length === 1
        ? "1 scheduled message will not send while its thread is archived:"
        : `${lines.length} scheduled messages will not send while their threads are archived:`,
    );
    for (const line of lines) console.error(line);
    console.error(
      "Run `bb thread unarchive <thread>` to let it send, or `bb thread queue delete <thread> <message>` to drop it.",
    );
  } catch (error) {
    console.error(
      `Could not check for scheduled messages: ${getErrorMessage(error)}`,
    );
  }
}

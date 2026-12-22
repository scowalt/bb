import type { ThreadQueuedMessage } from "@bb/domain";
import { appToast, type AppToastOptions } from "@/components/ui/app-toast";
import { showMutationErrorToast } from "@/lib/mutation-errors";
import { formatScheduledTime } from "@/lib/relative-time";
import { sdk } from "@/lib/sdk";

const MAX_PREVIEW_LENGTH = 80;

function previewText({ content }: ThreadQueuedMessage): string {
  const text = content
    .flatMap((part) => (part.type === "text" ? part.text : []))
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
  if (text === "") return "(no text)";
  return text.length > MAX_PREVIEW_LENGTH
    ? `${text.slice(0, MAX_PREVIEW_LENGTH).trimEnd()}…`
    : text;
}

async function listUnsentScheduledMessages(
  threadIds: readonly string[],
): Promise<string[]> {
  const messages = await Promise.all(
    threadIds.map((threadId) => sdk.threads.queuedMessages.list({ threadId })),
  );
  const now = Date.now();
  return messages
    .flat()
    .flatMap((message) =>
      message.sendAt === null || message.systemNotice !== null
        ? []
        : `${formatScheduledTime({ now, timestamp: message.sendAt })}: ${previewText(message)}`,
    );
}

export async function showArchivedThreadsToast(
  archivedThreadIds: readonly string[],
  title: string,
  options: AppToastOptions,
): Promise<void> {
  let unsent: string[] = [];
  try {
    unsent = await listUnsentScheduledMessages(archivedThreadIds);
  } catch (error) {
    showMutationErrorToast({
      error,
      fallbackMessage: "Couldn’t check for scheduled messages",
    });
  }
  if (unsent.length === 0) {
    appToast.success(title, options);
    return;
  }
  appToast.warning(
    `${title}. ${unsent.length === 1 ? "1 scheduled message" : `${unsent.length} scheduled messages`} won’t send`,
    {
      ...options,
      description: (
        <>
          {options.description}
          <span className="block">{unsent.join("\n")}</span>
        </>
      ),
    },
  );
}

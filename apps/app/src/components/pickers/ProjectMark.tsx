import { useState } from "react";
import { useIntersectionObserver } from "usehooks-ts";
import { cn } from "@bb/shared-ui/lib/utils";

const GENERIC_WORDS = new Set(["bb", "plugin", "the", "my"]);
const MONOGRAM_COLORS = [
  "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/80 dark:text-emerald-300",
  "bg-teal-100 text-teal-700 dark:bg-teal-950/80 dark:text-teal-300",
  "bg-sky-100 text-sky-700 dark:bg-sky-950/80 dark:text-sky-300",
  "bg-indigo-100 text-indigo-700 dark:bg-indigo-950/80 dark:text-indigo-300",
  "bg-violet-100 text-violet-700 dark:bg-violet-950/80 dark:text-violet-300",
  "bg-pink-100 text-pink-700 dark:bg-pink-950/80 dark:text-pink-300",
  "bg-amber-100 text-amber-700 dark:bg-amber-950/80 dark:text-amber-300",
  "bg-red-100 text-red-700 dark:bg-red-950/80 dark:text-red-300",
];

function monogramLetter(name: string): string {
  const words = (name.trim().split("/").at(-1) ?? "")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const word =
    words.find((part) => !GENERIC_WORDS.has(part.toLowerCase())) ??
    words.at(-1);
  return [...(word ?? "#")][0]?.toLocaleUpperCase() ?? "#";
}

function monogramColor(name: string) {
  let hash = 0x811c9dc5;
  for (const char of name.trim().toLocaleLowerCase()) {
    hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01000193);
  }
  return MONOGRAM_COLORS[(hash >>> 0) % MONOGRAM_COLORS.length];
}

export function ProjectMark({
  name,
  iconUrl,
  placement,
}: {
  name: string;
  iconUrl: string | null;
  placement: "trigger" | "row";
}) {
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(
    "loading",
  );
  const { ref, isIntersecting } = useIntersectionObserver({
    freezeOnceVisible: true,
  });
  const lazy =
    placement === "row" && typeof IntersectionObserver !== "undefined";
  const loaded = status === "loaded";
  return (
    <span
      aria-hidden
      ref={lazy && iconUrl !== null ? ref : undefined}
      data-letter={loaded ? undefined : monogramLetter(name)}
      className={cn(
        "flex size-4 shrink-0 items-center justify-center overflow-hidden rounded-[3px] text-2xs leading-none font-semibold",
        !loaded && "before:content-[attr(data-letter)]",
        !loaded && monogramColor(name),
      )}
    >
      {iconUrl !== null && status !== "error" && (!lazy || isIntersecting) ? (
        <img
          src={iconUrl}
          alt=""
          hidden={!loaded}
          className="size-full object-contain"
          onLoad={() => setStatus("loaded")}
          onError={() => setStatus("error")}
        />
      ) : null}
    </span>
  );
}

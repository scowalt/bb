import { describe, expect, it } from "vitest";

import {
  isStandaloneBuiltinClearCommand,
  isStandaloneBuiltinCompactCommand,
} from "../src/shared-types.js";
import type { PromptInput, PromptMentionCommandOrigin } from "../src/index.js";

function promptCommandInput(
  name: string,
  args?: {
    origin?: PromptMentionCommandOrigin;
    text?: string;
  },
): PromptInput {
  const commandText = `/${name}`;
  const text = args?.text ?? commandText;
  const start = text.indexOf(commandText);
  if (start === -1) {
    throw new Error(`Missing ${commandText} command text in "${text}".`);
  }
  return {
    type: "text",
    text,
    mentions: [
      {
        start,
        end: start + commandText.length,
        resource: {
          kind: "command",
          trigger: "/",
          name,
          source: "command",
          origin: args?.origin ?? "builtin",
          label: name,
          argumentHint: null,
        },
      },
    ],
  };
}

function promptTextInput(text: string): PromptInput {
  return { type: "text", text, mentions: [] };
}

describe.each([
  ["compact", isStandaloneBuiltinCompactCommand],
  ["clear", isStandaloneBuiltinClearCommand],
] as const)("isStandaloneBuiltin%sCommand", (name, classify) => {
  it("classifies a standalone built-in mention", () => {
    expect(classify([promptCommandInput(name)])).toBe(true);
  });

  it("does not classify user-origin commands", () => {
    expect(classify([promptCommandInput(name, { origin: "user" })])).toBe(
      false,
    );
  });

  it("does not classify mixed command input", () => {
    expect(
      classify([promptCommandInput(name, { text: `/${name} then summarize` })]),
    ).toBe(false);
  });
});

describe("untagged command text", () => {
  it.each(["/clear", " /clear\n"])("clears on exactly /clear: %j", (text) => {
    expect(isStandaloneBuiltinClearCommand([promptTextInput(text)])).toBe(true);
  });

  it.each([
    "/clear then summarize",
    "please /clear",
    "/cleared",
    "/Clear",
    "/clear/foo",
    "/clear\n/clear",
    "",
  ])("does not clear on %j", (text) => {
    expect(isStandaloneBuiltinClearCommand([promptTextInput(text)])).toBe(
      false,
    );
  });

  it("does not clear when the message carries anything else", () => {
    expect(
      isStandaloneBuiltinClearCommand([
        promptTextInput("/clear"),
        { type: "image", url: "https://example.com/screenshot.png" },
      ]),
    ).toBe(false);
    expect(
      isStandaloneBuiltinClearCommand([
        promptTextInput("/clear"),
        promptTextInput("and summarize"),
      ]),
    ).toBe(false);
  });

  it("leaves untagged /compact to the provider", () => {
    expect(
      isStandaloneBuiltinCompactCommand([promptTextInput("/compact")]),
    ).toBe(false);
  });
});

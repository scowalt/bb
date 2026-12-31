---
name: browser-automation
description: "Drives the shared Remote browser, the same signed-in browser the user sees in the side panel, or the user's own running Chrome with their approval. Use by default for web browsing: test a web UI, take screenshots, fill forms, or work on a site that needs clicks or a sign-in. Skip it when the user or project picks another browsing tool."
---

# Browser automation

Use `bb browser-automation` by default for web browsing, and whenever you need
the shared Remote browser tab. For tasks that don't need that tab, use the tool
the user explicitly asks for, or else follow any project preference. Use another
tool only if it is available and permitted. If you can't use the requested tool,
explain why and ask before you switch.

It drives headless Chrome on a bb host, and the user sees and controls it in the
side panel's Remote browser tab. Don't use `bb browser` to drive the user's
desktop in-app browser. Those commands are for the user's own tabs.

Run `list` first and reuse a `ready` local session the thread already has,
because the user may have opened one from the side panel. Otherwise open one
session, keep its ID, then work in short scripts: inspect, act, verify, close.

```sh
bb browser-automation list --json
bb browser-automation open --json
bb browser-automation run <session-id> --script 'const p = await browser.getPage("main"); await p.goto("https://example.com"); await p.snapshot()' --json
bb browser-automation run <session-id> --script 'const p = await browser.getPage("main"); await p.click("ref/e6"); await p.snapshot()' --json
bb browser-automation screenshot <session-id> --page main --json
bb browser-automation close <session-id>
```

## Choose the host and profile

A bare `open` runs on the host of the thread's environment with the `default`
profile, the browser the user sees. You and the user share its cookies, logins,
and tabs, and it keeps them across sessions. `localhost` means that host.

- `--machine <name-or-id>` runs the browser on another host. It takes an exact
  host ID or an unambiguous name. A thread without an environment needs it.
- `--profile <name>` uses another persistent profile on that host. Names use 1-40
  lowercase letters, digits, and dashes.
- `--temporary` uses a clean, signed-out profile that is deleted on close. Use it
  only when the task needs a fresh browser.
- `--backend chrome --machine <host> --port <number>` opens a new page in the
  user's own running, signed-in Chrome, without copying cookies. Use it only when
  the user explicitly asks for their Chrome. Confirm the machine and the port
  shown in `chrome://inspect/#remote-debugging` with them first, and tell them
  when to click **Allow**. Read
  [Chrome approval](references/sessions.md#chrome-approval) before opening.

If a host is unavailable or its runtime fails to install, report that as a setup
problem. Never switch host silently. Cloud browsers and arbitrary CDP endpoints
are unsupported.

A session belongs to the current thread, or to `--thread <id>` outside one.

## Show the user the preview

`open` returns a `previewDirective`, such as
`::browser-preview{session="<session-id>"}`. Copy it into your next message
exactly once, on its own line, before you go on. Don't put it in backticks or a
code fence, and don't change the ID. It becomes a live view of the browser that
the user can expand to click, type, scroll, navigate, and switch tabs. Approved
Chrome sessions return none.

## Work in the page

- Take a fresh snapshot after every navigation or page change, and use only refs
  from that snapshot. Old refs, invented selectors, and agent-browser refs fail.
  The user can change the page while you work, so take one again if it may have
  moved under you.
- After each action, check the URL, text, or snapshot. Take a screenshot only
  when the look matters.
- Scripts are trusted JavaScript with Puppeteer-style page APIs, not a sandbox.
- Inside a script, take a bounded capture with
  `await p.shot({type:"jpeg",maxEdge:960,quality:70}); undefined`. Profile
  browsers render at device pixel ratio 2, so a shot's `scale` is below 1 there:
  divide image coordinates by `scale` before you pass them to `page.mouse`.
- `screenshot` and `run` return image paths on the browser's machine. Open the
  path with your image-reading tool when you are on that machine. Never print
  base64 image data into the conversation.
- `--script-file` also needs `--script-host <host-id>`, the machine the file is
  on.

## Finish

Close every session you open. Read or copy captures first, because closing
deletes them. If `close` or `stop` fails, the browser may still be running: run
`close` again.

Read [references/sessions.md](references/sessions.md) when the browser is on
another machine and you need its screenshots, when a run fails or a session
expires, when a page opens new tabs, or before a script that runs longer than 30
seconds.

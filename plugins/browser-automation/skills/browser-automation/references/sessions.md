# Sessions, limits, and remote captures

## Contents

- Limits and timeouts
- Expiry
- Stop, close, and failures
- Tabs and the live view
- Fetch an image from another machine
- Runtime install

## Limits and timeouts

- A run times out after 30 seconds by default and 120 at most. Pass
  `--timeout-ms <1000-120000>` or `--timeout <duration>` with a unit (`90s`,
  `2m`, `1500ms`). A bare number means seconds from 1 to 120, or milliseconds
  from 1000 to 120000.
- A run returns at most 4 screenshots, JPEG only, 500 KB together. A larger or
  differently encoded capture fails the run (`screenshot_limit`).
- A run that prints more than 512 KB fails with exit code 1 but keeps the
  session. Print less and run again.
- Runs in one session execute one at a time.

## Expiry

`run`, `pages`, and `screenshot` extend a session to 30 minutes after they start
and finish, up to eight hours from creation. The full-size viewer and the user's
input in it extend it too. `list` and thumbnail previews do not. An active script
counts as in use, but the eight-hour deadline still stops it.

## Stop, close, and failures

- `stop` cancels running and queued work. Cancelling a run or hitting its timeout
  also ends the session; open a new one to go on.
- `close` on a temporary session also closes its Chrome. On a profile session it
  closes only the named pages the session opened: the browser keeps running for
  other sessions on that profile, and the last one to close saves its tabs and
  cookies.
- With `--json`, a failure prints
  `{"ok":false,"error":{"code","message","hint"}}` on stdout.
  `session_unavailable` means the session stopped, expired, or was cancelled or
  timed out.

## Tabs and the live view

- `pages` lists the session's persistent pages.
- `bb browser-automation preview <session-id> --json` reports the live frame's
  `url`, `title`, size, `sequence`, open `tabs`, and `activeTabId` without the
  image. Use `screenshot` to see the page.

## Fetch an image from another machine

`run` and `screenshot` return `hostId` and `images`, each with `path`,
`mimeType`, `width`, and `height`. The path is in the session's temporary
directory on that host. Copy it to local temporary storage, then read the
printed path with your image-reading tool:

```sh
bb file read '<image-path>' --host '<host-id>' --json | node -e '
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const file = JSON.parse(fs.readFileSync(0, "utf8"));
if (file.contentEncoding !== "base64") throw new Error("Expected binary image");
const destination = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "browser-image-")), "capture.jpg");
fs.writeFileSync(destination, Buffer.from(file.content, "base64"), {mode: 0o600});
console.log(destination);
'
```

Remove local copies when you finish. Transfer any other file the page needs
explicitly too: file operations and `localhost` in a script refer to the
browser's machine.

## Runtime install

The first `open` on a machine installs the pinned `dev-browser` npm release into
the plugin's own storage there and verifies its provenance and digest. It needs
npm, network access, and Chrome, and can take a minute. Later opens work
offline. Chrome runs with `--no-sandbox`, which disables its sandbox. The plugin
README documents the pin and Chrome setup.

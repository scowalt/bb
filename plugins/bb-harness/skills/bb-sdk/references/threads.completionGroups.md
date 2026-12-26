# bb SDK: threads.completionGroups

2 methods of `threads.completionGroups`: threads: read, start, send to, stop, organise.
Call one from a script with `await tools.bb({ method, args })`. Never pass `signal`.
Generated from the SDK's types by `scripts/generate-sdk-catalog.mjs`; do not edit.

## threads.completionGroups.open

`args`:

```ts
{
  threadId: string;
}
```

Returns: `{ id: string; }`

## threads.completionGroups.seal

`args`:

```ts
{
  groupId: string;
  threadId: string;
}
```

Returns: `{ ok: true; progress: "complete" | "in-progress"; }`

The types named above are in `references/threads.types.md`.

# Retrying failed requests

By default, a failed call rejects immediately. A failure can be a transport error (network down, or the
`dataFetcher` throwing) or an error response from the server (`status` other than `"ok"`). With retry rules
set, `BaseCL` re-sends a failed request up to a given number of times, waiting between attempts. The
exception is thrown only after the **last** attempt fails.

Retry works for single calls and in [batch mode](batch-mode.md).

## Configuration

```typescript
export type RetryConfig = {
    maxRetries: number,                          // re-sends after the first attempt (0 = no retry)
    delay: number | ((retry: number) => number), // ms to wait before a retry; retry = 1, 2, ...
}
```

Set it on an instance:

```typescript
const tl = new AppTL('/api/tl');
tl.retryConfig = { maxRetries: 3, delay: 500 };   // up to 4 attempts, 500 ms apart
```

Or use `useRetry(config)`. It returns a **clone** with the rules applied and leaves the original instance
unchanged, the same way `useBatchAuto()` does:

```typescript
const user = await tl.useRetry({ maxRetries: 2, delay: 1000 }).getUser();
```

`useRetry(null)` returns a clone that does not retry. The clone keeps the instance's batch-mode settings
but gets its own empty batch queue.

### Exponential backoff

`delay` can be a function of the retry number:

```typescript
tl.retryConfig = {
    maxRetries: 5,
    delay: retry => Math.min(200 * 2 ** (retry - 1), 5000),  // 200, 400, 800, 1600, 3200 ms
};
```

## Hooks

```typescript
export type RetryEvent = {
    attempt: number,          // the attempt that just failed (1 = the first send)
    maxAttempts: number,      // maxRetries + 1
    delay: number,            // ms until the next attempt
    error: Error|any,
    rawResponse: any,         // server response, if one arrived (batch: the whole batch response)
    status: number|null,      // HTTP status, if available
    requests: EventMethodCallData[], // the call(s) concerned
    isBatch: boolean,
}
```

### `canRetry(ev) => boolean | Promise<boolean>`

Decides whether a failed attempt may be retried. It is only asked while attempts remain. If it is not set,
every failure is retried. If it returns `false`, the call fails right away, without waiting.

Example: retry only transport errors and HTTP 5xx, never application exceptions from the server:

```typescript
tl.canRetry = ev => !ev.rawResponse || (ev.status !== null && ev.status >= 500);
```

### `onRetry(ev) => void | Promise<void>`

Called (and awaited) after a failed attempt that **will** be retried, before waiting `ev.delay`. Use it to
log the failure or show a "reconnecting…" message:

```typescript
tl.onRetry = ev => console.warn(`Attempt ${ev.attempt}/${ev.maxAttempts} failed, retrying in ${ev.delay} ms`, ev.error);
```

### Interaction with the existing hooks (single calls)

- `onPrepareRequest` and `onLoading` are called once, before the first attempt. Every attempt sends the
  same request.
- `onError` is called once, only when the call finally fails (after the last attempt, or when `canRetry`
  refuses).
- `onLoaded` is called once at the end, with the response of the last attempt.

## Batch mode

- **Transport failure** (the whole request failed): every pending item in the batch counts as failed.
- **Per-item failure** (the item's `status` is not `"ok"`, or its response is missing): only that item counts
  as failed. Items that succeeded are resolved straight away.
- `canRetry` is asked **once per failed item**, with `requests: [thatItem]`. Items it rejects, and every item
  once attempts run out, are rejected with their own error.
- `onRetry` is called **once per round**. Its `requests` lists every item that will be re-sent, and `error`
  is the first of their errors.
- After the delay, a new batch request is sent with only the items being retried. They keep their ids and
  their file uploads.

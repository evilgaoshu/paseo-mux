import { BackendError } from "./types.js";

function abortErrorForSignal(signal: AbortSignal, message: string): BackendError {
  return signal.reason instanceof BackendError ? signal.reason : new BackendError("aborted", message);
}

/**
 * Settle with `promise`, or reject with the signal's `BackendError` reason (or `BackendError("aborted", message)`)
 * as soon as `signal` aborts (immediately if it already has). The abort listener is removed once either side settles.
 * Without a signal, `promise` is returned as is. The underlying work is not cancelled: a single-flight fetch shared
 * by several callers keeps running.
 */
export function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  message = "request aborted",
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortErrorForSignal(signal, message));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortErrorForSignal(signal, message));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Wait `ms` milliseconds, cut short (resolving, never rejecting) when `signal` aborts; callers check the signal
 * afterwards. A non-positive delay or an already-aborted signal resolves without a timer. The timer is unref'd so a
 * pending sleep never keeps the process alive.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Map `items` through `fn` with at most `limit` calls in flight, preserving input order in the result. Rejects with
 * the first failure; no new items are started after it (calls already in flight still run to completion).
 */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const bound = Number.isFinite(limit) ? Math.floor(limit) : items.length;
  const workerCount = Math.max(1, Math.min(bound, items.length));
  let nextIdx = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && nextIdx < items.length) {
      const i = nextIdx++;
      try {
        results[i] = await fn(items[i]!, i);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

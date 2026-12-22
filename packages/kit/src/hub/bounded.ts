// One bounded GET, and the cleaning for text that came from somewhere else.
//
// The kit's other HTTP helper (actions/_util.ts `http`) has a timeout but reads a
// body of any size. An answer that is checked before it is shown is read here
// instead: one request, no retry, no redirect, a time limit over the whole
// exchange, and a size limit counted as the bytes arrive (after decompression,
// whatever content-length said).
import type { KitFetch } from "../types.js";

/** One line of plain text: control, format (zero-width, bidi), lone-surrogate and separator characters become a space. */
export function clean(value: unknown, max = 200): string {
  const s = String(value).replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** The exchange took longer than its limit. */
export class TimedOutError extends Error {
  constructor() {
    super("timed out");
    this.name = "TimedOutError";
  }
}

/** Runs `work` and gives up after `ms`, even when the injected fetch ignores its abort signal. */
async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new TimedOutError());
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The body, or null once it is larger than `maxBytes`. Stops reading on abort, even when the fetch behind it does not. */
async function readCapped(res: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer | null> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const stop = () => void reader.cancel().catch(() => {});
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (signal.aborted) throw new TimedOutError(); // a cancelled read ends like a finished one
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > maxBytes) {
      stop();
      return null;
    }
    chunks.push(value);
  }
}

export type BoundedAnswer = {
  status: number;
  headers: Headers;
  /** The body; null when it was over the size limit, or not read for this status. */
  text: string | null;
  /** The same body as it came. */
  bytes: Uint8Array | null;
};

export type BoundedOptions = {
  timeoutMs: number;
  maxBytes: number;
  userAgent: string;
  read: readonly number[] | ((status: number) => boolean);
  /** Added to accept and user-agent. */
  headers?: Record<string, string>;
  /** "manual" hands back the redirect itself, not followed. Default "error". */
  redirect?: "error" | "manual";
  /** Called with the status and headers as they arrive, so they are known when reading the body then fails. */
  onHeaders?: (status: number, headers: Headers) => void;
};

/** GET `url` once. Only a status in `read` has its body read. Throws TimedOutError, or whatever fetch threw. */
export async function getBounded(fetchImpl: KitFetch, url: string, opts: BoundedOptions): Promise<BoundedAnswer> {
  const { read } = opts;
  const wanted = typeof read === "function" ? read : (status: number) => read.includes(status);
  return within(opts.timeoutMs, async (signal) => {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json", "user-agent": opts.userAgent, ...opts.headers },
      redirect: opts.redirect ?? "error",
      signal,
    });
    opts.onHeaders?.(res.status, res.headers);
    if (wanted(res.status)) {
      const bytes = await readCapped(res, opts.maxBytes, signal);
      return { status: res.status, headers: res.headers, text: bytes?.toString("utf8") ?? null, bytes };
    }
    res.body?.cancel().catch(() => {});
    return { status: res.status, headers: res.headers, text: null, bytes: null };
  });
}

import { performance } from "node:perf_hooks";

/** Sliding-window limiter backed by a monotonic clock (matches proxy/server.py). */
export class SlidingWindowLimiter {
  private timestamps: number[] = [];

  constructor(
    private readonly windowSeconds: number,
    private readonly maxEvents: number,
  ) {}

  private prune(nowSec: number): void {
    const cutoff = nowSec - this.windowSeconds;
    while (this.timestamps.length > 0 && this.timestamps[0]! <= cutoff) {
      this.timestamps.shift();
    }
  }

  /** Returns { limited: false } or { limited: true, retryAfter } without recording. */
  check(): { limited: false } | { limited: true; retryAfter: number } {
    const nowSec = performance.now() / 1000;
    this.prune(nowSec);
    if (this.timestamps.length >= this.maxEvents) {
      const oldest = this.timestamps[0]!;
      return {
        limited: true,
        retryAfter: Math.max(1, Math.ceil(this.windowSeconds - (nowSec - oldest))),
      };
    }
    return { limited: false };
  }

  /** Checks and records an event atomically. Returns ok=true if allowed. */
  allowAndRecord(): { ok: true } | { ok: false; retryAfter: number } {
    const res = this.check();
    if (res.limited) return { ok: false, retryAfter: res.retryAfter };
    this.timestamps.push(performance.now() / 1000);
    return { ok: true };
  }

  record(): void {
    const nowSec = performance.now() / 1000;
    this.prune(nowSec);
    this.timestamps.push(nowSec);
  }

  clear(): void {
    this.timestamps = [];
  }
}

/** Counts of attempts, kept in memory, per key and within a window of time. */

interface Count {
  attempts: number;
  resetAt: number;
}

export class RateLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #maxKeys: number;
  readonly #now: () => number;
  // Every window is as long as the others, so the first key in is the first to run out.
  readonly #counts = new Map<string, Count>();

  constructor(
    limit: number,
    windowMs: number,
    now: () => number = Date.now,
    maxKeys = 10_000
  ) {
    this.#limit = limit;
    this.#windowMs = windowMs;
    this.#now = now;
    this.#maxKeys = maxKeys;
  }

  /** Seconds until the key may try again; 0 when it may now. */
  wait(key: string): number {
    const count = this.#counts.get(key);
    if (!count || count.attempts < this.#limit) return 0;
    return Math.max(0, Math.ceil((count.resetAt - this.#now()) / 1000));
  }

  /** Counts an attempt; the answer takes it back. */
  count(key: string): () => void {
    const now = this.#now();
    let count = this.#counts.get(key);
    if (!count || count.resetAt <= now) {
      this.#counts.delete(key);
      if (this.#counts.size >= this.#maxKeys)
        this.#counts.delete(this.#counts.keys().next().value!);
      count = { attempts: 0, resetAt: now + this.#windowMs };
      this.#counts.set(key, count);
    }
    count.attempts++;
    return () => {
      count.attempts--;
    };
  }
}

/**
 * Counts one attempt against each limit, unless one of them is already reached: then `wait` says
 * how many seconds to hold off and nothing is counted, so what is refused doesn't go on to fill
 * the looser limits. `refund` takes the attempt back, for one that turned out to be no failure;
 * counting first means attempts made at once can't all get past a limit before any has failed.
 */
export function attempt(...checks: [RateLimiter, string][]): {
  wait: number;
  refund(): void;
} {
  const wait = Math.max(...checks.map(([limiter, key]) => limiter.wait(key)));
  const refunds =
    wait > 0 ? [] : checks.map(([limiter, key]) => limiter.count(key));
  return { wait, refund: () => refunds.forEach((refund) => refund()) };
}

/**
 * What a limit by address counts: an IPv4 address, or the /48 an IPv6 one is in, as one sender
 * can easily have the whole of that.
 */
export function addressKey(address: string): string {
  const mapped = /^::ffff:([0-9.]+)$/i.exec(address);
  if (mapped) return mapped[1];
  if (!address.includes(":")) return address;
  const [head, tail] = address.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const last = tail ? tail.split(":") : [];
    while (groups.length + last.length < 8) groups.push("0");
    groups.push(...last);
  }
  return groups.slice(0, 3).join(":").toLowerCase();
}

/** Thrown by `Slots.acquire()` when as many are already waiting as may. */
export class BusyError extends Error {
  constructor() {
    super("too busy");
  }
}

/** Thrown by `Slots.acquire()` when whoever asked has gone before their turn. */
export class GoneError extends Error {
  constructor() {
    super("the sender went away");
  }
}

interface Waiting {
  key: string | undefined;
  grant(): void;
}

export interface SlotLimits {
  /** How many may hold a slot at once. */
  total: number;
  /** How many of those one key may hold. */
  perKey?: number;
  /** How many may wait for one; default any number. */
  maxWaiting?: number;
  /** How many of those one key may be. */
  maxWaitingPerKey?: number;
}

/** A bounded number of turns at something that costs memory; the rest wait in order. */
export class Slots {
  readonly #total: number;
  readonly #perKey: number;
  readonly #maxWaiting: number;
  readonly #maxWaitingPerKey: number;
  #held = 0;
  readonly #byKey = new Map<string, number>();
  readonly #waiting: Waiting[] = [];

  constructor({
    total,
    perKey = total,
    maxWaiting = Infinity,
    maxWaitingPerKey = Infinity,
  }: SlotLimits) {
    this.#total = total;
    this.#perKey = perKey;
    this.#maxWaiting = maxWaiting;
    this.#maxWaitingPerKey = maxWaitingPerKey;
  }

  #queueFull(key: string | undefined): boolean {
    if (this.#waiting.length >= this.#maxWaiting) return true;
    if (key === undefined || this.#maxWaitingPerKey === Infinity) return false;
    const theirs = this.#waiting.filter((entry) => entry.key === key);
    return theirs.length >= this.#maxWaitingPerKey;
  }

  #free(key: string | undefined): boolean {
    return (
      this.#held < this.#total &&
      (key === undefined || (this.#byKey.get(key) ?? 0) < this.#perKey)
    );
  }

  #take(key: string | undefined): () => void {
    this.#held++;
    if (key !== undefined)
      this.#byKey.set(key, (this.#byKey.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#held--;
      if (key !== undefined) {
        const left = this.#byKey.get(key)! - 1;
        if (left > 0) this.#byKey.set(key, left);
        else this.#byKey.delete(key);
      }
      // One whose key is at its limit doesn't hold up those behind it.
      const next = this.#waiting.findIndex((entry) => this.#free(entry.key));
      if (next >= 0) this.#waiting.splice(next, 1)[0].grant();
    };
  }

  /** Waits for a turn, or until `gone` aborts; the answer gives the turn back. */
  async acquire(key?: string, gone?: AbortSignal): Promise<() => void> {
    if (gone?.aborted) throw new GoneError();
    if (this.#free(key)) return this.#take(key);
    if (this.#queueFull(key)) throw new BusyError();
    const { promise, resolve, reject } = Promise.withResolvers<() => void>();
    const leave = () => {
      this.#waiting.splice(this.#waiting.indexOf(entry), 1);
      reject(new GoneError());
    };
    const entry = {
      key,
      grant: () => {
        gone?.removeEventListener("abort", leave);
        resolve(this.#take(key));
      },
    };
    gone?.addEventListener("abort", leave, { once: true });
    this.#waiting.push(entry);
    return promise;
  }
}

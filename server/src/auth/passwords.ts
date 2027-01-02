/** Passwords, stored as Argon2id PHC strings. */
import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
import { Slots } from "../slots.ts";

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 200;

/** OWASP's minimum: 19 MiB, 2 passes, 1 lane. */
const COST = { memory: 19456, passes: 2, parallelism: 1 };
const SALT_BYTES = 16;
const TAG_BYTES = 32;
/** A hash takes 19 MiB and a thread, so few run at once and few wait. */
const AT_ONCE = 2;
const WAITING = 8;
/** Of those, one address's: never every place there is, so others still get a turn. */
const AT_ONCE_PER_ADDRESS = 1;
const WAITING_PER_ADDRESS = 3;

const PHC =
  /^\$argon2id\$v=19\$m=([0-9]+),t=([0-9]+),p=([0-9]+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

type Cost = typeof COST;

function derive(
  password: string,
  salt: Buffer,
  cost: Cost,
  tagLength: number
): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  argon2(
    "argon2id",
    {
      // One password typed on two keyboards can be two sequences of code points.
      message: password.normalize("NFKC"),
      nonce: salt,
      tagLength,
      ...cost,
    },
    (error, tag) => (error ? reject(error) : resolve(tag))
  );
  return promise;
}

const base64 = (bytes: Buffer) => bytes.toString("base64").replace(/=+$/, "");

function phc(salt: Buffer, tag: Buffer): string {
  const { memory, passes, parallelism } = COST;
  return `$argon2id$v=19$m=${memory},t=${passes},p=${parallelism}$${base64(
    salt
  )}$${base64(tag)}`;
}

async function hashNow(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  return phc(salt, await derive(password, salt, COST, TAG_BYTES));
}

export function validPassword(password: unknown): password is string {
  if (typeof password !== "string") return false;
  const { length } = [...password.normalize("NFKC")];
  return length >= MIN_PASSWORD_LENGTH && length <= MAX_PASSWORD_LENGTH;
}

/**
 * Hashing and checking, in turns shared out by `address`, whom it is done for. Both throw
 * `BusyError` when too many are already waiting.
 */
export class Passwords {
  readonly #slots = new Slots({
    total: AT_ONCE,
    perKey: AT_ONCE_PER_ADDRESS,
    maxWaiting: WAITING,
    maxWaitingPerKey: WAITING_PER_ADDRESS,
  });
  // What is checked when there is no password, so that takes as long as when there is one.
  readonly #nobody = phc(randomBytes(SALT_BYTES), randomBytes(TAG_BYTES));

  async #inTurn<T>(
    address: string | undefined,
    work: () => Promise<T>
  ): Promise<T> {
    const release = await this.#slots.acquire(address);
    try {
      return await work();
    } finally {
      release();
    }
  }

  hash(password: string, address?: string): Promise<string> {
    return this.#inTurn(address, () => hashNow(password));
  }

  /**
   * Whether it is the password `stored` was made from, and then, if that was made at another
   * cost, the hash to keep instead.
   */
  verify(
    password: string,
    stored: string | null | undefined,
    address?: string
  ): Promise<{ ok: boolean; rehash?: string }> {
    return this.#inTurn(address, async () => {
      const [, memory, passes, parallelism, salt, tag] = PHC.exec(
        stored ?? this.#nobody
      )!;
      const cost = {
        memory: Number(memory),
        passes: Number(passes),
        parallelism: Number(parallelism),
      };
      const expected = Buffer.from(tag, "base64");
      const derived = await derive(
        password,
        Buffer.from(salt, "base64"),
        cost,
        expected.length
      );
      const ok = timingSafeEqual(derived, expected) && stored != null;
      const old =
        cost.memory !== COST.memory ||
        cost.passes !== COST.passes ||
        cost.parallelism !== COST.parallelism;
      return ok && old ? { ok, rehash: await hashNow(password) } : { ok };
    });
  }
}

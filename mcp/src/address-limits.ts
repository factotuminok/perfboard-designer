import {createHash} from "node:crypto";
import type {IncomingMessage} from "node:http";

// What one address may ask of the key check (http.ts, with people's own keys), so a stranger sending
// made-up keys can't keep everybody else out. How an address is counted is the storage server's way
// (server/src/auth/limits.ts and server.ts), copied, as the packages don't import each other.

const CHECKS_AT_ONCE = 4;
const FAILURES = 30;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
// A key accepted this recently isn't held back by its address's failures.
const ACCEPTED_MS = 24 * 60 * 60 * 1000;
const MAX_ADDRESSES = 10_000;

// What a limit by address counts: an IPv4 address, or the /48 an IPv6 one is in, as one sender can
// easily have the whole of that.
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

// Who sent the request: the connection's other end, or, behind `trustProxy` proxies that each add
// the address they got it from, the one that many from the right of X-Forwarded-For. Anything
// further left is whatever the sender cared to write.
export function clientAddress(request: IncomingMessage, trustProxy: number): string {
  if (trustProxy > 0) {
    const forwarded = String(request.headers["x-forwarded-for"] ?? "");
    const address = forwarded.split(",").at(-trustProxy)?.trim();
    if (address && /^[0-9a-f.:]+$/i.test(address)) return address;
  }
  return request.socket.remoteAddress ?? "";
}

// A key check that may go ahead: say how it went, once.
export interface Turn {
  done(outcome: "accepted" | "bad-key" | "unknown"): void;
}

export function keyCheckLimits(now: () => number = Date.now) {
  const checking = new Map<string, number>();
  // Every window is as long as the others, so the first address in is the first to run out.
  const failures = new Map<string, {count: number; until: number}>();
  // Digests of keys lately accepted, never the keys.
  const accepted = new Map<string, number>();
  return {
    // A turn at checking `key` for this address, or how many seconds to hold off.
    start(address: string, key: string): Turn | {wait: number} {
      const from = addressKey(address);
      const digest = createHash("sha256").update(key).digest("base64");
      const known = (accepted.get(digest) ?? 0) > now();
      let failed = failures.get(from);
      if (failed && failed.until <= now()) failed = undefined;
      if (!known && failed && failed.count >= FAILURES) return {wait: Math.ceil((failed.until - now()) / 1000)};
      const at = checking.get(from) ?? 0;
      if (at >= CHECKS_AT_ONCE) return {wait: 1};
      checking.set(from, at + 1);
      // Counted before it's known to fail, so checks made at once can't all get past the limit.
      if (!known) {
        if (!failed) {
          failures.delete(from);
          if (failures.size >= MAX_ADDRESSES) failures.delete(failures.keys().next().value!);
          failures.set(from, failed = {count: 0, until: now() + FAILURE_WINDOW_MS});
        }
        failed.count++;
      }
      return {
        done(outcome) {
          const left = checking.get(from)! - 1;
          if (left) checking.set(from, left);
          else checking.delete(from);
          if (outcome === "accepted") accepted.set(digest, now() + ACCEPTED_MS);
          if (outcome === "bad-key") accepted.delete(digest);
          else if (!known) failed!.count--;
        },
      };
    },
    // Frees what has run out.
    sweep(): void {
      for (const [from, {count, until}] of failures) {
        if (until <= now() || !count) failures.delete(from);
      }
      for (const [digest, until] of accepted) {
        if (until <= now()) accepted.delete(digest);
      }
    },
  };
}

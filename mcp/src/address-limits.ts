import {createHash} from "node:crypto";
import type {IncomingMessage} from "node:http";

// What may be asked of the key check (http.ts, with people's own keys), so a stranger sending
// made-up keys can't keep everybody else out. A key the storage server accepted lately is held back
// only by its own person's checks, not by anything a stranger or a neighbour behind the same address
// does (a household, or a hosted client whose users all come from a few); every other key is limited
// by its address and by all of them together. How an address is counted is the storage server's way
// (server/src/auth/limits.ts and server.ts), copied, as the packages don't import each other.

// For keys not lately accepted: checks of one address at once, and of all addresses, and failures.
const ADDRESS_AT_ONCE = 4;
const UNKNOWN_AT_ONCE = 32;
const FAILURES = 30;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
// For keys accepted lately: checks at once of one person's, over all their keys.
const PERSON_AT_ONCE = 8;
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

// How a check went: whose the key is, that it isn't one, or nothing learned.
export type Checked = {person: string} | "bad-key" | "unknown";

// A key check that may go ahead: say how it went, once.
export interface Turn {
  done(checked: Checked): void;
}

// Why one may not: the address has asked enough, the person has enough being checked, or the places
// for keys nobody knows are all taken. `wait` is in seconds.
export interface NoTurn {
  why: "address" | "person" | "full";
  wait: number;
}

export interface KeyCheckLimits {
  start(address: string, key: string): Turn | NoTurn;
  // Frees what has run out.
  sweep(): void;
}

// Takes one of the places counted under `name`, if there's one of `most` left.
function take(places: Map<string, number>, name: string, most: number): boolean {
  const taken = places.get(name) ?? 0;
  if (taken >= most) return false;
  places.set(name, taken + 1);
  return true;
}

function release(places: Map<string, number>, name: string): void {
  const left = places.get(name)! - 1;
  if (left) places.set(name, left);
  else places.delete(name);
}

export function keyCheckLimits(now: () => number = Date.now): KeyCheckLimits {
  const addresses = new Map<string, number>();
  const people = new Map<string, number>();
  let unknown = 0;
  // Every window is as long as the others, so the first address in is the first to run out.
  const failures = new Map<string, {count: number; until: number}>();
  // Whose the keys lately accepted are, by their digests: the keys are never kept.
  const accepted = new Map<string, {person: string; until: number}>();

  const learn = (digest: string, checked: Checked) => {
    if (checked === "bad-key") accepted.delete(digest);
    else if (checked !== "unknown") accepted.set(digest, {person: checked.person, until: now() + ACCEPTED_MS});
  };

  return {
    start(address, key) {
      const digest = createHash("sha256").update(key).digest("base64");
      const lately = accepted.get(digest);
      if (lately && lately.until > now()) {
        const {person} = lately;
        if (!take(people, person, PERSON_AT_ONCE)) return {why: "person", wait: 1};
        return {
          done(checked) {
            release(people, person);
            learn(digest, checked);
          },
        };
      }
      const from = addressKey(address);
      let failed = failures.get(from);
      if (failed && failed.until <= now()) failed = undefined;
      if (failed && failed.count >= FAILURES) return {why: "address", wait: Math.ceil((failed.until - now()) / 1000)};
      if (unknown >= UNKNOWN_AT_ONCE) return {why: "full", wait: 5};
      if (!take(addresses, from, ADDRESS_AT_ONCE)) return {why: "address", wait: 1};
      unknown++;
      // Counted before it's known to fail, so checks made at once can't all get past the limit.
      if (!failed) {
        failures.delete(from);
        if (failures.size >= MAX_ADDRESSES) failures.delete(failures.keys().next().value!);
        failures.set(from, failed = {count: 0, until: now() + FAILURE_WINDOW_MS});
      }
      failed.count++;
      const counted = failed;
      return {
        done(checked) {
          release(addresses, from);
          unknown--;
          if (checked !== "bad-key") counted.count--;
          learn(digest, checked);
        },
      };
    },
    sweep() {
      for (const [from, {count, until}] of failures) {
        if (until <= now() || !count) failures.delete(from);
      }
      for (const [digest, {until}] of accepted) {
        if (until <= now()) accepted.delete(digest);
      }
    },
  };
}

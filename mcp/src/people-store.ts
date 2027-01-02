// The boards in progress of a server that takes each person's own key (http.ts), kept as the JSON
// text their worker hands over: nobody's boards push out another's, what the byte limit counts is
// what's held, and they outlive the worker. An owner is a person with one scope of key, so a read
// key can't push out what was made with a writing one.

const MOST_BOARDS = 50;
const MOST_BYTES = 32 * 1024 * 1024;
const KEEP_IDLE_MS = 24 * 60 * 60 * 1000;

export interface Boards {
  get(id: string): string | undefined;
  put(id: string, text: string): void;
}

function boards(): Boards {
  const held = new Map<string, {text: string; bytes: number}>();
  let total = 0;
  const drop = (id: string) => {
    total -= held.get(id)?.bytes ?? 0;
    held.delete(id);
  };
  return {
    get(id) {
      const found = held.get(id);
      if (found) {
        // Most recently used last.
        held.delete(id);
        held.set(id, found);
      }
      return found?.text;
    },
    put(id, text) {
      const bytes = Buffer.byteLength(text);
      drop(id);
      if (bytes > MOST_BYTES) throw new Error(`That board is too big to keep here (over ${MOST_BYTES / 1024 / 1024} MiB).`);
      held.set(id, {text, bytes});
      total += bytes;
      while (held.size > MOST_BOARDS || total > MOST_BYTES) drop(held.keys().next().value!);
    },
  };
}

export interface PeopleStores {
  // The boards of this owner, for a request of theirs.
  of(owner: string): Boards;
  // Frees what hasn't been used for a day.
  sweep(): void;
}

export function peopleStores(now: () => number = Date.now): PeopleStores {
  const owners = new Map<string, {boards: Boards; usedAt: number}>();
  return {
    of(owner) {
      let found = owners.get(owner);
      // The sweep may not have come round to one that's been idle too long.
      if (found && now() - found.usedAt >= KEEP_IDLE_MS) found = undefined;
      if (!found) owners.set(owner, found = {boards: boards(), usedAt: 0});
      found.usedAt = now();
      return found.boards;
    },
    sweep() {
      for (const [owner, {usedAt}] of owners) {
        if (now() - usedAt >= KEEP_IDLE_MS) owners.delete(owner);
      }
    },
  };
}

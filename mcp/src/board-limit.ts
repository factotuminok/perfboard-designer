// How big a board this process takes, where it serves people who don't run it (person-worker.ts).
// Much of what's done with a board compares every thing on it with every other and keeps what it
// finds: 1,500 wires across and 1,500 down are 2.25 million crossings, a few hundred megabytes from
// a few hundred kilobytes. So a file's lists are bounded before it's read, and what grows as the
// square of them (wires meeting, parts sharing holes) once it is (editor.ts). Off everywhere else.
// The largest example has 217 wires and 92 parts; at the limits checking takes about a second and
// the auto-placer's worst well under the request's deadline.

const MOST_WIRES = 3000;
const MOST_PARTS = 1000;
// Entries of one list in one build of the board, by the list's name.
const MOST: [names: string[], most: number, what: string][] = [
  // `lines` and `dots` are version 1's wires and pads.
  [["wires", "lines"], MOST_WIRES, "wires"],
  [["placedIcs", "placedStandardComponents", "placedAdvancedComponents", "symbols"], MOST_PARTS, "parts"],
  [["pads", "dots"], 3000, "pads and notes"],
  [["cuts"], 5000, "strip cuts"],
  [["vias"], 5000, "vias"],
  [["labels"], 1000, "labels"],
  [["texts"], 1000, "texts"],
  [["noConnects"], 3000, "not-connected marks"],
  [["components"], MOST_PARTS, "required parts"],
  [["nets"], 2000, "nets"],
  [["unused"], 10_000, "unused pins"],
  [["programs"], MOST_PARTS, "programs"],
];
// Everything listed in a file, whatever it's called, so that no other list stands in for those.
const MOST_ENTRIES = 60_000;

// Of one list of wires: their straight legs, the holes those pass over, and the times two of them
// cross, touch or lie along each other.
const MOST_LEGS = 8000;
const MOST_HOLES_PASSED = 200_000;
const MOST_MEETINGS = 50_000;
// Of one build's parts: the holes under chips' bodies, and the times two parts are in one hole.
const MOST_CHIP_HOLES = 100_000;
const MOST_SHARED = 50_000;

let limited = false;

export function limitBoardSize(): void {
  limited = true;
}

export const boardsLimited = () => limited;

const refusal = (what: string) => `The board is too big for this server: ${what}. Work on a smaller board, or open this one in the editor.`;
const overMost = (found: number, what: string, most: number) => refusal(`it has ${found} ${what}, and at most ${most} are taken`);

const entry = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" ? value as Record<string, unknown> : undefined;

// Why the file, as given, is too big to read; undefined when it isn't.
export function boardTooBig(raw: unknown): string | undefined {
  const file = entry(raw);
  if (!limited || !file) return undefined;
  // The board and its other builds, the schematic, and the lists kept inside those.
  const holders = [file, file.breadboard, file.pcb, file.schematic, file.requirements].map(entry);
  for (const holder of [...holders, ...holders.map(found => entry(found?.board))]) {
    if (!holder) continue;
    for (const [names, most, what] of MOST) {
      let found = 0;
      for (const name of names) {
        const list = holder[name];
        if (Array.isArray(list)) found += list.length;
      }
      if (found > most) return overMost(found, what, most);
    }
  }
  let entries = 0;
  const open: unknown[] = [file];
  while (open.length) {
    const value = open.pop();
    if (!value || typeof value !== "object") continue;
    if (Array.isArray(value)) entries += value.length;
    if (entries > MOST_ENTRIES) return refusal("its lists have too many entries");
    for (const item of Object.values(value)) open.push(item);
  }
  return undefined;
}

type Point = readonly number[];

export interface Wire {
  from: Point;
  to: Point;
  via?: readonly Point[];
  // The face it's on: wires on different ones never meet.
  side?: string;
}

interface Leg {
  ax: number; ay: number; bx: number; by: number;
  left: number; right: number; low: number; high: number;
  side?: string;
}

const commonDivisor = (a: number, b: number): number => (b ? commonDivisor(b, a % b) : a);
// Which side of the line through `leg` the point is on: 0 on it.
const turn = ({ax, ay, bx, by}: Leg, x: number, y: number) => Math.sign((bx - ax) * (y - ay) - (by - ay) * (x - ax));

// Why a list of wires, as the reader read it, would be too much to check; undefined when it wouldn't.
export function wiresTooCrowded(wires: readonly Wire[]): string | undefined {
  const legs: Leg[] = [];
  let passed = 0;
  for (const {from, via, to, side} of wires) {
    let [ax, ay] = from;
    for (const [bx, by] of via ? [...via, to] : [to]) {
      legs.push({ax, ay, bx, by, left: Math.min(ax, bx), right: Math.max(ax, bx), low: Math.min(ay, by), high: Math.max(ay, by), side});
      passed += Math.max(0, commonDivisor(Math.abs(bx - ax), Math.abs(by - ay)) - 1);
      [ax, ay] = [bx, by];
    }
    if (legs.length > MOST_LEGS) return refusal(`its wires have more than ${MOST_LEGS} straight stretches`);
  }
  if (passed > MOST_HOLES_PASSED) return refusal(`its wires pass over more than ${MOST_HOLES_PASSED} holes`);
  // Left to right, so each leg is only compared with those that start before it ends.
  legs.sort((a, b) => a.left - b.left);
  let meetings = 0;
  for (let i = 0; i < legs.length; i++) {
    const a = legs[i];
    for (let j = i + 1; j < legs.length && legs[j].left <= a.right; j++) {
      const b = legs[j];
      if (b.low > a.high || b.high < a.low || b.side !== a.side) continue;
      if (turn(a, b.ax, b.ay) * turn(a, b.bx, b.by) > 0 || turn(b, a.ax, a.ay) * turn(b, a.bx, a.by) > 0) continue;
      if (++meetings > MOST_MEETINGS) return refusal(`its wires cross, touch or lie along each other more than ${MOST_MEETINGS} times`);
    }
  }
  return undefined;
}

// Why chips this size would be too much to place on a board; undefined when they wouldn't.
export function chipsTooLarge(chips: readonly {widthPin: number; heightPin: number}[]): string | undefined {
  const holes = chips.reduce((sum, {widthPin, heightPin}) => sum + widthPin * heightPin, 0);
  return holes > MOST_CHIP_HOLES ? refusal(`its chips cover more than ${MOST_CHIP_HOLES} holes`) : undefined;
}

// Why parts in one another's holes would be too much to check; undefined when they wouldn't.
export function partsTooCrowded(parts: readonly {pins: readonly {at: Point}[]; coveredHoles: readonly Point[]}[]): string | undefined {
  const taken = new Map<string, number>();
  let shared = 0;
  for (const {pins, coveredHoles} of parts) {
    for (const at of [...pins.map(pin => pin.at), ...coveredHoles]) {
      const hole = `${at[0]},${at[1]}`;
      const others = taken.get(hole) ?? 0;
      shared += others;
      if (shared > MOST_SHARED) return refusal(`its parts are on top of one another more than ${MOST_SHARED} times`);
      taken.set(hole, others + 1);
    }
  }
  return undefined;
}

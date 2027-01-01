import type {SolderedBoardType} from "./project-file";

// What a board is, asked in one place. A board's `type` is a perfboard, a stripboard, a breadboard or a
// PCB, and what the code does with it depends on which of those it's asking about: a breadboard has holes
// only where its contacts are and no solder; a perfboard and a stripboard are soldered by hand, a stripboard
// with strips and cuts, a perfboard with panels; a PCB has the perfboard's holes, names and size, but pads
// only where a pin or a via is, traces between them, and no strips, cuts or panels. So never compare a board's
// `type` with "breadboard" or "pcb" anywhere else (ESLint's no-restricted-syntax says so): ask one of these,
// naming what's meant.
//
// - isBreadboardBoard: the solderless breadboard.
// - isPcbBoard: the etched PCB.
// - isSolderedBoard: a perfboard or a stripboard (SolderedBoardType), the boards a project's own board is:
//   where strip direction, cuts, panels and the look of a perfboard or stripboard belong.
// - isDrilledBoard: every board but the breadboard: a perfboard, a stripboard or a PCB, which are named, sized
//   and soldered by hand alike. A perfboard and a stripboard have a drilled hole in every place of their grid; a
//   PCB is drilled only where a pin, a link's end or a via is (its pads, pcb/pcb-copper.ts): the places of its grid
//   are where one may go, so never drill boardHoles() of it.
// Each has a twin for a bare type (`isBreadboardType(type)`), for code that holds only that.

type Typed = {type: string};
type MaybeTyped = {type?: string};

export function isBreadboardType(type: string | undefined): type is "breadboard" {
  return type === "breadboard";
}

export function isPcbType(type: string | undefined): type is "pcb" {
  return type === "pcb";
}

export function isSolderedType(type: string | undefined): type is SolderedBoardType {
  return type === "perfboard" || type === "stripboard";
}

export function isDrilledType(type: string | undefined): boolean {
  return type !== "breadboard";
}

export function isBreadboardBoard<B extends MaybeTyped>(board: B): board is B & {type: "breadboard"} {
  return isBreadboardType(board.type);
}

export function isPcbBoard<B extends MaybeTyped>(board: B): board is B & {type: "pcb"} {
  return isPcbType(board.type);
}

export function isSolderedBoard<B extends Typed>(board: B): board is Exclude<B, {type: "breadboard" | "pcb"}> {
  return isSolderedType(board.type);
}

export function isDrilledBoard<B extends Typed>(board: B): board is Exclude<B, {type: "breadboard"}> {
  return isDrilledType(board.type);
}

import type {BoardType, SolderedBoardType} from "./project-file";

// Checked by tsc (`npm run build`), never run: a PCB is a board type but not a soldered one, so code written
// for perfboards and stripboards (SolderedBoardType) can't be handed one without saying so.
export const pcbIsABoardType: BoardType = "pcb";
// @ts-expect-error "pcb" is not a SolderedBoardType
export const pcbIsNotSoldered: SolderedBoardType = "pcb";
// @ts-expect-error neither is "breadboard"
export const breadboardIsNotSoldered: SolderedBoardType = "breadboard";

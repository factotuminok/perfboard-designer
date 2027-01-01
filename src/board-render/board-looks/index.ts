import {boardAppearance} from "../../project-file/board-appearance";
import type {SavedBoard} from "../../project-file/project-file";
import type {BoardLook} from "./board-look";
import {breadboardLook} from "./breadboard-look";
import {surfaceLook} from "./surface-look";
import {isBreadboardBoard} from "../../project-file/board-kinds";

export function boardLookFor(board: SavedBoard, below = false): BoardLook {
  if (isBreadboardBoard(board)) return breadboardLook;
  return surfaceLook(board.type, boardAppearance(board), below);
}

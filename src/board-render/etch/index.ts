// The etch pattern of an etched PCB (etch-pattern.ts): what File › Print Etch Pattern prints, and its component
// placement (placement-sheet.ts): what File › Print Component Placement prints, pure like the rest of the board renderer.
export {
  CELL_MARGIN_MM, DRILL_DOT_MM, ETCH_BAR_MM, etchLabel, etchPen, etchSheet, etchSheets, etchSides, MARK_OFFSET_MM, MARK_RADIUS_MM, MOUNT_SPOT_MM, OUTLINE_MM,
  registrationMarks, renderEtchPatternSvg,
} from "./etch-pattern";
export type {EtchBoard, EtchMethod, EtchOptions, EtchPaper, EtchScales, EtchSheet, EtchSheetKind, EtchSide} from "./etch-pattern";
export {placementSheet, renderPlacementSvg} from "./placement-sheet";
export type {PlacementOptions, PlacementSheet} from "./placement-sheet";

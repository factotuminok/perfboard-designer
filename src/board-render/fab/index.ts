// The etched PCB's fabrication files (PR 5 of the etched-PCB epic): Gerber X2 and Excellon, as text. See fab-files.ts.
export {FAB_NAMES, FAB_SOFTWARE, fabFrame, fabricationFiles, MASK_MARGIN_MM, OUTLINE_WIDTH_MM, SILK_PEN_MM, silkGeometry} from "./fab-files";
export type {FabFile, FabOptions, FabSet, SilkGeometry, SilkMark} from "./fab-files";
export {fabPoint} from "./gerber";
export type {FabFrame} from "./gerber";
export type {FabMark, FabPoint, FabPreview, FabPreviewLayer, PreviewAperture} from "./read-fab";
export type {FabIssue} from "./read-plot";

// Keep the Gerber/Excellon reader out of the editor's startup code.
export const loadFabricationReader = () => import("./read-fab");

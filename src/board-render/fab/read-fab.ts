import {readDrill} from "./read-drill";
import {readGerber} from "./read-gerber";
import {PreviewFile, type FabIssue} from "./read-plot";

/** Millimetres in the fabrication files' frame: X right, Y up, on every layer. */
export type FabPoint = [number, number];
export interface PreviewAperture {
  shape: "C" | "R" | "O";
  width: number;
  height: number;
  hole?: number;
}
export type FabMark =
  | {kind: "flash"; at: FabPoint; aperture: PreviewAperture; dark: boolean}
  | {kind: "stroke"; points: FabPoint[]; aperture: PreviewAperture; dark: boolean}
  | {kind: "region"; contours: FabPoint[][]; dark: boolean};
export interface FabPreviewLayer {
  name: string;
  side: "top" | "bottom" | "both";
  kind: "copper" | "mask" | "silk" | "outline" | "drill" | "other";
  marks: FabMark[];
}
export interface FabPreview {
  layers: FabPreviewLayer[];
  issues: FabIssue[];
}

// The file names in native output and the common Protel/KiCad extensions. X2 metadata wins over names.
function layerOf(name: string): FabPreviewLayer {
  const file = name.split(/[/\\]/).pop()?.toLowerCase() ?? "";
  const ext = file.split(".").pop();
  let side: FabPreviewLayer["side"] = "both";
  let kind: FabPreviewLayer["kind"] = "other";
  switch (ext) {
    case "gtl": kind = "copper"; side = "top"; break;
    case "gbl": kind = "copper"; side = "bottom"; break;
    case "gts": kind = "mask"; side = "top"; break;
    case "gbs": kind = "mask"; side = "bottom"; break;
    case "gto": kind = "silk"; side = "top"; break;
    case "gbo": kind = "silk"; side = "bottom"; break;
    case "gm1": case "gko": case "gml": kind = "outline"; break;
    case "drl": case "xln": case "exc": case "drd": kind = "drill"; break;
  }
  if (kind === "other") {
    const match = /(?:^|[ _-])([fb])[_.-](cu|mask|silkscreen|paste)\./.exec(file);
    if (match) {
      side = match[1] === "f" ? "top" : "bottom";
      kind = match[2] === "cu" ? "copper" : match[2] === "mask" ? "mask" : match[2] === "silkscreen" ? "silk" : "other";
    } else if (/(?:^|-)edge[_.-]cuts\./.test(file)) kind = "outline";
  }
  return {name, side, kind, marks: []};
}

const MAX_FILES = 64;
const MAX_TEXT = 16 * 1024 * 1024;

/** Read a bounded subset of RS-274X/X2 and Excellon. Issues describe omissions or an incomplete layer. */
export function readFabrication(files: readonly {name: string; text: string}[]): FabPreview {
  const layers: FabPreviewLayer[] = [];
  const issues: FabIssue[] = [];
  const budget = {points: 250_000, marks: 100_000};
  let chars = 0;
  for (let i = 0; i < files.length; i++) {
    const {name, text} = files[i];
    if (i === MAX_FILES || (chars += text.length) > MAX_TEXT) {
      issues.push({file: name, line: 1, message: "Fabrication input limit exceeded; remaining files were not read."});
      break;
    }
    const layer = layerOf(name);
    const plot = new PreviewFile(layer, issues, budget);
    const first = text.slice(0, 4096);
    if (layer.kind === "drill" || /^\s*(?:M48|INCH|METRIC)(?:\b|,)/m.test(first)) {
      layer.kind = "drill";
      layer.side = "both";
      readDrill(text, plot);
    } else if (/\.(?:gbr|ger|pho|gt[lpso]|gb[lpso]|g[1-9]|gm\d+|gko|gml)$/i.test(name) || /%(?:FS|MO|ADD)|^\s*G04[^*]*\*/m.test(first)) {
      readGerber(text, plot);
    } else {
      plot.issue(1, "Not a recognized Gerber or Excellon file.");
      continue;
    }
    layers.push(layer);
  }
  return {layers, issues};
}

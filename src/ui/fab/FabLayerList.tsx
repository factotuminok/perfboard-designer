import type {FabPreviewLayer} from "../../board-render";
import type {Face} from "../../features/fab/preview-geometry";
import {cx} from "../lib/class-names";

// The preview's layers, each with a switch. One on the face not being looked at stays switched, but is dimmed:
// it shows again with the face.
const KINDS: Record<FabPreviewLayer["kind"], string> = {
  copper: "Copper", mask: "Solder mask", silk: "Silkscreen", outline: "Outline", drill: "Drills", other: "Other",
};
const SIDES: Record<FabPreviewLayer["side"], string> = {top: "top", bottom: "bottom", both: ""};

interface Props {
  layers: FabPreviewLayer[];
  hidden: ReadonlySet<string>;
  face: Face;
  onToggle: (name: string) => void;
}

export function FabLayerList({layers, hidden, face, onToggle}: Props) {
  return (
    <ul className="fab-layers" aria-label="Layers">
      {layers.map(layer => (
        <li key={layer.name} className={cx(face !== "both" && layer.side !== "both" && layer.side !== face && "is-dim")}>
          <label title={layer.name}>
            <input type="checkbox" checked={!hidden.has(layer.name)} onChange={() => onToggle(layer.name)}/>
            <span className={`fab-swatch fab-${layer.kind} fab-${layer.side}`} aria-hidden="true"/>
            <span className="fab-layer-name">{KINDS[layer.kind]} {SIDES[layer.side]}</span>
            <span className="fab-layer-file">{layer.name}</span>
          </label>
        </li>
      ))}
    </ul>
  );
}

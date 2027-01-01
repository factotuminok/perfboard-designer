import {useState} from "react";
import {ViewState} from "../../state/ViewState";
import {toggleRatsnest} from "../../features/ratsnest-view";
import {buildOtherCircuit, canBuildOtherCircuit, circuitSourcesHere} from "../../features/breadboard";
import {layoutName} from "../../features/layouts";
import {reportUsage} from "../../features/analytics";
import type {LayoutKind} from "../../project-file/layouts";
import {Icon} from "../components/Icon";
import {SegmentedControl} from "../components/SegmentedControl";
import {useEditor} from "../hooks/use-editor";

// An empty layout's first choice while another of the project's layouts has a circuit built on it and
// there's no schematic or required connections yet: build that circuit here (its parts to place,
// its connections as the ratsnest), the breadboard's on the perfboard or the other way round, or either one's on the PCB. With
// several other builds, a small choice says which one's circuit, the most populated first and picked.
interface Source {
  kind: LayoutKind;
  name: string;
  parts: number;
}

const sameSources = (a: Source[], b: Source[]) => a.length === b.length && a.every((source, i) => source.kind === b[i].kind && source.name === b[i].name && source.parts === b[i].parts);

export function BuildOtherCircuitChoice({onChosen}: {onChosen?: () => void}) {
  const can = useEditor(canBuildOtherCircuit);
  const sources = useEditor((): Source[] => circuitSourcesHere().map(({kind, parts}) => ({kind, name: layoutName(kind), parts})), sameSources);
  const [picked, setPicked] = useState<LayoutKind>();
  if (!can) return null;
  // The most populated build unless another is picked (and still there).
  const source = sources.find(candidate => candidate.kind === picked) ?? sources[0];
  const {kind, name, parts} = source;
  return (
    <>
      {sources.length > 1 && (
        <SegmentedControl id="buildOtherCircuitSource" value={kind} onChange={setPicked}
          options={sources.map(candidate => ({value: candidate.kind, label: `${candidate.name} (${candidate.parts})`}))}/>
      )}
      <button className="empty-board-choice is-primary" id="buildOtherCircuitBtn" disabled={!parts} onClick={() => {
        reportUsage({name: "empty_board_choice", start_choice: "place"});
        if (buildOtherCircuit(kind)) onChosen?.();
      }}>
        <Icon name={kind === "breadboard" ? "breadboard" : kind === "pcb" ? "pcb" : "board"} className="icon empty-board-choice-icon"/>
        <span className="empty-board-choice-text">
          <strong>Build the {name}&apos;s circuit here</strong>
          <span>Its {parts} part{parts === 1 ? "" : "s"} wait to be placed, and dashed lines show each connection to wire. {sources.length > 1 ? "Every build is" : "Both builds are"} checked against it from then on.</span>
        </span>
      </button>
    </>
  );
}

// Offer the same control as the Nets panel before starting guided placement.
export function ShowConnections() {
  const checked = useEditor(() => ViewState.showRatsnest);
  return (
    <label className="start-connections">
      <input type="checkbox" checked={checked} onChange={toggleRatsnest}/>
      Show missing connections as dashed lines
    </label>
  );
}

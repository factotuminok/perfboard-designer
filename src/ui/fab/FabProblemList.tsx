import type {FabProblem} from "../../features/fab/project-preview";
import {cx} from "../lib/class-names";

// The PCB's own board checks that have a place on the copper: a click brings the view there. A problem with no
// place on a layer (a part off the board) is in the Nets panel only.
interface Props {
  problems: FabProblem[];
  picked?: FabProblem;
  onPick: (problem: FabProblem) => void;
}

export function FabProblemList({problems, picked, onPick}: Props) {
  if (!problems.length) return <p className="fab-note" id="fabNoProblems">The board's checks find nothing to mark on this face.</p>;
  return (
    <ul className="fab-problems" aria-label="Problems on the copper">
      {problems.map((problem, i) => (
        <li key={i}>
          <button type="button" className={cx("fab-problem-row", `is-${problem.level}`, problem === picked && "is-picked")} title={problem.detail} onClick={() => onPick(problem)}>
            <span className="fab-problem-dot" aria-hidden="true"/>
            <span>{problem.title}</span>
            <span className="fab-layer-file">{problem.side === "both" ? "" : problem.side}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

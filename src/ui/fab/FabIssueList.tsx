import type {FabIssue} from "../../board-render";

// What the files held that wasn't read (a construct the preview doesn't draw, a bad entry in a ZIP, a layer that
// is incomplete) and, for the PCB's own files, what couldn't be made as it should be. Nothing is hidden: a layer
// that's missing something says so here.
interface Props {
  issues: FabIssue[];
  warnings: string[];
}

export function FabIssueList({issues, warnings}: Props) {
  if (!issues.length && !warnings.length) return null;
  return (
    <div className="fab-issues" id="fabIssues" role="alert">
      {warnings.length > 0 && (
        <ul aria-label="What couldn't be made as it should be">
          {warnings.map(warning => <li key={warning}>{warning}</li>)}
        </ul>
      )}
      {issues.length > 0 && (
        <>
          <strong>{issues.length} {issues.length === 1 ? "thing" : "things"} in the files {issues.length === 1 ? "wasn't" : "weren't"} read as written</strong>
          <ul aria-label="Problems reading the files">
            {issues.map((issue, i) => (
              <li key={i}><span className="fab-layer-file">{issue.file}{issue.line ? `:${issue.line}` : ""}</span> {issue.message}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

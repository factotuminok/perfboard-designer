import {useEffect, useState} from "react";
import {Modal} from "../components/Modal";
import {ProjectState} from "../../state/ProjectState";
import type {ServerRevisionEntry} from "../../features/server/server-api";
import {earlierVersions, openEarlierVersion, versionTime} from "../../features/server/server-restore";

// The open project's earlier saves on the server, newest first. One opens as a new project of its
// own: nothing is written over.

export function RestoreVersionDialog({onClose}: {onClose: () => void}) {
  const project = ProjectState.current;
  const [versions, setVersions] = useState<ServerRevisionEntry[] | "failed">();
  const [opening, setOpening] = useState(false);
  const projectId = project?.id;
  useEffect(() => {
    let closed = false;
    if (!projectId) return;
    earlierVersions(projectId).then(found => !closed && setVersions(found), () => !closed && setVersions("failed"));
    return () => {
      closed = true;
    };
  }, [projectId]);

  const open = async (entry: ServerRevisionEntry) => {
    if (!project || opening) return;
    setOpening(true);
    if (await openEarlierVersion(project.id, entry)) onClose();
    else setOpening(false);
  };

  return (
    <Modal title="Restore earlier version" className="projects-card" onClose={onClose}>
      <div className="modal-body">
        {!project ? <p className="projects-empty">No project is open.</p>
          : !versions ? <p className="projects-empty">Loading...</p>
            : versions === "failed" ? <p className="projects-empty">The server couldn't be reached. Your project is safe here; try again in a moment.</p>
              : !versions.length ? <p className="projects-empty">The server has no earlier versions of this project yet.</p>
                : (
                  <>
                    <p className="version-lead">Each earlier save of "{project.name}" opens as a new project. The one open now isn't changed.</p>
                    <ul className="version-list">
                      {versions.map((entry, i) => (
                        <li key={entry.revision}>
                          <button className="version-row" disabled={opening} onClick={() => void open(entry)}>
                            <span className="version-time">{versionTime(entry.updatedAt)}</span>
                            <span className="version-name">{entry.name}</span>
                            <span className="version-note">{i === 0 ? "Latest" : `Revision ${entry.revision}`}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
      </div>
    </Modal>
  );
}

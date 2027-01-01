import {useMemo, useState} from "react";
import {downloadFabricationFiles, fabricationErrors, fabricationFileList} from "../../features/project/export-fab";
import {pcbProject} from "../../features/project/pcb-build";
import {SegmentedControl} from "../components/SegmentedControl";
import {Modal} from "../components/Modal";

// File › Export Fabrication Files (Gerber): the PCB build as the files a board house takes, in one ZIP
// (export-fab.ts). The holes start plated, as a board house makes them; not plated is for a board you drill yourself.

const PLATED_OPTIONS = [{value: "yes", label: "Plated"}, {value: "no", label: "Not plated"}];

export function FabExportDialog({onClose}: {onClose: () => void}) {
  const [pcb] = useState(() => pcbProject());
  const [plated, setPlated] = useState(true);
  const {files, warnings} = useMemo(() => pcb ? fabricationFileList(pcb, plated) : {files: [], warnings: []}, [pcb, plated]);
  const errors = useMemo(() => pcb ? fabricationErrors(pcb) : 0, [pcb]);

  return (
    <Modal title="Export Fabrication Files" className="pdf-card" onClose={onClose}>
      <div className="modal-body">
        <p className="share-note">Gerber (RS-274X, X2) and Excellon files for a board house, in one ZIP: millimetres, as seen from the top, named as KiCad names them. Check that the drill sizes fit your actual parts before ordering.</p>
        <div className="pdf-paper">
          <span>Holes</span>
          <SegmentedControl id="fabPlatedSwitch" options={PLATED_OPTIONS} value={plated ? "yes" : "no"} onChange={value => setPlated(value === "yes")}/>
        </div>
        {!plated && (
          <p className="share-note is-warning" id="fabPlatedWarning">
            Fabs need plated holes: a board house makes plated through-holes. With the holes not plated, every pin and via hole goes in NPTH.drl as an
            unplated hole, so the fab won't plate it and the top copper won't reach the pins. Choose Plated to send this to a fab; leave it for a board you drill yourself.
          </p>
        )}
        {errors > 0 && (
          <p className="share-note is-warning" id="fabErrors">
            The PCB has {errors} {errors === 1 ? "error" : "errors"}. A board house makes it as drawn. Open the PCB build to see the errors in the Nets panel.
          </p>
        )}
        {warnings.length > 0 && (
          <ul className="share-note is-warning" id="fabWarnings" aria-label="What couldn't be made as it should be">
            {warnings.map(warning => <li key={warning}>{warning}</li>)}
          </ul>
        )}
        <div className="pdf-sections" role="list" aria-label="The files in the ZIP">
          {files.map(file => (
            <div key={file.name} className="pdf-section is-on" role="listitem">
              <span className="pdf-section-text">
                <strong>{file.name}</strong>
                <span>{file.what}</span>
              </span>
            </div>
          ))}
        </div>
      </div>
      <div className="modal-footer projects-footer">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn-primary" disabled={!pcb || !files.length} onClick={() => {
          if (!pcb) return;
          downloadFabricationFiles(pcb, plated);
          onClose();
        }}>Download ZIP</button>
      </div>
    </Modal>
  );
}

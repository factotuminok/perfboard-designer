import {useEffect} from "react";
import {pcbHasCopper} from "../../features/project/pcb-build";
import {useEditor} from "../hooks/use-editor";
import {registerPcbMenuHandler} from "../header/pcb-menu";
import {openDialog} from "./dialog-store";

// File › Export Fabrication Files is in the menu while the project has a PCB with something on it: it
// opens the Fabrication Files dialog (FabExportDialog.tsx).
export function useFabMenu() {
  const available = useEditor(pcbHasCopper);
  useEffect(() => available ? registerPcbMenuHandler("fab", () => openDialog({kind: "fab-export"})) : undefined, [available]);
}

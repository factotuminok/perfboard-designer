import {useEffect} from "react";
import {pcbHasCopper} from "../../features/project/pcb-build";
import {useEditor} from "../hooks/use-editor";
import {registerPcbMenuHandler} from "../header/pcb-menu";
import {openDialog} from "./dialog-store";

// File › Print Component Placement is in the menu while the project has a PCB with something on it: it opens the
// placement print dialog (PlacementPrintDialog.tsx).
export function usePlacementMenu() {
  const available = useEditor(pcbHasCopper);
  useEffect(() => available ? registerPcbMenuHandler("placement", () => openDialog({kind: "placement-print"})) : undefined, [available]);
}

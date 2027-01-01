import {useEffect} from "react";
import {pcbHasCopper} from "../../features/project/pcb-build";
import {useEditor} from "../hooks/use-editor";
import {registerPcbMenuHandler} from "../header/pcb-menu";
import {openDialog} from "./dialog-store";

// File › Print Etch Pattern is in the menu while the project has a PCB with something on it: it opens the
// etch print dialog (EtchPrintDialog.tsx).
export function useEtchMenu() {
  const available = useEditor(pcbHasCopper);
  useEffect(() => available ? registerPcbMenuHandler("etch", () => openDialog({kind: "etch-print"})) : undefined, [available]);
}

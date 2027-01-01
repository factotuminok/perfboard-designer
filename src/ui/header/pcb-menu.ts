import {createStore} from "../lib/store";

// The File menu's etched-PCB entries. Each shows only while something has registered its handler
// (the etch, Gerber and preview features do that as they land), so a build without them, or a
// project that isn't an etched board, shows none.
export type PcbMenuKind = "etch" | "placement" | "fab" | "fab-preview";

export const PCB_MENU_LABELS: Record<PcbMenuKind, string> = {
  "etch": "Print Etch Pattern...",
  "placement": "Print Component Placement...",
  "fab": "Export Fabrication Files (Gerber)...",
  "fab-preview": "Fabrication Preview...",
};

export const pcbMenuHandlers = createStore<{handlers: Partial<Record<PcbMenuKind, () => void>>}>({handlers: {}});

// Registers what a kind's menu entry does, and returns a function that takes the entry away again.
export function registerPcbMenuHandler(kind: PcbMenuKind, handler: () => void): () => void {
  pcbMenuHandlers.set(state => ({handlers: {...state.handlers, [kind]: handler}}));
  return () => pcbMenuHandlers.set(state => {
    const handlers = {...state.handlers};
    delete handlers[kind];
    return {handlers};
  });
}

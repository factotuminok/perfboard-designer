import {ModeState, ProjectMode} from "../../state/ModeState";
import {BuildState} from "../../state/BuildState";
import {ProjectState} from "../../state/ProjectState";
import {SchematicState} from "../../state/SchematicState";
import {ToolState} from "../../state/ToolState";
import {tell} from "../ask-dialog";
import {stopAutoplace} from "../autoplace";
import {stopAutoroute} from "../autoroute";
import {cancelTouchGesture} from "../board-touch";
import {cancelBox} from "../box-select";
import {setBuildEditing} from "../build-mode";
import {cancelDrag} from "../component-drag";
import {notifyEditorChanged} from "../editor-events";
import {isReadOnly} from "../read-only";
import {requestRedraw} from "../redraw-request";
import {cancelSchematicGesture} from "../schematic/schematic-input";
import {flushSchematicSync} from "../schematic/schematic-sync";
import {cancelMouseGesture} from "../select";
import {cancelWireDrag} from "../wire-drag";
import {cancelReshape} from "../wire-reshape";
import {discardRefusedChanges, saveNow} from "./current-project";
import {writeProjectMode} from "./project-store";

// The header's Edit | Preview switch (and I): Preview is for looking at a project without changing
// it by accident. The lock itself is isReadOnly() (read-only.ts), which every edit asks; here is
// what goes with switching: whatever is under way is put down and what's pending saved before it
// locks, and the mode is kept in this browser for the project, never in its file.

// Drops every drag, armed tool and run that would still change the project.
function putEverythingDown() {
  stopAutoroute();
  stopAutoplace();
  cancelMouseGesture();
  cancelTouchGesture();
  cancelSchematicGesture();
  cancelReshape();
  cancelWireDrag();
  cancelDrag();
  cancelBox();
  if (BuildState.editing) setBuildEditing(false);
  // Directly, not setActiveTool(): picking a tool leaves build mode, which Preview keeps.
  ToolState.active = {kind: "select"};
  SchematicState.tool = {kind: "select"};
  SchematicState.editing = undefined;
}

export function setProjectMode(mode: ProjectMode) {
  if ((mode === "preview") === isReadOnly()) return;
  if (mode === "preview") {
    putEverythingDown();
    flushSchematicSync();
    // Locked over an edit that isn't stored, the project would later be put back without it.
    if (!saveNow()) {
      void tell("Not switched to Preview", "This browser couldn't save the project, so it stays in Edit. Use Save Project to File to keep a copy.");
      return;
    }
  } else {
    discardRefusedChanges();
  }
  ModeState.mode = mode;
  const id = ProjectState.current?.id;
  if (id) {
    try {
      writeProjectMode(id, mode);
    } catch (e) {
      console.error("Can't remember the project's mode in local storage.", e);
    }
  }
  requestRedraw();
  notifyEditorChanged();
}

export function toggleProjectMode() {
  setProjectMode(isReadOnly() ? "edit" : "preview");
}

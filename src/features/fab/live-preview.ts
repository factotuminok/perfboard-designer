import {subscribeEditor} from "../editor-events";
import {pcbProject} from "../project/pcb-build";
import {projectFabPreview, type FabricationReader, type ProjectFabPreview} from "./project-preview";

// The open project's PCB as its fabrication files would read, kept up to date for as long as a preview is
// mounted. Every editor change (hovering too) ends in a notification, so this waits a moment after the first of
// a stream and works the files out again only when the PCB's own project file changed.
const REFRESH_DELAY_MS = 200;

// Calls `listener` at once and after every change to the PCB: with its preview, or undefined while the project has
// no PCB. Returns a function that stops it.
export function watchProjectPreview(read: FabricationReader, listener: (preview: ProjectFabPreview | undefined) => void): () => void {
  let last: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function refresh() {
    timer = undefined;
    const pcb = pcbProject();
    const json = pcb ? JSON.stringify(pcb) : "";
    if (json === last) return;
    last = json;
    listener(pcb && projectFabPreview(pcb, read));
  }

  refresh();
  const stop = subscribeEditor(() => {
    timer ??= setTimeout(refresh, REFRESH_DELAY_MS);
  });
  return () => {
    stop();
    clearTimeout(timer);
  };
}

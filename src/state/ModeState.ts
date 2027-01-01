// Whether the open project is being edited or only previewed (src/features/project/project-mode.ts),
// as this browser keeps it for the project. Whether it may change is isReadOnly()'s to say.
export type ProjectMode = "edit" | "preview";

export class ModeState {
  static mode: ProjectMode = "edit";
}

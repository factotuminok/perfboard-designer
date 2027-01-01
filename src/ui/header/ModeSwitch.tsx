import {setProjectMode} from "../../features/project/project-mode";
import {isReadOnly} from "../../features/read-only";
import {SegmentedControl} from "../components/SegmentedControl";
import {useEditor} from "../hooks/use-editor";

// Edit, or Preview to look without changing anything by accident: in the header beside the sides,
// and on a phone at the top of the More sheet. I switches too, and the View menu, which is the only
// one of them on a narrow window.

const MODES: {value: "edit" | "preview"; label: string; title: string}[] = [
  {value: "edit", label: "Edit", title: "Change the project (I)"},
  {value: "preview", label: "Preview", title: "Look without changing anything (I)"},
];

export function ModeSwitch({id}: {id: string}) {
  const readOnly = useEditor(isReadOnly);
  return <SegmentedControl id={id} className="mode-switch" label="Edit or preview" options={MODES}
    value={readOnly ? "preview" : "edit"} onChange={setProjectMode}/>;
}

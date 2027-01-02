import {useState} from "react";

// A request a dialog's button or form makes: whether it's on its way, so it isn't made twice, and
// why it was refused.
export function useRequest() {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  // Resolves with whether it worked.
  const run = async (work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setProblem("");
    try {
      await work();
      return true;
    } catch (err) {
      console.error(err);
      setProblem(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return {busy, problem, run};
}

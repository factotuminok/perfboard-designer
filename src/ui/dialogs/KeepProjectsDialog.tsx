import {useEffect, useState} from "react";
import {answeredKeep} from "../../features/server/server-account";
import {projectsToAsk} from "../../features/server/server-ownership";
import {keepProjectsInAccount} from "../../features/server/server-sync";
import {ServerAccountState} from "../../state/ServerAccountState";
import {Modal} from "../components/Modal";
import {useEditor} from "../hooks/use-editor";

// Asked after signing in, where this browser has projects that are nobody's and haven't been asked
// about: which to keep in the account. Choosing none is fine; each project's card offers it later.
export function KeepProjectsDialog({onClose}: {onClose: () => void}) {
  // Who it was opened for, as it names them.
  const [user] = useState(() => ServerAccountState.user);
  const signedIn = useEditor(() => ServerAccountState.user?.id);
  const [projects] = useState(() => user ? projectsToAsk(user.id) : []);
  const [ticked, setTicked] = useState(() => new Set(projects.map(project => project.id)));

  const close = () => {
    answeredKeep(user?.id, projects.map(project => project.id));
    onClose();
  };
  useEffect(() => {
    if (signedIn !== user?.id) onClose();
  }, [signedIn, user, onClose]);

  const toggle = (id: string) => setTicked(now => {
    const next = new Set(now);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <Modal title="Keep these in your account?" className="account-card" onClose={close} onSubmit={() => {
      keepProjectsInAccount([...ticked], user?.id);
      close();
    }}>
      <div className="modal-body">
        <p className="share-note">
          These were made in this browser without an account. The ticked ones are saved to {user?.username}'s account on the server; the rest stay
          in this browser only. You can add them later from Projects.
        </p>
        <ul className="server-keep">
          {projects.map(project => (
            <li key={project.id}>
              <label className="server-check">
                <input type="checkbox" checked={ticked.has(project.id)} onChange={() => toggle(project.id)}/>
                <span>{project.name}</span>
              </label>
            </li>
          ))}
        </ul>
      </div>
      <div className="modal-footer">
        <button type="button" className="btn" onClick={close}>Keep none</button>
        <button type="submit" className="btn-primary" disabled={!ticked.size}>Keep {ticked.size} in account</button>
      </div>
    </Modal>
  );
}

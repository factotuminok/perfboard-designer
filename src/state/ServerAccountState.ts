// Who is signed in to the editor's own server, where it has accounts (src/features/server/
// server-account.ts). Who this browser last was is also kept in its storage (server-session.ts), for
// before the server has answered.

import type {Me, Provider} from "../features/server/server-account-api";

// "unknown": the server hasn't said yet. "off": no server, or one without accounts.
export type ServerAccountStatus = "unknown" | "off" | "signed-out" | "signed-in";

export class ServerAccountState {
  static status: ServerAccountStatus = "unknown";
  // Set while signed in.
  static user?: Me;
  // The other ways to sign in that the server offers.
  static providers: Provider[] = [];
  // The server couldn't be asked the last time.
  static unreachable = false;
  // The token of an invite or reset link the editor was opened with, until its dialog is closed.
  static invite?: string;
  // Just signed in, with projects in this browser that are nobody's: to ask which to keep.
  static askToKeep = false;
}

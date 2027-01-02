/**
 * The way back in without email: `node src/admin-link.ts` prints a link that makes an admin
 * account, `node src/admin-link.ts <username>` one that sets that user's password. It takes the
 * server's own settings, and can run while the server does.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Accounts } from "./auth/accounts.ts";
import { authSettings, inviteUrl, SettingsError } from "./auth/settings.ts";
import { ProjectStore } from "./store.ts";

function adminLink(username: string | undefined): string {
  const settings = authSettings(process.env);
  if (!settings)
    throw new SettingsError(
      "AUTH is not on: run this with the server's own settings"
    );
  const file = join(process.env.DATA_DIR || "./data", "projects.sqlite");
  // Opening would make an empty database, and a link to a server that never heard of it.
  if (!existsSync(file))
    throw new SettingsError(`no database at ${file}: check DATA_DIR`);
  const store = new ProjectStore({ file });
  for (const other of store.unrestricted)
    console.error(`not permitted to make ${other} private`);
  try {
    const accounts = new Accounts(store);
    if (username === undefined)
      return inviteUrl(settings, accounts.createJoinInvite(true, null).token);
    const user = accounts.userByName(username.toLowerCase());
    if (!user) throw new SettingsError(`there is no user "${username}"`);
    return inviteUrl(settings, accounts.createReset(user.id, null).token);
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  // Anything SQLite makes beside the database is for this user alone.
  process.umask(0o077);
  try {
    console.log(adminLink(process.argv[2]));
  } catch (error) {
    console.error(error instanceof SettingsError ? error.message : error);
    process.exit(1);
  }
}

/** The settings of a server with accounts, from its environment. */

const MIB = 1024 * 1024;

export type Provider = "discord" | "github";
export const PROVIDERS: readonly Provider[] = ["discord", "github"];

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

export interface AuthSettings {
  /** The editor's address, without a trailing slash; invites and redirects start with it. */
  publicUrl: string;
  /** Its origin, which every write must come from. */
  origin: string;
  /** The API's path at that origin, for the address a provider sends people back to. */
  apiPath: string;
  /** The MCP server's public address, only to show to people making a key for it. */
  mcpUrl?: string;
  clients: Partial<Record<Provider, OAuthClient>>;
  /** How many proxies are in front, each adding to X-Forwarded-For. */
  trustProxy: number;
  maxUserProjects: number;
  maxUserBytes: number;
}

/** A setting the server won't start with. The message never holds a secret. */
export class SettingsError extends Error {}

type Environment = Record<string, string | undefined>;

function count(env: Environment, name: string, unset: number): number {
  const value = env[name];
  if (value === undefined || value === "") return unset;
  if (!/^[0-9]{1,15}$/.test(value))
    throw new SettingsError(`${name} must be a whole number, 0 or more`);
  return Number(value);
}

/** A setting that holds a public address, refused unless it is safe to send secrets to. */
function address(name: string, value: string): URL {
  const url = URL.parse(value);
  const local =
    url?.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  // The value isn't repeated back: an address can carry a password.
  if (!url || (url.protocol !== "https:" && !local))
    throw new SettingsError(
      `${name} must be an https address (http only for localhost or 127.0.0.1)`
    );
  if (url.username || url.password || url.search || url.hash)
    throw new SettingsError(
      `${name} must be an address only: no user, password, query or fragment`
    );
  return url;
}

/** The accounts settings, or undefined when AUTH is `off` or not set. */
export function authSettings(env: Environment): AuthSettings | undefined {
  const mode = (env.AUTH ?? "").trim().toLowerCase();
  if (mode === "" || mode === "off") return undefined;
  // A typo must stop the server: read as off, it would open everyone's projects to anybody.
  if (mode !== "on")
    throw new SettingsError('AUTH must be "on" or "off" (or not set)');
  if (!env.PUBLIC_URL)
    throw new SettingsError(
      "AUTH=on needs PUBLIC_URL, the editor's address, such as https://boards.example.com"
    );
  const url = address("PUBLIC_URL", env.PUBLIC_URL);
  const mcp = env.MCP_URL ? address("MCP_URL", env.MCP_URL) : undefined;
  const clients: AuthSettings["clients"] = {};
  for (const provider of PROVIDERS) {
    const prefix = provider.toUpperCase();
    const clientId = env[`${prefix}_CLIENT_ID`];
    const clientSecret = env[`${prefix}_CLIENT_SECRET`];
    if (!clientId && !clientSecret) continue;
    if (!clientId || !clientSecret)
      throw new SettingsError(
        `${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET go together: set both or neither`
      );
    clients[provider] = { clientId, clientSecret };
  }
  const apiPath = (env.API_PATH || "/api").replace(/^\/*|\/*$/g, "");
  return {
    publicUrl: url.origin + url.pathname.replace(/\/+$/, ""),
    origin: url.origin,
    apiPath: apiPath && `/${apiPath}`,
    ...(mcp && { mcpUrl: mcp.pathname === "/" ? mcp.origin : mcp.href }),
    clients,
    trustProxy: count(env, "TRUST_PROXY", 0),
    maxUserProjects: count(env, "MAX_USER_PROJECTS", 200),
    maxUserBytes: count(env, "MAX_USER_BYTES", 100 * MIB),
  };
}

/** The link that hands someone an invite or a reset. The token is in the fragment, which no server sees. */
export function inviteUrl(settings: AuthSettings, token: string): string {
  return `${settings.publicUrl}/app/#invite=${token}`;
}

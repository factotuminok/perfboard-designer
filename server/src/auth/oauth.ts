/**
 * Signing in with Discord or GitHub: the authorization code flow with PKCE and a client secret.
 * The access token is used once, to ask who it is, and dropped.
 */
import { createHash } from "node:crypto";
import { isObject } from "../http.ts";
import type { Identity } from "./accounts.ts";
import type { OAuthClient, Provider } from "./settings.ts";

const TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_NAME_LENGTH = 100;

export interface ProviderUrls {
  authorize: string;
  token: string;
  user: string;
}

export const PROVIDER_URLS: Record<Provider, ProviderUrls> = {
  discord: {
    authorize: "https://discord.com/oauth2/authorize",
    token: "https://discord.com/api/oauth2/token",
    user: "https://discord.com/api/users/@me",
  },
  github: {
    authorize: "https://github.com/login/oauth/authorize",
    token: "https://github.com/login/oauth/access_token",
    user: "https://api.github.com/user",
  },
};

/** What went wrong with a provider, in words safe to log. */
export class OAuthError extends Error {}

/** The address to send the browser to. */
export function authorizeUrl(
  provider: Provider,
  urls: ProviderUrls,
  client: OAuthClient,
  flow: { redirectUri: string; state: string; verifier: string }
): string {
  const url = new URL(urls.authorize);
  const params = url.searchParams;
  params.set("client_id", client.clientId);
  params.set("redirect_uri", flow.redirectUri);
  params.set("response_type", "code");
  params.set("state", flow.state);
  params.set(
    "code_challenge",
    createHash("sha256").update(flow.verifier).digest("base64url")
  );
  params.set("code_challenge_method", "S256");
  // Discord: the id and the name only. GitHub: no scope at all, which is the public profile.
  if (provider === "discord") params.set("scope", "identify");
  else params.set("allow_signup", "false");
  return url.href;
}

async function fetchJson(
  what: string,
  url: string,
  init: RequestInit
): Promise<Record<string, unknown>> {
  try {
    const response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new OAuthError(`${what}: status ${response.status}`);
    }
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of response.body ?? []) {
      length += chunk.length;
      if (length > MAX_ANSWER_BYTES)
        throw new OAuthError(`${what}: the answer is too large`);
      chunks.push(chunk);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString());
    if (!isObject(value)) throw new OAuthError(`${what}: not an object`);
    return value;
  } catch (error) {
    if (error instanceof OAuthError) throw error;
    // Only the kind: a message can quote what was sent or answered.
    throw new OAuthError(`${what}: ${(error as Error).name}`);
  }
}

async function accessToken(
  urls: ProviderUrls,
  client: OAuthClient,
  grant: { code: string; verifier: string; redirectUri: string }
): Promise<string> {
  const answer = await fetchJson("token request", urls.token, {
    method: "POST",
    headers: { Accept: "application/json" },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      grant_type: "authorization_code",
      code: grant.code,
      redirect_uri: grant.redirectUri,
      code_verifier: grant.verifier,
    }),
  });
  // GitHub reports a refusal with status 200 and an `error` field.
  const { error, access_token: token } = answer;
  if (error !== undefined) {
    const code = /^[a-z_]{1,60}$/.test(String(error)) ? error : "an error";
    throw new OAuthError(`token request: ${code}`);
  }
  if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token))
    throw new OAuthError("token request: no access token");
  return token;
}

/** Who the code the provider sent back is for. Throws `OAuthError`. */
export async function identify(
  provider: Provider,
  urls: ProviderUrls,
  client: OAuthClient,
  grant: { code: string; verifier: string; redirectUri: string }
): Promise<Identity> {
  const token = await accessToken(urls, client, grant);
  const user = await fetchJson("user request", urls.user, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      // GitHub refuses a request without one.
      "User-Agent": "perfboard-designer-server",
    },
  });
  // The numeric id, never the name, which its owner can change and another then take.
  let subject: string | undefined;
  let name: unknown;
  if (provider === "discord") {
    if (typeof user.id === "string" && /^[0-9]{1,32}$/.test(user.id))
      subject = user.id;
    name = user.global_name || user.username;
  } else {
    if (Number.isSafeInteger(user.id) && (user.id as number) > 0)
      subject = String(user.id);
    name = user.login;
  }
  if (subject === undefined || typeof name !== "string" || name === "")
    throw new OAuthError("user request: no id or name");
  return { provider, subject, name: name.slice(0, MAX_NAME_LENGTH) };
}

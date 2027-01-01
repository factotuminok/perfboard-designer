import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";

export const CLIENTS = {
  discord: {
    clientId: "discord-client",
    clientSecret: "discord-secret-4b1d",
  },
  github: { clientId: "github-client", clientSecret: "github-secret-9f3a" },
};

/**
 * Discord and GitHub as far as the server asks them: a token for a code, and who a token is for.
 * A test plays the person at the provider with `approve()`, which reads the address the server
 * sent them to and gives back the code and state the provider would send them home with.
 */
export async function startFakeProvider() {
  const codes = new Map();
  const tokens = new Map();
  const requests = [];

  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const [, provider, what] = request.url.split("/");
    requests.push({
      provider,
      what,
      headers: request.headers,
      body: new URLSearchParams(body),
    });
    const answer = (status, value) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(typeof value === "string" ? value : JSON.stringify(value));
    };
    if (what === "token") {
      const form = new URLSearchParams(body);
      const grant = codes.get(form.get("code"));
      codes.delete(form.get("code"));
      const challenge = createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url");
      const good =
        grant?.provider === provider &&
        grant.challenge === challenge &&
        grant.redirectUri === form.get("redirect_uri") &&
        form.get("grant_type") === "authorization_code" &&
        form.get("client_id") === CLIENTS[provider].clientId &&
        form.get("client_secret") === CLIENTS[provider].clientSecret;
      // GitHub says no with 200 and an error field.
      if (!good)
        return answer(provider === "github" ? 200 : 400, {
          error: "bad_verification_code",
        });
      const token = `access-${randomUUID()}`;
      tokens.set(token, grant.user);
      return answer(200, { access_token: token, token_type: "bearer" });
    }
    const user = tokens.get(request.headers.authorization?.slice(7));
    if (!user) return answer(401, { message: "no" });
    return answer(200, user);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const urls = (provider) => ({
    authorize: `https://${provider}.example/authorize`,
    token: `${base}/${provider}/token`,
    user: `${base}/${provider}/user`,
  });

  return {
    requests,
    urls: { discord: urls("discord"), github: urls("github") },
    approve(authorizeUrl, user) {
      const url = new URL(authorizeUrl);
      const code = `code-${randomUUID()}`;
      codes.set(code, {
        provider: url.hostname.split(".")[0],
        challenge: url.searchParams.get("code_challenge"),
        redirectUri: url.searchParams.get("redirect_uri"),
        user,
      });
      return { code, state: url.searchParams.get("state") };
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

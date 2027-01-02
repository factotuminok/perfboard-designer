/** The random secrets handed out, of which only the SHA-256 is kept. */
import { createHash, randomBytes } from "node:crypto";

export const newToken = () => randomBytes(32).toString("base64url");

export const tokenHash = (token: string) =>
  createHash("sha256").update(token).digest("hex");

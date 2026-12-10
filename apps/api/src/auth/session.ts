import type { FastifyReply, FastifyRequest } from "fastify";
import type { PoolClient } from "@wl/db";
import { csrfFor, newToken, sha256 } from "../security/tokens.js";
import type { Services } from "../services.js";

/** `__Host-` prefix (Secure, Path=/, no Domain) in production; plain name on http://localhost in development. */
export const cookieName = (s: Services): string => (s.settings.cookieSecure ? "__Host-wl_session" : "wl_session");

export interface NewSession {
  readonly token: string;
  readonly csrf: string;
}

export async function insertSession(client: PoolClient, s: Services, userId: string, req: FastifyRequest): Promise<NewSession> {
  const token = newToken();
  const id = sha256(token);
  const csrf = csrfFor(id);
  await client.query(
    "INSERT INTO sessions (id, user_id, csrf_token_hash, expires_at, ip, user_agent) " +
      "VALUES ($1, $2, $3, now() + ($4::int * interval '1 second'), $5, $6)",
    [id, userId, sha256(csrf), s.settings.sessionTtlSec, req.ip, (req.headers["user-agent"] ?? "").slice(0, 256)],
  );
  return { token, csrf };
}

export function setSessionCookie(reply: FastifyReply, s: Services, token: string): void {
  void reply.setCookie(cookieName(s), token, {
    httpOnly: true,
    secure: s.settings.cookieSecure,
    sameSite: "lax",
    path: "/",
    maxAge: s.settings.sessionTtlSec,
  });
}

export function clearSessionCookie(reply: FastifyReply, s: Services): void {
  void reply.clearCookie(cookieName(s), { path: "/", httpOnly: true, secure: s.settings.cookieSecure, sameSite: "lax" });
}

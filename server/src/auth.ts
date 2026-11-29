import argon2 from "argon2";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Config } from "./config.js";
import { getSetting, type Db } from "./db.js";
import { TokenService, newSessionId } from "./lib/tokens.js";
import { renderLoginPage } from "./routes/loginPage.js";

export const SESSION_COOKIE = "nuvio_session";
const ACCESS_TTL_SECONDS = 60 * 60;
const LOGIN_RATE_LIMIT = { max: 5, timeWindow: "1 minute" };

// Routes that never need a session. Everything else (the app shell, media,
// add-on, proxy, relay, sync) does.
const PUBLIC_PATHS = new Set([
  "/login",
  "/logout",
  "/healthz",
  "/.well-known/nuvio",
  "/auth/v1/token"
]);
// Assets the login page and the PWA install prompt need before a session exists.
const PUBLIC_PREFIXES = ["/icons/", "/manifest.webmanifest", "/favicon"];

declare module "fastify" {
  interface FastifyRequest {
    session: { sessionId: string; via: "cookie" | "bearer" } | null;
  }
  interface FastifyInstance {
    auth: AuthService;
  }
}

export class AuthService {
  readonly tokens: TokenService;
  // Session ids invalidated by a logout. Tokens are stateless JWTs, so without this
  // a cookie copied off a shared device would stay valid until it expired.
  private readonly revoked = new Set<string>();

  constructor(
    private readonly config: Config,
    private readonly db: Db
  ) {
    this.tokens = new TokenService(config.SESSION_SECRET);
    const now = Date.now();
    this.db.prepare("DELETE FROM revoked_sessions WHERE expires_at <= ?").run(now);
    for (const row of this.db.prepare("SELECT sid FROM revoked_sessions").all() as Array<{
      sid: string;
    }>) {
      this.revoked.add(row.sid);
    }
  }

  /** Invalidates one session (cookie and the token pair derived from it). */
  revoke(sessionId: string, expiresAtMs?: number): void {
    if (!sessionId) return;
    const expiresAt =
      expiresAtMs ?? Date.now() + this.config.SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
    this.db
      .prepare("INSERT OR REPLACE INTO revoked_sessions (sid, expires_at) VALUES (?, ?)")
      .run(sessionId, expiresAt);
    this.revoked.add(sessionId);
  }

  isRevoked(sessionId: string): boolean {
    return this.revoked.has(sessionId);
  }

  get generation(): number {
    return Number(getSetting(this.db, "auth_generation") || 1);
  }

  async verifyPassword(password: string): Promise<boolean> {
    if (!password) return false;
    try {
      return await argon2.verify(this.config.NUVIO_PASSWORD_HASH, password);
    } catch (_) {
      return false;
    }
  }

  issueSessionCookie(remember: boolean) {
    const ttl = remember ? this.config.SESSION_TTL_DAYS * 24 * 60 * 60 : 24 * 60 * 60;
    return this.tokens.sign("session", ttl, this.generation, newSessionId()).then((token) => ({
      token,
      maxAge: remember ? ttl : undefined
    }));
  }

  async issueTokenPair(sessionId = newSessionId()) {
    const refreshTtl = this.config.SESSION_TTL_DAYS * 24 * 60 * 60;
    const [access_token, refresh_token] = await Promise.all([
      this.tokens.sign("access", ACCESS_TTL_SECONDS, this.generation, sessionId),
      this.tokens.sign("refresh", refreshTtl, this.generation, sessionId)
    ]);
    return {
      access_token,
      refresh_token,
      token_type: "bearer",
      expires_in: ACCESS_TTL_SECONDS,
      expires_at: Math.floor(Date.now() / 1000) + ACCESS_TTL_SECONDS,
      user: { id: "family", email: "family@nuvio.local", role: "authenticated" }
    };
  }

  async resolveSession(request: FastifyRequest) {
    const authorization = String(request.headers.authorization || "");
    if (authorization.toLowerCase().startsWith("bearer ")) {
      const claims = await this.tokens.verify(
        authorization.slice(7).trim(),
        "access",
        this.generation
      );
      if (claims && !this.isRevoked(claims.sid)) {
        return { sessionId: claims.sid, via: "bearer" as const };
      }
    }
    const cookie = request.cookies?.[SESSION_COOKIE];
    if (cookie) {
      const claims = await this.tokens.verify(cookie, "session", this.generation);
      if (claims && !this.isRevoked(claims.sid)) {
        return { sessionId: claims.sid, via: "cookie" as const };
      }
    }
    return null;
  }
}

function wantsHtml(request: FastifyRequest): boolean {
  return request.method === "GET" && String(request.headers.accept || "").includes("text/html");
}

function safeNextPath(value: unknown): string {
  const text = String(value || "");
  return text.startsWith("/") && !text.startsWith("//") ? text : "/";
}

export async function registerAuth(app: FastifyInstance, config: Config, db: Db) {
  const auth = new AuthService(config, db);
  app.decorate("auth", auth);
  app.decorateRequest("session", null);

  app.addHook("onRequest", async (request, reply) => {
    const pathname = request.url.split("?")[0];
    request.session = await auth.resolveSession(request);
    if (
      request.session ||
      PUBLIC_PATHS.has(pathname) ||
      PUBLIC_PREFIXES.some((prefix) => pathname.startsWith(prefix))
    ) {
      return;
    }
    if (wantsHtml(request)) {
      const next = encodeURIComponent(request.url);
      return reply.redirect(`/login?next=${next}`, 302);
    }
    return reply.code(401).send({ error: "unauthorized" });
  });

  app.get("/healthz", async () => ({ ok: true }));

  app.get("/login", async (request, reply) => {
    const query = request.query as Record<string, string>;
    if (request.session) {
      return reply.redirect(safeNextPath(query.next), 302);
    }
    reply.header("Cache-Control", "no-store");
    return reply
      .type("text/html; charset=utf-8")
      .send(renderLoginPage({ error: query.error === "1", next: safeNextPath(query.next) }));
  });

  app.post("/login", { config: { rateLimit: LOGIN_RATE_LIMIT } }, async (request, reply) => {
    const body = (request.body || {}) as Record<string, unknown>;
    const password = String(body.password || "");
    const remember = body.remember === "on" || body.remember === true || body.remember === "1";
    const next = safeNextPath(body.next);
    const isJson = String(request.headers["content-type"] || "").includes("application/json");
    if (!(await auth.verifyPassword(password))) {
      request.log.warn({ ip: request.ip }, "login failed");
      if (isJson) return reply.code(401).send({ error: "invalid_password" });
      return reply.redirect(`/login?error=1&next=${encodeURIComponent(next)}`, 303);
    }
    const { token, maxAge } = await auth.issueSessionCookie(remember);
    setSessionCookie(reply, config, token, maxAge);
    if (isJson) return reply.send({ ok: true });
    return reply.redirect(next, 303);
  });

  const logout = async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.session) auth.revoke(request.session.sessionId);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return reply.redirect("/login", 303);
  };
  app.post("/logout", logout);
  app.get("/logout", logout);
}

export function setSessionCookie(
  reply: FastifyReply,
  config: Config,
  token: string,
  maxAge?: number
) {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: config.isSecure,
    sameSite: "lax",
    path: "/",
    ...(maxAge ? { maxAge } : {})
  });
}

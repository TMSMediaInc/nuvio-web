// Everyone behind the family password uses one Nuvio account. Nuvio's sign-in rotates its refresh
// token on every use, so devices sharing a copy would sign each other out. The real refresh token
// therefore stays here: whichever device signs in first hands it over, and every device asks this
// server for a current access token.
import type { FastifyInstance } from "fastify";
import { getSetting, setSetting } from "../db.js";
import { safeFetch } from "../lib/egress.js";
import { decodeHeaders, describeUpstream } from "./net.js";

const SETTING = "nuvio_account";
/** What devices hold in place of the real refresh token. */
export const SHARED_TOKEN = "shared-family-session";
const RENEW_BEFORE_SECONDS = 5 * 60;

interface Session {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  [key: string]: unknown;
}

export async function registerNuvioAccount(app: FastifyInstance) {
  const { config, db } = app;
  const backend = (config.appEnv.NUVIO_SUPABASE_URL || "").replace(/\/+$/, "");
  const egress = { allowPrivate: config.ALLOW_PRIVATE_TARGETS, timeoutMs: config.PROXY_TIMEOUT_MS };
  let renewal: Promise<Session | null> | null = null;

  const load = (): Session | null => JSON.parse(getSetting(db, SETTING) || "null");
  const save = (session: Session | null) => setSetting(db, SETTING, session && JSON.stringify(session));

  function capture(body: Record<string, unknown>): Record<string, unknown> {
    if (typeof body.access_token !== "string" || typeof body.refresh_token !== "string") return body;
    const expiresIn = Number(body.expires_in) || 3600;
    const session = { ...body, expires_at: Number(body.expires_at) || Math.floor(Date.now() / 1000) + expiresIn } as Session;
    save(session);
    return publicSession(session);
  }

  function publicSession(session: Session) {
    return {
      ...session,
      refresh_token: SHARED_TOKEN,
      expires_in: Math.max(1, session.expires_at - Math.floor(Date.now() / 1000))
    };
  }

  /** The shared session, renewed when it is about to end; null when nobody is signed in. */
  async function current(force = false): Promise<Session | null> {
    const session = load();
    if (!session) return null;
    if (!force && session.expires_at - Date.now() / 1000 > RENEW_BEFORE_SECONDS) return session;
    renewal ??= renew(session).finally(() => {
      renewal = null;
    });
    return renewal;
  }

  async function renew(session: Session): Promise<Session | null> {
    const response = await safeFetch(
      `${backend}/auth/v1/token?grant_type=refresh_token`,
      {
        method: "POST",
        headers: { "content-type": "application/json", apikey: config.appEnv.NUVIO_SUPABASE_ANON_KEY || "" },
        body: JSON.stringify({ refresh_token: session.refresh_token })
      },
      egress
    );
    if (response.ok) {
      capture((await response.json()) as Record<string, unknown>);
      return load();
    }
    await response.body?.cancel().catch(() => null);
    // Refused for good: the account was signed out elsewhere. Anything else is worth another try.
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      save(null);
      return null;
    }
    throw new Error(`Nuvio answered ${response.status}`);
  }

  app.get("/nuvio/session", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    const session = await current().catch(() => load());
    return reply.send({ session: session ? publicSession(session) : null });
  });

  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    scope.route({
      method: ["GET", "POST", "PUT", "DELETE"],
      url: "/nuvio/backend/*",
      handler: async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        if (request.headers["x-nuvio-net"] !== "1") return reply.code(403).send({ error: "forbidden" });
        if (!backend) return reply.code(503).send({ error: "NUVIO_SUPABASE_URL is not configured" });
        const path = request.url.slice("/nuvio/backend".length);
        if (!/^\/(auth|functions)\/v1\//.test(path)) return reply.code(404).send({ error: "not_found" });
        const body = Buffer.isBuffer(request.body) && request.body.length ? request.body : undefined;

        if (path.startsWith("/auth/v1/token?") && path.includes("grant_type=refresh_token")) {
          const given = body ? (JSON.parse(body.toString("utf8")) as { refresh_token?: string }).refresh_token : "";
          if (given === SHARED_TOKEN) {
            let session: Session | null;
            try {
              session = await current();
            } catch (_) {
              return reply.code(503).send({ error: "temporarily_unavailable" });
            }
            if (session) return reply.send(publicSession(session));
            return reply.code(400).send({ code: 400, error_code: "refresh_token_not_found", msg: "Invalid Refresh Token: Refresh Token Not Found" });
          }
        }

        const upstream = await safeFetch(
          backend + path,
          { method: request.method, headers: decodeHeaders(request.headers["x-nuvio-headers"]), body },
          egress
        );
        if (path.startsWith("/auth/v1/logout") && upstream.ok) save(null);
        describeUpstream(reply, upstream, backend + path);
        const text = await upstream.text();
        if (upstream.ok && text.includes('"refresh_token"')) {
          try {
            return reply.type("application/json").send(JSON.stringify(captureNested(JSON.parse(text), capture)));
          } catch (_) {
            return reply.send(text);
          }
        }
        return reply.send(text);
      }
    });
  });
}

/** The TV-login function wraps the session in another object; password sign-in returns it bare. */
function captureNested(value: unknown, capture: (body: Record<string, unknown>) => Record<string, unknown>): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const body = value as Record<string, unknown>;
  if ("refresh_token" in body && "access_token" in body) return capture(body);
  return Object.fromEntries(Object.entries(body).map(([key, inner]) => [key, captureNested(inner, capture)]));
}

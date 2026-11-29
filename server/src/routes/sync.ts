// Supabase-compatible subset of the Nuvio backend contract, so the upstream
// sync services work unchanged against this server: the web app seeds its
// tokens from /api/session, and a stock Samsung/LG Nuvio app can connect via
// Account → "Connect to custom server" with the family password.
//
// Implemented: discovery, password/refresh token grants, watch progress,
// watched items, device registration, the add-on list (`addons` table) and a
// sync overview. Everything else answers with an empty result the client
// tolerates (it keeps its local data).
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Db } from "../db.js";
import { getSetting, setSetting } from "../db.js";

const DEFAULT_ADDON_URLS = ["https://v3-cinemeta.strem.io", "https://opensubtitles-v3.strem.io"];
const TOKEN_RATE_LIMIT = { max: 10, timeWindow: "1 minute" };

type Json = Record<string, unknown>;

function profileIdOf(body: Json): number {
  const value = Number(body.p_profile_id ?? body.profile_id ?? 1);
  return Number.isInteger(value) && value > 0 ? value : 1;
}

function intOrNull(value: unknown): number | null {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : null;
}

function postgrestError(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ code, message, details: null, hint: null });
}

class SyncStore {
  constructor(private readonly db: Db) {}

  pullProgress(profileId: number) {
    return this.db
      .prepare(
        "SELECT content_id, content_type, video_id, season, episode, position_ms, duration_ms, last_watched, progress_key, updated_at FROM watch_progress WHERE profile_id = ? ORDER BY last_watched DESC LIMIT 5000"
      )
      .all(profileId);
  }

  pushProgress(profileId: number, originClientId: string, entries: Json[]) {
    const upsert = this.db.prepare(
      `INSERT INTO watch_progress (profile_id, progress_key, content_id, content_type, video_id, season, episode, position_ms, duration_ms, last_watched, origin_client_id, updated_at)
       VALUES (@profile_id, @progress_key, @content_id, @content_type, @video_id, @season, @episode, @position_ms, @duration_ms, @last_watched, @origin_client_id, @updated_at)
       ON CONFLICT(profile_id, progress_key) DO UPDATE SET
         content_id = excluded.content_id, content_type = excluded.content_type, video_id = excluded.video_id,
         season = excluded.season, episode = excluded.episode, position_ms = excluded.position_ms, duration_ms = excluded.duration_ms,
         last_watched = excluded.last_watched, origin_client_id = excluded.origin_client_id, updated_at = excluded.updated_at
       WHERE excluded.last_watched >= watch_progress.last_watched`
    );
    const now = Date.now();
    let written = 0;
    this.db.transaction(() => {
      for (const entry of entries) {
        const contentId = String(entry.content_id || "").trim();
        const progressKey = String(entry.progress_key || "").trim();
        if (!contentId || !progressKey) continue;
        upsert.run({
          profile_id: profileId,
          progress_key: progressKey.slice(0, 512),
          content_id: contentId.slice(0, 512),
          content_type: String(entry.content_type || "movie").slice(0, 32),
          video_id: entry.video_id == null ? null : String(entry.video_id).slice(0, 512),
          season: intOrNull(entry.season),
          episode: intOrNull(entry.episode),
          position_ms: Math.max(0, intOrNull(entry.position) ?? intOrNull(entry.position_ms) ?? 0),
          duration_ms: Math.max(0, intOrNull(entry.duration) ?? intOrNull(entry.duration_ms) ?? 0),
          last_watched: intOrNull(entry.last_watched) ?? now,
          origin_client_id: originClientId.slice(0, 128) || null,
          updated_at: now
        });
        written += 1;
      }
    })();
    return written;
  }

  deleteProgress(profileId: number, keys: string[]) {
    const remove = this.db.prepare(
      "DELETE FROM watch_progress WHERE profile_id = ? AND progress_key = ?"
    );
    this.db.transaction(() => keys.forEach((key) => remove.run(profileId, key)))();
  }

  pullWatched(profileId: number, page: number, pageSize: number) {
    const rows = this.db
      .prepare(
        "SELECT payload FROM watched_items WHERE profile_id = ? ORDER BY watched_at DESC LIMIT ? OFFSET ?"
      )
      .all(profileId, pageSize, (page - 1) * pageSize) as Array<{ payload: string }>;
    return rows.map((row) => JSON.parse(row.payload));
  }

  pushWatched(profileId: number, items: Json[]) {
    const upsert = this.db.prepare(
      `INSERT INTO watched_items (profile_id, item_key, payload, watched_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, item_key) DO UPDATE SET payload = excluded.payload, watched_at = excluded.watched_at, updated_at = excluded.updated_at
       WHERE excluded.watched_at >= watched_items.watched_at`
    );
    const now = Date.now();
    this.db.transaction(() => {
      for (const item of items) {
        const contentId = String(item.content_id || "").trim();
        if (!contentId) continue;
        const row = {
          content_id: contentId.slice(0, 512),
          content_type: String(item.content_type || "movie").slice(0, 32),
          title: String(item.title || "").slice(0, 512),
          season: intOrNull(item.season),
          episode: intOrNull(item.episode),
          watched_at: intOrNull(item.watched_at) ?? now
        };
        upsert.run(profileId, watchedKey(row), JSON.stringify(row), row.watched_at, now);
      }
    })();
  }

  deleteWatched(profileId: number, keys: Json[]) {
    const remove = this.db.prepare(
      "DELETE FROM watched_items WHERE profile_id = ? AND item_key = ?"
    );
    this.db.transaction(() =>
      keys.forEach((key) =>
        remove.run(
          profileId,
          watchedKey({
            content_id: String(key.content_id || ""),
            season: intOrNull(key.season),
            episode: intOrNull(key.episode)
          })
        )
      )
    )();
  }

  registerDevice(params: Json) {
    const id = String(params.p_installation_id || "")
      .trim()
      .slice(0, 128);
    if (!id) return;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO devices (installation_id, client_name, client_version, platform, device_name, first_seen, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(installation_id) DO UPDATE SET client_name = excluded.client_name, client_version = excluded.client_version,
           platform = excluded.platform, device_name = excluded.device_name, last_seen = excluded.last_seen`
      )
      .run(
        id,
        String(params.p_client_name || "").slice(0, 64),
        String(params.p_client_version || "").slice(0, 40),
        String(params.p_platform || "").slice(0, 64),
        params.p_device_name == null ? null : String(params.p_device_name).slice(0, 128),
        now,
        now
      );
  }

  overview() {
    const profiles = this.db
      .prepare(
        `SELECT profile_id AS id,
           (SELECT COUNT(*) FROM watch_progress wp WHERE wp.profile_id = p.profile_id) AS watchProgress,
           (SELECT COUNT(*) FROM watched_items wi WHERE wi.profile_id = p.profile_id) AS watchedItems,
           (SELECT COUNT(*) FROM addons a WHERE a.profile_id = p.profile_id) AS addons
         FROM (SELECT profile_id FROM watch_progress UNION SELECT profile_id FROM watched_items UNION SELECT profile_id FROM addons) p
         ORDER BY profile_id`
      )
      .all() as Array<{ id: number; watchProgress: number; watchedItems: number; addons: number }>;
    const total = (key: "watchProgress" | "watchedItems" | "addons") =>
      profiles.reduce((sum, row) => sum + Number(row[key] || 0), 0);
    return {
      totalAddons: total("addons"),
      totalPlugins: 0,
      totalLibrary: 0,
      totalWatchProgress: total("watchProgress"),
      totalWatchedItems: total("watchedItems"),
      perProfile: profiles.map((row) => ({
        profileId: row.id,
        profileName: `Profile ${row.id}`,
        avatarColorHex: "#3b82f6",
        addons: row.addons,
        plugins: 0,
        library: 0,
        watchProgress: row.watchProgress,
        watchedItems: row.watchedItems
      }))
    };
  }

  listAddons(profileId: number, builtInUrl: string) {
    const stored = this.db
      .prepare(
        "SELECT url, sort_order, enabled, name FROM addons WHERE profile_id = ? ORDER BY sort_order ASC"
      )
      .all(profileId) as Array<{
      url: string;
      sort_order: number;
      enabled: number;
      name: string | null;
    }>;
    const rows = stored.length
      ? stored
      : DEFAULT_ADDON_URLS.map((url, index) => ({
          url,
          sort_order: index,
          enabled: 1,
          name: null
        }));
    const withoutBuiltIn = rows.filter((row) => normalizeUrl(row.url) !== normalizeUrl(builtInUrl));
    return [
      {
        user_id: "family",
        profile_id: profileId,
        url: builtInUrl,
        sort_order: -1,
        enabled: true,
        name: "Home Videos"
      },
      ...withoutBuiltIn.map((row, index) => ({
        user_id: "family",
        profile_id: profileId,
        url: row.url,
        sort_order: index,
        enabled: Boolean(row.enabled),
        name: row.name
      }))
    ];
  }

  upsertAddons(rows: Json[]) {
    const upsert = this.db.prepare(
      `INSERT INTO addons (profile_id, url, sort_order, enabled, name, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, url) DO UPDATE SET sort_order = excluded.sort_order, enabled = excluded.enabled, name = excluded.name, updated_at = excluded.updated_at`
    );
    const now = Date.now();
    this.db.transaction(() => {
      for (const row of rows) {
        const url = String(row.url || "").trim();
        if (!url) continue;
        upsert.run(
          profileIdOf(row),
          url.slice(0, 2048),
          intOrNull(row.sort_order) ?? 0,
          row.enabled === false ? 0 : 1,
          row.name == null ? null : String(row.name).slice(0, 256),
          now
        );
      }
    })();
  }

  listPlugins(profileId: number) {
    return (
      this.db
        .prepare(
          "SELECT url, repo_type, enabled, sort_order FROM plugins WHERE profile_id = ? ORDER BY sort_order ASC"
        )
        .all(profileId) as Array<{
        url: string;
        repo_type: string | null;
        enabled: number;
        sort_order: number;
      }>
    ).map((row) => ({
      user_id: "family",
      profile_id: profileId,
      url: row.url,
      repo_type: row.repo_type,
      enabled: Boolean(row.enabled),
      sort_order: row.sort_order
    }));
  }

  replacePlugins(profileId: number, rows: Json[]) {
    const insert = this.db.prepare(
      "INSERT INTO plugins (profile_id, url, repo_type, enabled, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(profile_id, url) DO UPDATE SET repo_type = excluded.repo_type, enabled = excluded.enabled, sort_order = excluded.sort_order, updated_at = excluded.updated_at"
    );
    const now = Date.now();
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM plugins WHERE profile_id = ?").run(profileId);
      rows.forEach((row, index) => {
        const url = String(row.url || row.repo_url || row.repository_url || "").trim();
        if (!url) return;
        insert.run(
          profileId,
          url.slice(0, 2048),
          row.repo_type == null ? null : String(row.repo_type).slice(0, 32),
          row.enabled === false ? 0 : 1,
          intOrNull(row.sort_order) ?? index,
          now
        );
      });
    })();
  }

  deleteAddons(profileId: number | null) {
    if (profileId == null) this.db.prepare("DELETE FROM addons").run();
    else this.db.prepare("DELETE FROM addons WHERE profile_id = ?").run(profileId);
  }
}

function watchedKey(row: { content_id: string; season: number | null; episode: number | null }) {
  return `${row.content_id}:${row.season == null ? "" : row.season}:${row.episode == null ? "" : row.episode}`;
}

function normalizeUrl(value: string) {
  return String(value || "")
    .trim()
    .replace(/\/manifest\.json$/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export async function registerSync(app: FastifyInstance) {
  const { config, db } = app;
  const store = new SyncStore(db);
  const builtInAddonUrl = `${config.PUBLIC_URL}/addon/manifest.json`;

  app.get("/.well-known/nuvio", async (_request, reply) => {
    reply.header("Cache-Control", "public, max-age=300");
    reply.header("Access-Control-Allow-Origin", "*");
    return {
      version: 1,
      service: "nuvio",
      self_hosted: true,
      backend_url: config.PUBLIC_URL,
      publishable_key: config.SYNC_PUBLISHABLE_KEY,
      capabilities: { email_password_auth: true, tv_login: false, watch_party: false }
    };
  });

  // Supabase GoTrue-shaped token grants. The "email" is ignored: there is one
  // family password. TVs sign in with it; the web app gets tokens from
  // /api/session after the cookie login instead.
  app.post(
    "/auth/v1/token",
    { config: { rateLimit: TOKEN_RATE_LIMIT } },
    async (request, reply) => {
      const grant = String((request.query as Json).grant_type || "");
      const body = (request.body || {}) as Json;
      reply.header("Cache-Control", "no-store");
      if (grant === "password") {
        if (!(await app.auth.verifyPassword(String(body.password || "")))) {
          request.log.warn({ ip: request.ip }, "token grant failed");
          return reply
            .code(400)
            .send({ error: "invalid_grant", error_description: "Invalid login credentials" });
        }
        return app.auth.issueTokenPair();
      }
      if (grant === "refresh_token") {
        const claims = await app.auth.tokens.verify(
          String(body.refresh_token || ""),
          "refresh",
          app.auth.generation
        );
        if (!claims) {
          return reply
            .code(400)
            .send({ error: "invalid_grant", error_description: "Invalid Refresh Token" });
        }
        return app.auth.issueTokenPair(claims.sid);
      }
      return reply.code(400).send({ error: "unsupported_grant_type" });
    }
  );

  app.get("/auth/v1/user", async () => ({
    id: "family",
    email: "family@nuvio.local",
    role: "authenticated"
  }));
  app.post("/auth/v1/logout", async (request, reply) => {
    if (request.session) app.auth.revoke(request.session.sessionId);
    return reply.code(204).send();
  });

  // Invalidates every session cookie and token (e.g. after changing the password).
  app.post("/api/logout-all", async (_request, reply) => {
    setSetting(db, "auth_generation", String(Number(getSetting(db, "auth_generation") || 1) + 1));
    reply.clearCookie("nuvio_session", { path: "/" });
    return { ok: true };
  });

  app.post<{ Params: { fn: string } }>("/rest/v1/rpc/:fn", async (request, reply) => {
    const fn = request.params.fn;
    const body = (request.body || {}) as Json;
    const profileId = profileIdOf(body);
    reply.header("Cache-Control", "no-store");
    switch (fn) {
      case "sync_pull_watch_progress":
        return store.pullProgress(profileId);
      case "sync_push_watch_progress":
        return {
          ok: true,
          written: store.pushProgress(
            profileId,
            String(body.p_origin_client_id || ""),
            Array.isArray(body.p_entries) ? (body.p_entries as Json[]) : []
          )
        };
      case "sync_delete_watch_progress":
        store.deleteProgress(
          profileId,
          (Array.isArray(body.p_keys) ? body.p_keys : []).map((key) => String(key))
        );
        return { ok: true };
      case "sync_pull_watched_items":
        return store.pullWatched(
          profileId,
          Math.max(1, Number(body.p_page || 1) || 1),
          Math.min(500, Math.max(1, Number(body.p_page_size || 200) || 200))
        );
      case "sync_push_watched_items":
        store.pushWatched(profileId, Array.isArray(body.p_items) ? (body.p_items as Json[]) : []);
        return { ok: true };
      case "sync_delete_watched_items":
        store.deleteWatched(profileId, Array.isArray(body.p_keys) ? (body.p_keys as Json[]) : []);
        return { ok: true };
      case "register_current_device":
        store.registerDevice(body);
        return { ok: true };
      case "get_sync_overview":
        return store.overview();
      case "sync_pull_addons":
        return store.listAddons(profileId, builtInAddonUrl);
      case "sync_push_plugins":
        store.replacePlugins(
          profileId,
          Array.isArray(body.p_plugins) ? (body.p_plugins as Json[]) : []
        );
        return { ok: true };
      case "get_sync_owner":
        // The owner id the client scopes table queries by (user_id=eq.<id>).
        // PostgREST returns a JSON string (quoted); a bare string would be sent
        // as text/plain and the client's res.json() would throw.
        return reply.type("application/json; charset=utf-8").send(JSON.stringify("family"));
      case "watch_party_enabled":
        return false;
      case "get_my_member_access":
      case "get_my_membership_overview":
        return null;
      default:
        // Pull RPCs the client tolerates as "nothing on the server": arrays
        // for list pulls, null for single-object pulls, {} for pushes.
        if (fn.startsWith("sync_pull_") || fn.startsWith("get_")) {
          return fn === "sync_pull_profile_settings_blob" ? null : [];
        }
        if (fn.startsWith("sync_") || fn.endsWith("_profile_pin")) {
          return {};
        }
        return postgrestError(reply, 404, "PGRST202", `Could not find the function public.${fn}`);
    }
  });

  // PostgREST-style table access for the add-on list. Other tables report as
  // missing so the client falls back to its local data.
  app.get<{ Params: { table: string } }>("/rest/v1/:table", async (request, reply) => {
    const query = request.query as Record<string, string>;
    reply.header("Cache-Control", "no-store");
    const profileMatch = /^eq\.(\d+)$/.exec(String(query.profile_id || ""));
    const profileId = profileMatch ? Number(profileMatch[1]) : 1;
    if (request.params.table === "addons") {
      return store.listAddons(profileId, builtInAddonUrl);
    }
    if (request.params.table === "plugins") {
      return store.listPlugins(profileId);
    }
    return postgrestError(
      reply,
      404,
      "42P01",
      `relation "public.${request.params.table}" does not exist`
    );
  });

  app.post<{ Params: { table: string } }>("/rest/v1/:table", async (request, reply) => {
    if (request.params.table !== "addons") {
      return postgrestError(
        reply,
        404,
        "42P01",
        `relation "public.${request.params.table}" does not exist`
      );
    }
    const rows = Array.isArray(request.body) ? (request.body as Json[]) : [request.body as Json];
    store.upsertAddons(rows.filter((row) => row && typeof row === "object"));
    return reply.code(201).send(rows);
  });

  app.delete<{ Params: { table: string } }>("/rest/v1/:table", async (request, reply) => {
    if (request.params.table !== "addons") {
      return postgrestError(
        reply,
        404,
        "42P01",
        `relation "public.${request.params.table}" does not exist`
      );
    }
    const query = request.query as Record<string, string>;
    const match = /^eq\.(\d+)$/.exec(String(query.profile_id || ""));
    store.deleteAddons(match ? Number(match[1]) : null);
    return reply.code(200).send([]);
  });

  app.all("/storage/v1/*", async (_request, reply) =>
    postgrestError(reply, 404, "storage", "Object not found")
  );
}

export type { SyncStore };

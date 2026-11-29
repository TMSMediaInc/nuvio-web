import { describe, expect, it } from "vitest";
import { buildTestApp } from "./helpers.js";

describe("web runtime config", () => {
  it("cloud mode serves the upstream env and disables the local session exchange", async () => {
    const { app, cookie, close } = await buildTestApp({
      NUVIO_WEB_SYNC: "cloud",
      NUVIO_SUPABASE_URL: "https://api.example.test",
      NUVIO_SUPABASE_ANON_KEY: "anon-key",
      TMDB_API_KEY: ""
    });
    try {
      const env = await app.inject({ method: "GET", url: "/nuvio.env.js", headers: { cookie } });
      expect(env.statusCode).toBe(200);
      expect(env.headers["content-type"]).toContain("javascript");
      expect(env.body).toContain('"NUVIO_SUPABASE_URL": "https://api.example.test"');
      expect(env.body).toContain('"NUVIO_SUPABASE_ANON_KEY": "anon-key"');
      expect(env.body).not.toContain("TMDB_API_KEY");
      const web = await app.inject({ method: "GET", url: "/web.env.js", headers: { cookie } });
      expect(web.body).toContain('"NUVIO_WEB_SYNC_MODE": "cloud"');
      expect(web.body).toContain('"NUVIO_WEB_SESSION_URL": ""');
      expect((await app.inject({ method: "GET", url: "/nuvio.env.js" })).statusCode).toBe(401);
    } finally {
      await close();
    }
  });

  it("local mode keeps the session exchange on", async () => {
    const { app, cookie, close } = await buildTestApp({ NUVIO_WEB_SYNC: "local" });
    try {
      const web = await app.inject({ method: "GET", url: "/web.env.js", headers: { cookie } });
      expect(web.body).toContain('"NUVIO_WEB_SYNC_MODE": "local"');
      expect(web.body).toContain('"NUVIO_WEB_SESSION_URL": "/api/session"');
    } finally {
      await close();
    }
  });
});

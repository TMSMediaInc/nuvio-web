import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import argon2 from "argon2";
import Database from "better-sqlite3";
import { loadConfig } from "../src/config.js";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { buildTestApp } from "./helpers.js";

const PASSWORD = "family-test-password";

describe("rpc results are JSON even when scalar", () => {
  it("returns get_sync_owner as a quoted JSON string", async () => {
    const { app, cookie, close } = await buildTestApp();
    try {
      const res = await app.inject({
        method: "POST",
        url: "/rest/v1/rpc/get_sync_owner",
        headers: { cookie, "content-type": "application/json" },
        payload: "{}"
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("application/json");
      expect(res.json()).toBe("family");
    } finally {
      await close();
    }
  });
});

describe("logout revokes the session server-side", () => {
  it("rejects the cookie and the derived bearer token after POST /logout", async () => {
    const { app, cookie, close } = await buildTestApp();
    try {
      const before = await app.inject({
        method: "GET",
        url: "/api/library/overview",
        headers: { cookie }
      });
      expect(before.statusCode).toBe(200);
      const session = await app.inject({ method: "GET", url: "/api/session", headers: { cookie } });
      const bearer = `Bearer ${session.json().access_token}`;
      expect(
        (
          await app.inject({
            method: "GET",
            url: "/auth/v1/user",
            headers: { authorization: bearer }
          })
        ).statusCode
      ).toBe(200);

      const logout = await app.inject({ method: "POST", url: "/logout", headers: { cookie } });
      expect(logout.statusCode).toBe(303);

      expect(
        (await app.inject({ method: "GET", url: "/api/library/overview", headers: { cookie } }))
          .statusCode
      ).toBe(401);
      expect(
        (
          await app.inject({
            method: "GET",
            url: "/auth/v1/user",
            headers: { authorization: bearer }
          })
        ).statusCode
      ).toBe(401);
      // A fresh login still works.
      const fresh = await app.auth.issueSessionCookie(false);
      expect(
        (
          await app.inject({
            method: "GET",
            url: "/api/library/overview",
            headers: { cookie: `nuvio_session=${fresh.token}` }
          })
        ).statusCode
      ).toBe(200);
    } finally {
      await close();
    }
  });
});

describe("auth gate and sync contract", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let dataPath: string;

  beforeAll(async () => {
    dataPath = fs.mkdtempSync(path.join(os.tmpdir(), "nuvio-web-test-"));
    const config = loadConfig({
      NUVIO_PASSWORD_HASH: await argon2.hash(PASSWORD, { type: argon2.argon2id }),
      SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789",
      DATA_PATH: dataPath,
      PUBLIC_URL: "http://nuvio.test",
      WEB_DIST_PATH: path.join(dataPath, "missing-dist")
    });
    const db = new Database(":memory:");
    migrate(db);
    app = await buildApp(config, { db, logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(dataPath, { recursive: true, force: true });
  });

  it("redirects browsers and rejects API calls without a session", async () => {
    const page = await app.inject({ method: "GET", url: "/", headers: { accept: "text/html" } });
    expect(page.statusCode).toBe(302);
    expect(page.headers.location).toBe("/login?next=%2F");
    for (const url of [
      "/addon/manifest.json",
      "/media/abc/original",
      "/api/session",
      "/rest/v1/rpc/sync_pull_watch_progress"
    ]) {
      const response = await app.inject({ method: url.includes("rpc") ? "POST" : "GET", url });
      expect(response.statusCode, url).toBe(401);
    }
  });

  it("serves discovery without a session", async () => {
    const response = await app.inject({ method: "GET", url: "/.well-known/nuvio" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      service: "nuvio",
      self_hosted: true,
      backend_url: "http://nuvio.test"
    });
  });

  it("logs in with the family password and issues a cookie session", async () => {
    const form = { "content-type": "application/x-www-form-urlencoded" };
    const bad = await app.inject({
      method: "POST",
      url: "/login",
      headers: form,
      payload: "password=nope&next=%2F"
    });
    expect(bad.statusCode).toBe(303);
    expect(bad.headers.location).toContain("error=1");

    const good = await app.inject({
      method: "POST",
      url: "/login",
      headers: form,
      payload: `password=${encodeURIComponent(PASSWORD)}&remember=on&next=%2Fsettings`
    });
    expect(good.statusCode).toBe(303);
    expect(good.headers.location).toBe("/settings");
    const cookie = good.cookies.find((entry) => entry.name === "nuvio_session");
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite?.toLowerCase()).toBe("lax");

    const session = await app.inject({
      method: "GET",
      url: "/api/session",
      cookies: { nuvio_session: cookie!.value }
    });
    expect(session.statusCode).toBe(200);
    const body = session.json();
    expect(body.access_token).toBeTruthy();
    expect(body.backend_url).toBe("http://nuvio.test");

    const manifest = await app.inject({
      method: "GET",
      url: "/addon/manifest.json",
      cookies: { nuvio_session: cookie!.value }
    });
    expect(manifest.statusCode).toBe(200);
    expect(manifest.json().id).toBe("tv.nuvio.homevideos");
  });

  it("grants tokens with the password and syncs watch progress", async () => {
    const grant = await app.inject({
      method: "POST",
      url: "/auth/v1/token?grant_type=password",
      payload: { email: "anything", password: PASSWORD }
    });
    expect(grant.statusCode).toBe(200);
    const { access_token, refresh_token } = grant.json();
    const headers = { authorization: `Bearer ${access_token}` };

    const push = await app.inject({
      method: "POST",
      url: "/rest/v1/rpc/sync_push_watch_progress",
      headers,
      payload: {
        p_profile_id: 2,
        p_origin_client_id: "test-device",
        p_entries: [
          {
            content_id: "hv:clip",
            content_type: "movie",
            position: 4000,
            duration: 20000,
            last_watched: 1700000000000,
            progress_key: "hv:clip"
          }
        ]
      }
    });
    expect(push.statusCode).toBe(200);

    const pull = await app.inject({
      method: "POST",
      url: "/rest/v1/rpc/sync_pull_watch_progress",
      headers,
      payload: { p_profile_id: 2 }
    });
    expect(pull.json()).toHaveLength(1);
    expect(pull.json()[0]).toMatchObject({
      content_id: "hv:clip",
      position_ms: 4000,
      duration_ms: 20000
    });

    const otherProfile = await app.inject({
      method: "POST",
      url: "/rest/v1/rpc/sync_pull_watch_progress",
      headers,
      payload: { p_profile_id: 1 }
    });
    expect(otherProfile.json()).toHaveLength(0);

    const refreshed = await app.inject({
      method: "POST",
      url: "/auth/v1/token?grant_type=refresh_token",
      payload: { refresh_token }
    });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().access_token).toBeTruthy();

    const invalid = await app.inject({
      method: "POST",
      url: "/auth/v1/token?grant_type=refresh_token",
      payload: { refresh_token: "garbage" }
    });
    expect(invalid.statusCode).toBe(400);
  });

  it("pins the Home Videos add-on first in the add-on table", async () => {
    const grant = await app.inject({
      method: "POST",
      url: "/auth/v1/token?grant_type=password",
      payload: { password: PASSWORD }
    });
    const headers = { authorization: `Bearer ${grant.json().access_token}` };
    const rows = await app.inject({
      method: "GET",
      url: "/rest/v1/addons?user_id=eq.family&profile_id=eq.1&select=*",
      headers
    });
    expect(rows.json()[0]).toMatchObject({
      url: "http://nuvio.test/addon/manifest.json",
      name: "Home Videos"
    });
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import argon2 from "argon2";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SHARED_TOKEN } from "../src/routes/nuvioAccount.js";
import { buildTestApp, startLocalServer } from "./helpers.js";

type Server = Awaited<ReturnType<typeof startLocalServer>>;
type TestApp = Awaited<ReturnType<typeof buildTestApp>>;
const net = (cookie: string, headers: Record<string, string> = {}) => ({ cookie, "x-nuvio-net": "1", ...headers });
const encode = (value: unknown) => encodeURIComponent(JSON.stringify(value));

describe("family password", () => {
  let t: TestApp;
  let dist: string;
  beforeAll(async () => {
    dist = fs.mkdtempSync(path.join(os.tmpdir(), "nuvio-dist-"));
    fs.mkdirSync(path.join(dist, "icons"));
    fs.writeFileSync(path.join(dist, "index.html"), "<title>app</title>");
    fs.writeFileSync(path.join(dist, "nuvio.js"), "code");
    fs.writeFileSync(path.join(dist, "icons", "icon-192.png"), "png");
    t = await buildTestApp({
      WEB_DIST_PATH: dist,
      NUVIO_PASSWORD_HASH: await argon2.hash("correct horse", { memoryCost: 8192, timeCost: 2 }),
      TMDB_API_KEY: "</script>key"
    });
  });
  afterAll(async () => {
    await t.close();
    fs.rmSync(dist, { recursive: true, force: true });
  });

  it("protects everything except the login page and its icons", async () => {
    for (const url of ["/", "/index.html", "/nuvio.js", "/config.js", "/nuvio/session", "/nuvio/backend/auth/v1/user", "/net?url=https://example.com", "/relay/probe/x", "/tracks/x", "/icons/../nuvio.js", "/icons/%2e%2e/nuvio.js", "//nuvio.js"]) {
      const response = await t.app.inject({ url, headers: { "x-nuvio-net": "1" } });
      expect([400, 401, 403, 404], url).toContain(response.statusCode);
      expect(response.body, url).not.toContain("code");
    }
    expect((await t.app.inject({ url: "/", headers: { accept: "text/html" } })).headers.location).toBe("/login?next=%2F");
    expect((await t.app.inject({ url: "/icons/icon-192.png" })).statusCode).toBe(200);
  });

  it("opens with the password and closes again on sign-out", async () => {
    const wrong = await t.app.inject({ method: "POST", url: "/login", payload: { password: "nope" } });
    expect(wrong.statusCode).toBe(401);
    const right = await t.app.inject({ method: "POST", url: "/login", payload: { password: "correct horse" } });
    const cookie = String(right.headers["set-cookie"]).split(";")[0];
    expect((await t.app.inject({ url: "/", headers: { cookie } })).body).toContain("app");
    const config = await t.app.inject({ url: "/config.js", headers: { cookie } });
    expect(config.body).toContain("TMDB_API_KEY");
    expect(config.body).not.toContain("</script>");
    await t.app.inject({ method: "POST", url: "/logout", headers: { cookie } });
    expect((await t.app.inject({ url: "/", headers: { cookie } })).statusCode).toBe(401);
  });

  it("limits guesses per visitor, whatever addresses the visitor claims", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      const response = await t.app.inject({
        method: "POST", url: "/login", payload: { password: "x" },
        headers: { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": `10.0.0.${i}` }
      });
      codes.push(response.statusCode);
    }
    expect(codes.at(-1)).toBe(429);
  });
});

describe("/net", () => {
  let site: Server;
  let other: Server;
  let t: TestApp;
  const seen: Array<Record<string, unknown>> = [];
  beforeAll(async () => {
    other = await startLocalServer((request, response) => {
      seen.push({ where: "other", authorization: request.headers.authorization, cookie: request.headers.cookie });
      response.end("other");
    });
    site = await startLocalServer((request, response, body) => {
      seen.push({ where: "site", method: request.method, headers: request.headers, body: body.toString() });
      if (request.url === "/redirect") response.writeHead(302, { location: "/final" }).end();
      else if (request.url === "/away") response.writeHead(302, { location: other.url }).end();
      else if (request.url === "/big") response.end(Buffer.alloc(4096));
      else response.writeHead(201, { "x-site": "yes", "set-cookie": ["a=1", "b=2"], "content-type": "text/html" }).end("hello");
    });
    t = await buildTestApp({ ALLOW_PRIVATE_TARGETS: "true", PROXY_MAX_BYTES: "1000" });
  });
  afterAll(async () => {
    await t.close();
    await site.close();
    await other.close();
  });
  const get = (target: string, headers = {}) => t.app.inject({ url: `/net?url=${encodeURIComponent(target)}`, headers: net(t.cookie, headers) });

  it("sends the app's headers and body, never this site's cookie, and returns the site's headers", async () => {
    const response = await t.app.inject({
      method: "POST", url: `/net?url=${encodeURIComponent(site.url + "/x")}`, payload: "payload",
      headers: net(t.cookie, { "content-type": "application/octet-stream", "x-nuvio-headers": encode({ "User-Agent": "UA", Referer: "https://r/", Host: "evil" }) })
    });
    expect(response.statusCode).toBe(201);
    expect(response.body).toBe("hello");
    const upstream = seen.at(-1) as { headers: Record<string, string>; body: string };
    expect(upstream.body).toBe("payload");
    expect(upstream.headers["user-agent"]).toBe("UA");
    expect(upstream.headers.referer).toBe("https://r/");
    expect(upstream.headers.cookie).toBeUndefined();
    expect(upstream.headers.host).not.toBe("evil");
    const headers = JSON.parse(decodeURIComponent(String(response.headers["x-nuvio-response-headers"])));
    expect(headers["x-site"]).toBe("yes");
    expect(headers["set-cookie"]).toBe("a=1, b=2");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.headers["content-security-policy"]).toContain("sandbox");
  });

  it("follows redirects unless told not to, and drops credentials on another site", async () => {
    const followed = await get(`${site.url}/redirect`);
    expect(followed.headers["x-nuvio-final-url"]).toBe(`${site.url}/final`);
    expect((await get(`${site.url}/redirect`, { "x-nuvio-no-redirect": "1" })).statusCode).toBe(302);
    await get(`${site.url}/away`, { "x-nuvio-headers": encode({ Authorization: "secret", Cookie: "c=1" }) });
    expect(seen.at(-1)).toEqual({ where: "other", authorization: undefined, cookie: undefined });
  });

  it("refuses calls without the app's header, and private addresses in production", async () => {
    const plain = await t.app.inject({ url: `/net?url=${encodeURIComponent(site.url)}`, headers: { cookie: t.cookie } });
    expect(plain.statusCode).toBe(403);
    const strict = await buildTestApp();
    for (const target of [site.url, "http://192.168.1.1/", "http://169.254.169.254/", "file:///etc/passwd"]) {
      const response = await strict.app.inject({ url: `/net?url=${encodeURIComponent(target)}`, headers: net(strict.cookie) });
      expect([400, 403], target).toContain(response.statusCode);
      expect(response.headers["x-nuvio-net-error"]).toBe("1");
    }
    await strict.close();
  });
});

describe("shared Nuvio session", () => {
  let backend: Server;
  let t: TestApp;
  let refreshes: string[] = [];
  let refuse = false;
  const session = (n: number, expiresIn: number) => ({ access_token: `access-${n}`, refresh_token: `real-refresh-${n}`, token_type: "bearer", expires_in: expiresIn, user: { id: "u1" } });
  beforeAll(async () => {
    backend = await startLocalServer(async (request, response, body) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.includes("grant_type=password")) return void response.end(JSON.stringify(session(1, 60)));
      if (request.url?.startsWith("/functions/v1/tv-logins-exchange")) return void response.end(JSON.stringify({ data: session(5, 3600) }));
      if (request.url?.includes("grant_type=refresh_token")) {
        refreshes.push(JSON.parse(body.toString()).refresh_token);
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (refuse) return void response.writeHead(400).end("{}");
        return void response.end(JSON.stringify(session(refreshes.length + 1, 3600)));
      }
      response.end("{}");
    });
    t = await buildTestApp({ ALLOW_PRIVATE_TARGETS: "true", NUVIO_SUPABASE_URL: backend.url, NUVIO_SUPABASE_ANON_KEY: "anon" });
  });
  afterAll(async () => {
    await t.close();
    await backend.close();
  });
  const post = (path: string, payload: unknown) =>
    t.app.inject({ method: "POST", url: `/nuvio/backend${path}`, payload: JSON.stringify(payload), headers: net(t.cookie, { "content-type": "application/octet-stream" }) });
  const shared = async () => (await t.app.inject({ url: "/nuvio/session", headers: { cookie: t.cookie } })).json().session;

  it("keeps the real refresh token on the server and lets other devices join", async () => {
    expect(await shared()).toBeNull();
    const signedIn = await post("/auth/v1/token?grant_type=password", { email: "a", password: "b" });
    expect(signedIn.json().refresh_token).toBe(SHARED_TOKEN);
    expect(signedIn.body).not.toContain("real-refresh");
  });

  it("renews once when several devices ask together", async () => {
    refreshes = [];
    const answers = await Promise.all([1, 2, 3, 4].map(() => post("/auth/v1/token?grant_type=refresh_token", { refresh_token: SHARED_TOKEN })));
    expect(refreshes).toEqual(["real-refresh-1"]);
    for (const answer of answers) {
      expect(answer.json().access_token).toBe("access-2");
      expect(answer.body).not.toContain("real-refresh");
    }
    expect((await shared()).access_token).toBe("access-2");
    expect(refreshes).toHaveLength(1);
  });

  it("captures a session from the link-a-device sign-in too", async () => {
    const response = await post("/functions/v1/tv-logins-exchange", {});
    expect(response.json().data.refresh_token).toBe(SHARED_TOKEN);
    expect((await shared()).access_token).toBe("access-5");
  });

  it("forgets the session when Nuvio refuses it or someone signs out", async () => {
    await post("/auth/v1/token?grant_type=password", {});
    refuse = true;
    const refused = await post("/auth/v1/token?grant_type=refresh_token", { refresh_token: SHARED_TOKEN });
    expect(refused.statusCode).toBe(400);
    expect(await shared()).toBeNull();
    await post("/functions/v1/tv-logins-exchange", {});
    await post("/auth/v1/logout?scope=global", {});
    expect(await shared()).toBeNull();
  });
});

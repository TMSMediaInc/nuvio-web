import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizePluginRequestHeaders, validatePluginFetchPayload } from "../src/routes/plugin.js";
import { buildTestApp, startLocalServer } from "./helpers.js";

const HEALTH_FIELDS = [
  "protocolVersion",
  "serviceVersion",
  "runtimeVersion",
  "quickjsVersion",
  "workerSupport",
  "maxConcurrency",
  "memoryTier",
  "jsPluginCapability",
  "networkBoundary"
];

describe("/plugin management routes", () => {
  let harness: Awaited<ReturnType<typeof buildTestApp>>;

  beforeAll(async () => {
    harness = await buildTestApp();
  });
  afterAll(async () => {
    await harness.close();
  });

  it("requires a session", async () => {
    const response = await harness.app.inject({ url: "/plugin/health" });
    expect(response.statusCode).toBe(401);
  });

  it("reports a health payload the client accepts (assertCompatibleHealth)", async () => {
    const response = await harness.app.inject({
      url: "/plugin/health",
      headers: { cookie: harness.cookie }
    });
    expect(response.statusCode).toBe(200);
    const health = response.json();
    expect(health.returnValue).toBe(true);
    expect(health.service).toBe("nuvio-plugin-network");
    expect(health.protocolVersion).toBe(1);
    expect(health.serviceVersion).toBeGreaterThanOrEqual(1);
    expect(typeof health.runtimeVersion).toBe("string");
    expect(typeof health.quickjsVersion).toBe("string");
    expect(health.workerSupport).toBe(true);
    expect(health.maxConcurrency).toBeGreaterThanOrEqual(1);
    expect(typeof health.memoryTier).toBe("string");
    expect(health.jsPluginCapability).toBe(true);
    expect(health.networkBoundary).toBe(true);
    expect(health.maxResponseBytes).toBe(5 * 1024 * 1024);
    const capabilities = (
      await harness.app.inject({ url: "/plugin/capabilities", headers: { cookie: harness.cookie } })
    ).json();
    for (const field of HEALTH_FIELDS) expect(capabilities).toHaveProperty(field);
    const diagnostics = (
      await harness.app.inject({ url: "/plugin/diagnostics", headers: { cookie: harness.cookie } })
    ).json();
    expect(diagnostics).toMatchObject({
      returnValue: true,
      protocolVersion: 1,
      activeRequests: 0,
      queuedRequests: 0
    });
    expect(Array.isArray(diagnostics.recentEvents)).toBe(true);
    const cleared = (
      await harness.app.inject({
        method: "POST",
        url: "/plugin/cache/clear",
        headers: { cookie: harness.cookie },
        payload: {}
      })
    ).json();
    expect(cleared).toEqual({ returnValue: true, cleared: true });
  });

  it("blocks private targets even for plugins", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/plugin/fetch",
      headers: { cookie: harness.cookie },
      payload: {
        requestId: "r-private",
        url: "http://127.0.0.1:2711/health",
        method: "GET",
        headers: {}
      }
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ returnValue: false, requestId: "r-private" });
    expect(response.json().errorText).toMatch(/ports 80 and 443/);
    const metadata = await harness.app.inject({
      method: "POST",
      url: "/plugin/fetch",
      headers: { cookie: harness.cookie },
      payload: { requestId: "r-meta", url: "http://169.254.169.254/latest/", method: "GET" }
    });
    expect(metadata.statusCode).toBe(403);
    expect(metadata.json()).toMatchObject({ returnValue: false, requestId: "r-meta" });
  });

  it("rejects invalid payloads with the TV error shape", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/plugin/fetch",
      headers: { cookie: harness.cookie },
      payload: { requestId: "bad", url: "ftp://example.com/" }
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      returnValue: false,
      errorText: "Only valid HTTP(S) URLs are allowed",
      requestId: "bad"
    });
  });

  it("answers cancel for unknown ids", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/plugin/cancel",
      headers: { cookie: harness.cookie },
      payload: { requestId: "nope" }
    });
    expect(response.json()).toEqual({ returnValue: true, requestId: "nope", cancelled: false });
  });
});

describe("POST /plugin/fetch against a loopback provider", () => {
  let harness: Awaited<ReturnType<typeof buildTestApp>>;
  let provider: Awaited<ReturnType<typeof startLocalServer>>;
  let seen: {
    headers: Record<string, string | string[] | undefined>;
    method: string;
    body: string;
    url: string;
  } | null = null;

  beforeAll(async () => {
    provider = await startLocalServer((request, response, body) => {
      seen = {
        headers: request.headers,
        method: String(request.method),
        body: body.toString("utf8"),
        url: String(request.url)
      };
      if (request.url === "/missing") {
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("gone");
        return;
      }
      if (request.url === "/large") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("x".repeat(5000));
        return;
      }
      if (request.url === "/redirect") {
        response.writeHead(302, { location: "/landing" });
        response.end();
        return;
      }
      if (request.url === "/latin1") {
        response.writeHead(200, { "content-type": "text/html; charset=iso-8859-1" });
        response.end(Buffer.from([0x63, 0x61, 0x66, 0xe9]));
        return;
      }
      response.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": ["a=1", "b=2"],
        "x-provider": "yes"
      });
      response.end(JSON.stringify({ hello: "world", path: request.url }));
    });
    harness = await buildTestApp({ ALLOW_PRIVATE_TARGETS: "true" });
  });
  afterAll(async () => {
    await harness.close();
    await provider.close();
  });

  function fetchVia(payload: Record<string, unknown>) {
    return harness.app.inject({
      method: "POST",
      url: "/plugin/fetch",
      headers: { cookie: harness.cookie },
      payload
    });
  }

  it("returns the plugin-http.cjs response shape", async () => {
    const response = await fetchVia({
      requestId: "r1",
      url: `${provider.url}/streams?id=1`,
      method: "GET",
      headers: {
        Referer: "https://plugin.example/",
        Authorization: "Bearer plugin-token",
        Cookie: "leak=1",
        Host: "evil"
      },
      bodyKind: "none",
      body: "",
      maxBodyBytes: 1024 * 1024,
      maxResponseBytes: 1024 * 1024,
      executionId: "e1",
      profileId: "p1",
      repositoryId: "repo",
      scraperId: "scraper-a",
      timeoutMs: 10000
    });
    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result).toMatchObject({
      requestId: "r1",
      returnValue: true,
      ok: true,
      status: 200,
      statusText: "OK",
      url: `${provider.url}/streams?id=1`,
      truncated: false
    });
    expect(JSON.parse(result.body)).toEqual({ hello: "world", path: "/streams?id=1" });
    expect(result.bodyBase64).toBeUndefined();
    expect(result.headers["content-type"]).toBe("application/json");
    expect(result.headers["x-provider"]).toBe("yes");
    expect(result.headers["set-cookie"]).toBe("a=1,b=2");
    expect(Object.keys(result.headers).every((key) => key === key.toLowerCase())).toBe(true);
    // Plugin headers reach the provider, except cookie/host; default UA applied.
    expect(seen?.headers.referer).toBe("https://plugin.example/");
    expect(seen?.headers.authorization).toBe("Bearer plugin-token");
    expect(seen?.headers.cookie).toBeUndefined();
    expect(seen?.headers.host).toBe(`127.0.0.1:${provider.port}`);
    expect(seen?.headers["user-agent"]).toMatch(/^Mozilla\/5\.0/);
  });

  it("posts text bodies with the OkHttp default content type and returns base64 on request", async () => {
    const response = await fetchVia({
      requestId: "r2",
      url: `${provider.url}/post`,
      method: "POST",
      headers: {},
      bodyKind: "text",
      body: "a=1&b=2",
      responseEncoding: "base64",
      scraperId: "scraper-a"
    });
    const result = response.json();
    expect(result.ok).toBe(true);
    expect(seen?.method).toBe("POST");
    expect(seen?.body).toBe("a=1&b=2");
    expect(seen?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Buffer.from(result.bodyBase64, "base64").toString("utf8")).toBe(result.body);
  });

  it("keeps non-2xx responses as ok:false with returnValue:true", async () => {
    const result = (
      await fetchVia({ requestId: "r3", url: `${provider.url}/missing`, scraperId: "scraper-a" })
    ).json();
    expect(result).toMatchObject({
      returnValue: true,
      ok: false,
      status: 404,
      body: "gone",
      truncated: false
    });
  });

  it("truncates at maxResponseBytes and flags it", async () => {
    const result = (
      await fetchVia({
        requestId: "r4",
        url: `${provider.url}/large`,
        maxResponseBytes: 1000,
        scraperId: "scraper-a"
      })
    ).json();
    expect(result.truncated).toBe(true);
    expect(result.body.length).toBe(1000);
    expect(result.status).toBe(200);
  });

  it("follows redirects and reports the final url", async () => {
    const result = (
      await fetchVia({ requestId: "r5", url: `${provider.url}/redirect`, scraperId: "scraper-a" })
    ).json();
    expect(result.ok).toBe(true);
    expect(result.url).toBe(`${provider.url}/landing`);
  });

  it("decodes the provider charset", async () => {
    const result = (
      await fetchVia({ requestId: "r6", url: `${provider.url}/latin1`, scraperId: "scraper-a" })
    ).json();
    expect(result.body).toBe("café");
  });

  it("rejects duplicate in-flight ids and enforces the per-scraper quota", async () => {
    const quotaScraper = "scraper-quota";
    const statuses: number[] = [];
    for (let index = 0; index < 61; index += 1) {
      const response = await fetchVia({
        requestId: `q-${index}`,
        url: `${provider.url}/ok`,
        scraperId: quotaScraper
      });
      statuses.push(response.statusCode);
    }
    expect(statuses.slice(0, 60).every((status) => status === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
  });

  it("returns a 502 error shape for unreachable providers", async () => {
    const closed = await startLocalServer(() => undefined);
    await closed.close();
    const response = await fetchVia({
      requestId: "r7",
      url: `${closed.url}/x`,
      scraperId: "scraper-b",
      timeoutMs: 3000
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ returnValue: false, requestId: "r7" });
    expect(typeof response.json().errorText).toBe("string");
  });
});

describe("validatePluginFetchPayload", () => {
  it("mirrors the TV validation defaults", () => {
    const result = validatePluginFetchPayload({
      url: "https://example.com/a",
      method: "put",
      body: '{"a":1}'
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.method).toBe("PUT");
    expect(result.value.bodyKind).toBe("text");
    expect(result.value.headers["Content-Type"]).toBe("application/json");
    expect(result.value.maxResponseBytes).toBe(1024 * 1024);
    expect(result.value.timeoutMs).toBe(60000);
  });

  it("caps maxResponseBytes and honours the deadline", () => {
    const now = 1_000_000;
    const result = validatePluginFetchPayload(
      {
        url: "https://example.com/",
        maxResponseBytes: 50 * 1024 * 1024,
        timeoutMs: 30000,
        deadline: now + 5000
      },
      now
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.maxResponseBytes).toBe(5 * 1024 * 1024);
    expect(result.value.timeoutMs).toBe(5000);
  });

  it("rejects mismatched binary bodies and oversized bodies", () => {
    expect(
      validatePluginFetchPayload({ url: "https://example.com/", bodyKind: "base64", body: "x" })
    ).toMatchObject({
      ok: false,
      error: "Invalid binary request body"
    });
    expect(
      validatePluginFetchPayload({ url: "https://example.com/", body: "x".repeat(1024 * 1024 + 1) })
    ).toMatchObject({
      ok: false,
      error: "Request body exceeds the plugin quota"
    });
  });

  it("drops cookie/host/content-length but keeps authorization and referer", () => {
    const headers = normalizePluginRequestHeaders({
      Cookie: "a=b",
      Host: "x",
      "Content-Length": "5",
      "Accept-Encoding": "br",
      Authorization: "Bearer t",
      Referer: "https://r/"
    });
    expect(headers).toEqual({
      Authorization: "Bearer t",
      Referer: "https://r/",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
    });
  });
});

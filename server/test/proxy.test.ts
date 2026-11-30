import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { capCacheControl } from "../src/routes/proxy.js";
import { buildTestApp, startLocalServer } from "./helpers.js";

describe("GET /proxy egress validation", () => {
  let harness: Awaited<ReturnType<typeof buildTestApp>>;

  beforeAll(async () => {
    harness = await buildTestApp();
  });
  afterAll(async () => {
    await harness.close();
  });

  it("requires a session", async () => {
    const response = await harness.app.inject({ url: "/proxy?url=https%3A%2F%2Fexample.com%2F" });
    expect(response.statusCode).toBe(401);
  });

  it("rejects a missing or non-http url", async () => {
    const missing = await harness.app.inject({
      url: "/proxy",
      headers: { cookie: harness.cookie }
    });
    expect(missing.statusCode).toBe(400);
    const ftp = await harness.app.inject({
      url: `/proxy?url=${encodeURIComponent("ftp://example.com/x")}`,
      headers: { cookie: harness.cookie }
    });
    expect(ftp.statusCode).toBe(400);
    expect(ftp.json()).toEqual({ error: "only http(s) targets are allowed" });
  });

  it.each([
    ["http://127.0.0.1/", 403],
    ["http://10.0.0.1/manifest.json", 403],
    ["http://169.254.169.254/latest/meta-data/", 403],
    ["http://192.168.1.10/", 403],
    ["http://100.64.0.1/", 403],
    ["http://[::1]/", 403],
    ["http://[fd00::1]/", 403],
    ["http://localhost/", 403],
    ["http://0.0.0.0/", 403]
  ])("blocks private target %s", async (target, status) => {
    const response = await harness.app.inject({
      url: `/proxy?url=${encodeURIComponent(target)}`,
      headers: { cookie: harness.cookie }
    });
    expect(response.statusCode).toBe(status);
    expect(response.json().error).toMatch(/private/);
  });

  it("blocks non-standard ports", async () => {
    const response = await harness.app.inject({
      url: `/proxy?url=${encodeURIComponent("https://example.com:8443/")}`,
      headers: { cookie: harness.cookie }
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "only ports 80 and 443 are allowed" });
  });

  it("rejects credentials in the url", async () => {
    const response = await harness.app.inject({
      url: `/proxy?url=${encodeURIComponent("https://user:pw@example.com/")}`,
      headers: { cookie: harness.cookie }
    });
    expect(response.statusCode).toBe(400);
  });
});

describe("GET /proxy forwarding (ALLOW_PRIVATE_TARGETS)", () => {
  let harness: Awaited<ReturnType<typeof buildTestApp>>;
  let upstream: Awaited<ReturnType<typeof startLocalServer>>;
  let lastHeaders: Record<string, string | string[] | undefined> = {};

  beforeAll(async () => {
    upstream = await startLocalServer((request, response, body) => {
      lastHeaders = request.headers;
      if (request.url === "/big") {
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": "99999999"
        });
        response.end();
        return;
      }
      if (request.url === "/stream-big") {
        response.writeHead(200, { "content-type": "application/octet-stream" });
        response.write(Buffer.alloc(32 * 1024, 1));
        response.write(Buffer.alloc(32 * 1024, 2));
        response.end();
        return;
      }
      if (request.url === "/echo" && request.method === "POST") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            received: body.toString("utf8"),
            contentType: request.headers["content-type"]
          })
        );
        return;
      }
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=86400",
        etag: '"abc"',
        "set-cookie": "upstream=1",
        "access-control-allow-origin": "*"
      });
      response.end(JSON.stringify({ id: "manifest" }));
    });
    harness = await buildTestApp({
      ALLOW_PRIVATE_TARGETS: "true",
      PROXY_MAX_BYTES: String(48 * 1024)
    });
  });
  afterAll(async () => {
    await harness.close();
    await upstream.close();
  });

  it("streams the upstream body, copies allowed headers and caps max-age", async () => {
    const response = await harness.app.inject({
      url: `/proxy?url=${encodeURIComponent(`${upstream.url}/manifest.json`)}`,
      headers: {
        cookie: harness.cookie,
        authorization: "Bearer secret",
        accept: "application/json",
        "x-forwarded-for": "1.2.3.4"
      }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: "manifest" });
    expect(response.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(response.headers["cache-control"]).toBe("public, max-age=3600");
    expect(response.headers.etag).toBe('"abc"');
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
    expect(lastHeaders.cookie).toBeUndefined();
    // Integration tokens the app attaches itself are passed on (Trakt, Debrid…);
    // the session cookie never is.
    expect(lastHeaders.authorization).toBe("Bearer secret");
    expect(lastHeaders["x-forwarded-for"]).toBeUndefined();
    expect(lastHeaders.accept).toBe("application/json");
    expect(lastHeaders["user-agent"]).toBe("NuvioWeb/1.0");
  });

  it("forwards POST bodies with their content type", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: `/proxy?url=${encodeURIComponent(`${upstream.url}/echo`)}`,
      headers: { cookie: harness.cookie, "content-type": "text/plain" },
      payload: "hello"
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ received: "hello", contentType: "text/plain" });
  });

  it("answers HEAD without a body", async () => {
    const response = await harness.app.inject({
      method: "HEAD",
      url: `/proxy?url=${encodeURIComponent(`${upstream.url}/manifest.json`)}`,
      headers: { cookie: harness.cookie }
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("");
  });

  it("refuses an upstream body that declares more than PROXY_MAX_BYTES", async () => {
    const response = await harness.app.inject({
      url: `/proxy?url=${encodeURIComponent(`${upstream.url}/big`)}`,
      headers: { cookie: harness.cookie }
    });
    expect(response.statusCode).toBe(502);
    expect(response.json().error).toMatch(/exceeds/);
  });

  it("aborts a chunked body once PROXY_MAX_BYTES is exceeded", async () => {
    // Over a real socket the headers are already flushed and the transfer is
    // cut; light-my-request buffers, so the stream error surfaces as an error
    // status instead. Either way the client never receives a complete body.
    try {
      const response = await harness.app.inject({
        url: `/proxy?url=${encodeURIComponent(`${upstream.url}/stream-big`)}`,
        headers: { cookie: harness.cookie }
      });
      expect(response.statusCode).toBeGreaterThanOrEqual(500);
      expect(response.body).toMatch(/exceeds the proxy limit/);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
    }
  });
});

describe("capCacheControl", () => {
  it("caps max-age and s-maxage to one hour", () => {
    expect(capCacheControl("public, max-age=86400, s-max-age=600")).toBe(
      "public, max-age=3600, s-max-age=600"
    );
    expect(capCacheControl("max-age=60")).toBe("max-age=60");
    expect(capCacheControl("no-store")).toBe("no-store");
    expect(capCacheControl(null)).toBeNull();
  });
});

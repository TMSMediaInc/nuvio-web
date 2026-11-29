import fs from "node:fs";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";
import type { Config } from "../config.js";

// Serves the built web app (dist-web) behind the session gate, and generates
// web.env.js with the live server endpoints so the client turns its proxy,
// relay, plugin egress, session seeding and built-in add-on on.
export async function registerStaticApp(app: FastifyInstance, config: Config) {
  const webEnv = {
    NUVIO_WEB_PROXY_URL: "/proxy?url=",
    NUVIO_WEB_RELAY_URL: "/relay",
    NUVIO_WEB_PLUGIN_FETCH_URL: "/plugin",
    NUVIO_WEB_SESSION_URL: "/api/session",
    NUVIO_WEB_LOGOUT_URL: "/logout",
    NUVIO_WEB_BUILTIN_ADDON_URLS: `${config.PUBLIC_URL}/addon/manifest.json`,
    NUVIO_WEB_UPDATE_CHECK: "false"
  };
  const webEnvScript = `(function defineNuvioWebEnv() {\n  var root = typeof globalThis !== "undefined" ? globalThis : window;\n  root.__NUVIO_WEB__ = ${JSON.stringify(webEnv, null, 2)};\n})();\n`;

  app.get("/web.env.js", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return reply.type("application/javascript; charset=utf-8").send(webEnvScript);
  });

  if (!fs.existsSync(path.join(config.webDistPath, "index.html"))) {
    app.log.warn(
      { webDistPath: config.webDistPath },
      "dist-web not found: run `npm run build:web` in the repo root"
    );
    return;
  }

  await app.register(fastifyStatic, {
    root: config.webDistPath,
    index: ["index.html"],
    wildcard: true,
    cacheControl: false,
    setHeaders(res, filePath) {
      const name = path.basename(filePath);
      if (
        name === "index.html" ||
        name === "sw.js" ||
        name === "nuvio.env.js" ||
        name === "web-build.json"
      ) {
        res.setHeader("Cache-Control", "no-store");
      } else {
        res.setHeader("Cache-Control", "public, max-age=3600");
      }
      if (name === "sw.js") {
        res.setHeader("Service-Worker-Allowed", "/");
      }
    }
  });
}

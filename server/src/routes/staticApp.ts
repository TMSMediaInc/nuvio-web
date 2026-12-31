import fs from "node:fs";
import path from "node:path";
import fastifyCompress from "@fastify/compress";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";
import type { Config } from "../config.js";

/** The built app, plus config.js, which carries the settings that must not be in the repository. */
export async function registerStaticApp(app: FastifyInstance, config: Config) {
  const script = `globalThis.__NUVIO_CONFIG = ${JSON.stringify(config.appEnv).replace(/</g, "\\u003c")};\n`;
  app.get("/config.js", async (_request, reply) =>
    reply.header("Cache-Control", "no-store").type("application/javascript; charset=utf-8").send(script)
  );

  if (!fs.existsSync(path.join(config.webDistPath, "index.html"))) {
    app.log.warn({ webDistPath: config.webDistPath }, "the web app has not been built");
    return;
  }
  await app.register(async (scope) => {
    await scope.register(fastifyCompress, { global: true, threshold: 1024, customTypes: /wasm|javascript|json|text|svg|octet-stream/ });
    await scope.register(fastifyStatic, {
      root: config.webDistPath,
      index: ["index.html"],
      cacheControl: false,
      preCompressed: true,
      setHeaders(response, file) {
        // Kotlin names its .wasm files by content; everything else is revalidated by ETag.
        const immutable = /[0-9a-f]{20}\.wasm(\.(br|gz))?$/.test(path.basename(file));
        response.setHeader("Cache-Control", immutable ? "private, max-age=31536000, immutable" : "no-cache");
      }
    });
  });
}

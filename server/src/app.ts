import Fastify, { type FastifyInstance } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyRateLimit from "@fastify/rate-limit";
import type { Config } from "./config.js";
import { openDatabase, type Db } from "./db.js";
import { registerAuth } from "./auth.js";
import { registerStaticApp } from "./routes/staticApp.js";
import { registerSessionApi } from "./routes/sessionApi.js";
import { registerProxy } from "./routes/proxy.js";
import { registerPlugin } from "./routes/plugin.js";
import { registerTracks } from "./routes/tracks.js";
import { registerRelay } from "./routes/relay.js";
import { registerAddon } from "./routes/addon.js";
import { registerMedia } from "./routes/media.js";
import { registerSync } from "./routes/sync.js";
import { registerJobs } from "./lib/jobs.js";
import { registerUploads } from "./routes/uploads.js";
import { registerLibraryApi } from "./routes/library.js";

export interface AppContext {
  config: Config;
  db: Db;
}

export async function buildApp(config: Config, options: { db?: Db; logger?: boolean } = {}) {
  const db = options.db ?? openDatabase(config.dbPath);
  const app: FastifyInstance = Fastify({
    logger: options.logger === false ? false : { level: config.LOG_LEVEL },
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024
  });
  app.decorate("config", config);
  app.decorate("db", db);

  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, { global: false });
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    }
  );
  // The Nuvio client posts some RPCs with an empty JSON body; Fastify's default
  // parser rejects that with 400.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    const text = String(body || "").trim();
    if (!text) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(text));
    } catch (error) {
      done(Object.assign(error as Error, { statusCode: 400 }), undefined);
    }
  });

  await registerAuth(app, config, db);
  await registerSessionApi(app, config);
  await registerSync(app);
  await registerAddon(app);
  await registerMedia(app);
  await registerJobs(app);
  await registerUploads(app);
  await registerLibraryApi(app);
  await registerProxy(app);
  await registerPlugin(app);
  await registerTracks(app);
  await registerRelay(app);
  // Static app last: its wildcard route must not shadow the API routes.
  await registerStaticApp(app, config);

  app.addHook("onClose", async () => {
    db.close();
  });
  return app;
}

declare module "fastify" {
  interface FastifyInstance {
    config: Config;
    db: Db;
  }
}

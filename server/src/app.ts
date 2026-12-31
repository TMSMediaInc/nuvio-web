import Fastify, { type FastifyInstance } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyRateLimit from "@fastify/rate-limit";
import type { Config } from "./config.js";
import { openDatabase, type Db } from "./db.js";
import { registerAuth } from "./auth.js";
import { registerNet } from "./routes/net.js";
import { registerNuvioAccount } from "./routes/nuvioAccount.js";
import { registerRelay } from "./routes/relay.js";
import { registerStaticApp } from "./routes/staticApp.js";
import { registerTracks } from "./routes/tracks.js";

export async function buildApp(config: Config, options: { db?: Db; logger?: boolean } = {}) {
  const db = options.db ?? openDatabase(config.dbPath);
  const app: FastifyInstance = Fastify({
    logger: options.logger === false ? false : { level: config.LOG_LEVEL },
    bodyLimit: 8 * 1024 * 1024
  });
  app.decorate("config", config);
  app.decorate("db", db);

  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, { global: false });
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body))))
  );

  // Third-party bytes are served from this origin, so a browser must never run them as a page.
  app.addHook("onSend", async (request, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-Frame-Options", "SAMEORIGIN");
    if (/^\/(net|relay|tracks|subtitles|nuvio)\b/.test(request.url)) {
      reply.header("Content-Security-Policy", "sandbox; default-src 'none'");
    }
  });

  await registerAuth(app, config, db);
  await registerNuvioAccount(app);
  await registerNet(app);
  await registerTracks(app);
  await registerRelay(app);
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

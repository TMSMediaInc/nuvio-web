import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { migrate } from "../src/db.js";

export const TEST_ENV = {
  NUVIO_PASSWORD_HASH: "$argon2id$v=19$m=65536,t=3,p=4$test-not-a-real-hash-value",
  SESSION_SECRET: "0123456789abcdef0123456789abcdef-test-secret",
  LOG_LEVEL: "silent"
};

export async function buildTestApp(env: Record<string, string> = {}) {
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), "nuvio-web-test-"));
  const config = loadConfig({ ...TEST_ENV, DATA_PATH: dataPath, ...env });
  const db = new Database(":memory:");
  migrate(db);
  const app = await buildApp(config, { db, logger: false });
  await app.ready();
  const { token } = await app.auth.issueSessionCookie(true);
  const cookie = `nuvio_session=${token}`;
  const close = async () => {
    await app.close();
    fs.rmSync(dataPath, { recursive: true, force: true });
  };
  return { app, cookie, config, close };
}

export type LocalHandler = (
  request: http.IncomingMessage,
  response: http.ServerResponse,
  body: Buffer
) => void;

// A loopback HTTP server the routes can be pointed at when
// ALLOW_PRIVATE_TARGETS=true.
export async function startLocalServer(handler: LocalHandler) {
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => handler(request, response, Buffer.concat(chunks)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

// Writes a consistent snapshot of the SQLite database (safe while the server runs,
// WAL included) to the given path. Used by deploy/backup.sh:
//   docker compose exec -T app node server/dist/cli/backup-db.js /data/backups/nuvio.sqlite
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { loadConfig } from "../config.js";

const dest = process.argv[2];
if (!dest) {
  console.error("Usage: backup-db.js <destination.sqlite>");
  process.exit(1);
}
const config = loadConfig();
fs.mkdirSync(path.dirname(dest), { recursive: true });
const db = new Database(config.dbPath, { readonly: true, fileMustExist: true });
try {
  await db.backup(dest);
  const { size } = fs.statSync(dest);
  console.log(`backup written: ${dest} (${size} bytes)`);
} finally {
  db.close();
}

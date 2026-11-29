import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type Db = Database.Database;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  INSERT INTO settings (key, value) VALUES ('auth_generation', '1');

  CREATE TABLE collections (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    cover_video_id TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE videos (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    recorded_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    duration_ms INTEGER,
    width INTEGER,
    height INTEGER,
    original_path TEXT NOT NULL,
    original_size INTEGER NOT NULL DEFAULT 0,
    original_mime TEXT NOT NULL DEFAULT 'application/octet-stream',
    original_name TEXT NOT NULL DEFAULT '',
    original_codec TEXT,
    converted_path TEXT,
    converted_size INTEGER,
    thumb_path TEXT,
    status TEXT NOT NULL DEFAULT 'processing',
    error TEXT
  );
  CREATE INDEX videos_recorded_at ON videos (recorded_at DESC, created_at DESC);

  CREATE TABLE collection_videos (
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (collection_id, video_id)
  );

  CREATE TABLE watch_progress (
    profile_id INTEGER NOT NULL,
    progress_key TEXT NOT NULL,
    content_id TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'movie',
    video_id TEXT,
    season INTEGER,
    episode INTEGER,
    position_ms INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    last_watched INTEGER NOT NULL,
    origin_client_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, progress_key)
  );

  CREATE TABLE watched_items (
    profile_id INTEGER NOT NULL,
    item_key TEXT NOT NULL,
    payload TEXT NOT NULL,
    watched_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, item_key)
  );

  CREATE TABLE devices (
    installation_id TEXT PRIMARY KEY,
    client_name TEXT,
    client_version TEXT,
    platform TEXT,
    device_name TEXT,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE addons (
    profile_id INTEGER NOT NULL,
    url TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    name TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, url)
  );
  `,
  `
  CREATE TABLE plugins (
    profile_id INTEGER NOT NULL,
    url TEXT NOT NULL,
    repo_type TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, url)
  );
  `,
  `
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    progress INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX jobs_status ON jobs (status, created_at);
  CREATE INDEX jobs_video ON jobs (video_id);
  -- File modification time the uploading browser reported; the recording-date
  -- fallback when the container carries no creation date.
  ALTER TABLE videos ADD COLUMN client_modified_at INTEGER;
  `,
  // 5: sessions revoked by an explicit logout (tokens are otherwise stateless).
  `
  CREATE TABLE revoked_sessions (
    sid TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
  `
];

export function openDatabase(dbPath: string): Db {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  migrate(db);
  return db;
}

export function migrate(db: Db): void {
  const current = Number(db.pragma("user_version", { simple: true }) || 0);
  for (let version = current; version < MIGRATIONS.length; version += 1) {
    db.transaction(() => {
      db.exec(MIGRATIONS[version]);
      db.pragma(`user_version = ${version + 1}`);
    })();
  }
}

export function getSetting(db: Db, key: string): string | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    { value: string } | undefined;
  return row ? row.value : null;
}

export function setSetting(db: Db, key: string, value: string): void {
  db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, value);
}

import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const booleanish = z
  .union([z.string(), z.boolean()])
  .optional()
  .transform((value) => /^(1|true|yes|on)$/i.test(String(value ?? "")));

const schema = z.object({
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(8080),
  // Public origin the app is reached at (used for absolute URLs in the add-on
  // and for the cookie Secure flag). Trailing slashes are stripped.
  PUBLIC_URL: z
    .string()
    .url()
    .default("http://localhost:8080")
    .transform((value) => value.replace(/\/+$/, "")),
  // argon2id hash of the shared family password (npm run hash-password).
  NUVIO_PASSWORD_HASH: z.string().min(20),
  // ≥32 random chars; signs session cookies and sync tokens.
  SESSION_SECRET: z.string().min(32),
  SESSION_TTL_DAYS: z.coerce.number().positive().default(30),
  DATA_PATH: z.string().default("/data"),
  VIDEO_STORAGE_PATH: z.string().optional(),
  WEB_DIST_PATH: z.string().optional(),
  FFMPEG_PATH: z.string().default("ffmpeg"),
  FFPROBE_PATH: z.string().default("ffprobe"),
  // Hardware encoder for library conversions: "" (libx264), "videotoolbox" or "vaapi".
  FFMPEG_HWACCEL: z.string().default(""),
  // Resumable uploads: chunk size (Cloudflare caps request bodies at 100 MB) and
  // the largest single file accepted.
  UPLOAD_CHUNK_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(40 * 1024 * 1024),
  UPLOAD_MAX_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(20 * 1024 * 1024 * 1024),
  // Parallel ffmpeg conversions. 0 disables the in-process worker.
  CONVERT_CONCURRENCY: z.coerce.number().int().min(0).default(1),
  // Outbound proxy / relay limits.
  PROXY_MAX_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(10 * 1024 * 1024),
  PROXY_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  RELAY_MAX_CONCURRENT: z.coerce.number().int().positive().default(2),
  RELAY_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  RELAY_MAX_DURATION_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(4 * 60 * 60 * 1000),
  // Dev only: lets /proxy and /relay reach localhost / private networks.
  ALLOW_PRIVATE_TARGETS: booleanish,
  LOG_LEVEL: z.string().default("info"),
  // Non-secret "apikey" the Nuvio client sends on sync requests.
  SYNC_PUBLISHABLE_KEY: z.string().default("nuvio-web")
});

export type Config = z.infer<typeof schema> & {
  videoStoragePath: string;
  uploadsPath: string;
  dbPath: string;
  webDistPath: string;
  isSecure: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Invalid configuration:\n  ${issues.join("\n  ")}`);
  }
  const base = parsed.data;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return {
    ...base,
    videoStoragePath: base.VIDEO_STORAGE_PATH || path.join(base.DATA_PATH, "videos"),
    uploadsPath: path.join(base.DATA_PATH, "uploads"),
    dbPath: path.join(base.DATA_PATH, "db", "nuvio.sqlite"),
    webDistPath: base.WEB_DIST_PATH || path.resolve(here, "..", "..", "dist-web"),
    isSecure: base.PUBLIC_URL.startsWith("https://")
  };
}

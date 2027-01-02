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
  WEB_DIST_PATH: z.string().optional(),
  FFMPEG_PATH: z.string().default("ffmpeg"),
  FFPROBE_PATH: z.string().default("ffprobe"),
  // Hardware encoder for library conversions: "" (libx264), "videotoolbox" or "vaapi".
  FFMPEG_HWACCEL: z.string().default(""),
  // Outbound proxy / relay limits.
  PROXY_MAX_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(32 * 1024 * 1024),
  PROXY_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  RELAY_MAX_CONCURRENT: z.coerce.number().int().positive().default(2),
  RELAY_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  // An HLS session (and its ffmpeg) is dropped this long after the player's
  // last request. The player pings the session while it is open, paused too.
  RELAY_SESSION_IDLE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 60 * 1000),
  RELAY_MAX_DURATION_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(4 * 60 * 60 * 1000),
  // HLS session segment length and the largest height an encoded (not
  // copied) video is delivered at.
  RELAY_SEGMENT_SECONDS: z.coerce.number().int().min(2).max(10).default(2),
  RELAY_MAX_HEIGHT: z.coerce.number().int().min(360).max(2160).default(1080),
  // Dev only: lets /proxy and /relay reach localhost / private networks.
  ALLOW_PRIVATE_TARGETS: booleanish,
  LOG_LEVEL: z.string().default("info")
});

// Nuvio's own service addresses and client ids. They come from the server's environment, are
// handed to the signed-in app as config.js, and are never part of the repository or the build.
export const APP_ENV_KEYS = [
  "NUVIO_SUPABASE_URL",
  "NUVIO_SUPABASE_ANON_KEY",
  "NUVIO_SUPABASE_FALLBACK_URL",
  "INTRODB_API_URL",
  "IMDB_RATINGS_API_BASE_URL",
  "UNIQUE_CONTRIBUTIONS_BASE_URL",
  "SUPPORTERS_API_BASE_URL",
  "SUPPORT_URL",
  "SPONSOR_NAMES",
  "TMDB_API_KEY",
  "TRAKT_CLIENT_ID",
  "SIMKL_CLIENT_ID",
  "SIMKL_APP_NAME",
  "MDBLIST_CLIENT_ID",
  "PREMIUMIZE_CLIENT_ID"
] as const;

export type Config = z.infer<typeof schema> & {
  appEnv: Record<string, string>;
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
  const appEnv: Record<string, string> = {};
  for (const key of APP_ENV_KEYS) {
    const value = String(env[key] ?? "").trim();
    if (value) appEnv[key] = value;
  }
  return {
    ...base,
    appEnv,
    dbPath: path.join(base.DATA_PATH, "db", "nuvio-web.sqlite"),
    webDistPath: base.WEB_DIST_PATH ? path.resolve(base.WEB_DIST_PATH) : path.resolve(here, "..", "..", "web", "build", "dist", "wasmJs", "productionExecutable"),
    isSecure: base.PUBLIC_URL.startsWith("https://")
  };
}

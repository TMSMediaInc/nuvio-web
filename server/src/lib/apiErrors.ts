// JSON error shape shared by the library and upload APIs: `{error, message}`.
import type { FastifyReply } from "fastify";
import type { ZodError } from "zod";

export function fail(
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {}
) {
  return reply.code(status).send({ error: code, message, ...extra });
}

export function invalid(reply: FastifyReply, error: ZodError) {
  const first = error.issues[0];
  const where = first?.path.length ? `${first.path.join(".")}: ` : "";
  return fail(reply, 400, "invalid_request", `${where}${first?.message || "invalid body"}`);
}

/** Accepts epoch milliseconds or an ISO-8601 string; returns ms or null for empty. */
export function parseTimestamp(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d{10,16}$/.test(trimmed)) return Number(trimmed);
    const parsed = new Date(trimmed).getTime();
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export const ID_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;

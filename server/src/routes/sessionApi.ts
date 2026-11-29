import type { FastifyInstance } from "fastify";
import type { Config } from "../config.js";

// Hands the web app (already past the cookie gate) a token pair for the
// Supabase-compatible sync endpoints, so upstream's AuthManager runs
// "authenticated" against this server without a Nuvio cloud account.
export async function registerSessionApi(app: FastifyInstance, config: Config) {
  app.get("/api/session", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const pair = await app.auth.issueTokenPair(request.session?.sessionId);
    return {
      ...pair,
      backend_url: config.PUBLIC_URL,
      publishable_key: config.SYNC_PUBLISHABLE_KEY,
      email: pair.user.email
    };
  });
}

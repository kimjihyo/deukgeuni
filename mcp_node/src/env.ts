// Settings from environment variables (same names as the Python server's /etc/deukgeuni/bot.env).
import type { Config } from "./server.js";

export type Env = Record<string, string | undefined>;

/** fallbackUrl: on Workers, the address the request came to, used when PUBLIC_URL is not set. */
export function configFrom(e: Env, fallbackUrl?: string): Config & { mongoUri: string; mongoDb: string } {
  const pub = (e.PUBLIC_URL || fallbackUrl || "").replace(/\/+$/, "");
  if (!pub.startsWith("https://") && !pub.startsWith("http://127.0.0.1") && !pub.startsWith("http://localhost"))
    throw new Error("PUBLIC_URL 필요 (https://…)");
  if (!e.WL_MONGO_URI) throw new Error("WL_MONGO_URI 필요");
  return { publicUrl: pub, mcpPath: e.MCP_PATH || "/mcp", timezone: e.TIMEZONE || "Asia/Seoul",
    allowSignup: (e.SIGNUP_MODE || "open") === "open", mongoUri: e.WL_MONGO_URI, mongoDb: e.WL_MONGO_DB || "deukgeuni" };
}

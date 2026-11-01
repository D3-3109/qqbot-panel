import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { ConfigManager } from "../config.ts";

export const SESSION_COOKIE = "qqbot_session";
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

/** 会话令牌用 sessionSecret + 密码哈希签名，修改密码后旧会话全部失效 */
function key(config: ConfigManager): string {
  const p = config.get().panel;
  return `${p.sessionSecret}:${p.passwordHash}`;
}

export function issueSession(config: ConfigManager): string {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + SESSION_TTL_MS })).toString("base64url");
  const sig = createHmac("sha256", key(config)).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySession(config: ConfigManager, token: string | undefined): boolean {
  if (!token) return false;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return false;
  const expected = createHmac("sha256", key(config)).update(payload).digest();
  const actual = Buffer.from(sig, "base64url");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString());
    return typeof exp === "number" && exp > Date.now();
  } catch {
    return false;
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function isHttps(req: FastifyRequest): boolean {
  return req.protocol === "https";
}

export function setSessionCookie(reply: FastifyReply, req: FastifyRequest, token: string | null): void {
  const attrs = [
    `${SESSION_COOKIE}=${token ? encodeURIComponent(token) : ""}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    token ? `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}` : "Max-Age=0",
  ];
  if (isHttps(req)) attrs.push("Secure");
  reply.header("Set-Cookie", attrs.join("; "));
}

export function isAuthed(config: ConfigManager, req: FastifyRequest): boolean {
  return verifySession(config, parseCookies(req.headers.cookie)[SESSION_COOKIE]);
}

/** 简单的登录失败限速：每个 IP 15 分钟内最多 10 次失败 */
export class LoginLimiter {
  private fails = new Map<string, { count: number; first: number }>();

  blocked(ip: string): boolean {
    const f = this.fails.get(ip);
    if (!f) return false;
    if (Date.now() - f.first > 15 * 60_000) {
      this.fails.delete(ip);
      return false;
    }
    return f.count >= 10;
  }

  fail(ip: string): void {
    const f = this.fails.get(ip);
    if (!f || Date.now() - f.first > 15 * 60_000) this.fails.set(ip, { count: 1, first: Date.now() });
    else f.count++;
  }

  reset(ip: string): void {
    this.fails.delete(ip);
  }
}

/** 常量时间比较 Bearer token */
export function bearerMatches(header: string | undefined, secret: string): boolean {
  if (!secret || !header?.startsWith("Bearer ")) return false;
  const a = createHmac("sha256", "cmp").update(header.slice(7)).digest();
  const b = createHmac("sha256", "cmp").update(secret).digest();
  return timingSafeEqual(a, b);
}

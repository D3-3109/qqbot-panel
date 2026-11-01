import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Paths } from "../src/config.ts";

export interface TempEnv {
  paths: Paths;
  cleanup(): void;
}

export function tempEnv(config?: Record<string, unknown>): TempEnv {
  const root = mkdtempSync(join(tmpdir(), "qqbot-test-"));
  const paths: Paths = {
    root,
    dataDir: join(root, "data"),
    configFile: join(root, "data", "config.json"),
    pluginsDir: join(root, "plugins"),
    publicDir: join(root, "public"),
  };
  mkdirSync(paths.pluginsDir, { recursive: true });
  mkdirSync(paths.dataDir, { recursive: true });
  if (config) writeFileSync(paths.configFile, JSON.stringify(config));
  return { paths, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export interface FakeCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: any;
}

/** 模拟 QQ 开放平台：token 接口 + OpenAPI */
export function fakeQQ(opts: { onRequest?: (c: FakeCall) => unknown } = {}) {
  const calls: FakeCall[] = [];
  let tokenSeq = 0;
  const impl: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers as HeadersInit).entries());
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const call = { method: init?.method ?? "GET", url, headers, body };
    calls.push(call);
    const custom = opts.onRequest?.(call);
    if (custom instanceof Response) return custom;
    if (url.endsWith("/app/getAppAccessToken")) {
      if (body.clientSecret !== "secret") return Response.json({ code: 100016, message: "invalid appid or secret" });
      return Response.json({ access_token: `TOKEN${++tokenSeq}`, expires_in: "7200" });
    }
    if (url.endsWith("/users/@me")) return Response.json({ id: "BOT1", username: "测试机器人" });
    if (url.endsWith("/gateway")) return Response.json({ url: "ws://unused" });
    if (/\/v2\/(users|groups)\/[^/]+\/files$/.test(url)) return Response.json({ file_uuid: "u", file_info: "FILEINFO", ttl: 300 });
    if (/\/v2\/(users|groups)\/[^/]+\/messages$/.test(url)) {
      return Response.json({ id: `SENT_${calls.length}`, timestamp: new Date().toISOString() });
    }
    if (url.includes("/interactions/")) return Response.json({});
    if (url.endsWith("/restrict_chat_setting")) return Response.json({});
    return Response.json({ err_code: 404, message: "not found" }, { status: 404 });
  };
  return { impl, calls };
}

export async function waitFor(fn: () => boolean, ms = 3000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error(`等待超时: ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

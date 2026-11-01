// HTTP 外部插件：把事件 POST 给外部服务，外部服务可在响应里直接给出回复
import { createHmac, timingSafeEqual } from "node:crypto";
import type { HttpPluginConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import type { BotEvent, ReplyOptions } from "../sdk.ts";
import { serializeEvent } from "../events.ts";

export interface HttpPluginResponse {
  /** 一条或多条回复 */
  reply?: string | ReplyOptions | (string | ReplyOptions)[];
  /** 互动事件的回应码 */
  ack?: number;
  /** 阻止后续插件处理 */
  block?: boolean;
}

export interface HttpPluginStats {
  calls: number;
  errors: number;
  lastStatus?: number;
  lastError?: string;
  lastAt?: number;
  avgMs?: number;
}

export function signHttpPluginBody(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export function verifyHttpPluginBody(secret: string, timestamp: string, body: string, signature: string): boolean {
  const expected = Buffer.from(signHttpPluginBody(secret, timestamp, body), "hex");
  const actual = Buffer.from(signature, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export class HttpPluginRunner {
  readonly stats = new Map<string, HttpPluginStats>();
  private readonly log: Logger;
  private readonly fetchImpl: typeof fetch;
  /** 告诉外部服务回调 API 的地址 */
  callbackBase = "";

  constructor(log: Logger, fetchImpl: typeof fetch = fetch) {
    this.log = log;
    this.fetchImpl = fetchImpl;
  }

  private stat(id: string): HttpPluginStats {
    let s = this.stats.get(id);
    if (!s) {
      s = { calls: 0, errors: 0 };
      this.stats.set(id, s);
    }
    return s;
  }

  accepts(p: HttpPluginConfig, e: BotEvent): boolean {
    if (!p.enabled || !p.url) return false;
    if (p.events.length === 0) return true;
    return p.events.some((x) => x === e.type || x === e.kind || x === `${e.kind}.${e.scene}`);
  }

  async deliver(p: HttpPluginConfig, e: BotEvent): Promise<HttpPluginResponse | null> {
    const s = this.stat(p.id);
    const started = Date.now();
    const body = JSON.stringify({
      plugin: p.id,
      event: serializeEvent(e),
      raw: e.raw,
      callback: this.callbackBase ? `${this.callbackBase}/api/ext/${encodeURIComponent(p.id)}` : undefined,
    });
    const ts = String(Math.floor(Date.now() / 1000));
    s.calls++;
    s.lastAt = started;
    try {
      const res = await this.fetchImpl(p.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "qqbot-panel",
          "X-QQBot-Event": e.type,
          "X-QQBot-Timestamp": ts,
          "X-QQBot-Signature": p.secret ? signHttpPluginBody(p.secret, ts, body) : "",
        },
        body,
        signal: AbortSignal.timeout(p.timeoutMs || 5000),
      });
      s.lastStatus = res.status;
      const ms = Date.now() - started;
      s.avgMs = s.avgMs === undefined ? ms : Math.round(s.avgMs * 0.8 + ms * 0.2);
      if (res.status === 204) return null;
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
      if (!text.trim()) return null;
      try {
        return JSON.parse(text) as HttpPluginResponse;
      } catch {
        // 纯文本响应当作回复内容
        return { reply: text };
      }
    } catch (err) {
      s.errors++;
      s.lastError = (err as Error).message;
      this.log.warn(`HTTP 插件 ${p.id} 调用失败: ${(err as Error).message}`);
      return null;
    }
  }
}

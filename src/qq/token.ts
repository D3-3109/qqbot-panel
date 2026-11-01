// AccessToken 管理，见 https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html
import type { Logger } from "../logger.ts";

export const DEFAULT_TOKEN_URL = "https://api.bot.qq.com/app/getAppAccessToken";

export interface TokenOptions {
  appId: string;
  secret: string;
  tokenUrl?: string;
  logger: Logger;
  fetchImpl?: typeof fetch;
}

/**
 * 有效期内重复请求会拿到同一个 token；到期前 60 秒内请求会返回新 token，旧 token 仍可用 60 秒。
 * 所以在剩余不足 60 秒前刷新最稳妥，这里提前 50~55 秒刷新，并合并并发请求。
 */
export class TokenManager {
  private token = "";
  private expiresAt = 0;
  private inflight: Promise<string> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly opts: TokenOptions;

  constructor(opts: TokenOptions) {
    this.opts = opts;
  }

  get expiresAtMs(): number {
    return this.expiresAt;
  }

  async get(): Promise<string> {
    if (this.token && Date.now() < this.expiresAt - 55_000) return this.token;
    return this.refresh();
  }

  async authHeader(): Promise<string> {
    return `QQBot ${await this.get()}`;
  }

  refresh(): Promise<string> {
    if (!this.inflight) {
      this.inflight = this.fetchToken().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async fetchToken(): Promise<string> {
    const { appId, secret, logger } = this.opts;
    if (!appId || !secret) throw new Error("未配置 AppID / AppSecret");
    const doFetch = this.opts.fetchImpl ?? fetch;
    const res = await doFetch(this.opts.tokenUrl ?? DEFAULT_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appId, clientSecret: secret }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let body: { access_token?: string; expires_in?: string | number; code?: number; message?: string };
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`获取 AccessToken 失败: HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    // 失败时 HTTP 状态码仍为 200，需要看 code
    if (!body.access_token) {
      throw new Error(`获取 AccessToken 失败: code=${body.code ?? res.status} ${body.message ?? text.slice(0, 200)}`);
    }
    const expiresIn = Number(body.expires_in) || 7200;
    this.token = body.access_token;
    this.expiresAt = Date.now() + expiresIn * 1000;
    logger.debug(`AccessToken 已更新，${expiresIn}s 后过期`);
    this.scheduleRefresh(expiresIn);
    return this.token;
  }

  private scheduleRefresh(expiresIn: number): void {
    if (this.timer) clearTimeout(this.timer);
    // expires_in 小于 60 时说明已进入换发窗口，下一轮会拿到新 token
    const delay = Math.max(5, expiresIn - 50) * 1000;
    this.timer = setTimeout(() => {
      this.refresh().catch((err) => this.opts.logger.error("定时刷新 AccessToken 失败", err));
    }, delay);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

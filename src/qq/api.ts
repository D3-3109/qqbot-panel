// OpenAPI 客户端，见 https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html
import type { Logger } from "../logger.ts";
import type { TokenManager } from "./token.ts";
import type { FileType, GroupMuteOp, SendMessageBody, SendMessageResult, UploadResult } from "./types.ts";

export const DEFAULT_API_BASE = "https://api.bot.qq.com";

export class QQApiError extends Error {
  readonly status: number;
  readonly code: number | undefined;
  readonly traceId: string | undefined;
  readonly body: unknown;

  constructor(status: number, code: number | undefined, message: string, traceId?: string, body?: unknown) {
    super(`QQ API 错误 HTTP ${status}${code !== undefined ? ` err_code=${code}` : ""}: ${message}${traceId ? ` (trace ${traceId})` : ""}`);
    this.name = "QQApiError";
    this.status = status;
    this.code = code;
    this.traceId = traceId;
    this.body = body;
  }
}

/** 富媒体二进制直传上限，更大的文件需要分片上传（尚未实现） */
export const MAX_FILE_DATA_BYTES = 5 * 1024 * 1024;

export function assertFileDataSize(data: Uint8Array): void {
  if (data.byteLength > MAX_FILE_DATA_BYTES) {
    throw new Error(`富媒体二进制上传最大 5MB，当前 ${(data.byteLength / 1024 / 1024).toFixed(1)}MB`);
  }
}

function fileDataBody(fileType: FileType, data: Uint8Array, fileName: string, srvSendMsg: boolean) {
  assertFileDataSize(data);
  return {
    file_type: fileType,
    file_name: fileName,
    file_data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64"),
    srv_send_msg: srvSendMsg,
  };
}

// 鉴权类错误码，遇到时强制刷新一次 token 后重试
const TOKEN_ERROR_CODES = new Set([11241, 11242, 11243, 11244, 11251, 11252, 11253, 11254, 11255, 11263, 11281]);

export interface ApiOptions {
  baseUrl?: string;
  token: TokenManager;
  logger: Logger;
  fetchImpl?: typeof fetch;
}

export interface ApiCallRecord {
  time: number;
  method: string;
  path: string;
  status: number;
  ms: number;
  error?: string;
}

export class QQApi {
  private readonly opts: ApiOptions;
  /** 最近的调用记录，供面板展示 */
  readonly history: ApiCallRecord[] = [];

  constructor(opts: ApiOptions) {
    this.opts = opts;
  }

  get baseUrl(): string {
    return (this.opts.baseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  }

  async request<T = unknown>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
    const started = Date.now();
    const doFetch = this.opts.fetchImpl ?? fetch;
    let status = 0;
    try {
      const res = await doFetch(this.baseUrl + path, {
        method,
        headers: {
          Authorization: await this.opts.token.authHeader(),
          "Content-Type": "application/json; charset=utf-8",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      status = res.status;
      const traceId = res.headers.get("X-Tps-trace-ID") ?? undefined;
      const text = res.status === 204 ? "" : await res.text();
      let data: any = undefined;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      const errCode: number | undefined =
        data && typeof data === "object" ? (data.err_code ?? data.code) : undefined;
      const failed = res.status >= 400 || (typeof errCode === "number" && errCode !== 0 && data.id === undefined);
      if (failed) {
        if (!retried && (res.status === 401 || (errCode !== undefined && TOKEN_ERROR_CODES.has(errCode)))) {
          await this.opts.token.refresh();
          return this.request<T>(method, path, body, true);
        }
        const msg = data && typeof data === "object" ? String(data.message ?? "") : String(text).slice(0, 200);
        throw new QQApiError(res.status, errCode, msg, traceId ?? data?.trace_id, data);
      }
      this.record({ time: started, method, path, status, ms: Date.now() - started });
      return data as T;
    } catch (err) {
      this.record({ time: started, method, path, status, ms: Date.now() - started, error: (err as Error).message });
      throw err;
    }
  }

  private record(r: ApiCallRecord): void {
    this.history.push(r);
    if (this.history.length > 200) this.history.splice(0, this.history.length - 200);
    if (r.error) this.opts.logger.warn(`${r.method} ${r.path} 失败: ${r.error}`);
    else this.opts.logger.debug(`${r.method} ${r.path} ${r.status} ${r.ms}ms`);
  }

  // ---- 机器人信息 ----
  me(): Promise<{ id: string; username: string; avatar?: string; union_openid?: string }> {
    return this.request("GET", "/users/@me");
  }

  gateway(): Promise<{ url: string }> {
    return this.request("GET", "/gateway");
  }

  gatewayBot(): Promise<{
    url: string;
    shards: number;
    session_start_limit: { total: number; remaining: number; reset_after: number; max_concurrency: number };
  }> {
    return this.request("GET", "/gateway/bot");
  }

  // ---- 单聊 ----
  sendC2C(openid: string, body: SendMessageBody): Promise<SendMessageResult> {
    return this.request("POST", `/v2/users/${encodeURIComponent(openid)}/messages`, body);
  }

  recallC2C(openid: string, messageId: string): Promise<unknown> {
    return this.request("DELETE", `/v2/users/${encodeURIComponent(openid)}/messages/${encodeURIComponent(messageId)}`);
  }

  uploadC2C(openid: string, fileType: FileType, url: string, srvSendMsg = false): Promise<UploadResult> {
    return this.request("POST", `/v2/users/${encodeURIComponent(openid)}/files`, {
      file_type: fileType,
      url,
      srv_send_msg: srvSendMsg,
    });
  }

  /** 二进制直传，最大 5MB */
  uploadC2CData(openid: string, fileType: FileType, data: Uint8Array, fileName: string, srvSendMsg = false): Promise<UploadResult> {
    return this.request("POST", `/v2/users/${encodeURIComponent(openid)}/files`, fileDataBody(fileType, data, fileName, srvSendMsg));
  }

  // ---- 群聊 ----
  sendGroup(groupOpenid: string, body: SendMessageBody): Promise<SendMessageResult> {
    return this.request("POST", `/v2/groups/${encodeURIComponent(groupOpenid)}/messages`, body);
  }

  recallGroup(groupOpenid: string, messageId: string): Promise<unknown> {
    return this.request(
      "DELETE",
      `/v2/groups/${encodeURIComponent(groupOpenid)}/messages/${encodeURIComponent(messageId)}`,
    );
  }

  uploadGroup(groupOpenid: string, fileType: FileType, url: string, srvSendMsg = false): Promise<UploadResult> {
    return this.request("POST", `/v2/groups/${encodeURIComponent(groupOpenid)}/files`, {
      file_type: fileType,
      url,
      srv_send_msg: srvSendMsg,
    });
  }

  /** 二进制直传，最大 5MB */
  uploadGroupData(groupOpenid: string, fileType: FileType, data: Uint8Array, fileName: string, srvSendMsg = false): Promise<UploadResult> {
    return this.request(
      "POST",
      `/v2/groups/${encodeURIComponent(groupOpenid)}/files`,
      fileDataBody(fileType, data, fileName, srvSendMsg),
    );
  }

  // ---- 群管理 ----
  /** 设置群成员禁言：机器人需是群管理员，只能操作普通成员，单次最多 20 人，接口限频 60 QPM */
  setGroupMemberMute(groupOpenid: string, members: GroupMuteOp[]): Promise<unknown> {
    return this.request("POST", `/v2/groups/${encodeURIComponent(groupOpenid)}/restrict_chat_setting`, { members });
  }

  // ---- 互动回调 ----
  /** code: 0 成功 1 操作失败 2 操作频繁 3 重复操作 4 没有权限 5 仅管理员操作 */
  ackInteraction(interactionId: string, code = 0): Promise<unknown> {
    return this.request("PUT", `/interactions/${encodeURIComponent(interactionId)}`, { code });
  }
}

// Webhook 回调处理，见 https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/webhook.html
import { signPayload, verifyPayload } from "./sign.ts";
import { OpCode, type Payload } from "./types.ts";

export interface WebhookResult {
  status: number;
  body: unknown;
  /** 需要分发给业务层的事件（op 0） */
  dispatch?: Payload;
  /** 用于日志 */
  note?: string;
}

export interface WebhookInput {
  secret: string;
  appId?: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
  verifySignature: boolean;
}

function header(h: WebhookInput["headers"], name: string): string | undefined {
  const v = h[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * 处理一次回调请求，不依赖具体 HTTP 框架。
 * - op 13：回调地址验证，返回 plain_token + 签名
 * - op 0：校验签名后立即回 op 12 ACK，事件交给调用方异步处理
 * - op 1：HTTP 心跳，回 op 11
 */
export function handleWebhook(input: WebhookInput): WebhookResult {
  const { secret, headers, rawBody } = input;
  if (!secret) return { status: 503, body: { error: "bot secret not configured" }, note: "未配置 AppSecret" };

  const appIdHeader = header(headers, "x-bot-appid");
  if (input.appId && appIdHeader && appIdHeader !== input.appId) {
    return { status: 403, body: { error: "appid mismatch" }, note: `X-Bot-Appid 不匹配: ${appIdHeader}` };
  }

  let payload: Payload<any>;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return { status: 400, body: { error: "invalid json" }, note: "请求体不是合法 JSON" };
  }

  if (payload.op === OpCode.CallbackValidation) {
    // 地址验证请求按官方示例只需对 event_ts + plain_token 签名回包
    const plainToken = String(payload.d?.plain_token ?? "");
    const eventTs = String(payload.d?.event_ts ?? "");
    if (!plainToken || !eventTs) return { status: 400, body: { error: "bad validation payload" } };
    return {
      status: 200,
      body: { plain_token: plainToken, signature: signPayload(secret, eventTs, plainToken) },
      note: "回调地址验证通过",
    };
  }

  if (input.verifySignature) {
    const ok = verifyPayload(
      secret,
      header(headers, "x-signature-ed25519"),
      header(headers, "x-signature-timestamp"),
      rawBody,
    );
    if (!ok) return { status: 401, body: { error: "invalid signature" }, note: "签名校验失败" };
  }

  if (payload.op === OpCode.Heartbeat) {
    return { status: 200, body: { op: OpCode.HeartbeatAck, d: payload.d ?? 0 } };
  }

  if (payload.op === OpCode.Dispatch) {
    // d=0 表示成功收到；返回 1 会让平台重试，事件在业务层异步处理，所以这里总是确认
    return { status: 200, body: { op: OpCode.HttpCallbackAck, d: 0 }, dispatch: payload };
  }

  return { status: 200, body: { op: OpCode.HttpCallbackAck, d: 0 }, note: `忽略 op ${payload.op}` };
}

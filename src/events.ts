// 把原始推送归一化为插件可用的事件对象，并实现 reply / ack
import type {
  BotEvent,
  InteractionEvent,
  MessageEvent,
  NoticeEvent,
  ReplyInput,
  Scene,
} from "./sdk.ts";
import type {
  InteractionEventData,
  MessageEventData,
  Payload,
  SendMessageBody,
  SendMessageResult,
  FileType,
} from "./qq/types.ts";

/** 富媒体来源：url 由平台下载转存，data 直接上传二进制 */
export type MediaSource = { url: string } | { data: Uint8Array; name: string };

/** 发送通道：真实环境走 OpenAPI，调试台走模拟出口 */
export interface Outbox {
  send(scene: "c2c" | "group", target: string, body: SendMessageBody): Promise<SendMessageResult>;
  upload(scene: "c2c" | "group", target: string, type: FileType, src: MediaSource): Promise<{ file_info: string }>;
  ack(interactionId: string, code: number): Promise<void>;
}

/** 按文件头识别常见格式，用于二进制上传的文件名和面板预览 */
export function sniffMedia(data: Uint8Array): { ext: string; mime: string } | null {
  const at = (i: number, ...bytes: number[]) => bytes.every((x, j) => data[i + j] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return { ext: "png", mime: "image/png" };
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return { ext: "gif", mime: "image/gif" };
  if (at(0, 0xff, 0xd8, 0xff)) return { ext: "jpg", mime: "image/jpeg" };
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return { ext: "webp", mime: "image/webp" };
  if (at(0, 0x42, 0x4d)) return { ext: "bmp", mime: "image/bmp" };
  return null;
}

const DEFAULT_EXT: Record<FileType, string> = { 1: "png", 2: "mp4", 3: "silk", 4: "bin" };

export function mediaSource(m: { type: FileType; url?: string; data?: Uint8Array; name?: string }): MediaSource {
  if (m.data instanceof Uint8Array) {
    // 二进制上传时平台要求带文件名
    const ext = sniffMedia(m.data)?.ext ?? DEFAULT_EXT[m.type] ?? "bin";
    return { data: m.data, name: m.name || `${m.type === 1 ? "image" : "file"}.${ext}` };
  }
  if (typeof m.url === "string" && m.url) return { url: m.url };
  throw new Error("富媒体需要 url 或二进制 data");
}

/** 同一条消息多次回复时 msg_seq 必须递增，否则会被平台去重 */
export class SeqTracker {
  private map = new Map<string, { seq: number; at: number }>();

  next(key: string): number {
    const now = Date.now();
    const cur = this.map.get(key);
    const seq = (cur?.seq ?? 0) + 1;
    this.map.set(key, { seq, at: now });
    if (this.map.size > 5000) {
      for (const [k, v] of this.map) if (now - v.at > 3_600_000) this.map.delete(k);
    }
    return seq;
  }
}

export async function buildBody(
  input: ReplyInput,
  scene: "c2c" | "group",
  target: string,
  outbox: Outbox,
): Promise<SendMessageBody> {
  const opts = typeof input === "string" ? { content: input } : input;
  let body: SendMessageBody;
  const media = opts.image
    ? { type: 1 as FileType, ...(typeof opts.image === "string" ? { url: opts.image } : { data: opts.image }) }
    : opts.media;
  if (media) {
    const up = await outbox.upload(scene, target, media.type, mediaSource(media));
    body = { msg_type: 7, media: { file_info: up.file_info } };
    if (opts.content) body.content = opts.content;
  } else if (opts.markdown !== undefined) {
    body = { msg_type: 2, markdown: { content: opts.markdown } };
  } else {
    body = { msg_type: 0, content: opts.content ?? "" };
  }
  if (opts.keyboard) body.keyboard = opts.keyboard;
  if (opts.reference) body.message_reference = { message_id: opts.reference };
  if (opts.raw) Object.assign(body, opts.raw);
  return body;
}

function parseTime(ts: unknown): number {
  if (typeof ts === "number") return ts < 1e12 ? ts * 1000 : ts;
  if (typeof ts === "string") {
    const n = Number(ts);
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
    const d = Date.parse(ts);
    if (!Number.isNaN(d)) return d;
  }
  return Date.now();
}

export interface NormalizeDeps {
  outbox: Outbox;
  seq: SeqTracker;
  simulated?: boolean;
  /** 发送成功/失败的回调，用于面板记录 */
  onSent?: (info: { scene: string; target: string; body: SendMessageBody; result?: SendMessageResult; error?: string }) => void;
}

export const MESSAGE_EVENTS = new Set(["C2C_MESSAGE_CREATE", "GROUP_AT_MESSAGE_CREATE", "GROUP_MESSAGE_CREATE"]);

/** 支持 event_id 被动回复的通知事件 */
const NOTICE_REPLYABLE = new Set(["GROUP_ADD_ROBOT", "GROUP_MSG_RECEIVE", "FRIEND_ADD", "C2C_MSG_RECEIVE"]);

export function normalize(p: Payload, deps: NormalizeDeps): BotEvent | null {
  const t = p.t ?? "";
  const d = (p.d ?? {}) as Record<string, any>;
  let stopped = false;
  const base = {
    type: t,
    eventId: p.id ?? "",
    raw: p,
    simulated: !!deps.simulated,
    stopPropagation() {
      stopped = true;
    },
    get stopped() {
      return stopped;
    },
  };

  const doSend = async (scene: "c2c" | "group", target: string, input: ReplyInput, passive: Partial<SendMessageBody>) => {
    const body = await buildBody(input, scene, target, deps.outbox);
    Object.assign(body, passive, typeof input === "object" && input.raw ? input.raw : {});
    try {
      const result = await deps.outbox.send(scene, target, body);
      deps.onSent?.({ scene, target, body, result });
      return result;
    } catch (err) {
      deps.onSent?.({ scene, target, body, error: (err as Error).message });
      throw err;
    }
  };

  if (MESSAGE_EVENTS.has(t)) {
    const m = d as MessageEventData;
    const scene: Scene = t === "C2C_MESSAGE_CREATE" ? "c2c" : "group";
    const authorOpenid = (scene === "c2c" ? m.author?.user_openid : m.author?.member_openid) ?? m.author?.id ?? "";
    const target = scene === "c2c" ? authorOpenid : (m.group_openid ?? "");
    const rawContent = m.content ?? "";
    const mentions = m.mentions ?? [];
    let content = rawContent;
    let isAtBot = t !== "GROUP_MESSAGE_CREATE";
    if (t === "GROUP_MESSAGE_CREATE") {
      // 全量群消息不会去掉 @机器人，内容形如 "<@机器人openid> /ping"，mentions 里用 is_you 标出机器人
      const botIds = new Set(
        mentions.filter((u) => u.is_you ?? u.bot).map((u) => u.member_openid ?? u.id ?? ""),
      );
      isAtBot = botIds.size > 0;
      content = rawContent.replace(/<@!?([A-Za-z0-9_-]+)>/g, (tok, id: string) => (botIds.has(id) ? "" : tok));
    }
    const ev: MessageEvent = {
      ...base,
      kind: "message",
      scene,
      messageId: m.id,
      userOpenid: authorOpenid,
      groupOpenid: m.group_openid,
      timestamp: parseTime(m.timestamp),
      content: content.trim(),
      rawContent,
      author: {
        openid: authorOpenid,
        role: m.author?.member_role,
        unionOpenid: m.author?.union_openid || undefined,
        name: m.author?.username || undefined,
      },
      attachments: m.attachments ?? [],
      mentions,
      isAtBot,
      reply: (input) =>
        doSend(scene, target, input, { msg_id: m.id, msg_seq: deps.seq.next(m.id) }),
    };
    // 展开运算会丢失 getter，这里重新挂上
    Object.defineProperty(ev, "stopped", { get: () => stopped });
    return ev;
  }

  if (t === "INTERACTION_CREATE") {
    const i = d as InteractionEventData;
    const scene: Scene = i.scene ?? (i.chat_type === 1 ? "group" : i.chat_type === 2 ? "c2c" : "guild");
    const userOpenid = scene === "group" ? i.group_member_openid : (i.user_openid ?? i.data?.resolved?.user_id);
    let acked = false;
    const eventId = p.id ?? "";
    const ev: InteractionEvent = {
      ...base,
      kind: "interaction",
      scene,
      interactionId: i.id,
      interactionType: i.type ?? i.data?.type ?? 0,
      buttonId: i.data?.resolved?.button_id,
      buttonData: i.data?.resolved?.button_data,
      userOpenid,
      groupOpenid: i.group_openid,
      timestamp: parseTime(i.timestamp),
      reply: (input) => {
        if (scene === "guild") return Promise.reject(new Error("暂不支持频道场景的回复"));
        const target = scene === "group" ? (i.group_openid ?? "") : (i.user_openid ?? "");
        return doSend(scene, target, input, { event_id: eventId, msg_seq: deps.seq.next(eventId) });
      },
      async ack(code = 0) {
        if (acked) return;
        acked = true;
        await deps.outbox.ack(i.id, code);
      },
      get acked() {
        return acked;
      },
    };
    Object.defineProperty(ev, "stopped", { get: () => stopped });
    Object.defineProperty(ev, "acked", { get: () => acked });
    return ev;
  }

  if (!t || t === "READY" || t === "RESUMED") return null;

  // 其余事件统一视为通知
  const scene: Scene = t.startsWith("GROUP_") ? "group" : t.startsWith("FRIEND_") || t.startsWith("C2C_") ? "c2c" : "guild";
  const groupOpenid: string | undefined = d.group_openid;
  const userOpenid: string | undefined = d.openid ?? d.user_openid ?? d.op_member_openid;
  const eventId = p.id ?? "";
  const ev: NoticeEvent = {
    ...base,
    kind: "notice",
    scene,
    groupOpenid,
    userOpenid,
    operatorOpenid: d.op_member_openid,
    timestamp: parseTime(d.timestamp),
    data: d,
    reply: (input) => {
      if (!NOTICE_REPLYABLE.has(t)) return Promise.reject(new Error(`${t} 事件不支持被动回复`));
      const s = scene === "group" ? "group" : "c2c";
      const target = s === "group" ? (groupOpenid ?? "") : (userOpenid ?? "");
      return doSend(s, target, input, { event_id: eventId, msg_seq: deps.seq.next(eventId) });
    },
  };
  Object.defineProperty(ev, "stopped", { get: () => stopped });
  return ev;
}

/** 去重键：同一 msg_id 可能被重复推送；同时开通 @ 消息和全量群消息时，同一条消息可能以两种事件各推一次 */
export function dedupKey(p: Payload): string {
  const d = (p.d ?? {}) as Record<string, any>;
  const idx = (d.message_scene?.ext as string[] | undefined)?.find((x) => x.startsWith("msg_idx="));
  const t = p.t === "GROUP_AT_MESSAGE_CREATE" || p.t === "GROUP_MESSAGE_CREATE" ? "GROUP_MESSAGE" : p.t;
  return `${t}:${d.id ?? p.id ?? ""}:${idx ?? ""}`;
}

/** 供面板和 HTTP 插件使用的可序列化视图 */
export function serializeEvent(e: BotEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {
    kind: e.kind,
    type: e.type,
    eventId: e.eventId,
    scene: e.scene,
    userOpenid: e.userOpenid,
    groupOpenid: e.groupOpenid,
    timestamp: e.timestamp,
    simulated: e.simulated,
  };
  if (e.kind === "message") {
    Object.assign(out, {
      messageId: e.messageId,
      content: e.content,
      author: e.author,
      attachments: e.attachments,
      isAtBot: e.isAtBot,
    });
  } else if (e.kind === "interaction") {
    Object.assign(out, {
      interactionId: e.interactionId,
      interactionType: e.interactionType,
      buttonId: e.buttonId,
      buttonData: e.buttonData,
    });
  } else {
    Object.assign(out, { operatorOpenid: e.operatorOpenid, data: e.data });
  }
  return out;
}

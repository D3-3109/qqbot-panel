// 从 QQ 消息里收集表情的图片和文字输入，以及续接式的多轮会话
import type { MessageAttachment, MessageEvent } from "#sdk";
import type { Token } from "./parse.ts";

export interface ImageRef {
  name: string;
  url: string;
}

export interface Collected {
  texts: string[];
  images: ImageRef[];
  names: string[];
}

/** QQ 头像地址，与 nonebot-plugin-uninfo 的 QQ 适配器相同 */
export function avatarUrl(appId: string, openid: string): string {
  return `https://q.qlogo.cn/qqapp/${encodeURIComponent(appId)}/${encodeURIComponent(openid)}/640`;
}

function imageUrls(list: MessageAttachment[] | undefined): string[] {
  return (list ?? [])
    .filter((a) => a?.url && (!a.content_type || a.content_type.startsWith("image")))
    .map((a) => (/^https?:\/\//i.test(a.url) ? a.url : `https://${a.url}`));
}

/** 本条消息的图片，以及被引用消息（message_type=103）的文字和图片 */
export function messageMedia(e: MessageEvent): { images: string[]; replyText: string; replyImages: string[] } {
  const d = (e.raw.d ?? {}) as Record<string, any>;
  let replyText = "";
  let replyImages: string[] = [];
  if (d.message_type === 103 && Array.isArray(d.msg_elements)) {
    const ext: unknown[] = d.message_scene?.ext ?? [];
    const ref = ext.find((x): x is string => typeof x === "string" && x.startsWith("ref_msg_idx="))?.slice("ref_msg_idx=".length);
    const el = d.msg_elements.find((x: any) => x?.msg_idx === ref) ?? (ref ? undefined : d.msg_elements[0]);
    if (el) {
      replyText = typeof el.content === "string" ? el.content : "";
      replyImages = imageUrls(el.attachments);
    }
  }
  return { images: imageUrls(e.attachments), replyText, replyImages };
}

export function senderImage(e: MessageEvent, appId: string): ImageRef {
  return { name: e.author.name ?? "", url: avatarUrl(appId, e.author.openid) };
}

/** 规则同原插件：@某人、"@+id" 用头像，"自己" 用发送者头像，"#名字" 指定图片名，其余为文字 */
export function collect(tokens: Token[], e: MessageEvent, appId: string): Collected {
  const out: Collected = { texts: [], images: [], names: [] };
  for (const t of tokens) {
    if (t.kind === "at") {
      const u = e.mentions.find((m) => (m.member_openid ?? m.user_openid ?? m.id) === t.id);
      if (u?.is_you) continue;
      out.images.push({ name: u?.username ?? "", url: avatarUrl(appId, t.id) });
    } else if (t.text.startsWith("@") && t.text.length > 1) {
      out.images.push({ name: "", url: avatarUrl(appId, t.text.slice(1)) });
    } else if (t.text === "自己") {
      out.images.push(senderImage(e, appId));
    } else if (t.text.startsWith("#")) {
      out.names.push(t.text.slice(1));
    } else if (t.text) {
      out.texts.push(t.text);
    }
  }
  return out;
}

export function applyNames(images: ImageRef[], names: string[]): void {
  names.forEach((n, i) => {
    if (images[i]) images[i].name = n;
  });
}

const MAX_DOWNLOAD = 10 * 1024 * 1024;

export async function download(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`下载图片失败 HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_DOWNLOAD) throw new Error("图片超过 10MB");
  return buf;
}

type Ask = (cur: MessageEvent, ms: number) => Promise<MessageEvent | null>;

interface Pending {
  resolve(e: MessageEvent | null): void;
  setYield(fn: () => void): void;
}

/**
 * 续接式会话。处理函数等待下一条消息时，当前事件的分发先结束（调试台不会卡住）；
 * 同一用户的下一条消息到来后，它的分发会等处理函数再次等待或结束，回复因此记在新消息上。
 */
export class Sessions {
  private readonly map = new Map<string, Pending>();
  private readonly onError: (err: unknown) => void;

  constructor(onError: (err: unknown) => void) {
    this.onError = onError;
  }

  static key(e: MessageEvent): string {
    return `${e.scene}:${e.groupOpenid ?? ""}:${e.author.openid}`;
  }

  /** 返回的 Promise 在 fn 第一次等待或结束时完成 */
  start(fn: (ask: Ask) => Promise<void>): Promise<void> {
    return new Promise<void>((firstYield) => {
      let yieldTurn = firstYield;
      const ask: Ask = (cur, ms) =>
        new Promise((resolve) => {
          const key = Sessions.key(cur);
          this.map.get(key)?.resolve(null);
          const timer = setTimeout(() => {
            if (this.map.get(key) === entry) this.map.delete(key);
            resolve(null);
          }, ms);
          const entry: Pending = {
            resolve: (ev) => {
              clearTimeout(timer);
              resolve(ev);
            },
            setYield: (y) => {
              yieldTurn = y;
            },
          };
          this.map.set(key, entry);
          yieldTurn();
        });
      fn(ask)
        .catch(this.onError)
        .finally(() => yieldTurn());
    });
  }

  /** 有会话在等这个用户时交给它，返回该轮处理完成的 Promise */
  offer(e: MessageEvent): Promise<void> | null {
    const key = Sessions.key(e);
    const entry = this.map.get(key);
    if (!entry) return null;
    this.map.delete(key);
    return new Promise<void>((y) => {
      entry.setYield(y);
      entry.resolve(e);
    });
  }

  clear(): void {
    for (const p of this.map.values()) p.resolve(null);
    this.map.clear();
  }
}

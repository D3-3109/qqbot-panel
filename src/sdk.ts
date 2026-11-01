// 插件 SDK：插件通过 `import { definePlugin } from "#sdk"` 使用
import type { Logger } from "./logger.ts";
import type { QQApi } from "./qq/api.ts";
import type {
  FileType,
  KeyboardPayload,
  MessageAttachment,
  Payload,
  QQUser,
  SendMessageBody,
  SendMessageResult,
} from "./qq/types.ts";

export type { Logger, KeyboardPayload, MessageAttachment, Payload, SendMessageBody, SendMessageResult, FileType };

export type Scene = "c2c" | "group" | "guild";

export interface ReplyOptions {
  /** 纯文本 */
  content?: string;
  /** Markdown 正文（msg_type=2，需要平台开通 Markdown 权限） */
  markdown?: string;
  /** 消息按钮 */
  keyboard?: KeyboardPayload;
  /** 图片 URL 或图片二进制，会先调用富媒体上传接口拿 file_info。二进制直传最大 5MB */
  image?: string | Uint8Array;
  /** 其他富媒体：1 图片 2 视频 3 语音 4 文件。url 和 data 二选一；name 为文件名，不填时按内容推断 */
  media?: { type: FileType; url?: string; data?: Uint8Array; name?: string };
  /** 引用回复的消息 ref_idx（REFIDX_xxx） */
  reference?: string;
  /** 直接覆盖请求体字段 */
  raw?: Partial<SendMessageBody>;
}

export type ReplyInput = string | ReplyOptions;

interface BaseEvent {
  /** 原始事件类型，如 C2C_MESSAGE_CREATE */
  type: string;
  /** 顶层事件 id */
  eventId: string;
  scene: Scene;
  /** 单聊为用户 openid，群聊为群成员 openid */
  userOpenid?: string;
  groupOpenid?: string;
  /** 毫秒时间戳 */
  timestamp: number;
  raw: Payload;
  /** 来自面板调试台的模拟事件，回复不会真正发出 */
  simulated: boolean;
  /** 回复：消息事件走 msg_id 被动回复，其余事件走 event_id 或主动消息 */
  reply(input: ReplyInput): Promise<SendMessageResult>;
  /** 阻止后续插件继续处理该事件 */
  stopPropagation(): void;
  readonly stopped: boolean;
}

export interface MessageEvent extends BaseEvent {
  kind: "message";
  messageId: string;
  /** 去掉首尾空白后的文本 */
  content: string;
  rawContent: string;
  /** role 仅群聊有：member / admin / owner；name 为平台推送的昵称，可能为空 */
  author: { openid: string; role?: string; unionOpenid?: string; name?: string };
  attachments: MessageAttachment[];
  mentions: QQUser[];
  /** 群聊中 @ 机器人的消息 */
  isAtBot: boolean;
}

export interface CommandEvent extends MessageEvent {
  command: string;
  prefix: string;
  args: string[];
  /** 命令名之后的原始文本 */
  argText: string;
}

export interface InteractionEvent extends BaseEvent {
  kind: "interaction";
  interactionId: string;
  /** 11 消息按钮 12 单聊快捷菜单 …… */
  interactionType: number;
  buttonId?: string;
  buttonData?: string;
  /** 回应互动事件；不调用时框架会在处理结束后自动回应 code=0 */
  ack(code?: number): Promise<void>;
  readonly acked: boolean;
}

export interface NoticeEvent extends BaseEvent {
  kind: "notice";
  /** 操作者 openid，如拉机器人进群的成员 */
  operatorOpenid?: string;
  data: Record<string, unknown>;
}

export type BotEvent = MessageEvent | InteractionEvent | NoticeEvent;

export interface EventMap {
  message: MessageEvent;
  "message.c2c": MessageEvent;
  "message.group": MessageEvent;
  interaction: InteractionEvent;
  notice: NoticeEvent;
  /** 所有 op=0 的原始推送，包括框架未归一化的事件 */
  raw: Payload;
}

export type EventName = keyof EventMap;

export interface ConfigField {
  type: "string" | "secret" | "text" | "number" | "boolean" | "select";
  label?: string;
  description?: string;
  default?: unknown;
  options?: string[];
}

export interface CommandOptions {
  description?: string;
  usage?: string;
  aliases?: string[];
  /** 限定可用场景，默认全部 */
  scenes?: Scene[];
  /** 群聊中是否必须 @ 机器人才触发。不填时跟随全局设置；面板里的按命令设置优先级最高 */
  groupRequireAt?: boolean;
}

export type CommandHandler = (e: CommandEvent) => unknown;

export interface PluginStorage {
  get<T = unknown>(key: string): T | undefined;
  get<T = unknown>(key: string, fallback: T): T;
  set(key: string, value: unknown): void;
  delete(key: string): boolean;
  keys(): string[];
}

export interface PluginRequest {
  method: string;
  path: string;
  params: Record<string, string>;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

/** 返回普通值时序列化为 JSON；返回 httpResponse(...) 可自定义状态码、响应头和正文 */
export type PluginRouteHandler = (req: PluginRequest) => unknown;

export class PluginHttpResponse {
  readonly body: unknown;
  readonly status: number;
  readonly headers: Record<string, string>;

  constructor(body: unknown, status = 200, headers: Record<string, string> = {}) {
    this.body = body;
    this.status = status;
    this.headers = headers;
  }
}

export function httpResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): PluginHttpResponse {
  return new PluginHttpResponse(body, init.status, init.headers);
}

export interface SendTarget {
  scene: "c2c" | "group";
  /** 用户 openid 或群 openid */
  target: string;
  /** 填写后作为被动回复发送，msg_seq 由框架自动递增 */
  msgId?: string;
  eventId?: string;
}

export interface BotHandle {
  readonly appId: string;
  /** 底层 OpenAPI 客户端，可调用任意接口 */
  readonly api: QQApi;
  /** 主动消息，受平台主动消息额度限制 */
  send(to: SendTarget, input: ReplyInput): Promise<SendMessageResult>;
}

export interface CommandInfo {
  name: string;
  aliases: string[];
  description?: string;
  usage?: string;
  plugin: string;
  scenes?: Scene[];
  /** 插件声明的群聊 @ 要求 */
  groupRequireAt?: boolean;
}

export interface PluginContext<C = Record<string, unknown>> {
  readonly id: string;
  readonly config: C;
  readonly logger: Logger;
  readonly storage: PluginStorage;
  readonly bot: BotHandle;
  readonly dataDir: string;
  command(name: string | string[], handler: CommandHandler): void;
  command(name: string | string[], options: CommandOptions, handler: CommandHandler): void;
  on<K extends EventName>(event: K, handler: (e: EventMap[K]) => unknown): void;
  /** 注册 HTTP 路由，挂载在 /p/<插件id><path>；默认需要面板登录，public=true 时公开 */
  route(method: string, path: string, handler: PluginRouteHandler, options?: { public?: boolean }): void;
  setInterval(fn: () => unknown, ms: number): void;
  setTimeout(fn: () => unknown, ms: number): void;
  /** 插件卸载或重载前调用 */
  onUnload(fn: () => unknown): void;
  listCommands(): CommandInfo[];
}

export interface PluginDefinition<C = Record<string, unknown>> {
  name?: string;
  version?: string;
  description?: string;
  author?: string;
  /** 数字越小越先处理，默认 100 */
  priority?: number;
  config?: Record<string, ConfigField>;
  setup(ctx: PluginContext<C>): unknown;
}

export function definePlugin<C = Record<string, unknown>>(def: PluginDefinition<C>): PluginDefinition<C> {
  return def;
}

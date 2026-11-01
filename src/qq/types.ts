// 协议数据结构，参考 https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/payload.html

export const OpCode = {
  Dispatch: 0,
  Heartbeat: 1,
  Identify: 2,
  Resume: 6,
  Reconnect: 7,
  InvalidSession: 9,
  Hello: 10,
  HeartbeatAck: 11,
  HttpCallbackAck: 12,
  CallbackValidation: 13,
} as const;

export interface Payload<D = unknown> {
  id?: string;
  op: number;
  d?: D;
  s?: number;
  t?: string;
}

export const Intents = {
  GUILDS: 1 << 0,
  GUILD_MEMBERS: 1 << 1,
  GUILD_MESSAGES: 1 << 9,
  GUILD_MESSAGE_REACTIONS: 1 << 10,
  DIRECT_MESSAGE: 1 << 12,
  GROUP_AND_C2C_EVENT: 1 << 25,
  INTERACTION: 1 << 26,
  MESSAGE_AUDIT: 1 << 27,
  FORUMS_EVENT: 1 << 28,
  AUDIO_ACTION: 1 << 29,
  PUBLIC_GUILD_MESSAGES: 1 << 30,
} as const;

export type IntentName = keyof typeof Intents;

export function intentsToBits(names: readonly string[]): number {
  let bits = 0;
  for (const n of names) {
    const v = Intents[n as IntentName];
    if (v !== undefined) bits |= v;
  }
  // 1 << 30 在 JS 位运算里仍为正数，>>> 0 保证无符号
  return bits >>> 0;
}

export interface QQUser {
  id?: string;
  username?: string;
  bot?: boolean;
  user_openid?: string;
  member_openid?: string;
  union_openid?: string;
  member_role?: "member" | "admin" | "owner";
  /** mentions 中表示被 @ 的是当前机器人 */
  is_you?: boolean;
}

export interface MessageAttachment {
  url: string;
  filename?: string;
  content_type?: string;
  size?: number;
  width?: number;
  height?: number;
  voice_wav_url?: string;
  asr_refer_text?: string;
}

export interface MessageScene {
  source?: string;
  ext?: string[];
}

/** C2C_MESSAGE_CREATE / GROUP_AT_MESSAGE_CREATE / GROUP_MESSAGE_CREATE 的 d */
export interface MessageEventData {
  id: string;
  author: QQUser;
  content: string;
  timestamp: string;
  group_openid?: string;
  message_type?: number;
  message_scene?: MessageScene;
  attachments?: MessageAttachment[];
  mentions?: QQUser[];
  [k: string]: unknown;
}

/** INTERACTION_CREATE 的 d */
export interface InteractionEventData {
  id: string;
  type: number;
  scene?: "c2c" | "group" | "guild";
  chat_type?: number;
  timestamp?: string;
  guild_id?: string;
  channel_id?: string;
  user_openid?: string;
  group_openid?: string;
  group_member_openid?: string;
  data?: {
    type?: number;
    resolved?: {
      button_data?: string;
      button_id?: string;
      user_id?: string;
      feature_id?: string;
      message_id?: string;
      [k: string]: unknown;
    };
  };
  [k: string]: unknown;
}

export interface MarkdownPayload {
  content: string;
}

export interface KeyboardButton {
  id: string;
  render_data: { label: string; visited_label?: string; style?: number };
  action: {
    type: 0 | 1 | 2;
    data: string;
    permission?: { type: number; specify_user_ids?: string[]; specify_role_ids?: string[] };
    unsupport_tips?: string;
    enter?: boolean;
    reply?: boolean;
    modal?: { content: string; confirm_text?: string; cancel_text?: string };
  };
  group_id?: string;
}

export interface KeyboardPayload {
  id?: string;
  content?: { rows: { buttons: KeyboardButton[] }[] };
}

/** /v2/users/{openid}/messages 与 /v2/groups/{openid}/messages 的请求体 */
export interface SendMessageBody {
  msg_type: number;
  content?: string;
  markdown?: MarkdownPayload;
  keyboard?: KeyboardPayload;
  media?: { file_info: string };
  card?: unknown;
  message_reference?: { message_id: string };
  msg_id?: string;
  event_id?: string;
  msg_seq?: number;
  is_wakeup?: boolean;
  [k: string]: unknown;
}

export interface SendMessageResult {
  id: string;
  timestamp: string;
  ext_info?: { ref_idx?: string };
}

export interface UploadResult {
  file_uuid: string;
  file_info: string;
  ttl: number;
  id?: string;
}

/** 1 图片 2 视频 3 语音 4 文件 */
export type FileType = 1 | 2 | 3 | 4;

/** 设置群成员禁言的单项操作，见 v2_groups_group_openid_restrict_chat_setting.post */
export interface GroupMuteOp {
  /** add 增加禁言，update 更新到期时间，del 解除禁言 */
  op: "add" | "update" | "del";
  member_openid: string;
  /** RFC3339 到期时间，最长 30 天；op=del 时传空串表示立即解除 */
  mute_expire_at?: string;
}

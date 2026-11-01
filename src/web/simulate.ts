// 调试台：构造与平台推送结构一致的模拟事件
import { randomBytes } from "node:crypto";
import type { Payload } from "../qq/types.ts";

export interface SimulateInput {
  kind?: "message" | "interaction" | "notice" | "raw";
  scene?: "c2c" | "group";
  content?: string;
  userOpenid?: string;
  groupOpenid?: string;
  role?: "member" | "admin" | "owner";
  /** 群聊消息是否 @ 机器人，默认 true；false 时模拟全量群消息 GROUP_MESSAGE_CREATE */
  atBot?: boolean;
  buttonId?: string;
  buttonData?: string;
  noticeType?: string;
  raw?: Payload;
}

const rid = (p: string) => `${p}${randomBytes(8).toString("hex").toUpperCase()}`;

export function buildSimulatedPayload(input: SimulateInput): Payload {
  const user = input.userOpenid || "SIM_USER_OPENID";
  const group = input.groupOpenid || "SIM_GROUP_OPENID";
  const scene = input.scene ?? "c2c";
  const now = new Date().toISOString();
  const eventId = rid("SIM_EVT_");

  switch (input.kind ?? "message") {
    case "raw":
      if (!input.raw || typeof input.raw !== "object") throw new Error("raw 需要是事件 JSON");
      return { id: eventId, ...input.raw, op: 0 };
    case "interaction":
      return {
        op: 0,
        id: eventId,
        t: "INTERACTION_CREATE",
        d: {
          id: rid("SIM_ITA_"),
          type: 11,
          scene,
          chat_type: scene === "group" ? 1 : 2,
          timestamp: now,
          ...(scene === "group" ? { group_openid: group, group_member_openid: user } : { user_openid: user }),
          data: { type: 11, resolved: { button_id: input.buttonId ?? "1", button_data: input.buttonData ?? "" } },
          version: 1,
        },
      };
    case "notice": {
      const t = input.noticeType || (scene === "group" ? "GROUP_ADD_ROBOT" : "FRIEND_ADD");
      const ts = Math.floor(Date.now() / 1000);
      const d = t.startsWith("GROUP_")
        ? { timestamp: ts, group_openid: group, op_member_openid: user }
        : { timestamp: ts, openid: user };
      return { op: 0, id: eventId, t, d };
    }
    default: {
      const msgId = rid("SIM_MSG_");
      const ext = [`msg_idx=REFIDX_${randomBytes(6).toString("hex")}`];
      if (scene === "group" && input.atBot === false) {
        return {
          op: 0,
          id: `GROUP_MESSAGE_CREATE:${eventId}`,
          t: "GROUP_MESSAGE_CREATE",
          d: {
            id: msgId,
            author: { id: user, member_openid: user, member_role: input.role ?? "member", union_openid: "" },
            content: input.content ?? "",
            group_id: group,
            group_openid: group,
            mentions: [],
            message_type: 0,
            timestamp: now,
            message_scene: { source: "default", ext },
          },
        };
      }
      if (scene === "group") {
        return {
          op: 0,
          id: eventId,
          t: "GROUP_AT_MESSAGE_CREATE",
          d: {
            id: msgId,
            author: { id: user, member_openid: user, member_role: input.role ?? "member", union_openid: "" },
            // 平台会去掉 @机器人 本身，通常保留一个前导空格
            content: ` ${input.content ?? ""}`,
            group_openid: group,
            message_type: 0,
            timestamp: now,
            message_scene: { source: "default", ext },
          },
        };
      }
      return {
        op: 0,
        id: eventId,
        t: "C2C_MESSAGE_CREATE",
        d: {
          id: msgId,
          author: { id: user, user_openid: user, union_openid: "" },
          content: input.content ?? "",
          message_type: 0,
          timestamp: now,
          message_scene: { source: "default", ext },
        },
      };
    }
  }
}

// WebSocket 网关客户端，见 https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html
import { EventEmitter } from "node:events";
import type { Logger } from "../logger.ts";
import type { QQApi } from "./api.ts";
import type { TokenManager } from "./token.ts";
import { OpCode, type Payload } from "./types.ts";

export type GatewayStatus = "idle" | "connecting" | "identifying" | "ready" | "reconnecting" | "stopped" | "fatal";

export interface GatewayOptions {
  api: QQApi;
  token: TokenManager;
  intents: number;
  shard?: [number, number];
  logger: Logger;
  /** 覆盖网关地址，测试用 */
  urlOverride?: string;
  WebSocketImpl?: typeof WebSocket;
}

// 这些关闭码不允许重连，需人工处理（权限、封禁、参数错误）
const FATAL_CLOSE_CODES = new Set([4001, 4002, 4010, 4011, 4012, 4013, 4014, 4914, 4915]);
// 这些关闭码 session 已失效，只能重新 Identify
const NO_RESUME_CLOSE_CODES = new Set([4006, 4007]);

export interface GatewayState {
  status: GatewayStatus;
  sessionId: string | null;
  seq: number | null;
  shard: [number, number];
  botUser: { id?: string; username?: string } | null;
  lastHeartbeatAck: number | null;
  lastError: string | null;
  reconnects: number;
  connectedAt: number | null;
}

/**
 * 事件：
 *  - dispatch (payload)  收到 op 0
 *  - status (GatewayStatus)
 */
export class Gateway extends EventEmitter {
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private awaitingAck = false;
  private stopped = true;
  private attempt = 0;
  private readonly opts: GatewayOptions;
  readonly state: GatewayState;

  constructor(opts: GatewayOptions) {
    super();
    this.opts = opts;
    this.state = {
      status: "idle",
      sessionId: null,
      seq: null,
      shard: opts.shard ?? [0, 1],
      botUser: null,
      lastHeartbeatAck: null,
      lastError: null,
      reconnects: 0,
      connectedAt: null,
    };
  }

  private setStatus(s: GatewayStatus): void {
    if (this.state.status === s) return;
    this.state.status = s;
    this.emit("status", s);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, "stop");
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    this.setStatus("stopped");
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.setStatus(this.state.sessionId ? "reconnecting" : "connecting");
    let url: string;
    try {
      url = this.opts.urlOverride ?? (await this.opts.api.gateway()).url;
    } catch (err) {
      this.state.lastError = (err as Error).message;
      this.opts.logger.error("获取网关地址失败", err);
      this.scheduleReconnect();
      return;
    }
    if (this.stopped) return;
    const WS = this.opts.WebSocketImpl ?? WebSocket;
    this.opts.logger.info(`连接网关 ${url}`);
    const ws = new WS(url);
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      if (this.ws !== ws) return;
      this.onMessage(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString());
    });
    ws.addEventListener("close", (ev) => {
      if (this.ws !== ws) return;
      this.onClose(ev.code, ev.reason);
    });
    ws.addEventListener("error", () => {
      if (this.ws !== ws) return;
      this.state.lastError = "WebSocket error";
    });
  }

  private send(p: Payload): void {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(p));
  }

  private onMessage(raw: string): void {
    let p: Payload<any>;
    try {
      p = JSON.parse(raw);
    } catch {
      this.opts.logger.warn("网关消息不是合法 JSON", raw.slice(0, 200));
      return;
    }
    if (typeof p.s === "number") this.state.seq = p.s;
    switch (p.op) {
      case OpCode.Hello:
        void this.onHello(p.d?.heartbeat_interval ?? 45_000);
        break;
      case OpCode.Dispatch:
        this.onDispatch(p);
        break;
      case OpCode.HeartbeatAck:
        this.awaitingAck = false;
        this.state.lastHeartbeatAck = Date.now();
        break;
      case OpCode.Heartbeat:
        this.send({ op: OpCode.Heartbeat, d: this.state.seq });
        break;
      case OpCode.Reconnect:
        this.opts.logger.info("网关要求重连 (op 7)");
        this.reconnectNow(true);
        break;
      case OpCode.InvalidSession:
        this.opts.logger.warn("会话无效 (op 9)，将重新鉴权");
        this.state.sessionId = null;
        this.state.seq = null;
        this.reconnectNow(false);
        break;
      default:
        this.opts.logger.debug(`未处理的 op ${p.op}`);
    }
  }

  private async onHello(interval: number): Promise<void> {
    this.setStatus("identifying");
    let token: string;
    try {
      token = await this.opts.token.authHeader();
    } catch (err) {
      this.state.lastError = (err as Error).message;
      this.opts.logger.error("鉴权失败，无法获取 AccessToken", err);
      this.ws?.close(4000, "token");
      return;
    }
    if (this.state.sessionId && this.state.seq !== null) {
      this.opts.logger.info(`尝试恢复会话 ${this.state.sessionId} seq=${this.state.seq}`);
      this.send({ op: OpCode.Resume, d: { token, session_id: this.state.sessionId, seq: this.state.seq } });
    } else {
      this.send({
        op: OpCode.Identify,
        d: {
          token,
          intents: this.opts.intents,
          shard: this.state.shard,
          properties: { $os: process.platform, $browser: "qqbot-panel", $device: "qqbot-panel" },
        },
      });
    }
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.awaitingAck = false;
    this.heartbeatTimer = setInterval(() => {
      if (this.awaitingAck) {
        this.opts.logger.warn("心跳超时未收到 ACK，重连");
        this.reconnectNow(true);
        return;
      }
      this.awaitingAck = true;
      this.send({ op: OpCode.Heartbeat, d: this.state.seq });
    }, interval);
  }

  private onDispatch(p: Payload<any>): void {
    if (p.t === "READY") {
      this.state.sessionId = p.d?.session_id ?? null;
      this.state.botUser = p.d?.user ?? null;
      this.state.connectedAt = Date.now();
      this.state.lastError = null;
      this.attempt = 0;
      this.setStatus("ready");
      this.opts.logger.info(`网关就绪，机器人 ${p.d?.user?.username ?? ""} session=${this.state.sessionId}`);
      return;
    }
    if (p.t === "RESUMED") {
      this.state.lastError = null;
      this.attempt = 0;
      this.setStatus("ready");
      this.opts.logger.info("会话已恢复");
      return;
    }
    this.emit("dispatch", p);
  }

  private onClose(code: number, reason: string): void {
    this.clearTimers();
    this.ws = null;
    if (this.stopped) return;
    const msg = `网关连接关闭 code=${code}${reason ? ` reason=${reason}` : ""}`;
    this.state.lastError = msg;
    if (FATAL_CLOSE_CODES.has(code)) {
      this.opts.logger.error(`${msg}，该错误不可自动恢复，请检查 intents 权限或机器人状态`);
      this.stopped = true;
      this.setStatus("fatal");
      return;
    }
    if (NO_RESUME_CLOSE_CODES.has(code) || (code >= 4900 && code <= 4913)) {
      this.state.sessionId = null;
      this.state.seq = null;
    }
    this.opts.logger.warn(msg);
    this.scheduleReconnect();
  }

  private reconnectNow(keepSession: boolean): void {
    if (!keepSession) {
      this.state.sessionId = null;
      this.state.seq = null;
    }
    const ws = this.ws;
    this.clearTimers();
    this.ws = null;
    try {
      ws?.close(4000, "reconnect");
    } catch {
      /* ignore */
    }
    this.scheduleReconnect(500);
  }

  private scheduleReconnect(fixedDelay?: number): void {
    if (this.stopped) return;
    this.setStatus("reconnecting");
    this.state.reconnects++;
    const delay = fixedDelay ?? Math.min(60_000, 1000 * 2 ** Math.min(this.attempt, 6)) + Math.random() * 500;
    this.attempt++;
    this.opts.logger.info(`${Math.round(delay / 1000)}s 后重连网关`);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }
}

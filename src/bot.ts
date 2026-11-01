// 运行时：把配置、OpenAPI、网关、Webhook、插件和分发器串起来
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { ConfigManager, type Paths } from "./config.ts";
import { Dispatcher, type DispatchTrace } from "./dispatcher.ts";
import { buildBody, dedupKey, normalize, SeqTracker, serializeEvent, type Outbox } from "./events.ts";
import { LogHub, type Logger } from "./logger.ts";
import { HttpPluginRunner } from "./plugins/http.ts";
import { PluginManager } from "./plugins/manager.ts";
import { assertFileDataSize, QQApi } from "./qq/api.ts";
import { Gateway } from "./qq/gateway.ts";
import { TokenManager } from "./qq/token.ts";
import { intentsToBits, type FileType, type Payload, type SendMessageBody, type SendMessageResult } from "./qq/types.ts";
import { handleWebhook, type WebhookResult } from "./qq/webhook.ts";
import type { BotHandle, ReplyInput, SendTarget } from "./sdk.ts";

export interface EventRecord {
  id: number;
  time: number;
  source: "websocket" | "webhook" | "simulator";
  type: string;
  summary: Record<string, unknown> | null;
  raw: Payload;
  trace?: DispatchTrace;
  /** 处理该事件时发出的回复 */
  replies: SentRecord[];
}

export interface SentRecord {
  id: number;
  time: number;
  scene: string;
  target: string;
  body: SendMessageBody;
  simulated: boolean;
  result?: SendMessageResult;
  error?: string;
}

export interface SimMedia {
  type: FileType;
  name: string;
  data: Uint8Array;
  time: number;
}

/**
 * 事件：
 *  - event (EventRecord)
 *  - sent (SentRecord)
 *  - status ()
 *  - plugins ()
 */
export class BotRuntime extends EventEmitter {
  readonly logs: LogHub;
  readonly config: ConfigManager;
  readonly log: Logger;
  readonly plugins: PluginManager;
  readonly http: HttpPluginRunner;
  readonly dispatcher: Dispatcher;
  readonly startedAt = Date.now();
  token!: TokenManager;
  api!: QQApi;
  gateway: Gateway | null = null;

  private readonly seq = new SeqTracker();
  private readonly seen = new Map<string, number>();
  private eventSeq = 0;
  private sentSeq = 0;
  readonly recentEvents: EventRecord[] = [];
  readonly recentSent: SentRecord[] = [];
  readonly counters = { events: 0, messages: 0, sent: 0, sendErrors: 0, webhookRequests: 0, webhookRejected: 0 };
  botInfo: { id?: string; username?: string; avatar?: string } | null = null;
  lastWebhookAt: number | null = null;

  constructor(paths: Paths, opts: { fetchImpl?: typeof fetch; WebSocketImpl?: typeof WebSocket } = {}) {
    super();
    this.setMaxListeners(100);
    this.logs = new LogHub();
    this.config = new ConfigManager(paths);
    this.logs.level = this.config.get().logLevel;
    this.log = this.logs.logger("bot");
    this.fetchImpl = opts.fetchImpl;
    this.WebSocketImpl = opts.WebSocketImpl;
    this.buildClients();

    const self = this;
    const handle: BotHandle = {
      get appId() {
        return self.config.get().bot.appId;
      },
      get api() {
        return self.api;
      },
      send: (to, input) => this.sendActive(to, input),
    };
    this.http = new HttpPluginRunner(this.logs.logger("http-plugin"), opts.fetchImpl);
    this.plugins = new PluginManager({
      dir: paths.pluginsDir,
      dataDir: paths.dataDir,
      config: this.config,
      logs: this.logs,
      bot: handle,
    });
    this.plugins.onChange = () => this.emit("plugins");
    this.dispatcher = new Dispatcher({
      plugins: this.plugins,
      http: this.http,
      config: this.config,
      log: this.logs.logger("dispatch"),
    });
  }

  private readonly fetchImpl: typeof fetch | undefined;
  private readonly WebSocketImpl: typeof WebSocket | undefined;

  private buildClients(): void {
    const b = this.config.get().bot;
    this.token?.stop();
    this.token = new TokenManager({
      appId: b.appId,
      secret: b.secret,
      tokenUrl: b.tokenUrl,
      logger: this.logs.logger("token"),
      fetchImpl: this.fetchImpl,
    });
    this.api = new QQApi({ baseUrl: b.apiBase, token: this.token, logger: this.logs.logger("api"), fetchImpl: this.fetchImpl });
  }

  get credentialsReady(): boolean {
    const b = this.config.get().bot;
    return !!(b.appId && b.secret);
  }

  async start(): Promise<void> {
    await this.plugins.loadAll();
    if (this.config.get().hotReload) this.plugins.watch();
    await this.connect();
  }

  /** 根据当前配置（重新）建立与平台的连接 */
  async connect(): Promise<void> {
    this.gateway?.stop();
    this.gateway?.removeAllListeners();
    this.gateway = null;
    this.buildClients();
    const b = this.config.get().bot;
    if (!this.credentialsReady) {
      this.log.warn("尚未配置 AppID / AppSecret，请在控制面板「连接设置」中填写");
      this.emit("status");
      return;
    }
    this.api
      .me()
      .then((me) => {
        this.botInfo = me;
        this.log.info(`机器人身份: ${me.username} (${me.id})`);
        this.emit("status");
      })
      .catch((err) => this.log.warn("获取机器人信息失败", err));

    if (b.mode === "websocket") {
      const gw = new Gateway({
        api: this.api,
        token: this.token,
        intents: intentsToBits(b.intents),
        logger: this.logs.logger("gateway"),
        WebSocketImpl: this.WebSocketImpl,
      });
      gw.on("dispatch", (p: Payload) => void this.ingest(p, "websocket"));
      gw.on("status", () => this.emit("status"));
      this.gateway = gw;
      gw.start();
    } else if (b.mode === "webhook") {
      this.log.info("Webhook 模式：等待平台推送到 /webhook");
    } else {
      this.log.info("连接已关闭（mode=none），仅面板与模拟器可用");
    }
    this.emit("status");
  }

  /** 处理 Webhook HTTP 请求 */
  handleWebhook(headers: Record<string, string | string[] | undefined>, rawBody: Buffer): WebhookResult {
    const b = this.config.get().bot;
    this.counters.webhookRequests++;
    const result = handleWebhook({
      secret: b.secret,
      appId: b.appId,
      headers,
      rawBody,
      verifySignature: b.verifySignature,
    });
    if (result.status >= 400) {
      this.counters.webhookRejected++;
      this.log.warn(`Webhook 请求被拒绝: ${result.note ?? result.status}`);
    } else if (result.note) {
      this.log.info(`Webhook: ${result.note}`);
    }
    if (result.dispatch) {
      this.lastWebhookAt = Date.now();
      if (b.mode !== "webhook") this.log.debug("当前不是 webhook 模式，但仍处理收到的事件");
      void this.ingest(result.dispatch, "webhook");
    }
    return result;
  }

  private realOutbox(): Outbox {
    return {
      send: (scene, target, body) => (scene === "c2c" ? this.api.sendC2C(target, body) : this.api.sendGroup(target, body)),
      upload: (scene, target, type, src) => {
        if ("url" in src) {
          return scene === "c2c" ? this.api.uploadC2C(target, type, src.url) : this.api.uploadGroup(target, type, src.url);
        }
        return scene === "c2c"
          ? this.api.uploadC2CData(target, type, src.data, src.name)
          : this.api.uploadGroupData(target, type, src.data, src.name);
      },
      ack: async (id, code) => {
        await this.api.ackInteraction(id, code);
      },
    };
  }

  /** 调试台里插件发出的二进制富媒体，只在内存里保留最近一批，供面板预览 */
  private readonly simMedia = new Map<string, SimMedia>();

  getSimMedia(id: string): SimMedia | undefined {
    return this.simMedia.get(id);
  }

  private simOutbox(): Outbox {
    return {
      send: async (_scene, _target, _body) => ({ id: `SIM_${Date.now()}`, timestamp: new Date().toISOString() }),
      upload: async (_s, _t, type, src) => {
        if ("url" in src) return { file_info: `SIM_FILE:${src.url}` };
        // 和真实上传一样检查大小，免得调试台能发、上线后发不出去
        assertFileDataSize(src.data);
        const id = randomBytes(8).toString("hex");
        this.simMedia.set(id, { type, name: src.name, data: src.data, time: Date.now() });
        let bytes = 0;
        for (const m of this.simMedia.values()) bytes += m.data.byteLength;
        // Map 按插入顺序遍历，先淘汰最早的
        for (const [k, m] of this.simMedia) {
          if (this.simMedia.size <= 60 && bytes <= 64 * 1024 * 1024) break;
          bytes -= m.data.byteLength;
          this.simMedia.delete(k);
        }
        return { file_info: `SIM_MEDIA:${type}:${id}` };
      },
      ack: async (id, code) => {
        this.log.info(`[模拟] 回应互动事件 ${id} code=${code}`);
      },
    };
  }

  private recordSent(info: { scene: string; target: string; body: SendMessageBody; result?: SendMessageResult; error?: string }, simulated: boolean): SentRecord {
    const rec: SentRecord = { id: ++this.sentSeq, time: Date.now(), simulated, ...info };
    this.recentSent.push(rec);
    if (this.recentSent.length > 300) this.recentSent.splice(0, this.recentSent.length - 300);
    if (!simulated) {
      if (info.error) this.counters.sendErrors++;
      else this.counters.sent++;
    }
    this.emit("sent", rec);
    return rec;
  }

  private isDuplicate(p: Payload): boolean {
    const key = dedupKey(p);
    const now = Date.now();
    if (this.seen.has(key)) return true;
    this.seen.set(key, now);
    if (this.seen.size > 5000) {
      for (const [k, t] of this.seen) if (now - t > 600_000) this.seen.delete(k);
    }
    return false;
  }

  /** 统一入口：网关、Webhook、模拟器的事件都从这里进入 */
  async ingest(p: Payload, source: EventRecord["source"]): Promise<EventRecord | null> {
    const simulated = source === "simulator";
    if (!simulated && this.isDuplicate(p)) {
      this.log.debug(`忽略重复事件 ${p.t} ${p.id ?? ""}`);
      return null;
    }
    // 概览统计只算平台真实推送的事件
    if (!simulated) this.counters.events++;
    const replies: SentRecord[] = [];
    const ev = normalize(p, {
      outbox: simulated ? this.simOutbox() : this.realOutbox(),
      seq: this.seq,
      simulated,
      onSent: (info) => replies.push(this.recordSent(info, simulated)),
    });
    if (ev?.kind === "message" && !simulated) this.counters.messages++;
    const rec: EventRecord = {
      id: ++this.eventSeq,
      time: Date.now(),
      source,
      type: p.t ?? `op${p.op}`,
      summary: ev ? serializeEvent(ev) : null,
      raw: p,
      replies,
    };
    this.recentEvents.push(rec);
    if (this.recentEvents.length > 300) this.recentEvents.splice(0, this.recentEvents.length - 300);
    if (ev) {
      try {
        rec.trace = await this.dispatcher.dispatch(ev);
      } catch (err) {
        this.log.error("分发事件失败", err);
      }
    }
    this.emit("event", rec);
    return rec;
  }

  /** 不带 msgId / eventId 时为主动消息，受平台主动消息额度限制 */
  async sendActive(to: SendTarget, input: ReplyInput): Promise<SendMessageResult> {
    const outbox = this.realOutbox();
    const body = await buildBody(input, to.scene, to.target, outbox);
    const ref = to.msgId ?? to.eventId;
    if (ref) {
      if (to.msgId) body.msg_id = to.msgId;
      else body.event_id = to.eventId;
      body.msg_seq ??= this.seq.next(ref);
    }
    try {
      const result = await outbox.send(to.scene, to.target, body);
      this.recordSent({ scene: to.scene, target: to.target, body, result }, false);
      return result;
    } catch (err) {
      this.recordSent({ scene: to.scene, target: to.target, body, error: (err as Error).message }, false);
      throw err;
    }
  }

  status(): Record<string, unknown> {
    const b = this.config.get().bot;
    return {
      mode: b.mode,
      configured: this.credentialsReady,
      appId: b.appId,
      bot: this.botInfo ?? this.gateway?.state.botUser ?? null,
      gateway: this.gateway ? { ...this.gateway.state } : null,
      tokenExpiresAt: this.token.expiresAtMs || null,
      lastWebhookAt: this.lastWebhookAt,
      counters: this.counters,
      uptime: Date.now() - this.startedAt,
      startedAt: this.startedAt,
      memory: process.memoryUsage().rss,
      node: process.version,
      plugins: {
        total: this.plugins.plugins.size,
        loaded: this.plugins.active().length,
        commands: this.plugins.allCommands().length,
      },
    };
  }

  async stop(): Promise<void> {
    this.gateway?.stop();
    this.token.stop();
    await this.plugins.stop();
  }
}

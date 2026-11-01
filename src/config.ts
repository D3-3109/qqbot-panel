import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { join, resolve } from "node:path";
import { readJson, writeJsonAtomic } from "./store.ts";

export type ConnectionMode = "websocket" | "webhook" | "none";

export interface BotConfig {
  appId: string;
  secret: string;
  mode: ConnectionMode;
  /** WebSocket 订阅的 intents 名称列表 */
  intents: string[];
  /** 覆盖 OpenAPI 地址，一般不用改 */
  apiBase: string;
  tokenUrl: string;
  /** Webhook 是否校验 Ed25519 签名，生产环境务必开启 */
  verifySignature: boolean;
}

export interface PanelConfig {
  host: string;
  port: number;
  /** scrypt 哈希，格式 salt:hash */
  passwordHash: string;
  sessionSecret: string;
  /** 反代后设置为 true 以便读取 X-Forwarded-For */
  trustProxy: boolean;
  /** 对外访问地址，如 https://bot.example.com，用于展示 Webhook 地址和 HTTP 插件回调地址 */
  publicUrl: string;
}

export interface HttpPluginConfig {
  id: string;
  name: string;
  url: string;
  /** 用于 HMAC-SHA256 签名推送给外部服务的请求，同时作为外部回调 API 的 Bearer token */
  secret: string;
  enabled: boolean;
  /** 只推送这些事件类型，空数组表示全部 */
  events: string[];
  timeoutMs: number;
}

export interface AppConfig {
  bot: BotConfig;
  panel: PanelConfig;
  commandPrefixes: string[];
  /** 群聊里只有 @ 机器人的消息才触发命令（开通全量群消息后，群里每条消息都会推送） */
  groupCommandRequireAt: boolean;
  /** 按命令名覆盖群聊 @ 要求，优先于插件声明和全局设置 */
  groupCommandOverrides: Record<string, boolean>;
  /** 是否向 HTTP 插件推送 */
  httpPlugins: HttpPluginConfig[];
  /** 插件启用状态与各自配置 */
  plugins: Record<string, { enabled: boolean; config: Record<string, unknown> }>;
  /** 监听 plugins 目录，文件变化时自动重载对应插件 */
  hotReload: boolean;
  logLevel: "debug" | "info" | "warn" | "error";
}

export const DEFAULT_INTENTS = ["GROUP_AND_C2C_EVENT", "INTERACTION"];

export function defaultConfig(): AppConfig {
  return {
    bot: {
      appId: "",
      secret: "",
      mode: "websocket",
      intents: [...DEFAULT_INTENTS],
      apiBase: "https://api.bot.qq.com",
      tokenUrl: "https://api.bot.qq.com/app/getAppAccessToken",
      verifySignature: true,
    },
    panel: {
      host: "0.0.0.0",
      port: 8080,
      passwordHash: "",
      sessionSecret: randomBytes(32).toString("hex"),
      trustProxy: false,
      publicUrl: "",
    },
    commandPrefixes: ["/"],
    groupCommandRequireAt: true,
    groupCommandOverrides: {},
    httpPlugins: [],
    plugins: {},
    hotReload: true,
    logLevel: "info",
  };
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

export function checkPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const actual = scryptSync(password, salt, 32);
  const expected = Buffer.from(hash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface Paths {
  root: string;
  dataDir: string;
  configFile: string;
  pluginsDir: string;
  publicDir: string;
}

export function resolvePaths(root = process.cwd()): Paths {
  const dataDir = resolve(process.env.QQBOT_DATA_DIR ?? join(root, "data"));
  return {
    root,
    dataDir,
    configFile: join(dataDir, "config.json"),
    pluginsDir: resolve(process.env.QQBOT_PLUGINS_DIR ?? join(root, "plugins")),
    publicDir: join(root, "public"),
  };
}

function mergeDeep<T>(base: T, patch: unknown): T {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return (patch ?? base) as T;
  const out: any = Array.isArray(base) ? [...(base as any)] : { ...(base as any) };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    const cur = out[k];
    out[k] = cur && typeof cur === "object" && !Array.isArray(cur) && v && typeof v === "object" && !Array.isArray(v)
      ? mergeDeep(cur, v)
      : v;
  }
  return out;
}

interface EnvOverrides {
  bot: Partial<Pick<BotConfig, "appId" | "secret" | "mode">>;
  panel: Partial<Pick<PanelConfig, "host" | "port" | "passwordHash" | "trustProxy" | "publicUrl">>;
}

/** 环境变量优先级高于配置文件，方便容器 / systemd 部署时注入凭证。启动时只计算一次，保证密码哈希稳定 */
function readEnvOverrides(): EnvOverrides {
  const e = process.env;
  const o: EnvOverrides = { bot: {}, panel: {} };
  if (e.QQBOT_APP_ID) o.bot.appId = e.QQBOT_APP_ID;
  if (e.QQBOT_SECRET) o.bot.secret = e.QQBOT_SECRET;
  if (e.QQBOT_MODE === "websocket" || e.QQBOT_MODE === "webhook" || e.QQBOT_MODE === "none") o.bot.mode = e.QQBOT_MODE;
  if (e.PANEL_HOST) o.panel.host = e.PANEL_HOST;
  if (e.PANEL_PORT) o.panel.port = Number(e.PANEL_PORT);
  if (e.PANEL_PASSWORD) o.panel.passwordHash = hashPassword(e.PANEL_PASSWORD);
  if (e.TRUST_PROXY) o.panel.trustProxy = e.TRUST_PROXY === "1" || e.TRUST_PROXY === "true";
  if (e.PUBLIC_URL) o.panel.publicUrl = e.PUBLIC_URL;
  return o;
}

export class ConfigManager {
  readonly paths: Paths;
  /** 磁盘上的配置（不含环境变量覆盖），所有修改只作用在这里 */
  private diskCfg: AppConfig;
  /** 运行时生效的配置 = diskCfg + 环境变量覆盖 */
  private cfg: AppConfig;
  private readonly env: EnvOverrides;
  /** 环境变量注入的字段不写回磁盘，避免把密钥落盘 */
  readonly envLocked: { appId: boolean; secret: boolean; password: boolean };

  constructor(paths: Paths) {
    this.paths = paths;
    const fromFile = readJson<Partial<AppConfig>>(paths.configFile, {});
    this.diskCfg = mergeDeep(defaultConfig(), fromFile);
    this.env = readEnvOverrides();
    this.envLocked = {
      appId: this.env.bot.appId !== undefined,
      secret: this.env.bot.secret !== undefined,
      password: this.env.panel.passwordHash !== undefined,
    };
    this.cfg = this.effective();
    // 首次启动时持久化生成的 sessionSecret
    if (!fromFile.panel?.sessionSecret) this.persist();
  }

  private effective(): AppConfig {
    const c = structuredClone(this.diskCfg);
    Object.assign(c.bot, this.env.bot);
    Object.assign(c.panel, this.env.panel);
    return c;
  }

  get(): AppConfig {
    return this.cfg;
  }

  /** 修改并持久化。mutator 只执行一次，避免随机值（如密码盐）在内存和磁盘之间不一致 */
  update(mutator: (cfg: AppConfig) => void): AppConfig {
    mutator(this.diskCfg);
    this.persist();
    this.cfg = this.effective();
    return this.cfg;
  }

  private persist(): void {
    writeJsonAtomic(this.paths.configFile, this.diskCfg);
  }
}

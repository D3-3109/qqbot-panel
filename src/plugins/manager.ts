import { existsSync, mkdirSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { basename, extname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { ConfigManager } from "../config.ts";
import type { LogHub, Logger } from "../logger.ts";
import type {
  BotHandle,
  CommandHandler,
  CommandInfo,
  CommandOptions,
  ConfigField,
  EventMap,
  EventName,
  PluginContext,
  PluginDefinition,
  PluginRouteHandler,
} from "../sdk.ts";
import { JsonStore } from "../store.ts";
import { installPluginHooks } from "./loader.ts";

export interface RegisteredCommand extends CommandInfo {
  handler: CommandHandler;
}

export interface RegisteredRoute {
  method: string;
  path: string;
  isPublic: boolean;
  handler: PluginRouteHandler;
}

export type PluginStatus = "loaded" | "disabled" | "error";

export interface PluginInstance {
  id: string;
  entry: string;
  status: PluginStatus;
  error?: string;
  def?: PluginDefinition<any>;
  loadedAt?: number;
  priority: number;
  commands: RegisteredCommand[];
  handlers: Map<EventName, ((e: any) => unknown)[]>;
  routes: RegisteredRoute[];
  cleanups: (() => unknown)[];
  storage?: JsonStore;
  stats: { events: number; errors: number; lastError?: string };
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export class PluginManager {
  readonly plugins = new Map<string, PluginInstance>();
  private watcher: FSWatcher | null = null;
  private reloadTimers = new Map<string, NodeJS.Timeout>();
  private version = 0;
  private readonly dir: string;
  private readonly dataDir: string;
  private readonly config: ConfigManager;
  private readonly logs: LogHub;
  private readonly log: Logger;
  private readonly bot: BotHandle;
  onChange: () => void = () => {};

  constructor(opts: { dir: string; dataDir: string; config: ConfigManager; logs: LogHub; bot: BotHandle }) {
    this.dir = opts.dir;
    this.dataDir = opts.dataDir;
    this.config = opts.config;
    this.logs = opts.logs;
    this.bot = opts.bot;
    this.log = opts.logs.logger("plugins");
    installPluginHooks(this.dir);
  }

  /** 扫描插件目录：plugins/foo.ts 或 plugins/foo/index.ts */
  discover(): { id: string; entry: string }[] {
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
    const found: { id: string; entry: string }[] = [];
    for (const name of readdirSync(this.dir)) {
      if (name.startsWith(".") || name.startsWith("_")) continue;
      const full = join(this.dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        for (const idx of ["index.ts", "index.js", "index.mjs"]) {
          if (existsSync(join(full, idx))) {
            found.push({ id: name, entry: join(full, idx) });
            break;
          }
        }
      } else if ([".ts", ".js", ".mjs"].includes(extname(name)) && !name.endsWith(".d.ts")) {
        found.push({ id: basename(name, extname(name)), entry: full });
      }
    }
    return found.filter((f) => ID_RE.test(f.id));
  }

  isEnabled(id: string): boolean {
    return this.config.get().plugins[id]?.enabled ?? true;
  }

  async loadAll(): Promise<void> {
    for (const { id, entry } of this.discover()) {
      await this.load(id, entry);
    }
    this.onChange();
  }

  /** 加载或重载单个插件 */
  async load(id: string, entry?: string): Promise<PluginInstance> {
    const file = entry ?? this.plugins.get(id)?.entry ?? this.discover().find((p) => p.id === id)?.entry;
    if (!file) throw new Error(`插件 ${id} 不存在`);
    await this.unload(id, false);

    const inst: PluginInstance = {
      id,
      entry: file,
      status: "disabled",
      priority: 100,
      commands: [],
      handlers: new Map(),
      routes: [],
      cleanups: [],
      stats: { events: 0, errors: 0 },
    };
    this.plugins.set(id, inst);

    let def: PluginDefinition<any>;
    try {
      const url = `${pathToFileURL(file).href}?v=${Date.now()}-${++this.version}`;
      const mod = await import(url);
      def = mod.default ?? mod.plugin;
      if (!def || typeof def.setup !== "function") throw new Error("插件需要 export default definePlugin({ setup })");
    } catch (err) {
      inst.status = "error";
      inst.error = (err as Error).stack ?? String(err);
      this.log.error(`加载插件 ${id} 失败`, err);
      this.onChange();
      return inst;
    }
    inst.def = def;
    inst.priority = def.priority ?? 100;

    if (!this.isEnabled(id)) {
      inst.status = "disabled";
      this.onChange();
      return inst;
    }

    try {
      const ctx = this.createContext(inst, def);
      await def.setup(ctx);
      inst.status = "loaded";
      inst.loadedAt = Date.now();
      this.log.info(`插件 ${id} 已加载${def.version ? ` v${def.version}` : ""}，命令 ${inst.commands.length} 个`);
    } catch (err) {
      await this.runCleanups(inst);
      inst.commands = [];
      inst.handlers.clear();
      inst.routes = [];
      inst.status = "error";
      inst.error = (err as Error).stack ?? String(err);
      this.log.error(`插件 ${id} setup 失败`, err);
    }
    this.onChange();
    return inst;
  }

  async unload(id: string, notify = true): Promise<void> {
    const inst = this.plugins.get(id);
    if (!inst) return;
    await this.runCleanups(inst);
    inst.storage?.flush();
    inst.commands = [];
    inst.handlers.clear();
    inst.routes = [];
    inst.status = "disabled";
    if (notify) this.onChange();
  }

  private async runCleanups(inst: PluginInstance): Promise<void> {
    const fns = inst.cleanups.splice(0).reverse();
    for (const fn of fns) {
      try {
        await fn();
      } catch (err) {
        this.log.warn(`插件 ${inst.id} 清理失败`, err);
      }
    }
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    this.config.update((c) => {
      c.plugins[id] = { enabled, config: c.plugins[id]?.config ?? {} };
    });
    if (enabled) await this.load(id);
    else await this.unload(id);
  }

  async setConfig(id: string, values: Record<string, unknown>): Promise<void> {
    this.config.update((c) => {
      c.plugins[id] = { enabled: c.plugins[id]?.enabled ?? true, config: values };
    });
    if (this.plugins.get(id)?.status === "loaded") await this.load(id);
  }

  resolvedConfig(id: string, schema?: Record<string, ConfigField>): Record<string, unknown> {
    const saved = this.config.get().plugins[id]?.config ?? {};
    const out: Record<string, unknown> = {};
    for (const [k, f] of Object.entries(schema ?? {})) if (f.default !== undefined) out[k] = f.default;
    return { ...out, ...saved };
  }

  private createContext(inst: PluginInstance, def: PluginDefinition<any>): PluginContext<any> {
    const logger = this.logs.logger(`plugin:${inst.id}`);
    const dataDir = join(this.dataDir, "plugins", inst.id);
    mkdirSync(dataDir, { recursive: true });
    const storage = new JsonStore<Record<string, unknown>>(join(dataDir, "storage.json"), {});
    inst.storage = storage;
    const add = <T>(list: T[], item: T) => list.push(item);
    const self = this;

    const ctx: PluginContext<any> = {
      id: inst.id,
      config: Object.freeze(this.resolvedConfig(inst.id, def.config)),
      logger,
      bot: this.bot,
      dataDir,
      storage: {
        get: ((key: string, fallback?: unknown) => {
          const v = storage.get(key);
          return v === undefined ? fallback : v;
        }) as PluginContext["storage"]["get"],
        set: (k, v) => storage.set(k, v),
        delete: (k) => storage.delete(k),
        keys: () => storage.keys(),
      },
      command(names: string | string[], a: CommandOptions | CommandHandler, b?: CommandHandler) {
        const handler = (typeof a === "function" ? a : b) as CommandHandler;
        const opts = (typeof a === "function" ? {} : a) as CommandOptions;
        const list = (Array.isArray(names) ? names : [names]).map((n) => n.toLowerCase());
        const [name, ...rest] = list;
        if (!name || typeof handler !== "function") throw new Error("command(name, handler) 参数无效");
        add(inst.commands, {
          name,
          aliases: [...rest, ...(opts.aliases ?? []).map((x) => x.toLowerCase())],
          description: opts.description,
          usage: opts.usage,
          scenes: opts.scenes,
          groupRequireAt: opts.groupRequireAt,
          plugin: inst.id,
          handler,
        });
      },
      on<K extends EventName>(event: K, handler: (e: EventMap[K]) => unknown) {
        const arr = inst.handlers.get(event) ?? [];
        arr.push(handler);
        inst.handlers.set(event, arr);
      },
      route(method, path, handler, options) {
        const p = "/" + path.replace(/^\/+/, "");
        add(inst.routes, { method: method.toUpperCase(), path: p, handler, isPublic: !!options?.public });
      },
      setInterval(fn, ms) {
        const t = setInterval(() => void self.safeCall(inst, "interval", fn), ms);
        inst.cleanups.push(() => clearInterval(t));
      },
      setTimeout(fn, ms) {
        const t = setTimeout(() => void self.safeCall(inst, "timeout", fn), ms);
        inst.cleanups.push(() => clearTimeout(t));
      },
      onUnload(fn) {
        inst.cleanups.push(fn);
      },
      listCommands: () => this.allCommands().map(({ handler: _h, ...info }) => info),
    };
    return ctx;
  }

  async safeCall(inst: PluginInstance, what: string, fn: () => unknown): Promise<void> {
    try {
      await fn();
    } catch (err) {
      inst.stats.errors++;
      inst.stats.lastError = (err as Error).message;
      this.logs.logger(`plugin:${inst.id}`).error(`${what} 执行出错`, err);
    }
  }

  /** 按优先级排序的已加载插件 */
  active(): PluginInstance[] {
    return [...this.plugins.values()]
      .filter((p) => p.status === "loaded")
      .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  }

  allCommands(): RegisteredCommand[] {
    return this.active().flatMap((p) => p.commands);
  }

  findCommand(name: string): RegisteredCommand | undefined {
    const n = name.toLowerCase();
    for (const p of this.active()) {
      const c = p.commands.find((c) => c.name === n || c.aliases.includes(n));
      if (c) return c;
    }
    return undefined;
  }

  findRoute(id: string, method: string, path: string): { route: RegisteredRoute; params: Record<string, string> } | null {
    const inst = this.plugins.get(id);
    if (!inst || inst.status !== "loaded") return null;
    for (const r of inst.routes) {
      if (r.method !== "ALL" && r.method !== method) continue;
      const params = matchPath(r.path, path);
      if (params) return { route: r, params };
    }
    return null;
  }

  /** 监听插件目录，文件变化后防抖重载对应插件 */
  watch(): void {
    if (this.watcher || !existsSync(this.dir)) return;
    try {
      this.watcher = watch(this.dir, { recursive: true }, (_ev, filename) => {
        if (!filename) return;
        const rel = relative(this.dir, join(this.dir, filename.toString()));
        if (rel.includes("node_modules") || /\.(json|tmp|swp)$/.test(rel) || rel.endsWith("~")) return;
        const top = rel.split(sep)[0]!;
        const id = top.replace(/\.(ts|js|mjs)$/, "");
        if (!ID_RE.test(id)) return;
        const prev = this.reloadTimers.get(id);
        if (prev) clearTimeout(prev);
        this.reloadTimers.set(
          id,
          setTimeout(() => {
            this.reloadTimers.delete(id);
            const exists = this.discover().find((p) => p.id === id);
            if (!exists) {
              void this.unload(id).then(() => {
                this.plugins.delete(id);
                this.log.info(`插件 ${id} 已移除`);
                this.onChange();
              });
              return;
            }
            if (!this.isEnabled(id)) return;
            this.log.info(`检测到 ${rel} 变化，重载插件 ${id}`);
            void this.load(id, exists.entry);
          }, 300),
        );
      });
      this.log.info(`热重载已开启，监听 ${this.dir}`);
    } catch (err) {
      this.log.warn("无法监听插件目录，热重载不可用", err);
    }
  }

  async stop(): Promise<void> {
    this.watcher?.close();
    this.watcher = null;
    for (const id of this.plugins.keys()) await this.unload(id, false);
  }

  /** 面板展示用 */
  describe(): Record<string, unknown>[] {
    const known = new Map(this.discover().map((p) => [p.id, p.entry]));
    for (const [id, inst] of this.plugins) if (!known.has(id)) known.set(id, inst.entry);
    return [...known.entries()]
      .map(([id, entry]) => {
        const inst = this.plugins.get(id);
        const def = inst?.def;
        return {
          id,
          entry: relative(this.dir, entry),
          name: def?.name ?? id,
          version: def?.version,
          description: def?.description,
          author: def?.author,
          priority: inst?.priority ?? 100,
          enabled: this.isEnabled(id),
          status: inst?.status ?? "disabled",
          error: inst?.error,
          loadedAt: inst?.loadedAt,
          commands: (inst?.commands ?? []).map(({ handler: _h, ...c }) => c),
          events: [...(inst?.handlers.keys() ?? [])],
          routes: (inst?.routes ?? []).map((r) => ({ method: r.method, path: `/p/${id}${r.path}`, public: r.isPublic })),
          configSchema: def?.config ?? {},
          config: this.resolvedConfig(id, def?.config),
          stats: inst?.stats ?? { events: 0, errors: 0 },
        };
      })
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }
}

/** 支持 /items/:id 形式的路径参数 */
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const a = pattern.split("/").filter(Boolean);
  const b = path.split("/").filter(Boolean);
  if (a.at(-1) === "*") {
    if (b.length < a.length - 1) return null;
  } else if (a.length !== b.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < a.length; i++) {
    const seg = a[i]!;
    if (seg === "*") {
      params["*"] = b.slice(i).join("/");
      return params;
    }
    if (seg.startsWith(":")) params[seg.slice(1)] = decodeURIComponent(b[i]!);
    else if (seg !== b[i]) return null;
  }
  return params;
}

// 事件分发：命令匹配 → 本地插件事件处理 → HTTP 外部插件
import type { ConfigManager } from "./config.ts";
import type { Logger } from "./logger.ts";
import type { BotEvent, CommandEvent, EventName, MessageEvent } from "./sdk.ts";
import type { PluginInstance, PluginManager } from "./plugins/manager.ts";
import type { HttpPluginRunner } from "./plugins/http.ts";

export interface DispatchTrace {
  command?: { name: string; plugin: string };
  /** 匹配到命令但没有执行的原因 */
  skipped?: { command: string; reason: string };
  handledBy: string[];
  errors: { plugin: string; message: string }[];
  ms: number;
}

export function parseCommand(content: string, prefixes: string[]): { prefix: string; name: string; argText: string } | null {
  const text = content.trim();
  // 空字符串前缀表示无需前缀，放到最后匹配
  const sorted = [...prefixes].sort((a, b) => b.length - a.length);
  for (const prefix of sorted) {
    if (!text.startsWith(prefix)) continue;
    const rest = text.slice(prefix.length);
    const m = /^(\S+)\s*([\s\S]*)$/.exec(rest);
    if (!m) continue;
    return { prefix, name: m[1]!, argText: m[2]!.trim() };
  }
  return null;
}

/** 群聊里该命令是否必须 @ 机器人：面板按命令设置 > 插件声明 > 全局默认 */
export function groupRequiresAt(
  cmd: { name: string; groupRequireAt?: boolean },
  cfg: { groupCommandRequireAt: boolean; groupCommandOverrides: Record<string, boolean> },
): boolean {
  return cfg.groupCommandOverrides[cmd.name] ?? cmd.groupRequireAt ?? cfg.groupCommandRequireAt;
}

export function splitArgs(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

export class Dispatcher {
  private readonly plugins: PluginManager;
  private readonly http: HttpPluginRunner;
  private readonly config: ConfigManager;
  private readonly log: Logger;

  constructor(opts: { plugins: PluginManager; http: HttpPluginRunner; config: ConfigManager; log: Logger }) {
    this.plugins = opts.plugins;
    this.http = opts.http;
    this.config = opts.config;
    this.log = opts.log;
  }

  async dispatch(e: BotEvent): Promise<DispatchTrace> {
    const started = Date.now();
    const trace: DispatchTrace = { handledBy: [], errors: [], ms: 0 };
    const run = async (inst: PluginInstance, what: string, fn: () => unknown) => {
      inst.stats.events++;
      try {
        await fn();
        if (!trace.handledBy.includes(inst.id)) trace.handledBy.push(inst.id);
      } catch (err) {
        inst.stats.errors++;
        inst.stats.lastError = (err as Error).message;
        trace.errors.push({ plugin: inst.id, message: (err as Error).message });
        this.log.child(inst.id).error(`${what} 处理出错`, err);
      }
    };

    // 1. 命令
    const cfg = this.config.get();
    if (e.kind === "message") {
      const parsed = parseCommand(e.content, cfg.commandPrefixes);
      let cmd = parsed ? this.plugins.findCommand(parsed.name) : undefined;
      if (cmd && cmd.scenes && !cmd.scenes.includes(e.scene)) cmd = undefined;
      if (cmd && e.scene === "group" && !e.isAtBot && groupRequiresAt(cmd, cfg)) {
        trace.skipped = { command: cmd.name, reason: "群聊中未 @ 机器人" };
        cmd = undefined;
      }
      if (parsed && cmd) {
        const inst = this.plugins.plugins.get(cmd.plugin)!;
        const ce = e as CommandEvent;
        ce.command = cmd.name;
        ce.prefix = parsed.prefix;
        ce.argText = parsed.argText;
        ce.args = splitArgs(parsed.argText);
        trace.command = { name: cmd.name, plugin: cmd.plugin };
        await run(inst, `命令 ${cmd.name}`, () => cmd.handler(ce));
        // 命令处理后默认不再交给其他插件
        e.stopPropagation();
      }
    }

    // 2. 本地插件事件
    const names: EventName[] = [];
    if (e.kind === "message") names.push("message", e.scene === "c2c" ? "message.c2c" : "message.group");
    else names.push(e.kind);
    names.push("raw");
    for (const inst of this.plugins.active()) {
      if (e.stopped) break;
      for (const name of names) {
        if (e.stopped) break;
        const hs = inst.handlers.get(name);
        if (!hs) continue;
        for (const h of hs) {
          if (e.stopped) break;
          await run(inst, `事件 ${name}`, () => h(name === "raw" ? e.raw : e));
        }
      }
    }

    // 3. HTTP 外部插件（命令已被本地处理时不再推送）
    if (!e.stopped) {
      for (const p of this.config.get().httpPlugins) {
        if (e.stopped) break;
        if (!this.http.accepts(p, e)) continue;
        const res = await this.http.deliver(p, e);
        if (!res) continue;
        trace.handledBy.push(`http:${p.id}`);
        const replies = res.reply === undefined ? [] : Array.isArray(res.reply) ? res.reply : [res.reply];
        for (const r of replies) {
          try {
            await e.reply(r);
          } catch (err) {
            trace.errors.push({ plugin: `http:${p.id}`, message: (err as Error).message });
          }
        }
        if (e.kind === "interaction" && typeof res.ack === "number") await e.ack(res.ack).catch(() => {});
        if (res.block) e.stopPropagation();
      }
    }

    // 4. 互动事件必须回应，否则客户端按钮会一直 loading
    if (e.kind === "interaction" && !e.acked && (e.interactionType === 11 || e.interactionType === 12)) {
      await e.ack(0).catch((err) => this.log.warn("自动回应互动事件失败", err));
    }

    trace.ms = Date.now() - started;
    return trace;
  }

  /** 供帮助命令使用 */
  isMessage(e: BotEvent): e is MessageEvent {
    return e.kind === "message";
  }
}

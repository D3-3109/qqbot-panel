// 纯函数：消息分词、表情选项解析、快捷指令、统计分桶、图片操作参数。不依赖框架，便于单测
import type { ImageInfo, MemeInfo, MemeOption, OptionValue } from "./api.ts";

export type Token = { kind: "text"; text: string } | { kind: "at"; id: string };

const AT_MARK = "\u0001";

/** 把消息正文拆成文字和 @ 片段。QQ 的 @ 形如 <@openid>，可能紧贴文字，先用空格隔开 */
export function tokenize(content: string): Token[] {
  const spaced = content
    .replace(/<faceType=[^>]*>/g, " ")
    .replace(/<qqbot-at-user id="([^"]+)"\s*\/>/g, ` ${AT_MARK}$1 `)
    .replace(/<@!?([A-Za-z0-9_-]+)>/g, ` ${AT_MARK}$1 `);
  const out: Token[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(spaced))) {
    const t = m[1] ?? m[2] ?? m[3]!;
    if (m[3] && t.startsWith(AT_MARK)) out.push({ kind: "at", id: t.slice(1) });
    else out.push({ kind: "text", text: t });
  }
  return out;
}

/** 选项的命令行写法，规则同原插件：short 取名字首字母，long 取名字，再加上别名 */
export function optionFlags(o: MemeOption): string[] {
  const f = o.parser_flags;
  const shorts = [...(f.short ? [o.name[0]!] : []), ...f.short_aliases].map((x) => `-${x}`);
  const longs = [...(f.long ? [o.name] : []), ...f.long_aliases].map((x) => `--${x}`);
  return [...shorts, ...longs];
}

export interface ParsedOptions {
  options: Record<string, OptionValue>;
  rest: Token[];
  error?: string;
}

/** 从片段里取出表情选项，其余片段原样返回。未知的 -x 当作普通文字 */
export function parseOptions(tokens: Token[], defs: MemeOption[]): ParsedOptions {
  const flags = new Map<string, MemeOption>();
  for (const o of defs) for (const f of optionFlags(o)) if (!flags.has(f)) flags.set(f, o);
  const options: Record<string, OptionValue> = {};
  const rest: Token[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind !== "text" || !t.text.startsWith("-")) {
      rest.push(t);
      continue;
    }
    const eq = t.text.indexOf("=");
    const flag = eq > 0 ? t.text.slice(0, eq) : t.text;
    const o = flags.get(flag);
    if (!o) {
      rest.push(t);
      continue;
    }
    if (o.type === "boolean") {
      // 与原插件一致：默认 false 的开关写上就是 true，默认 true 的写上就是 false
      options[o.name] = eq > 0 ? !/^(false|0|否)$/i.test(t.text.slice(eq + 1)) : !(o.default ?? false);
      continue;
    }
    let raw: string | undefined;
    if (eq > 0) raw = t.text.slice(eq + 1);
    else {
      const next = tokens[i + 1];
      if (next?.kind === "text") {
        raw = next.text;
        i++;
      }
    }
    if (raw === undefined || raw === "") return { options, rest, error: `选项 ${flag} 缺少参数` };
    if (o.type === "string") options[o.name] = raw;
    else {
      const n = Number(raw);
      const ok = o.type === "integer" ? /^-?\d+$/.test(raw) : raw.trim() !== "" && Number.isFinite(n);
      if (!ok) return { options, rest, error: `选项 ${flag} 需要${o.type === "integer" ? "整数" : "数字"}` };
      options[o.name] = n;
    }
  }
  return { options, rest };
}

/** 快捷指令是 Python 风格正则，(?P<x>) 改成 JS 的 (?<x>)；匹配到空白或结尾为止，后面是参数 */
export function shortcutRegex(pattern: string): RegExp | null {
  try {
    return new RegExp(`^(?:${pattern.replace(/\(\?P</g, "(?<")})(?=\\s|$)`, "i");
  } catch {
    return null;
  }
}

export function fillTemplate(s: string, groups: Record<string, string | undefined>): string {
  return s.replace(/\{(\w+)\}/g, (_, k: string) => groups[k] ?? "");
}

export function fillShortcutOptions(opts: Record<string, OptionValue>, groups: Record<string, string | undefined>): Record<string, OptionValue> {
  const out: Record<string, OptionValue> = {};
  for (const [k, v] of Object.entries(opts)) out[k] = typeof v === "string" ? fillTemplate(v, groups) : v;
  return out;
}

/** 表情详情里的文字说明，格式同原插件 */
export function describeMeme(info: MemeInfo): string {
  const p = info.params;
  const q = (xs: string[]) => xs.map((x) => `"${x}"`).join("、");
  const range = (a: number, b: number) => (b > a ? `${a} ~ ${b}` : `${a}`);
  const optionLine = (o: MemeOption) => {
    let text = optionFlags(o).join("/");
    if (o.type !== "boolean") text += ` <${o.name.toUpperCase()}>`;
    text += `  ${o.description ?? ""}`;
    const extra: string[] = [];
    if (o.minimum != null) extra.push(`最小值：${o.minimum}`);
    if (o.maximum != null) extra.push(`最大值：${o.maximum}`);
    if (o.choices?.length) extra.push(`可选值：${q(o.choices)}`);
    if (o.default != null) extra.push(`默认值：${o.default}`);
    return "  " + text + (extra.length ? `（${extra.join("，")}）` : "");
  };
  const lines = [`表情名：${info.key}`, `关键词：${q(info.keywords)}`];
  if (info.shortcuts.length) lines.push(`快捷指令：${q(info.shortcuts.map((s) => s.humanized || s.pattern))}`);
  if (info.tags.length) lines.push(`标签：${q(info.tags)}`);
  lines.push(`需要图片数目：${range(p.min_images, p.max_images)}`, `需要文字数目：${range(p.min_texts, p.max_texts)}`);
  if (p.default_texts.length) lines.push(`默认文字：[${p.default_texts.map((x) => `"${x}"`).join(", ")}]`);
  if (p.options.length) lines.push(`其他选项：\n${p.options.map(optionLine).join("\n")}`);
  return lines.join("\n");
}

// ---- 调用统计 ----

export type StatType = "24h" | "day" | "7d" | "week" | "30d" | "month" | "1y" | "year";

export const STAT_WORDS: Record<string, StatType> = {
  日: "24h", "24小时": "24h", "1天": "24h",
  本日: "day", 今日: "day",
  周: "7d", 一周: "7d", "7天": "7d",
  本周: "week",
  月: "30d", "30天": "30d",
  本月: "month", 月度: "month",
  年: "1y", 一年: "1y",
  本年: "year", 年度: "year",
};

const HUMANIZED: Record<StatType, string> = {
  "24h": "24小时", day: "本日", "7d": "7天", week: "本周", "30d": "30天", month: "本月", "1y": "一年", year: "本年",
};

/** 命令名形如 [我的][全局]<时间段>表情调用统计，返回所有组合，注册为命令别名 */
export function statCommandNames(): string[] {
  const out: string[] = [];
  for (const cmd of ["表情调用统计", "表情使用统计"]) {
    for (const my of ["", "我的"]) for (const gl of ["", "全局"]) for (const w of ["", ...Object.keys(STAT_WORDS)]) out.push(my + gl + w + cmd);
  }
  return out;
}

export function parseStatCommand(name: string): { my: boolean; global: boolean; type: StatType } | null {
  const m = /^(我的)?(全局)?(.*?)表情(?:调用|使用)统计$/.exec(name);
  if (!m) return null;
  const word = m[3] ?? "";
  if (word && !STAT_WORDS[word]) return null;
  return { my: !!m[1], global: !!m[2], type: word ? STAT_WORDS[word]! : "24h" };
}

type Step = "hour" | "day" | "month";

function addStep(d: Date, step: Step): Date {
  const x = new Date(d);
  if (step === "hour") x.setHours(x.getHours() + 1);
  else if (step === "day") x.setDate(x.getDate() + 1);
  else x.setMonth(x.getMonth() + 1);
  return x;
}

const pad = (n: number) => String(n).padStart(2, "0");
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** 按时间段分桶，算法同原插件：滚动区间（24h/7d/30d/1y）的标签用桶的结束时间 */
export function statBuckets(type: StatType, now: Date, times: number[]): { start: Date; humanized: string; counts: [string, number][] } {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let start: Date;
  let step: Step;
  let fmt: (d: Date) => string;
  const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const md = (d: Date) => `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  switch (type) {
    case "24h": start = new Date(now.getTime() - 86_400_000); step = "hour"; fmt = hm; break;
    case "day": start = midnight; step = "hour"; fmt = hm; break;
    case "7d": start = new Date(now.getTime() - 7 * 86_400_000); step = "day"; fmt = md; break;
    case "week": start = new Date(midnight); start.setDate(start.getDate() - ((now.getDay() + 6) % 7)); step = "day"; fmt = (d) => WEEKDAYS[d.getDay()]!; break;
    case "30d": start = new Date(now.getTime() - 30 * 86_400_000); step = "day"; fmt = md; break;
    case "month": start = new Date(now.getFullYear(), now.getMonth(), 1); step = "day"; fmt = md; break;
    case "1y": start = new Date(now); start.setFullYear(start.getFullYear() - 1); step = "month"; fmt = (d) => `${pad(d.getFullYear() % 100)}/${pad(d.getMonth() + 1)}`; break;
    default: start = new Date(now.getFullYear(), 0, 1); step = "month"; fmt = (d) => `${d.getMonth() + 1}月`;
  }
  const rolling = type === "24h" || type === "7d" || type === "30d" || type === "1y";
  const label = (d: Date) => fmt(rolling ? addStep(d, step) : d);
  const counts: [string, number][] = [];
  let stop = addStep(start, step);
  let key = label(start);
  let count = 0;
  for (const t of [...times].filter((t) => t >= start.getTime()).sort((a, b) => a - b)) {
    while (t >= stop.getTime()) {
      counts.push([key, count]);
      key = label(stop);
      stop = addStep(stop, step);
      count = 0;
    }
    count++;
  }
  counts.push([key, count]);
  while (stop.getTime() <= now.getTime()) {
    counts.push([label(stop), 0]);
    stop = addStep(stop, step);
  }
  return { start, humanized: HUMANIZED[type], counts };
}

// ---- 图片操作参数 ----

export function parseResize(text: string, info: ImageInfo): { width?: number; height?: number } | string {
  const m1 = /^(\d{1,4})?[*xX, ](\d{1,4})?$/.exec(text);
  const m2 = /^(\d{1,3})%$/.exec(text);
  if (m1 && (m1[1] || m1[2])) return { width: m1[1] ? Number(m1[1]) : undefined, height: m1[2] ? Number(m1[2]) : undefined };
  if (m2) {
    const r = Number(m2[1]) / 100;
    return { width: Math.floor(info.width * r), height: Math.floor(info.height * r) };
  }
  return "请使用正确的尺寸格式，如：100x100、100x、50%";
}

export function parseCrop(text: string, info: ImageInfo): { left: number; top: number; right: number; bottom: number } | string {
  const m1 = /^(\d{1,4})[, ](\d{1,4})[, ](\d{1,4})[, ](\d{1,4})$/.exec(text);
  if (m1) return { left: Number(m1[1]), top: Number(m1[2]), right: Number(m1[3]), bottom: Number(m1[4]) };
  let w: number;
  let h: number;
  const m2 = /^(\d{1,4})[*xX, ](\d{1,4})$/.exec(text);
  const m3 = /^(\d{1,2})[:：比](\d{1,2})$/.exec(text);
  if (m2) {
    w = Number(m2[1]);
    h = Number(m2[2]);
  } else if (m3 && Number(m3[1]) > 0 && Number(m3[2]) > 0) {
    const wp = Number(m3[1]);
    const hp = Number(m3[2]);
    const size = Math.min(info.width / wp, info.height / hp);
    w = Math.floor(wp * size);
    h = Math.floor(hp * size);
  } else return "请使用正确的裁剪格式，如：0,0,100,100、100x100、2:1";
  const left = Math.floor((info.width - w) / 2);
  const top = Math.floor((info.height - h) / 2);
  return { left, top, right: left + w, bottom: top + h };
}

/** 返回新的帧间隔（秒） */
export function parseGifSpeed(text: string, info: ImageInfo): number | string {
  const f = String.raw`\d{0,3}\.?\d{1,3}`;
  let duration: number;
  let m: RegExpExecArray | null;
  if ((m = new RegExp(`^(${f})fps$`, "i").exec(text))) duration = 1 / Number(m[1]);
  else if ((m = new RegExp(`^(${f})(m?)s$`, "i").exec(text))) duration = m[2] ? Number(m[1]) / 1000 : Number(m[1]);
  else {
    duration = info.average_duration || 0.1;
    if ((m = new RegExp(`^(${f})(?:x|X|倍速?)$`).exec(text))) duration /= Number(m[1]);
    else if ((m = new RegExp(`^(${f})%$`).exec(text))) duration /= Number(m[1]) / 100;
    else return "请使用正确的倍率格式，如：0.5x、50%、20FPS、0.05s";
  }
  if (!(duration >= 0.02)) {
    return `帧间隔必须大于 0.02 s（小于等于 50 FPS），\n超过该限制可能会导致 GIF 显示速度不正常。\n当前帧间隔为 ${duration.toFixed(3)} s (${(1 / duration).toFixed(1)} FPS)`;
  }
  return duration;
}

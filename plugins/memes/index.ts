// 表情包制作：移植自 nonebot-plugin-memes，表情生成交给独立部署的 meme-generator-rs 服务
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { definePlugin, type CommandEvent, type MessageEvent, type PluginContext } from "#sdk";
import { describeMemeError, MemeClient, MemeError, numRange, type MemeInfo, type MemeShortcut, type OptionValue, type SortBy } from "./api.ts";
import { applyNames, collect, download, messageMedia, senderImage, Sessions, type ImageRef } from "./input.ts";
import { registerImageOperations } from "./operations.ts";
import {
  describeMeme,
  fillShortcutOptions,
  fillTemplate,
  parseOptions,
  parseStatCommand,
  shortcutRegex,
  statBuckets,
  statCommandNames,
  tokenize,
} from "./parse.ts";

interface Config {
  baseUrl: string;
  prefixes: string;
  allowNoPrefix: boolean;
  groupRequireAt: boolean;
  disabledList: string;
  superusers: string;
  tooMuchText: "ignore" | "prompt" | "drop";
  tooFewText: "ignore" | "prompt" | "get";
  tooMuchImage: "ignore" | "prompt" | "drop";
  tooFewImage: "ignore" | "prompt" | "get";
  useSenderWhenNoImage: boolean;
  useDefaultWhenNoText: boolean;
  randomShowInfo: boolean;
  listSortBy: SortBy;
  listSortReverse: boolean;
  listTextTemplate: string;
  listAddCategoryIcon: boolean;
  labelNewDays: number;
  labelHotThreshold: number;
  labelHotDays: number;
  multiImageLimit: number;
}

/** 黑名单模式下 black_list 里的会话不能用，白名单模式下只有 white_list 里的会话能用 */
interface MemeMode {
  mode: 0 | 1;
  white_list: string[];
  black_list: string[];
}

/** [毫秒时间戳, 表情 key, 会话 id, 用户 openid] */
type MemeRecord = [number, string, string, string];

const WAIT_MS = 30_000;
const RECORD_KEEP_MS = 400 * 86_400_000;

export const lines = (s: unknown) => String(s ?? "").split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean);

/** 表情开关按会话生效：群聊按群，单聊按用户 */
export const sessionId = (e: MessageEvent) => (e.scene === "group" ? `group:${e.groupOpenid ?? ""}` : `c2c:${e.author.openid}`);

export default definePlugin<Config>({
  name: "memes",
  version: "0.1.0",
  description: "表情包制作（移植自 nonebot-plugin-memes），需要另外运行 meme-generator-rs 服务",
  priority: 50,
  config: {
    baseUrl: {
      type: "string",
      label: "meme-generator 服务地址",
      description: "默认取环境变量 MEME_GENERATOR_BASE_URL",
      default: process.env.MEME_GENERATOR_BASE_URL || "http://127.0.0.1:2233",
    },
    prefixes: { type: "string", label: "表情关键词前缀", description: "空格分隔，只作用于制作表情的关键词", default: "/" },
    allowNoPrefix: { type: "boolean", label: "关键词可以不带前缀", default: true },
    groupRequireAt: {
      type: "boolean",
      label: "群聊中不带前缀的关键词需要 @ 机器人",
      description: "带前缀（如 /摸 @某人）的总是直接触发。开通全量群消息后，关闭此项会让群里每条以关键词开头的消息都尝试制作表情",
      default: true,
    },
    disabledList: { type: "text", label: "禁用的表情", description: "填表情 key，每行一个", default: "" },
    superusers: { type: "text", label: "超级用户 openid", description: "每行一个，可以使用全局启用/禁用表情", default: "" },
    tooMuchText: { type: "select", label: "文字过多时", options: ["ignore", "prompt", "drop"], description: "ignore 忽略，prompt 提示，drop 去掉多余的", default: "ignore" },
    tooFewText: { type: "select", label: "文字过少时", options: ["ignore", "prompt", "get"], description: "ignore 忽略，prompt 提示，get 继续索要", default: "ignore" },
    tooMuchImage: { type: "select", label: "图片过多时", options: ["ignore", "prompt", "drop"], default: "ignore" },
    tooFewImage: { type: "select", label: "图片过少时", options: ["ignore", "prompt", "get"], default: "ignore" },
    useSenderWhenNoImage: { type: "boolean", label: "缺图时用发送者头像", description: "表情需要 1 张图且没有输入图片时", default: false },
    useDefaultWhenNoText: { type: "boolean", label: "缺文字时用默认文字", default: false },
    randomShowInfo: { type: "boolean", label: "随机表情时显示关键词", default: true },
    listSortBy: { type: "select", label: "表情列表排序", options: ["key", "keywords", "keywords_pinyin", "date_created", "date_modified"], default: "keywords_pinyin" },
    listSortReverse: { type: "boolean", label: "表情列表倒序", default: false },
    listTextTemplate: { type: "string", label: "表情列表文字模板", description: "可用 {index} {key} {keywords} {shortcuts} {tags}", default: "{index}. {keywords}" },
    listAddCategoryIcon: { type: "boolean", label: "列表显示图片/文字类型图标", default: true },
    labelNewDays: { type: "number", label: "new 标记天数", default: 30 },
    labelHotThreshold: { type: "number", label: "hot 标记调用次数", default: 21 },
    labelHotDays: { type: "number", label: "hot 统计天数", default: 7 },
    multiImageLimit: { type: "number", label: "多图结果最多发送张数", description: "如 gif 分解。被动回复单聊最多 4 条、群聊 5 条", default: 4 },
  },
  setup(ctx) {
    setupMemes(ctx);
  },
});

interface State {
  infos: MemeInfo[];
  byKey: Map<string, MemeInfo>;
  /** 关键词 → 表情，用于触发 */
  keywords: Map<string, MemeInfo>;
  /** key / 关键词 / 快捷指令 → 表情，用于详情、开关等按名字查找 */
  names: Map<string, MemeInfo[]>;
  shortcuts: { info: MemeInfo; shortcut: MemeShortcut; re: RegExp }[];
}

function buildState(all: MemeInfo[], disabled: Set<string>): State {
  const infos = all.filter((m) => !disabled.has(m.key)).sort((a, b) => a.key.localeCompare(b.key));
  const s: State = { infos, byKey: new Map(), keywords: new Map(), names: new Map(), shortcuts: [] };
  const addName = (n: string, m: MemeInfo) => {
    const k = n.toLowerCase();
    const arr = s.names.get(k) ?? [];
    if (!arr.includes(m)) arr.push(m);
    s.names.set(k, arr);
  };
  for (const m of infos) {
    s.byKey.set(m.key, m);
    addName(m.key, m);
    for (const k of m.keywords) {
      if (!s.keywords.has(k.toLowerCase())) s.keywords.set(k.toLowerCase(), m);
      addName(k, m);
    }
    for (const sc of m.shortcuts) {
      addName(sc.pattern, m);
      if (sc.humanized) addName(sc.humanized, m);
      const re = shortcutRegex(sc.pattern);
      if (re) s.shortcuts.push({ info: m, shortcut: sc, re });
    }
  }
  return s;
}

type Ask = Parameters<Parameters<Sessions["start"]>[0]>[0];

interface Hit {
  info: MemeInfo;
  shortcut?: MemeShortcut;
  groups?: Record<string, string | undefined>;
  rest: string;
}

/** 当前消息和被引用消息的输入，引用内容排在后面（同原插件的 ReplyMergeExtension） */
export function gatherInput(e: MessageEvent, text: string, appId: string) {
  const media = messageMedia(e);
  const cur = collect(tokenize(text), e, appId);
  const ref = collect(tokenize(media.replyText), e, appId);
  const url = (u: string): ImageRef => ({ name: "", url: u });
  return {
    texts: [...cur.texts, ...ref.texts],
    names: [...cur.names, ...ref.names],
    images: [...cur.images, ...media.images.map(url), ...ref.images, ...media.replyImages.map(url)],
  };
}

function setupMemes(ctx: PluginContext<Config>): void {
  const cfg = ctx.config;
  const client = new MemeClient(String(cfg.baseUrl || "http://127.0.0.1:2233"));
  const disabled = new Set(lines(cfg.disabledList));
  const superusers = new Set(lines(cfg.superusers));
  const prefixes = [...new Set(lines(cfg.prefixes))].sort((a, b) => b.length - a.length);
  const sessions = new Sessions((err) => ctx.logger.error("表情制作出错", err));
  ctx.onUnload(() => sessions.clear());

  // ---- 表情列表：服务没起来时每分钟重试，不阻塞插件加载 ----
  let state: State | null = null;
  const load = async () => {
    try {
      const [version, infos] = await Promise.all([client.version(), client.infos()]);
      state = buildState(infos, disabled);
      ctx.logger.info(`已连接 meme-generator ${version}，可用表情 ${state.infos.length} 个`);
    } catch (err) {
      ctx.logger.warn(`获取表情列表失败，60 秒后重试：${(err as Error).message}`);
    }
  };
  void load();
  ctx.setInterval(() => (state ? undefined : load()), 60_000);

  // ---- 表情开关 ----
  const modes = () => ctx.storage.get<Record<string, MemeMode>>("modes", {});
  const check = (sid: string, key: string) => {
    const m = modes()[key];
    if (!m) return true;
    return m.mode === 1 ? m.white_list.includes(sid) : !m.black_list.includes(sid);
  };
  const updateMode = (key: string, fn: (m: MemeMode) => void) => {
    const all = { ...modes() };
    const m: MemeMode = all[key] ? { ...all[key], white_list: [...all[key].white_list], black_list: [...all[key].black_list] } : { mode: 0, white_list: [], black_list: [] };
    fn(m);
    all[key] = m;
    ctx.storage.set("modes", all);
  };
  const isSuperuser = (e: MessageEvent) => superusers.has(e.author.openid);
  const canEdit = (e: MessageEvent) => isSuperuser(e) || e.scene === "c2c" || e.author.role === "admin" || e.author.role === "owner";

  // ---- 调用记录：每行一条 JSON，启动时清理一年多以前的 ----
  const recordFile = join(ctx.dataDir, "records.jsonl");
  let records: MemeRecord[] = [];
  if (existsSync(recordFile)) {
    const cutoff = Date.now() - RECORD_KEEP_MS;
    const all = readFileSync(recordFile, "utf8").split("\n").filter(Boolean).flatMap((l) => {
      try {
        const r = JSON.parse(l);
        return Array.isArray(r) && typeof r[0] === "number" ? [r as MemeRecord] : [];
      } catch {
        return [];
      }
    });
    records = all.filter((r) => r[0] >= cutoff);
    if (records.length !== all.length) writeFileSync(recordFile, records.map((r) => JSON.stringify(r) + "\n").join(""));
  }
  const record = (e: MessageEvent, key: string) => {
    const r: MemeRecord = [Date.now(), key, sessionId(e), e.author.openid];
    records.push(r);
    appendFileSync(recordFile, JSON.stringify(r) + "\n");
  };

  // ---- 发送与生成 ----
  const replyImage = async (e: MessageEvent, data: Uint8Array, content?: string) => {
    try {
      await e.reply(content ? { content, image: data } : { image: data });
    } catch (err) {
      if (!/最大 5MB/.test((err as Error).message)) throw err;
      await e.reply("生成的图片超过 5MB，QQ 无法直接发送");
    }
  };
  const replyMemeError = async (e: MessageEvent, err: unknown) => {
    if (!(err instanceof MemeError) || err.code < 500 || err.code > 599) ctx.logger.warn("meme-generator 请求出错", err);
    await e.reply(describeMemeError(err));
  };
  /** 下载图片再上传给 meme 服务，返回 image_id。失败时已回复用户 */
  const uploadImages = async (e: MessageEvent, images: ImageRef[]) => {
    const out: { name: string; id: string }[] = [];
    for (const img of images) {
      let data: Uint8Array;
      try {
        data = await download(img.url);
      } catch (err) {
        ctx.logger.warn(`图片下载出错 ${img.url}`, err);
        await e.reply("图片下载出错");
        return null;
      }
      try {
        out.push({ name: img.name, id: await client.upload(data) });
      } catch (err) {
        await replyMemeError(e, err);
        return null;
      }
    }
    return out;
  };
  const generate = async (cur: MessageEvent, origin: MessageEvent, info: MemeInfo, images: ImageRef[], texts: string[], options: Record<string, OptionValue>, showInfo = false) => {
    const ids = await uploadImages(cur, images);
    if (!ids) return;
    let out: Uint8Array;
    try {
      out = await client.generate(info.key, ids, texts, options);
    } catch (err) {
      return replyMemeError(cur, err);
    }
    record(origin, info.key);
    await replyImage(cur, out, showInfo ? `关键词：${info.keywords.map((k) => `"${k}"`).join("、")}` : undefined);
  };

  // ---- 关键词触发 ----
  const matchMeme = (s: State, body: string): Hit | null => {
    const text = body.replace(/<@!?[A-Za-z0-9_-]+>/g, " $& ").trim();
    const head = /^\S+/.exec(text)?.[0];
    if (!head) return null;
    const info = s.keywords.get(head.toLowerCase());
    if (info) return { info, rest: text.slice(head.length) };
    for (const sc of s.shortcuts) {
      const m = sc.re.exec(text);
      if (m) return { info: sc.info, shortcut: sc.shortcut, groups: m.groups ?? {}, rest: text.slice(m[0].length) };
    }
    return null;
  };

  const makeMeme = async (e: MessageEvent, hit: Hit, ask: Ask) => {
    const { info } = hit;
    const p = info.params;
    const appId = ctx.bot.appId;
    let texts: string[] = [];
    let names: string[] = [];
    let options: Record<string, OptionValue> = {};
    if (hit.shortcut) {
      const g = hit.groups ?? {};
      names = hit.shortcut.names.map((n) => fillTemplate(n, g));
      texts = hit.shortcut.texts.map((t) => fillTemplate(t, g));
      options = fillShortcutOptions(hit.shortcut.options, g);
    }
    const media = messageMedia(e);
    const cur0 = parseOptions(tokenize(hit.rest), p.options);
    const ref0 = parseOptions(tokenize(media.replyText), p.options);
    const optError = cur0.error ?? ref0.error;
    if (optError) {
      e.stopPropagation();
      await e.reply(optError);
      return;
    }
    Object.assign(options, ref0.options, cur0.options);
    const curIn = collect(cur0.rest, e, appId);
    const refIn = collect(ref0.rest, e, appId);
    const url = (u: string): ImageRef => ({ name: "", url: u });
    texts.push(...curIn.texts, ...refIn.texts);
    names.push(...curIn.names, ...refIn.names);
    let images = [...curIn.images, ...media.images.map(url), ...refIn.images, ...media.replyImages.map(url)];
    applyNames(images, names);

    // 需要 2 张图只给了 1 张时，发送者头像作为第一张
    if (p.min_images === 2 && images.length === 1) images.unshift(senderImage(e, appId));
    if (cfg.useSenderWhenNoImage && p.min_images === 1 && images.length === 0) images.push(senderImage(e, appId));
    if (cfg.useDefaultWhenNoText && p.min_texts > 0 && texts.length === 0) texts = [...p.default_texts];

    let cur = e;
    const textRange = numRange(p.min_texts, p.max_texts);
    const imageRange = numRange(p.min_images, p.max_images);

    if (texts.length < p.min_texts) {
      const msg = `文字数量不符，应为 ${textRange}，实际传入 ${texts.length}`;
      if (cfg.tooFewText === "prompt") {
        e.stopPropagation();
        await e.reply(msg);
        return;
      }
      if (cfg.tooFewText !== "get") return ctx.logger.info(`${info.key}: ${msg}`);
      e.stopPropagation();
      while (texts.length < p.min_texts) {
        await cur.reply(`请继续发送 ${numRange(p.min_texts - texts.length, p.max_texts - texts.length)} 段文字`);
        const next = await ask(cur, WAIT_MS);
        if (!next) return;
        cur = next;
        texts.push(...tokenize(next.content).flatMap((t) => (t.kind === "text" ? [t.text] : [])));
        texts = texts.slice(0, p.max_texts);
      }
    }
    if (texts.length > p.max_texts) {
      const msg = `文字数量不符，应为 ${textRange}，实际传入 ${texts.length}`;
      if (cfg.tooMuchText === "prompt") {
        e.stopPropagation();
        await cur.reply(msg);
        return;
      }
      if (cfg.tooMuchText !== "drop") return ctx.logger.info(`${info.key}: ${msg}`);
      texts = texts.slice(0, p.max_texts);
    }
    if (images.length < p.min_images) {
      const msg = `图片数量不符，应为 ${imageRange}，实际传入 ${images.length}`;
      if (cfg.tooFewImage === "prompt") {
        e.stopPropagation();
        await cur.reply(msg);
        return;
      }
      if (cfg.tooFewImage !== "get") return ctx.logger.info(`${info.key}: ${msg}`);
      e.stopPropagation();
      while (images.length < p.min_images) {
        await cur.reply(`请继续发送 ${numRange(p.min_images - images.length, p.max_images - images.length)} 张图片`);
        const next = await ask(cur, WAIT_MS);
        if (!next) return;
        cur = next;
        const got = gatherInput(next, next.content, appId);
        applyNames(got.images, got.names);
        images = [...images, ...got.images].slice(0, p.max_images);
      }
    }
    if (images.length > p.max_images) {
      const msg = `图片数量不符，应为 ${imageRange}，实际传入 ${images.length}`;
      if (cfg.tooMuchImage === "prompt") {
        e.stopPropagation();
        await cur.reply(msg);
        return;
      }
      if (cfg.tooMuchImage !== "drop") return ctx.logger.info(`${info.key}: ${msg}`);
      images = images.slice(0, p.max_images);
    }

    e.stopPropagation();
    await generate(cur, e, info, images, texts, options);
  };

  ctx.on("message", async (e) => {
    const turn = sessions.offer(e);
    if (turn) {
      e.stopPropagation();
      return turn;
    }
    if (!state) return;
    const prefix = prefixes.find((p) => e.content.startsWith(p));
    const body = prefix !== undefined ? e.content.slice(prefix.length) : cfg.allowNoPrefix !== false ? e.content : null;
    if (body === null) return;
    const hit = matchMeme(state, body);
    if (!hit) return;
    // 带前缀的关键词是明确的指令，群里 @ 的通常是要做表情的对象，不要求 @ 机器人；
    // 不带前缀的默认要 @，免得开了全量群消息后随口一句话就触发
    if (e.scene === "group" && prefix === undefined && cfg.groupRequireAt !== false && !e.isAtBot) {
      return ctx.logger.debug(`群聊中不带前缀且未 @ 机器人，跳过表情 ${hit.info.key}`);
    }
    if (!check(sessionId(e), hit.info.key)) return ctx.logger.info(`${sessionId(e)} 已禁用表情 ${hit.info.key}`);
    return sessions.start((ask) => makeMeme(e, hit, ask));
  });

  // ---- 命令 ----
  const ready = async (e: CommandEvent): Promise<State | null> => {
    if (state) return state;
    await e.reply("表情列表还没有加载，请检查 meme-generator 服务是否在运行");
    return null;
  };
  const meme = (fn: (e: CommandEvent, s: State) => Promise<unknown>) => async (e: CommandEvent) => {
    const s = await ready(e);
    if (!s) return;
    try {
      await fn(e, s);
    } catch (err) {
      if (!(err instanceof MemeError)) throw err;
      await replyMemeError(e, err);
    }
  };
  const brief = (m: MemeInfo) => `${m.key} (${m.keywords.join("/")})`;

  /** 按 key、关键词、快捷指令找表情；找不到时给出搜索建议。失败时已回复用户 */
  const findMeme = async (e: CommandEvent, s: State, name: string): Promise<MemeInfo | null> => {
    const found = s.names.get(name.toLowerCase()) ?? [];
    if (found.length === 1) return found[0]!;
    if (found.length > 1) {
      await e.reply(`找到 ${found.length} 个表情，请用表情名重新发送：\n${found.map((m, i) => `${i + 1}. ${brief(m)}`).join("\n")}`);
      return null;
    }
    const keys = (await client.search(name, false)).filter((k) => s.byKey.has(k)).slice(0, 5);
    if (keys.length) await e.reply(`表情 ${name} 不存在，你可能在找：\n${keys.map((k) => `* ${brief(s.byKey.get(k)!)}`).join("\n")}`);
    else await e.reply(`表情 ${name} 不存在！`);
    return null;
  };

  ctx.command(["表情包制作", "表情列表", "表情包列表", "头像表情包", "文字表情包"], { groupRequireAt: false, description: "查看可以制作的表情" }, meme(async (e, s) => {
    const now = Date.now();
    const hotFrom = now - Number(cfg.labelHotDays || 7) * 86_400_000;
    const counts = new Map<string, number>();
    for (const r of records) if (r[0] >= hotFrom) counts.set(r[1], (counts.get(r[1]) ?? 0) + 1);
    const sid = sessionId(e);
    const props: Record<string, { disabled: boolean; hot: boolean; new: boolean }> = {};
    for (const m of s.infos) {
      props[m.key] = {
        disabled: !check(sid, m.key),
        hot: (counts.get(m.key) ?? 0) >= Number(cfg.labelHotThreshold || 21),
        new: now - Date.parse(m.date_created) < Number(cfg.labelNewDays || 30) * 86_400_000,
      };
    }
    const img = await client.renderList({
      meme_properties: props,
      exclude_memes: [...disabled],
      sort_by: cfg.listSortBy || "keywords_pinyin",
      sort_reverse: !!cfg.listSortReverse,
      text_template: cfg.listTextTemplate || "{index}. {keywords}",
      add_category_icon: cfg.listAddCategoryIcon !== false,
    });
    await replyImage(e, img, "触发方式：“关键词 + 图片/文字/@某人”\n发送 “表情详情 + 关键词” 查看表情参数和预览\n目前支持的表情列表：");
  }));

  ctx.command(["表情详情", "表情帮助", "表情示例"], { groupRequireAt: false, description: "查看表情参数和预览", usage: "/表情详情 <关键词>" }, meme(async (e, s) => {
    if (!e.args[0]) return e.reply("用法：/表情详情 <关键词>");
    const info = await findMeme(e, s, e.args[0]);
    if (!info) return;
    const text = describeMeme(info);
    let preview: Uint8Array | null = null;
    try {
      preview = await client.preview(info.key);
    } catch (err) {
      ctx.logger.warn(`表情 ${info.key} 预览生成失败`, err);
    }
    if (preview) await replyImage(e, preview, `${text}\n表情预览：`);
    else await e.reply(text);
  }));

  ctx.command(["表情搜索", "表情查找", "表情查询"], { groupRequireAt: false, description: "搜索表情", usage: "/表情搜索 <关键词> [页码]" }, meme(async (e, s) => {
    const q = e.args[0];
    if (!q) return e.reply("用法：/表情搜索 <关键词> [页码]");
    const found = (await client.search(q, true)).flatMap((k) => (s.byKey.has(k) ? [s.byKey.get(k)!] : []));
    if (!found.length) return e.reply("没有找到相关表情！");
    // 原插件靠多轮对话翻页，这里改成带页码，避免占用被动回复次数
    const per = 5;
    const total = Math.ceil(found.length / per);
    const page = Math.min(total, Math.max(1, Math.floor(Number(e.args[1])) || 1));
    const start = (page - 1) * per;
    const body = found
      .slice(start, start + per)
      .map((m, i) => `${start + i + 1}. ${brief(m)}${m.tags.length ? `\n    tags: ${m.tags.join("、")}` : ""}`)
      .join("\n");
    await e.reply(total > 1 ? `${body}\n\n第 ${page}/${total} 页，发送 “表情搜索 ${q} 页码” 翻页` : body);
  }));

  const toggle = (names: string[], description: string, global: boolean, apply: (e: CommandEvent, key: string) => string) => {
    ctx.command(names, { groupRequireAt: false, description, usage: `/${names[0]} <关键词>` }, meme(async (e, s) => {
      if (global ? !isSuperuser(e) : !canEdit(e)) return e.reply(global ? "只有超级用户可以修改表情的管控模式" : "只有群主、管理员或超级用户可以开关表情");
      if (!e.args[0]) return e.reply(`用法：/${names[0]} <关键词>`);
      const info = await findMeme(e, s, e.args[0]);
      if (info) await e.reply(apply(e, info.key));
    }));
  };
  toggle(["禁用表情"], "在当前群/单聊禁用表情", false, (e, key) => {
    updateMode(key, (m) => {
      const sid = sessionId(e);
      if (m.mode === 0 && !m.black_list.includes(sid)) m.black_list.push(sid);
      if (m.mode === 1) m.white_list = m.white_list.filter((x) => x !== sid);
    });
    return `表情 ${key} 禁用成功`;
  });
  toggle(["启用表情"], "在当前群/单聊启用表情", false, (e, key) => {
    updateMode(key, (m) => {
      const sid = sessionId(e);
      if (m.mode === 1 && !m.white_list.includes(sid)) m.white_list.push(sid);
      if (m.mode === 0) m.black_list = m.black_list.filter((x) => x !== sid);
    });
    return `表情 ${key} 启用成功`;
  });
  toggle(["全局禁用表情"], "把表情设为白名单模式（仅超级用户）", true, (_e, key) => {
    updateMode(key, (m) => (m.mode = 1));
    return `表情 ${key} 已设为白名单模式`;
  });
  toggle(["全局启用表情"], "把表情设为黑名单模式（仅超级用户）", true, (_e, key) => {
    updateMode(key, (m) => (m.mode = 0));
    return `表情 ${key} 已设为黑名单模式`;
  });

  ctx.command(["随机表情"], { groupRequireAt: false, description: "用给出的图片/文字随机制作表情", usage: "/随机表情 [图片/文字/@某人]" }, meme(async (e, s) => {
    const got = gatherInput(e, e.argText, ctx.bot.appId);
    applyNames(got.images, got.names);
    const sid = sessionId(e);
    const fit = s.infos.filter((m) => {
      const p = m.params;
      return check(sid, m.key) && p.min_images <= got.images.length && got.images.length <= p.max_images && p.min_texts <= got.texts.length && got.texts.length <= p.max_texts;
    });
    if (!fit.length) return e.reply("找不到符合参数数量的表情");
    const info = fit[Math.floor(Math.random() * fit.length)]!;
    await generate(e, e, info, got.images, got.texts, {}, cfg.randomShowInfo !== false);
  }));

  // [我的][全局]<时间段>表情调用统计 [表情名]：每种组合都注册成别名
  const [statName, ...statAliases] = statCommandNames();
  ctx.command([statName!, ...statAliases], {
    groupRequireAt: false,
    description: "表情调用次数统计图",
    usage: "/[我的][全局][日|本日|周|本周|月|本月|年|本年]表情调用统计 [表情名]",
  }, meme(async (e, s) => {
    const typed = e.content.slice(e.prefix.length).trim().split(/\s+/)[0] ?? "";
    const q = parseStatCommand(typed) ?? { my: false, global: false, type: "24h" as const };
    const target = e.args[0] ? await findMeme(e, s, e.args[0]) : null;
    if (e.args[0] && !target) return;
    const sid = sessionId(e);
    const uid = e.author.openid;
    // 我的+全局：该用户在所有会话；我的：当前会话里该用户；全局：所有；默认：当前会话
    const keep = (r: MemeRecord) =>
      q.my && q.global ? r[3] === uid : q.my ? r[2] === sid && r[3] === uid : q.global ? true : r[2] === sid;
    const now = new Date();
    const range = statBuckets(q.type, now, []);
    const from = range.start.getTime();
    const hits = records.filter((r) => r[0] >= from && keep(r) && (target ? r[1] === target.key : s.byKey.has(r[1])));
    if (!hits.length) return e.reply("暂时没有表情调用记录");
    const { humanized, counts } = statBuckets(q.type, now, hits.map((r) => r[0]));
    if (target) {
      const title = `表情“${target.keywords.join("/")}”${humanized}调用统计（总调用次数为 ${hits.length}）`;
      return replyImage(e, await client.renderStatistics(title, "time_count", counts));
    }
    const byKey = new Map<string, number>();
    for (const r of hits) byKey.set(r[1], (byKey.get(r[1]) ?? 0) + 1);
    const memeCounts = [...byKey].sort((a, b) => a[1] - b[1]).map(([k, n]): [string, number] => [s.byKey.get(k)!.keywords.join("/"), n]);
    const title = `${humanized}表情调用统计（总调用次数为 ${hits.length}）`;
    await replyImage(e, await client.renderStatistics(title, "meme_count", memeCounts));
    await replyImage(e, await client.renderStatistics(title, "time_count", counts));
  }));

  registerImageOperations(ctx, {
    client,
    limit: () => Math.max(1, Math.min(5, Math.floor(Number(cfg.multiImageLimit)) || 4)),
    gather: (e) => gatherInput(e, e.argText, ctx.bot.appId),
    upload: uploadImages,
    replyImage,
    replyMemeError,
  });
}

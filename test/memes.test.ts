import assert from "node:assert/strict";
import { cpSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BotRuntime } from "../src/bot.ts";
import { optionFlags, parseCrop, parseOptions, parseResize, parseStatCommand, shortcutRegex, statBuckets, tokenize } from "../plugins/memes/parse.ts";
import type { MemeInfo } from "../plugins/memes/api.ts";
import { fakeQQ, tempEnv, waitFor } from "./helpers.ts";

const PLUGIN_SRC = fileURLToPath(new URL("../plugins/memes", import.meta.url));
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const circle = { type: "boolean" as const, name: "circle", default: false, description: "圆", parser_flags: { short: true, long: true, short_aliases: ["圆"], long_aliases: [] } };
const ratio = { type: "float" as const, name: "ratio", default: 2, minimum: 1, maximum: 10, parser_flags: { short: false, long: true, short_aliases: [], long_aliases: [] } };

function info(key: string, keywords: string[], p: Partial<MemeInfo["params"]>, shortcuts: MemeInfo["shortcuts"] = []): MemeInfo {
  return {
    key,
    keywords,
    shortcuts,
    tags: [],
    date_created: "2021-08-01T00:00:00+08:00",
    date_modified: "2021-08-01T00:00:00+08:00",
    params: { min_images: 0, max_images: 0, min_texts: 0, max_texts: 0, default_texts: [], options: [], ...p },
  };
}

const INFOS = [
  info("petpet", ["摸", "rua"], { min_images: 1, max_images: 1, options: [circle] }),
  info("choyen", ["5000兆"], { min_texts: 2, max_texts: 2 }),
  info("oshi", ["我推"], { min_images: 1, max_images: 1 }, [{ pattern: "我推的(?P<name>\\S+)", humanized: "我推的xx", names: [], texts: [], options: { name: "{name}" } }]),
];

test("memes：分词、选项、快捷指令、统计命令", () => {
  assert.deepEqual(tokenize('摸<@U1> "a b" #小明'), [
    { kind: "text", text: "摸" },
    { kind: "at", id: "U1" },
    { kind: "text", text: "a b" },
    { kind: "text", text: "#小明" },
  ]);
  assert.deepEqual(optionFlags(circle), ["-c", "-圆", "--circle"]);
  const p = parseOptions(tokenize("-圆 --ratio 2.5 你好 -x"), [circle, ratio]);
  assert.deepEqual(p.options, { circle: true, ratio: 2.5 });
  assert.deepEqual(p.rest, [{ kind: "text", text: "你好" }, { kind: "text", text: "-x" }]);
  assert.equal(parseOptions(tokenize("--ratio abc"), [ratio]).error, "选项 --ratio 需要数字");

  const re = shortcutRegex("低情商[\\s:：]*(?P<low>\\S+)\\s*高情商[\\s:：]*(?P<high>\\S+)")!;
  assert.deepEqual({ ...re.exec("低情商 a 高情商 b 后面")!.groups }, { low: "a", high: "b" });
  // 快捷指令后面必须是空白或结尾
  assert.equal(shortcutRegex("一直一直")!.test("一直一直啊"), false);

  assert.deepEqual(parseStatCommand("我的今日表情调用统计"), { my: true, global: false, type: "day" });
  assert.deepEqual(parseStatCommand("全局表情使用统计"), { my: false, global: true, type: "24h" });
  assert.equal(parseStatCommand("表情调用"), null);

  const now = new Date(2026, 10, 2, 12, 30);
  const b = statBuckets("day", now, [new Date(2026, 10, 2, 0, 10).getTime(), new Date(2026, 10, 2, 12, 5).getTime()]);
  assert.equal(b.counts.length, 13);
  assert.deepEqual(b.counts[0], ["00:00", 1]);
  assert.deepEqual(b.counts[12], ["12:00", 1]);

  const img = { width: 200, height: 100, is_multi_frame: false };
  assert.deepEqual(parseResize("50%", img), { width: 100, height: 50 });
  assert.deepEqual(parseResize("100x", img), { width: 100, height: undefined });
  assert.deepEqual(parseCrop("1:1", img), { left: 50, top: 0, right: 150, bottom: 100 });
});

/** 只实现插件用到的接口 */
function fakeMemeServer(): Promise<{ server: Server; url: string; generated: any[] }> {
  const generated: any[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = req.url ?? "";
      const json = (v: unknown, status = 200) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(v));
      if (url === "/meme/version") return res.end("0.2.3");
      if (url === "/meme/infos") return json(INFOS);
      if (url === "/img/a.png") return res.writeHead(200, { "Content-Type": "image/png" }).end(PNG);
      if (url === "/image/upload") return json({ image_id: "up1" });
      if (url.startsWith("/image/")) return res.writeHead(200, { "Content-Type": "image/png" }).end(PNG);
      const m = /^\/memes\/(\w+)$/.exec(url);
      if (m) {
        const req = JSON.parse(body);
        generated.push({ key: m[1], ...req });
        const def = INFOS.find((x) => x.key === m[1])!;
        if (req.images.length < def.params.min_images) {
          return json({ code: 550, message: "x", data: { min: 1, max: 1, actual: req.images.length } }, 500);
        }
        return json({ image_id: "out1" });
      }
      res.writeHead(404).end("not found");
    });
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => {
    const addr = server.address() as { port: number };
    r({ server, url: `http://127.0.0.1:${addr.port}`, generated });
  }));
}

let seq = 0;
/** 全量群消息：没有 @ 机器人，mentions 里只有被 @ 的群成员 */
function group(content: string, mentions: unknown[]) {
  const id = `G${++seq}`;
  return {
    op: 0,
    id: `GROUP_MESSAGE_CREATE:${id}`,
    t: "GROUP_MESSAGE_CREATE",
    d: {
      id,
      author: { id: "MEM1", member_openid: "MEM1", member_role: "member", bot: false },
      content,
      group_openid: "G1",
      mentions,
      message_type: 0,
      message_scene: { source: "default", ext: [`msg_idx=REFIDX_${id}`] },
      timestamp: new Date().toISOString(),
    },
  };
}

function c2c(content: string, attachments: unknown[] = []) {
  const id = `M${++seq}`;
  return {
    op: 0,
    id: `E${seq}`,
    t: "C2C_MESSAGE_CREATE",
    d: { id, author: { id: "U1", user_openid: "U1" }, content, attachments, timestamp: new Date().toISOString() },
  };
}

test("memes：关键词、图片附件、二进制上传、续接索要文字", async () => {
  const meme = await fakeMemeServer();
  const env = tempEnv({
    bot: { appId: "1", secret: "secret", mode: "none" },
    hotReload: false,
    plugins: { memes: { enabled: true, config: { baseUrl: meme.url, tooFewText: "get", tooFewImage: "prompt" } } },
  });
  cpSync(PLUGIN_SRC, join(env.paths.pluginsDir, "memes"), { recursive: true });
  const qq = fakeQQ();
  const bot = new BotRuntime(env.paths, { fetchImpl: qq.impl });
  bot.logs.console = false;
  try {
    await bot.plugins.loadAll();
    await waitFor(() => bot.logs.recent(100).some((l) => /已连接 meme-generator/.test(l.message)), 3000, "加载表情列表");

    // 图片来自消息附件，-圆 为选项；结果走二进制上传
    const rec = await bot.ingest(c2c("摸 -圆", [{ url: `${meme.url}/img/a.png`, content_type: "image/png" }]), "websocket");
    assert.deepEqual(meme.generated[0], { key: "petpet", images: [{ name: "", id: "up1" }], texts: [], options: { circle: true } });
    const upload = qq.calls.find((c) => c.url.endsWith("/v2/users/U1/files"))!;
    assert.equal(upload.body.file_type, 1);
    assert.equal(upload.body.file_name, "image.png");
    assert.equal(upload.body.file_data, PNG.toString("base64"));
    assert.equal(upload.body.url, undefined);
    assert.equal(rec!.replies[0]!.body.msg_type, 7);
    assert.equal(rec!.trace!.handledBy.includes("memes"), true);

    // 快捷指令把命名分组填进选项
    await bot.ingest(c2c("我推的阿库娅", [{ url: `${meme.url}/img/a.png`, content_type: "image/png" }]), "websocket");
    assert.deepEqual(meme.generated[1].options, { name: "阿库娅" });

    // 缺图片且策略为 prompt：提示数量
    const few = await bot.ingest(c2c("摸"), "websocket");
    assert.equal(few!.replies[0]!.body.content, "图片数量不符，应为 1，实际传入 0");

    // 缺文字且策略为 get：先提示，下一条消息补上后在新消息上回复
    const ask = await bot.ingest(c2c("5000兆 你好"), "websocket");
    assert.equal(ask!.replies[0]!.body.content, "请继续发送 1 段文字");
    const done = await bot.ingest(c2c("世界"), "websocket");
    assert.deepEqual(meme.generated.at(-1).texts, ["你好", "世界"]);
    assert.equal(done!.replies[0]!.body.msg_type, 7);
    assert.equal(done!.replies[0]!.body.msg_id, (done!.raw.d as any).id);

    // 普通消息不会被吃掉
    const other = await bot.ingest(c2c("今天天气不错"), "websocket");
    assert.equal(other!.replies.length, 0);

    // 群里带前缀 + @别人（不 @ 机器人）：@ 的人是表情对象，直接触发
    const mem2 = [{ id: "MEM2", member_openid: "MEM2", username: "Lay1nn", bot: false, is_you: false }];
    const n = meme.generated.length;
    const grp = await bot.ingest(group("/摸 <@MEM2> ", mem2), "websocket");
    assert.equal(meme.generated.length, n + 1);
    assert.deepEqual(meme.generated.at(-1).images, [{ name: "Lay1nn", id: "up1" }]);
    assert.equal(grp!.replies[0]!.body.msg_type, 7);
    assert.ok(qq.calls.some((c) => c.url.endsWith("/v2/groups/G1/files") && c.body.file_data));

    // 群里不带前缀且不 @ 机器人：不触发，避免随口一句话就做表情
    await bot.ingest(group("摸 <@MEM2>", mem2), "websocket");
    assert.equal(meme.generated.length, n + 1);

    // 管理命令在群里也不需要 @ 机器人
    const detail = await bot.ingest(group("/表情详情 摸", []), "websocket");
    assert.match(String(detail!.replies[0]!.body.content), /^表情名：petpet/);
  } finally {
    await bot.stop();
    env.cleanup();
    meme.server.close();
  }
});

test("memes：调试台的二进制图片不上传平台，可在面板预览", async () => {
  const env = tempEnv({ bot: { appId: "1", secret: "secret", mode: "none" }, hotReload: false });
  const qq = fakeQQ();
  const bot = new BotRuntime(env.paths, { fetchImpl: qq.impl });
  bot.logs.console = false;
  try {
    const sent = await (bot as any).simOutbox().upload("c2c", "U1", 1, { data: new Uint8Array(PNG), name: "a.png" });
    const id = /^SIM_MEDIA:1:([0-9a-f]{16})$/.exec(sent.file_info)![1]!;
    assert.deepEqual(Buffer.from(bot.getSimMedia(id)!.data), PNG);
    assert.equal(qq.calls.filter((c) => c.url.includes("/files")).length, 0);
    await assert.rejects(
      (bot as any).simOutbox().upload("c2c", "U1", 1, { data: new Uint8Array(5 * 1024 * 1024 + 1), name: "big.png" }),
      /最大 5MB/,
    );
  } finally {
    await bot.stop();
    env.cleanup();
  }
});

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BotRuntime } from "../src/bot.ts";
import { groupRequiresAt } from "../src/dispatcher.ts";
import { verifyHttpPluginBody } from "../src/plugins/http.ts";
import { signPayload } from "../src/qq/sign.ts";
import { createServer as createWeb } from "../src/web/server.ts";
import { fakeQQ, tempEnv, waitFor } from "./helpers.ts";

const PLUGIN_V1 = `
import { definePlugin } from "#sdk";
import { word } from "./word.ts";
export default definePlugin({
  name: "hello",
  config: { suffix: { type: "string", default: "!" } },
  setup(ctx) {
    ctx.command(["hi", "嗨"], { description: "打招呼" }, (e) => e.reply(word() + " " + e.args.join("|") + ctx.config.suffix));
    ctx.on("interaction", async (e) => { await e.reply("clicked " + e.buttonData); });
    ctx.on("message", (e) => { if (e.content === "boom") throw new Error("kaboom"); });
    ctx.route("GET", "/info/:name", (req) => ({ name: req.params.name }));
  },
});`;

function writePlugin(dir: string, word: string, body = PLUGIN_V1) {
  mkdirSync(join(dir, "hello"), { recursive: true });
  writeFileSync(join(dir, "hello", "index.ts"), body);
  writeFileSync(join(dir, "hello", "word.ts"), `export const word = () => ${JSON.stringify(word)};`);
}

const baseConfig = {
  bot: { appId: "1001", secret: "secret", mode: "webhook", intents: ["GROUP_AND_C2C_EVENT"] },
  hotReload: false,
};

function c2c(content: string, id = `M${Math.random()}`) {
  return {
    op: 0,
    id: `E-${id}`,
    t: "C2C_MESSAGE_CREATE",
    d: { id, author: { user_openid: "U1" }, content, timestamp: new Date().toISOString(), message_scene: { ext: [`msg_idx=${id}`] } },
  };
}

test("命令分发、被动回复、msg_seq 递增、插件错误隔离", async () => {
  const env = tempEnv(baseConfig);
  writePlugin(env.paths.pluginsDir, "hello");
  const qq = fakeQQ();
  const bot = new BotRuntime(env.paths, { fetchImpl: qq.impl });
  bot.logs.console = false;
  try {
    await bot.plugins.loadAll();
    const rec = await bot.ingest(c2c("/hi a \"b c\"", "M1"), "webhook");
    assert.equal(rec?.trace?.command?.name, "hi");
    const sends = qq.calls.filter((c) => c.url.endsWith("/v2/users/U1/messages"));
    assert.equal(sends.length, 1);
    assert.equal(sends[0]!.headers.authorization, "QQBot TOKEN1");
    assert.deepEqual(sends[0]!.body, { msg_type: 0, content: "hello a|b c!", msg_id: "M1", msg_seq: 1 });

    // 别名 + 同一条消息再次回复时 msg_seq 递增
    await bot.ingest(c2c("/嗨", "M2"), "webhook");
    const p = c2c("/hi", "M2");
    p.d.message_scene.ext = ["msg_idx=other"];
    await bot.ingest(p, "webhook");
    const m2 = qq.calls.filter((c) => c.body?.msg_id === "M2").map((c) => c.body.msg_seq);
    assert.deepEqual(m2, [1, 2]);

    // 重复推送被去重
    const before = qq.calls.length;
    const dup = await bot.ingest(c2c("/hi", "M1"), "webhook");
    assert.equal(dup, null);
    assert.equal(qq.calls.length, before);

    // 插件抛错不影响进程，并记入统计
    const boom = await bot.ingest(c2c("boom", "M3"), "webhook");
    assert.equal(boom?.trace?.errors[0]?.message, "kaboom");
    assert.equal(bot.plugins.plugins.get("hello")!.stats.errors, 1);
  } finally {
    await bot.stop();
    env.cleanup();
  }
});

test("群聊命令与互动事件：event_id 回复 + 自动 ACK", async () => {
  const env = tempEnv(baseConfig);
  writePlugin(env.paths.pluginsDir, "hello");
  const qq = fakeQQ();
  const bot = new BotRuntime(env.paths, { fetchImpl: qq.impl });
  bot.logs.console = false;
  try {
    await bot.plugins.loadAll();
    await bot.ingest(
      { op: 0, id: "EG1", t: "GROUP_AT_MESSAGE_CREATE", d: { id: "GM1", author: { member_openid: "MEM1" }, group_openid: "G1", content: " /hi", timestamp: new Date().toISOString() } },
      "websocket",
    );
    const g = qq.calls.find((c) => c.url.endsWith("/v2/groups/G1/messages"));
    assert.equal(g?.body.msg_id, "GM1");

    await bot.ingest(
      {
        op: 0,
        id: "INTERACTION_CREATE:abc",
        t: "INTERACTION_CREATE",
        d: { id: "ITA1", type: 11, scene: "group", chat_type: 1, group_openid: "G1", group_member_openid: "MEM1", data: { type: 11, resolved: { button_id: "b1", button_data: "yes" } } },
      },
      "websocket",
    );
    const reply = qq.calls.find((c) => c.body?.content === "clicked yes");
    assert.equal(reply?.body.event_id, "INTERACTION_CREATE:abc");
    const ack = qq.calls.find((c) => c.url.endsWith("/interactions/ITA1"));
    assert.equal(ack?.method, "PUT");
    assert.deepEqual(ack?.body, { code: 0 });
  } finally {
    await bot.stop();
    env.cleanup();
  }
});

// 结构取自真实平台推送的 GROUP_MESSAGE_CREATE（id 已替换）
function groupFull(content: string, id: string, mentionBot: boolean) {
  return {
    op: 0,
    id: `GROUP_MESSAGE_CREATE:${id}`,
    t: "GROUP_MESSAGE_CREATE",
    d: {
      id,
      author: { id: "MEM2", member_openid: "MEM2", member_role: "owner", bot: false },
      content,
      group_id: "G2",
      group_openid: "G2",
      mentions: mentionBot
        ? [{ bot: true, id: "BOTMEM", member_openid: "BOTMEM", is_you: true, scope: "single", username: "bot" }]
        : [],
      message_scene: { ext: [`msg_idx=REFIDX_${id}`], source: "default" },
      message_type: 0,
      timestamp: "2026-11-01T20:38:53+08:00",
    },
  };
}

test("全量群消息：去掉 @机器人 标记后匹配命令，未 @ 时不触发", async () => {
  const env = tempEnv(baseConfig);
  writePlugin(env.paths.pluginsDir, "hello");
  const qq = fakeQQ();
  const bot = new BotRuntime(env.paths, { fetchImpl: qq.impl });
  bot.logs.console = false;
  try {
    await bot.plugins.loadAll();
    const at = await bot.ingest(groupFull("<@BOTMEM> /hi x ", "GF1", true), "websocket");
    assert.equal(at?.summary?.content, "/hi x");
    assert.equal(at?.summary?.isAtBot, true);
    assert.equal(at?.trace?.command?.name, "hi");
    const sent = qq.calls.find((c) => c.url.endsWith("/v2/groups/G2/messages"));
    assert.deepEqual(sent?.body, { msg_type: 0, content: "hello x!", msg_id: "GF1", msg_seq: 1 });

    // @ 其他人的标记保留
    const other = await bot.ingest(groupFull("<@SOMEONE> /hi", "GF2", false), "websocket");
    assert.equal(other?.summary?.content, "<@SOMEONE> /hi");

    // 不 @ 机器人：默认不触发命令
    const plain = await bot.ingest(groupFull("/hi", "GF3", false), "websocket");
    assert.equal(plain?.summary?.isAtBot, false);
    assert.equal(plain?.trace?.command, undefined);

    // 关闭限制后可以触发
    bot.config.update((c) => {
      c.groupCommandRequireAt = false;
    });
    const allowed = await bot.ingest(groupFull("/hi", "GF4", false), "websocket");
    assert.equal(allowed?.trace?.command?.name, "hi");

    bot.config.update((c) => {
      c.groupCommandRequireAt = true;
    });

    // 未 @ 时记录未触发原因
    const skipped = await bot.ingest(groupFull("/hi", "GF6", false), "websocket");
    assert.deepEqual(skipped?.trace?.skipped, { command: "hi", reason: "群聊中未 @ 机器人" });

    // 面板按命令设置：只放开 hi
    bot.config.update((c) => {
      c.groupCommandOverrides = { hi: false };
    });
    const free = await bot.ingest(groupFull("/hi", "GF7", false), "websocket");
    assert.equal(free?.trace?.command?.name, "hi");
    // 别名同样生效（按主命令名匹配）
    const alias = await bot.ingest(groupFull("/嗨", "GF8", false), "websocket");
    assert.equal(alias?.trace?.command?.name, "hi");

    // 同一条消息先后以 GROUP_AT_MESSAGE_CREATE 和 GROUP_MESSAGE_CREATE 推送，只处理一次
    const atEv = groupFull(" /hi", "GF5", true);
    atEv.t = "GROUP_AT_MESSAGE_CREATE";
    assert.ok(await bot.ingest(atEv, "websocket"));
    assert.equal(await bot.ingest(groupFull("<@BOTMEM> /hi", "GF5", true), "websocket"), null);
  } finally {
    await bot.stop();
    env.cleanup();
  }
});

test("群聊 @ 规则优先级：面板设置 > 插件声明 > 全局默认", () => {
  const cfg = (global: boolean, overrides: Record<string, boolean> = {}) => ({ groupCommandRequireAt: global, groupCommandOverrides: overrides });
  // 全局默认
  assert.equal(groupRequiresAt({ name: "a" }, cfg(true)), true);
  assert.equal(groupRequiresAt({ name: "a" }, cfg(false)), false);
  // 插件声明覆盖全局
  assert.equal(groupRequiresAt({ name: "a", groupRequireAt: false }, cfg(true)), false);
  assert.equal(groupRequiresAt({ name: "a", groupRequireAt: true }, cfg(false)), true);
  // 面板设置覆盖插件声明
  assert.equal(groupRequiresAt({ name: "a", groupRequireAt: false }, cfg(true, { a: true })), true);
  assert.equal(groupRequiresAt({ name: "a", groupRequireAt: true }, cfg(true, { a: false })), false);
});

test("插件重载：依赖模块一起更新，停用后命令失效", async () => {
  const env = tempEnv(baseConfig);
  writePlugin(env.paths.pluginsDir, "v1");
  const qq = fakeQQ();
  const bot = new BotRuntime(env.paths, { fetchImpl: qq.impl });
  bot.logs.console = false;
  try {
    await bot.plugins.loadAll();
    await bot.ingest(c2c("/hi", "R1"), "simulator");
    writePlugin(env.paths.pluginsDir, "v2");
    await bot.plugins.load("hello");
    const rec = await bot.ingest(c2c("/hi", "R2"), "simulator");
    assert.equal(rec?.replies[0]?.body.content, "v2 !");
    assert.equal(rec?.replies[0]?.simulated, true);
    // 模拟事件不会调用真实发送接口
    assert.equal(qq.calls.some((c) => c.url.includes("/messages")), false);

    await bot.plugins.setConfig("hello", { suffix: "?" });
    const rec2 = await bot.ingest(c2c("/hi", "R3"), "simulator");
    assert.equal(rec2?.replies[0]?.body.content, "v2 ?");

    await bot.plugins.setEnabled("hello", false);
    const rec3 = await bot.ingest(c2c("/hi", "R4"), "simulator");
    assert.equal(rec3?.trace?.command, undefined);
    assert.equal(bot.config.get().plugins.hello?.enabled, false);
  } finally {
    await bot.stop();
    env.cleanup();
  }
});

test("热重载：保存文件后自动重新加载", async () => {
  const env = tempEnv({ ...baseConfig, hotReload: true });
  writePlugin(env.paths.pluginsDir, "before");
  const bot = new BotRuntime(env.paths, { fetchImpl: fakeQQ().impl });
  bot.logs.console = false;
  try {
    await bot.plugins.loadAll();
    bot.plugins.watch();
    const loadedAt = bot.plugins.plugins.get("hello")!.loadedAt!;
    await new Promise((r) => setTimeout(r, 50));
    writeFileSync(join(env.paths.pluginsDir, "hello", "word.ts"), `export const word = () => "after";`);
    await waitFor(() => (bot.plugins.plugins.get("hello")?.loadedAt ?? 0) > loadedAt, 4000, "hot reload");
    const rec = await bot.ingest(c2c("/hi", "H1"), "simulator");
    assert.equal(rec?.replies[0]?.body.content, "after !");
  } finally {
    await bot.stop();
    env.cleanup();
  }
});

test("HTTP 外部插件：签名推送、响应内回复、回调 API", async () => {
  const env = tempEnv(baseConfig);
  const received: { headers: any; body: string }[] = [];
  const srv = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    received.push({ headers: req.headers, body });
    const { event } = JSON.parse(body);
    if (event.content === "ping") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ reply: ["pong1", { content: "pong2" }], block: true }));
    } else res.writeHead(204).end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;

  const qq = fakeQQ({
    // HTTP 插件的请求走真实 fetch，其余走模拟
    onRequest: () => undefined,
  });
  const realFetch = globalThis.fetch;
  const mixed: typeof fetch = (input, init) =>
    String(input).startsWith(`http://127.0.0.1:${port}`) ? realFetch(input, init) : qq.impl(input, init);
  const bot = new BotRuntime(env.paths, { fetchImpl: mixed });
  bot.logs.console = false;
  bot.config.update((c) => {
    c.httpPlugins.push({ id: "ext", name: "ext", url: `http://127.0.0.1:${port}/hook`, secret: "s3cret", enabled: true, events: ["message"], timeoutMs: 3000 });
  });
  try {
    await bot.ingest(c2c("ping", "X1"), "webhook");
    assert.equal(received.length, 1);
    const h = received[0]!.headers;
    assert.ok(verifyHttpPluginBody("s3cret", h["x-qqbot-timestamp"], received[0]!.body, h["x-qqbot-signature"]));
    const replies = qq.calls.filter((c) => c.body?.msg_id === "X1").map((c) => [c.body.content, c.body.msg_seq]);
    assert.deepEqual(replies, [["pong1", 1], ["pong2", 2]]);

    // 事件过滤：互动事件不推送给只订阅 message 的插件
    await bot.ingest({ op: 0, id: "I9", t: "INTERACTION_CREATE", d: { id: "ITA9", type: 11, scene: "c2c", user_openid: "U1" } }, "webhook");
    assert.equal(received.length, 1);

    // 回调 API
    const app = await createWeb(bot, { publicDir: env.paths.publicDir, vueDir: env.paths.publicDir });
    const unauthorized = await app.inject({ method: "POST", url: "/api/ext/ext/send", payload: { scene: "c2c", target: "U1", message: "x" } });
    assert.equal(unauthorized.statusCode, 401);
    const ok = await app.inject({
      method: "POST",
      url: "/api/ext/ext/send",
      headers: { authorization: "Bearer s3cret", "content-type": "application/json" },
      payload: { scene: "group", target: "G9", message: { content: "主动消息" } },
    });
    assert.equal(ok.statusCode, 200, ok.body);
    const active = qq.calls.find((c) => c.url.endsWith("/v2/groups/G9/messages"));
    assert.deepEqual(active?.body, { msg_type: 0, content: "主动消息" });
    await app.close();
  } finally {
    await bot.stop();
    srv.close();
    env.cleanup();
  }
});

test("Web：登录鉴权、CSRF 头、Webhook 端点、插件路由、模拟器", async () => {
  const env = tempEnv(baseConfig);
  writePlugin(env.paths.pluginsDir, "web");
  const qq = fakeQQ();
  const bot = new BotRuntime(env.paths, { fetchImpl: qq.impl });
  bot.logs.console = false;
  await bot.plugins.loadAll();
  const app = await createWeb(bot, { publicDir: env.paths.publicDir, vueDir: env.paths.publicDir });
  try {
    assert.equal((await app.inject({ method: "GET", url: "/api/status" })).statusCode, 401);
    const state = (await app.inject({ method: "GET", url: "/api/auth/state" })).json();
    assert.equal(state.initialized, false);

    const short = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { password: "123" } });
    assert.equal(short.statusCode, 400);
    const setup = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { password: "correct-horse" } });
    assert.equal(setup.statusCode, 200);
    const cookie = String(setup.headers["set-cookie"]).split(";")[0]!;
    assert.match(String(setup.headers["set-cookie"]), /HttpOnly/);

    assert.equal((await app.inject({ method: "POST", url: "/api/auth/setup", payload: { password: "another-pass" } })).statusCode, 409);
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "wrong-pass" } })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "correct-horse" } })).statusCode, 200);

    const status = await app.inject({ method: "GET", url: "/api/status", headers: { cookie } });
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().mode, "webhook");

    // 写操作缺少 X-Requested-With 被拒
    const csrf = await app.inject({ method: "POST", url: "/api/simulate", headers: { cookie }, payload: { content: "/hi" } });
    assert.equal(csrf.statusCode, 403);
    const sim = await app.inject({
      method: "POST",
      url: "/api/simulate",
      headers: { cookie, "x-requested-with": "qqbot-panel" },
      payload: { kind: "message", scene: "group", content: "/hi x" },
    });
    assert.equal(sim.statusCode, 200);
    assert.equal(sim.json().record.replies[0].body.content, "web x!");

    // 调试台模拟不 @ 的群消息 + 通过设置 API 按命令放开
    const hdr = { cookie, "x-requested-with": "qqbot-panel" };
    const noAt = await app.inject({ method: "POST", url: "/api/simulate", headers: hdr, payload: { kind: "message", scene: "group", atBot: false, content: "/hi" } });
    assert.equal(noAt.json().record.type, "GROUP_MESSAGE_CREATE");
    assert.equal(noAt.json().record.trace.skipped.command, "hi");
    const put = await app.inject({ method: "PUT", url: "/api/settings", headers: hdr, payload: { groupCommandOverrides: { HI: false, bad: "x" } } });
    assert.equal(put.statusCode, 200);
    assert.deepEqual(bot.config.get().groupCommandOverrides, { hi: false });
    const cmds = (await app.inject({ method: "GET", url: "/api/commands", headers: { cookie } })).json();
    const hi = cmds.commands.find((c: { name: string }) => c.name === "hi");
    assert.equal(hi.groupOverride, false);
    assert.equal(hi.groupRequireAtEffective, false);
    const noAt2 = await app.inject({ method: "POST", url: "/api/simulate", headers: hdr, payload: { kind: "message", scene: "group", atBot: false, content: "/hi y" } });
    assert.equal(noAt2.json().record.replies[0].body.content, "web y!");

    // 设置接口不回传 secret 明文
    const settings = (await app.inject({ method: "GET", url: "/api/settings", headers: { cookie } })).json();
    assert.equal(settings.bot.secretSet, true);
    assert.equal(settings.bot.secret, undefined);
    assert.notEqual(settings.bot.secretMasked, "secret");

    // 插件路由默认需要登录
    assert.equal((await app.inject({ method: "GET", url: "/p/hello/info/abc" })).statusCode, 401);
    const route = await app.inject({ method: "GET", url: "/p/hello/info/abc", headers: { cookie } });
    assert.deepEqual(route.json(), { name: "abc" });

    // Webhook：地址验证 + 签名事件
    const v = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: { "content-type": "application/json", "x-bot-appid": "1001" },
      payload: '{"d":{"plain_token":"tok","event_ts":"123"},"op":13}',
    });
    assert.equal(v.json().signature, signPayload("secret", "123", "tok"));

    const ev = JSON.stringify(c2c("/hi via-webhook", "WH1"));
    const ts = String(Math.floor(Date.now() / 1000));
    const bad = await app.inject({ method: "POST", url: "/webhook", headers: { "content-type": "application/json", "x-signature-timestamp": ts, "x-signature-ed25519": "ab".repeat(64) }, payload: ev });
    assert.equal(bad.statusCode, 401);
    const good = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: { "content-type": "application/json", "x-signature-timestamp": ts, "x-signature-ed25519": signPayload("secret", ts, ev) },
      payload: ev,
    });
    assert.deepEqual(good.json(), { op: 12, d: 0 });
    await waitFor(() => qq.calls.some((c) => c.body?.msg_id === "WH1"), 2000, "webhook reply");
  } finally {
    await app.close();
    await bot.stop();
    env.cleanup();
  }
});

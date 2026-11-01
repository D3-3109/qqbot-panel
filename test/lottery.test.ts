import assert from "node:assert/strict";
import { cpSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BotRuntime } from "../src/bot.ts";
import { beijingRFC3339, durationRange, formatDuration, pull, revolverSpec } from "../plugins/lottery/index.ts";
import { fakeQQ, tempEnv, type FakeCall } from "./helpers.ts";

const PLUGIN_SRC = fileURLToPath(new URL("../plugins/lottery", import.meta.url));

let seq = 0;
function groupMsg(role: "member" | "admin" | "owner" = "member", content = "/lottery") {
  const id = `L${++seq}`;
  return {
    op: 0,
    id: `GROUP_MESSAGE_CREATE:${id}`,
    t: "GROUP_MESSAGE_CREATE",
    d: {
      id,
      author: { id: "MEM1", member_openid: "MEM1", member_role: role, username: "小明", bot: false },
      content,
      group_openid: "G1",
      mentions: [],
      message_scene: { ext: [`msg_idx=REFIDX_${id}`], source: "default" },
      message_type: 0,
      timestamp: new Date().toISOString(),
    },
  };
}

async function setup(config: Record<string, unknown>, onRequest?: (c: FakeCall) => unknown) {
  const env = tempEnv({
    bot: { appId: "1", secret: "secret", mode: "none" },
    hotReload: false,
    plugins: { lottery: { enabled: true, config } },
  });
  cpSync(PLUGIN_SRC, join(env.paths.pluginsDir, "lottery"), { recursive: true });
  const qq = fakeQQ({ onRequest });
  const bot = new BotRuntime(env.paths, { fetchImpl: qq.impl });
  bot.logs.console = false;
  await bot.plugins.loadAll();
  const mutes = () => qq.calls.filter((c) => c.url.endsWith("/restrict_chat_setting"));
  const play = async (role?: "member" | "admin" | "owner", source: "websocket" | "simulator" = "websocket") => {
    const rec = await bot.ingest(groupMsg(role), source);
    return rec!.replies[0]!.body.content as string;
  };
  return { env, qq, bot, mutes, play };
}

test("lottery：工具函数", () => {
  assert.deepEqual(durationRange(1, 5), [60, 300]);
  assert.deepEqual(durationRange(5, 1), [60, 300]);
  assert.deepEqual(durationRange("abc", -3), [60, 300]);
  assert.deepEqual(durationRange(0.5, 99999999), [30, 30 * 24 * 3600]);
  assert.equal(formatDuration(60), "1 分钟");
  assert.equal(formatDuration(95), "1 分 35 秒");
  assert.equal(formatDuration(45), "45 秒");
  const ms = Date.UTC(2026, 7, 5, 3, 23, 5, 678);
  assert.equal(beijingRFC3339(ms), "2026-08-05T11:23:05+08:00");

  assert.deepEqual(revolverSpec(6, 1), { chambers: 6, bullets: 1 });
  assert.deepEqual(revolverSpec("x", "y"), { chambers: 6, bullets: 1 });
  assert.deepEqual(revolverSpec(1, 9), { chambers: 2, bullets: 2 });
  assert.deepEqual(revolverSpec(6, -1), { chambers: 6, bullets: 0 });

  // rand 返回 0 表示命中子弹所在的弹巢
  assert.deepEqual(pull({ left: 6, bullets: 1 }, () => 0), { hit: true, next: { left: 5, bullets: 0 } });
  assert.deepEqual(pull({ left: 6, bullets: 1 }, () => 5), { hit: false, next: { left: 5, bullets: 1 } });
  assert.equal(pull({ left: 3, bullets: 0 }, () => 0).hit, false);
});

test("lottery：默认 1/6 中弹率，空枪不禁言", async () => {
  const { env, bot, mutes, play } = await setup({});
  try {
    let hits = 0;
    const N = 600;
    for (let i = 0; i < N; i++) {
      const text = await play("member", "simulator");
      if (text.startsWith("砰！")) hits++;
      else assert.equal(text, "咔哒……空枪。小明 活了下来");
      assert.doesNotMatch(text, /几率|%/);
    }
    // 期望 100 次，6 个标准差之外几乎不可能
    assert.ok(hits > 40 && hits < 160, `中弹次数异常: ${hits}/${N}`);
    assert.equal(mutes().length, 0);
  } finally {
    await bot.stop();
    env.cleanup();
  }
});

test("lottery：中弹时禁言 1~5 分钟", async () => {
  const { env, bot, mutes, play } = await setup({ chambers: 6, bullets: 6 });
  try {
    const before = Date.now();
    const text = await play("member");
    assert.match(text, /^砰！小明 中弹了，禁言 .+$/);
    const [m] = mutes()[0]!.body.members;
    assert.equal(m.op, "add");
    assert.equal(m.member_openid, "MEM1");
    const delta = Date.parse(m.mute_expire_at) - before;
    assert.ok(delta >= 59_000 && delta <= 301_000, `禁言时长不在范围内: ${delta}ms`);
  } finally {
    await bot.stop();
    env.cleanup();
  }
});

test("lottery：群主/管理员中弹不调用接口，单聊和模拟事件不禁言", async () => {
  const { env, bot, mutes, play } = await setup({ chambers: 6, bullets: 6 });
  try {
    assert.match(await play("owner"), /^砰！.+禁言不了群主和管理员/);
    assert.match(await play("admin"), /^砰！.+禁言不了群主和管理员/);
    assert.match(await play("member", "simulator"), /模拟，未真正禁言/);
    const c2c = await bot.ingest(
      { op: 0, id: "E-c2c", t: "C2C_MESSAGE_CREATE", d: { id: "C1", author: { user_openid: "U1" }, content: "/lottery", timestamp: new Date().toISOString() } },
      "websocket",
    );
    assert.equal(c2c!.replies[0]!.body.content, "这个命令只能在群里使用");
    assert.equal(mutes().length, 0);
  } finally {
    await bot.stop();
    env.cleanup();
  }
});

test("lottery：不转轮模式下最后一个弹巢必中，打出子弹后重新装弹", async () => {
  const { env, bot, play } = await setup({ chambers: 3, bullets: 1, respin: false });
  const cylinder = () => bot.plugins.plugins.get("lottery")!.storage!.get("cylinder:G1") as { left: number; bullets: number };
  try {
    // 3 个弹巢 1 发子弹：最多 3 枪必然打出，打出后重新装弹
    const shots: string[] = [];
    const left: number[] = [];
    for (let i = 0; i < 3; i++) {
      const text = await play("member", "simulator");
      shots.push(text);
      left.push(cylinder().left);
      if (text.startsWith("砰！")) break;
    }
    const last = shots.at(-1)!;
    assert.match(last, /^砰！/);
    assert.match(last, /左轮已重新装弹$/);
    // 空枪后剩余弹巢逐个减少，中弹后回到 3
    assert.deepEqual(left, [...[2, 1].slice(0, shots.length - 1), 3]);
    for (const s of shots) assert.doesNotMatch(s, /几率|%/);
    for (const s of shots.slice(0, -1)) assert.equal(s, "咔哒……空枪。小明 活了下来");

    // 重新装弹后从完整弹巢开始
    await play("member", "simulator");
    assert.ok(cylinder().left === 2 || cylinder().left === 3);
  } finally {
    await bot.stop();
    env.cleanup();
  }
});

test("lottery：禁言接口报错时回复失败原因", async () => {
  const { env, bot, play } = await setup({ chambers: 2, bullets: 2 }, (c) =>
    c.url.endsWith("/restrict_chat_setting")
      ? Response.json({ err_code: 11264, message: "no permission", trace_id: "t" }, { status: 403 })
      : undefined,
  );
  try {
    assert.match(await play("member"), /但禁言失败（err_code=11264）：no permission/);
  } finally {
    await bot.stop();
    env.cleanup();
  }
});

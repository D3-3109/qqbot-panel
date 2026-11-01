import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkPassword, ConfigManager, hashPassword } from "../src/config.ts";
import { issueSession, verifySession } from "../src/web/auth.ts";
import { tempEnv } from "./helpers.ts";

test("设置密码后重启，已签发的会话仍然有效", () => {
  const env = tempEnv();
  try {
    const a = new ConfigManager(env.paths);
    a.update((c) => {
      c.panel.passwordHash = hashPassword("correct-horse");
    });
    const token = issueSession(a);
    assert.equal(verifySession(a, token), true);

    // 模拟进程重启：从磁盘重新读取
    const b = new ConfigManager(env.paths);
    assert.equal(b.get().panel.passwordHash, a.get().panel.passwordHash);
    assert.equal(verifySession(b, token), true);
    assert.equal(checkPassword("correct-horse", b.get().panel.passwordHash), true);
  } finally {
    env.cleanup();
  }
});

test("环境变量提供的凭证生效但不写入磁盘", () => {
  const env = tempEnv();
  const saved = { id: process.env.QQBOT_APP_ID, secret: process.env.QQBOT_SECRET };
  process.env.QQBOT_APP_ID = "ENV_APP";
  process.env.QQBOT_SECRET = "ENV_SECRET";
  try {
    const cfg = new ConfigManager(env.paths);
    assert.equal(cfg.get().bot.appId, "ENV_APP");
    assert.equal(cfg.envLocked.secret, true);
    // 面板里尝试修改也不会覆盖环境变量
    cfg.update((c) => {
      c.bot.appId = "FROM_PANEL";
      c.logLevel = "debug";
    });
    assert.equal(cfg.get().bot.appId, "ENV_APP");
    assert.equal(cfg.get().logLevel, "debug");
    const disk = readFileSync(env.paths.configFile, "utf8");
    assert.equal(disk.includes("ENV_SECRET"), false);
    assert.equal(disk.includes("ENV_APP"), false);
  } finally {
    if (saved.id === undefined) delete process.env.QQBOT_APP_ID;
    else process.env.QQBOT_APP_ID = saved.id;
    if (saved.secret === undefined) delete process.env.QQBOT_SECRET;
    else process.env.QQBOT_SECRET = saved.secret;
    env.cleanup();
  }
});

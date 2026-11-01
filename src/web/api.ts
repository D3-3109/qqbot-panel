import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { BotRuntime } from "../bot.ts";
import { checkPassword, hashPassword, type HttpPluginConfig } from "../config.ts";
import { Intents } from "../qq/types.ts";
import { publicKeyHex } from "../qq/sign.ts";
import type { LogEntry } from "../logger.ts";
import { createPluginScaffold } from "../plugins/template.ts";
import { groupRequiresAt } from "../dispatcher.ts";
import { sniffMedia } from "../events.ts";
import { bearerMatches, isAuthed, issueSession, LoginLimiter, setSessionCookie } from "./auth.ts";
import { buildSimulatedPayload, type SimulateInput } from "./simulate.ts";

function json<T = any>(req: FastifyRequest): T {
  const b = req.body;
  if (Buffer.isBuffer(b)) {
    const text = b.toString("utf8");
    if (!text) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw Object.assign(new Error("请求体不是合法 JSON"), { statusCode: 400 });
    }
  }
  return (b ?? {}) as T;
}

function bad(message: string, status = 400): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

function mask(secret: string): string {
  if (!secret) return "";
  return secret.length <= 6 ? "******" : `${secret.slice(0, 3)}******${secret.slice(-2)}`;
}

export async function registerApi(app: FastifyInstance, bot: BotRuntime): Promise<void> {
  const limiter = new LoginLimiter();
  const cfg = () => bot.config.get();

  const baseUrl = (req: FastifyRequest) => cfg().panel.publicUrl.replace(/\/+$/, "") || `${req.protocol}://${req.host}`;

  // ---- 认证 ----
  app.get("/api/auth/state", async (req) => ({
    initialized: !!cfg().panel.passwordHash,
    authed: isAuthed(bot.config, req),
  }));

  // 首次访问设置面板密码
  app.post("/api/auth/setup", async (req, reply) => {
    if (cfg().panel.passwordHash) throw bad("面板密码已设置", 409);
    const { password } = json<{ password?: string }>(req);
    if (!password || password.length < 8) throw bad("密码至少 8 位");
    bot.config.update((c) => {
      c.panel.passwordHash = hashPassword(password);
    });
    setSessionCookie(reply, req, issueSession(bot.config));
    bot.log.info("面板密码已初始化");
    return { ok: true };
  });

  app.post("/api/auth/login", async (req, reply) => {
    const ip = req.ip;
    if (limiter.blocked(ip)) throw bad("尝试次数过多，请 15 分钟后再试", 429);
    const { password } = json<{ password?: string }>(req);
    const hash = cfg().panel.passwordHash;
    if (!hash || !password || !checkPassword(password, hash)) {
      limiter.fail(ip);
      bot.log.warn(`面板登录失败 ip=${ip}`);
      throw bad("密码错误", 401);
    }
    limiter.reset(ip);
    setSessionCookie(reply, req, issueSession(bot.config));
    return { ok: true };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    setSessionCookie(reply, req, null);
    return { ok: true };
  });

  // 以下 /api/* 均需登录（/api/ext 用插件密钥鉴权）
  app.addHook("preHandler", async (req: FastifyRequest, reply: FastifyReply) => {
    const url = req.url;
    if (!url.startsWith("/api/") || url.startsWith("/api/auth/") || url.startsWith("/api/ext/")) return;
    if (!isAuthed(bot.config, req)) return reply.status(401).send({ error: "unauthorized" });
    // 防 CSRF：写操作要求自定义头，跨站表单无法携带
    if (req.method !== "GET" && req.headers["x-requested-with"] !== "qqbot-panel") {
      return reply.status(403).send({ error: "missing X-Requested-With" });
    }
  });

  app.post("/api/auth/password", async (req, reply) => {
    const { oldPassword, newPassword } = json<{ oldPassword?: string; newPassword?: string }>(req);
    if (!oldPassword || !checkPassword(oldPassword, cfg().panel.passwordHash)) throw bad("原密码错误", 401);
    if (!newPassword || newPassword.length < 8) throw bad("新密码至少 8 位");
    bot.config.update((c) => {
      c.panel.passwordHash = hashPassword(newPassword);
    });
    setSessionCookie(reply, req, issueSession(bot.config));
    return { ok: true };
  });

  // ---- 状态 ----
  app.get("/api/status", async (req) => ({
    ...bot.status(),
    webhookUrl: `${baseUrl(req)}/webhook`,
  }));

  // ---- 设置 ----
  app.get("/api/settings", async (req) => {
    const c = cfg();
    return {
      bot: {
        appId: c.bot.appId,
        secretSet: !!c.bot.secret,
        secretMasked: mask(c.bot.secret),
        mode: c.bot.mode,
        intents: c.bot.intents,
        apiBase: c.bot.apiBase,
        tokenUrl: c.bot.tokenUrl,
        verifySignature: c.bot.verifySignature,
        publicKey: c.bot.secret ? publicKeyHex(c.bot.secret) : "",
      },
      panel: { publicUrl: c.panel.publicUrl, port: c.panel.port, host: c.panel.host, trustProxy: c.panel.trustProxy },
      commandPrefixes: c.commandPrefixes,
      groupCommandRequireAt: c.groupCommandRequireAt,
      groupCommandOverrides: c.groupCommandOverrides,
      hotReload: c.hotReload,
      logLevel: c.logLevel,
      envLocked: bot.config.envLocked,
      availableIntents: Object.entries(Intents).map(([name, bit]) => ({ name, bit })),
      webhookUrl: `${baseUrl(req)}/webhook`,
    };
  });

  app.put("/api/settings", async (req) => {
    const body = json<any>(req);
    const prev = structuredClone(cfg().bot);
    bot.config.update((c) => {
      const b = body.bot ?? {};
      if (typeof b.appId === "string") c.bot.appId = b.appId.trim();
      // 留空表示不修改
      if (typeof b.secret === "string" && b.secret.trim()) c.bot.secret = b.secret.trim();
      if (["websocket", "webhook", "none"].includes(b.mode)) c.bot.mode = b.mode;
      if (Array.isArray(b.intents)) c.bot.intents = b.intents.filter((x: unknown) => typeof x === "string" && x in Intents);
      if (typeof b.apiBase === "string" && b.apiBase) c.bot.apiBase = b.apiBase.trim();
      if (typeof b.tokenUrl === "string" && b.tokenUrl) c.bot.tokenUrl = b.tokenUrl.trim();
      if (typeof b.verifySignature === "boolean") c.bot.verifySignature = b.verifySignature;
      if (typeof body.panel?.publicUrl === "string") c.panel.publicUrl = body.panel.publicUrl.trim();
      if (typeof body.panel?.trustProxy === "boolean") c.panel.trustProxy = body.panel.trustProxy;
      if (Array.isArray(body.commandPrefixes)) {
        c.commandPrefixes = body.commandPrefixes.filter((x: unknown) => typeof x === "string").slice(0, 10);
      }
      if (typeof body.hotReload === "boolean") c.hotReload = body.hotReload;
      if (typeof body.groupCommandRequireAt === "boolean") c.groupCommandRequireAt = body.groupCommandRequireAt;
      const ov = body.groupCommandOverrides;
      if (ov && typeof ov === "object" && !Array.isArray(ov)) {
        // 只保留 true/false，其他值（null、"default"）表示跟随默认
        c.groupCommandOverrides = Object.fromEntries(
          Object.entries(ov as Record<string, unknown>)
            .filter(([k, v]) => typeof v === "boolean" && /^\S{1,64}$/.test(k))
            .map(([k, v]) => [k.toLowerCase(), v as boolean]),
        );
      }
      if (["debug", "info", "warn", "error"].includes(body.logLevel)) c.logLevel = body.logLevel;
    });
    bot.logs.level = cfg().logLevel;
    if (cfg().hotReload) bot.plugins.watch();
    const next = cfg().bot;
    const reconnect =
      prev.appId !== next.appId ||
      prev.secret !== next.secret ||
      prev.mode !== next.mode ||
      prev.apiBase !== next.apiBase ||
      prev.tokenUrl !== next.tokenUrl ||
      prev.intents.join() !== next.intents.join();
    if (reconnect) await bot.connect();
    return { ok: true, reconnected: reconnect };
  });

  app.post("/api/connection/restart", async () => {
    await bot.connect();
    return { ok: true };
  });

  // 测试凭证：尝试获取 AccessToken 和机器人信息
  app.post("/api/connection/test", async () => {
    if (!bot.credentialsReady) throw bad("请先填写 AppID 和 AppSecret");
    const t0 = Date.now();
    await bot.token.refresh();
    const me = await bot.api.me().catch((e: Error) => ({ error: e.message }));
    return { ok: true, tokenMs: Date.now() - t0, me };
  });

  // ---- 插件 ----
  app.get("/api/plugins", async () => ({
    local: bot.plugins.describe(),
    http: cfg().httpPlugins.map((p) => ({ ...p, secret: mask(p.secret), stats: bot.http.stats.get(p.id) ?? null })),
  }));

  app.post("/api/plugins/rescan", async () => {
    const known = new Set(bot.plugins.plugins.keys());
    for (const p of bot.plugins.discover()) if (!known.has(p.id)) await bot.plugins.load(p.id, p.entry);
    return { ok: true };
  });

  app.post("/api/plugins", async () => {
    throw bad("请使用 /api/plugins/create");
  });

  app.post("/api/plugins/create", async (req) => {
    const { id, description } = json<{ id?: string; description?: string }>(req);
    const file = createPluginScaffold(bot.config.paths.pluginsDir, String(id ?? "").trim(), description);
    const inst = await bot.plugins.load(String(id).trim(), file);
    return { ok: true, file, status: inst.status };
  });

  app.post("/api/plugins/:id/reload", async (req) => {
    const { id } = req.params as { id: string };
    const inst = await bot.plugins.load(id);
    return { ok: inst.status !== "error", status: inst.status, error: inst.error };
  });

  app.post("/api/plugins/:id/enable", async (req) => {
    const { id } = req.params as { id: string };
    await bot.plugins.setEnabled(id, true);
    return { ok: true };
  });

  app.post("/api/plugins/:id/disable", async (req) => {
    const { id } = req.params as { id: string };
    await bot.plugins.setEnabled(id, false);
    return { ok: true };
  });

  app.put("/api/plugins/:id/config", async (req) => {
    const { id } = req.params as { id: string };
    const values = json<Record<string, unknown>>(req);
    if (!values || typeof values !== "object" || Array.isArray(values)) throw bad("配置必须是对象");
    await bot.plugins.setConfig(id, values);
    return { ok: true };
  });

  app.get("/api/plugins/:id/storage", async (req) => {
    const { id } = req.params as { id: string };
    const inst = bot.plugins.plugins.get(id);
    return { data: inst?.storage?.all() ?? {} };
  });

  // ---- HTTP 外部插件 ----
  const normalizeHttp = (input: any, existing?: HttpPluginConfig): HttpPluginConfig => {
    const id = String(input.id ?? existing?.id ?? "").trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id)) throw bad("ID 只能包含字母、数字、- 和 _");
    const url = String(input.url ?? existing?.url ?? "").trim();
    if (!/^https?:\/\//.test(url)) throw bad("URL 必须以 http:// 或 https:// 开头");
    return {
      id,
      name: String(input.name ?? existing?.name ?? id),
      url,
      secret: typeof input.secret === "string" && input.secret ? input.secret : (existing?.secret ?? randomBytes(24).toString("hex")),
      enabled: typeof input.enabled === "boolean" ? input.enabled : (existing?.enabled ?? true),
      events: Array.isArray(input.events) ? input.events.map(String).filter(Boolean) : (existing?.events ?? []),
      timeoutMs: Math.min(30_000, Math.max(500, Number(input.timeoutMs ?? existing?.timeoutMs ?? 5000) || 5000)),
    };
  };

  app.post("/api/http-plugins", async (req) => {
    const p = normalizeHttp(json(req));
    if (cfg().httpPlugins.some((x) => x.id === p.id)) throw bad("ID 已存在", 409);
    bot.config.update((c) => {
      c.httpPlugins.push(p);
    });
    return { ok: true, secret: p.secret };
  });

  app.put("/api/http-plugins/:id", async (req) => {
    const { id } = req.params as { id: string };
    const existing = cfg().httpPlugins.find((x) => x.id === id);
    if (!existing) throw bad("不存在", 404);
    const p = normalizeHttp({ ...json(req), id }, existing);
    bot.config.update((c) => {
      c.httpPlugins = c.httpPlugins.map((x) => (x.id === id ? p : x));
    });
    return { ok: true };
  });

  app.get("/api/http-plugins/:id/secret", async (req) => {
    const { id } = req.params as { id: string };
    const p = cfg().httpPlugins.find((x) => x.id === id);
    if (!p) throw bad("不存在", 404);
    return { secret: p.secret };
  });

  app.delete("/api/http-plugins/:id", async (req) => {
    const { id } = req.params as { id: string };
    bot.config.update((c) => {
      c.httpPlugins = c.httpPlugins.filter((x) => x.id !== id);
    });
    bot.http.stats.delete(id);
    return { ok: true };
  });

  // ---- 外部插件回调 API：Authorization: Bearer <插件密钥> ----
  app.post("/api/ext/:id/send", async (req) => {
    const { id } = req.params as { id: string };
    const p = cfg().httpPlugins.find((x) => x.id === id);
    if (!p || !p.enabled || !bearerMatches(req.headers.authorization, p.secret)) throw bad("unauthorized", 401);
    const body = json<any>(req);
    if (body.scene !== "c2c" && body.scene !== "group") throw bad("scene 必须是 c2c 或 group");
    if (!body.target) throw bad("缺少 target");
    const result = await bot.sendActive(
      { scene: body.scene, target: String(body.target), msgId: body.msgId, eventId: body.eventId },
      body.message ?? body.content ?? "",
    );
    return { ok: true, result };
  });

  app.post("/api/ext/:id/ack", async (req) => {
    const { id } = req.params as { id: string };
    const p = cfg().httpPlugins.find((x) => x.id === id);
    if (!p || !p.enabled || !bearerMatches(req.headers.authorization, p.secret)) throw bad("unauthorized", 401);
    const { interactionId, code } = json<{ interactionId?: string; code?: number }>(req);
    if (!interactionId) throw bad("缺少 interactionId");
    await bot.api.ackInteraction(interactionId, code ?? 0);
    return { ok: true };
  });

  // ---- 命令 / 事件 / 日志 ----
  app.get("/api/commands", async () => ({
    prefixes: cfg().commandPrefixes,
    groupCommandRequireAt: cfg().groupCommandRequireAt,
    commands: bot.plugins.allCommands().map(({ handler: _h, ...c }) => ({
      ...c,
      groupOverride: cfg().groupCommandOverrides[c.name] ?? null,
      groupRequireAtEffective: groupRequiresAt(c, cfg()),
    })),
  }));

  app.get("/api/events", async () => ({ events: bot.recentEvents.slice(-200).reverse() }));
  app.get("/api/sent", async () => ({ sent: bot.recentSent.slice(-200).reverse() }));
  app.get("/api/api-calls", async () => ({ calls: bot.api.history.slice(-200).reverse() }));
  app.get("/api/logs", async (req) => {
    const limit = Math.min(2000, Number((req.query as Record<string, string>).limit) || 500);
    return { logs: bot.logs.recent(limit) };
  });

  // ---- 调试 ----
  // 调试台里插件发出的二进制富媒体，只保存在内存里
  app.get("/api/sim-media/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const m = /^[0-9a-f]{16}$/.test(id) ? bot.getSimMedia(id) : undefined;
    if (!m) throw bad("找不到这个模拟媒体，可能已过期", 404);
    return reply
      .header("Content-Type", sniffMedia(m.data)?.mime ?? "application/octet-stream")
      .header("Cache-Control", "private, max-age=3600")
      .send(Buffer.from(m.data.buffer, m.data.byteOffset, m.data.byteLength));
  });

  app.post("/api/simulate", async (req) => {
    const input = json<SimulateInput>(req);
    const payload = buildSimulatedPayload(input);
    const rec = await bot.ingest(payload, "simulator");
    return { ok: true, record: rec };
  });

  app.post("/api/send", async (req) => {
    const body = json<any>(req);
    if (body.scene !== "c2c" && body.scene !== "group") throw bad("scene 必须是 c2c 或 group");
    if (!body.target) throw bad("缺少目标 openid");
    if (!bot.credentialsReady) throw bad("尚未配置机器人凭证");
    const result = await bot.sendActive(
      { scene: body.scene, target: String(body.target).trim(), msgId: body.msgId || undefined },
      body.message ?? { content: String(body.content ?? "") },
    );
    return { ok: true, result };
  });

  // 直接调用任意 OpenAPI，方便调试平台接口
  app.post("/api/openapi", async (req) => {
    const { method, path, body } = json<{ method?: string; path?: string; body?: unknown }>(req);
    if (!method || !path || !path.startsWith("/")) throw bad("需要 method 和以 / 开头的 path");
    if (!bot.credentialsReady) throw bad("尚未配置机器人凭证");
    try {
      const data = await bot.api.request(method.toUpperCase(), path, body);
      return { ok: true, data };
    } catch (err: any) {
      return { ok: false, error: err.message, body: err.body };
    }
  });

  // ---- 实时推送（SSE） ----
  app.get("/api/stream", (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("hello", { time: Date.now() });
    const onLog = (e: LogEntry) => send("log", e);
    const onEvent = (e: unknown) => send("event", e);
    const onSent = (e: unknown) => send("sent", e);
    const onStatus = () => send("status", {});
    const onPlugins = () => send("plugins", {});
    bot.logs.on("entry", onLog);
    bot.on("event", onEvent);
    bot.on("sent", onSent);
    bot.on("status", onStatus);
    bot.on("plugins", onPlugins);
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    req.raw.on("close", () => {
      clearInterval(ping);
      bot.logs.off("entry", onLog);
      bot.off("event", onEvent);
      bot.off("sent", onSent);
      bot.off("status", onStatus);
      bot.off("plugins", onPlugins);
    });
  });
}

import { existsSync } from "node:fs";
import { join } from "node:path";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { BotRuntime } from "../bot.ts";
import { PluginHttpResponse } from "../sdk.ts";
import { isAuthed } from "./auth.ts";
import { registerApi } from "./api.ts";

export interface WebOptions {
  publicDir: string;
  vueDir: string;
}

export async function createServer(bot: BotRuntime, opts: WebOptions): Promise<FastifyInstance> {
  const cfg = bot.config.get();
  const app = Fastify({
    logger: false,
    trustProxy: cfg.panel.trustProxy,
    bodyLimit: 2 * 1024 * 1024,
  });

  // Webhook 签名需要原始字节，统一把 JSON 解析为 Buffer 后再按需解析
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  app.addHook("onRequest", async (req, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "same-origin");
    if (!req.url.startsWith("/p/")) reply.header("X-Frame-Options", "DENY");
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) bot.log.error(`${req.method} ${req.url} 出错`, err);
    reply.status(status).send({ error: err.message });
  });

  // ---- Webhook：平台事件回调入口 ----
  const webhook = async (req: FastifyRequest, reply: FastifyReply) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    const result = bot.handleWebhook(req.headers, raw);
    reply.status(result.status).header("Content-Type", "application/json").send(JSON.stringify(result.body));
  };
  app.post("/webhook", webhook);
  app.post("/webhook/*", webhook);

  app.get("/healthz", async () => ({ ok: true, uptime: Date.now() - bot.startedAt }));

  await registerApi(app, bot);

  // ---- 插件自定义路由 /p/<id>/... ----
  app.all("/p/:plugin/*", async (req, reply) => {
    const { plugin } = req.params as { plugin: string; "*": string };
    const sub = "/" + ((req.params as Record<string, string>)["*"] ?? "");
    const hit = bot.plugins.findRoute(plugin, req.method, sub.split("?")[0]!);
    if (!hit) return reply.status(404).send({ error: "not found" });
    if (!hit.route.isPublic && !isAuthed(bot.config, req)) return reply.status(401).send({ error: "unauthorized" });
    let body: unknown = req.body;
    if (Buffer.isBuffer(body)) {
      const text = body.toString("utf8");
      const ct = String(req.headers["content-type"] ?? "");
      if (ct.includes("json") && text) {
        try {
          body = JSON.parse(text);
        } catch {
          return reply.status(400).send({ error: "invalid json" });
        }
      } else body = text;
    }
    const out = await hit.route.handler({
      method: req.method,
      path: sub,
      params: hit.params,
      query: req.query as Record<string, string>,
      headers: req.headers,
      body,
    });
    if (out instanceof PluginHttpResponse) {
      reply.status(out.status).headers(out.headers);
      return reply.send(out.body);
    }
    return reply.send(out ?? { ok: true });
  });

  // ---- 静态面板 ----
  await app.register(fastifyStatic, { root: opts.publicDir, prefix: "/", index: ["index.html"], wildcard: false });
  if (existsSync(join(opts.vueDir, "vue.esm-browser.prod.js"))) {
    await app.register(fastifyStatic, { root: opts.vueDir, prefix: "/vendor/vue/", decorateReply: false });
  }
  app.setNotFoundHandler((req, reply) => {
    if (req.method === "GET" && !req.url.startsWith("/api/") && !req.url.includes(".")) {
      return reply.sendFile("index.html");
    }
    reply.status(404).send({ error: "not found" });
  });

  return app;
}

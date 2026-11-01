import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BotRuntime } from "./bot.ts";
import { resolvePaths } from "./config.ts";
import { createServer } from "./web/server.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const paths = resolvePaths(process.env.QQBOT_ROOT ?? root);
paths.publicDir = join(root, "public");

const bot = new BotRuntime(paths);
const vueDir = dirname(createRequire(import.meta.url).resolve("vue/dist/vue.esm-browser.prod.js"));
const app = await createServer(bot, { publicDir: paths.publicDir, vueDir });

const { host, port, passwordHash } = bot.config.get().panel;
bot.http.callbackBase = bot.config.get().panel.publicUrl.replace(/\/+$/, "") || `http://127.0.0.1:${port}`;

await app.listen({ host, port });
bot.log.info(`控制面板已启动: http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`);
if (!passwordHash) bot.log.warn("尚未设置面板密码，首次打开面板时需要设置；公网部署前请尽快完成");

await bot.start();

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  bot.log.info(`收到 ${signal}，正在退出`);
  const force = setTimeout(() => process.exit(1), 8000);
  force.unref();
  try {
    await app.close();
    await bot.stop();
  } finally {
    process.exit(0);
  }
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (err) => bot.log.error("未处理的 Promise 异常", err));

// HTTP 外部插件示例（零依赖，Node 18+）
// 运行：PLUGIN_SECRET=<面板里显示的密钥> node examples/http-plugin/server.mjs
// 然后在面板「插件 → HTTP 外部插件」添加地址 http://127.0.0.1:9000/qqbot
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const SECRET = process.env.PLUGIN_SECRET ?? "";
const PORT = Number(process.env.PORT ?? 9000);

function verify(timestamp, body, signature) {
  if (!SECRET) return true; // 未配置密钥时跳过校验，仅用于本地调试
  if (!timestamp || !signature) return false;
  // 拒绝 5 分钟以前的请求，防重放
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = createHmac("sha256", SECRET).update(`${timestamp}.${body}`).digest();
  const actual = Buffer.from(signature, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

// 通过回调 API 主动发消息
async function sendActive(callback, scene, target, content) {
  const res = await fetch(`${callback}/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
    body: JSON.stringify({ scene, target, message: { content } }),
  });
  return res.json();
}

createServer(async (req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString("utf8");
  if (!verify(req.headers["x-qqbot-timestamp"], body, req.headers["x-qqbot-signature"])) {
    res.writeHead(401).end("bad signature");
    return;
  }

  const { event, callback } = JSON.parse(body);
  console.log(`[${event.type}]`, event.content ?? event.buttonData ?? "");

  // 1) 直接在响应里回复：返回 { reply }，可以是字符串、对象或数组
  if (event.kind === "message" && event.content?.startsWith("天气")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ reply: `（HTTP 插件）${event.content.slice(2).trim() || "北京"}：晴，25°C`, block: true }));
    return;
  }

  // 2) 先返回 204，稍后通过回调 API 发送（适合耗时任务）。
  //    带上 msgId 作为被动回复，不占主动消息额度；被动回复有时效（单聊 60 分钟、群聊 5 分钟）。
  if (event.kind === "message" && event.content === "慢回复") {
    res.writeHead(204).end();
    setTimeout(async () => {
      const target = event.scene === "group" ? event.groupOpenid : event.userOpenid;
      const r = await fetch(`${callback}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({ scene: event.scene, target, msgId: event.messageId, message: { content: "处理完成" } }),
      }).then((x) => x.json());
      console.log("callback result", r);
    }, 2000);
    return;
  }

  // 不处理：返回 204，事件继续交给后续插件
  res.writeHead(204).end();
}).listen(PORT, "127.0.0.1", () => console.log(`HTTP 插件示例监听 http://127.0.0.1:${PORT}/qqbot`));

export { sendActive };

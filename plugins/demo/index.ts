import { definePlugin, httpResponse, type KeyboardPayload } from "#sdk";
import { formatCount } from "./util.ts";

// 演示插件：命令参数、按钮回调、持久化存储、定时任务、自定义 HTTP 路由
export default definePlugin({
  name: "demo",
  version: "1.0.0",
  description: "示例：/echo /count /vote，以及 /p/demo/stats 路由",
  config: {
    echoPrefix: { type: "string", label: "复读前缀", default: "你说：" },
    voteTitle: { type: "string", label: "投票标题", default: "今天中午吃什么？" },
    voteOptions: { type: "text", label: "投票选项", description: "每行一个", default: "米饭\n面条\n饺子" },
  },
  setup(ctx) {
    ctx.command(["echo", "复读"], { description: "复读你说的话", usage: "/echo <内容>" }, async (e) => {
      if (!e.argText) return e.reply("用法：/echo <内容>");
      await e.reply(`${ctx.config.echoPrefix}${e.argText}`);
    });

    // 存储按用户隔离；storage 自动落盘到 data/plugins/demo/storage.json
    ctx.command("count", { description: "记录你调用了几次" }, async (e) => {
      const key = `count:${e.author.openid}`;
      const n = ctx.storage.get<number>(key, 0) + 1;
      ctx.storage.set(key, n);
      await e.reply(formatCount(n));
    });

    // 按钮：type=1 为回调按钮，点击后触发 INTERACTION_CREATE
    ctx.command("vote", { description: "发起一个按钮投票" }, async (e) => {
      const options = String(ctx.config.voteOptions)
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 5);
      const keyboard: KeyboardPayload = {
        content: {
          rows: options.map((label, i) => ({
            buttons: [
              {
                id: `vote-${i}`,
                render_data: { label, visited_label: `已选 ${label}`, style: 1 },
                action: { type: 1, data: `vote:${label}`, permission: { type: 2 }, unsupport_tips: "请升级 QQ 版本" },
                group_id: "vote",
              },
            ],
          })),
        },
      };
      // Markdown + 按钮需要在开放平台开通对应权限，否则平台会返回错误
      await e.reply({ markdown: `**${ctx.config.voteTitle}**`, keyboard });
    });

    ctx.on("interaction", async (e) => {
      if (!e.buttonData?.startsWith("vote:")) return;
      const choice = e.buttonData.slice(5);
      const tally = ctx.storage.get<Record<string, number>>("votes", {});
      tally[choice] = (tally[choice] ?? 0) + 1;
      ctx.storage.set("votes", tally);
      await e.ack(0);
      const summary = Object.entries(tally)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n");
      await e.reply(`收到投票：${choice}\n当前结果：\n${summary}`);
    });

    // 定时任务：插件重载或停用时自动清理
    ctx.setInterval(() => {
      ctx.storage.set("heartbeat", Date.now());
    }, 60_000);

    // 自定义路由：GET /p/demo/stats（需要面板登录），GET /p/demo/public/ping（公开）
    ctx.route("GET", "/stats", () => ({
      votes: ctx.storage.get("votes", {}),
      heartbeat: ctx.storage.get("heartbeat"),
    }));
    ctx.route("GET", "/public/ping", () => httpResponse("pong", { headers: { "content-type": "text/plain" } }), {
      public: true,
    });
  },
});

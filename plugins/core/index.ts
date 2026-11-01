import { definePlugin } from "#sdk";

// 内置基础命令：帮助、ping、身份信息
export default definePlugin({
  name: "core",
  version: "1.0.0",
  description: "基础命令：/help /ping /whoami",
  priority: 0,
  config: {
    helpHeader: { type: "string", label: "帮助标题", default: "可用命令：" },
  },
  setup(ctx) {
    ctx.command(["help", "帮助"], { description: "显示命令列表", usage: "/help [命令]" }, async (e) => {
      const commands = ctx.listCommands().filter((c) => !c.scenes || c.scenes.includes(e.scene));
      const prefix = e.prefix || "/";
      if (e.args[0]) {
        const name = e.args[0].toLowerCase();
        const c = commands.find((x) => x.name === name || x.aliases.includes(name));
        if (!c) return e.reply(`没有命令 ${name}`);
        const lines = [`${prefix}${c.name}`, c.description ?? ""];
        if (c.usage) lines.push(`用法：${c.usage}`);
        if (c.aliases.length) lines.push(`别名：${c.aliases.join("、")}`);
        return e.reply(lines.filter(Boolean).join("\n"));
      }
      const lines = commands.map((c) => `${prefix}${c.name}${c.description ? ` - ${c.description}` : ""}`);
      await e.reply([String(ctx.config.helpHeader), ...lines].join("\n"));
    });

    ctx.command("ping", { description: "测试机器人是否在线" }, async (e) => {
      const delay = Math.max(0, Date.now() - e.timestamp);
      await e.reply(`pong（事件延迟 ${delay}ms）`);
    });

    ctx.command("whoami", { description: "查看你的 openid" }, async (e) => {
      const lines = [`场景：${e.scene === "c2c" ? "单聊" : "群聊"}`, `openid：${e.author.openid}`];
      if (e.groupOpenid) lines.push(`群 openid：${e.groupOpenid}`);
      if (e.author.role) lines.push(`群身份：${e.author.role}`);
      await e.reply(lines.join("\n"));
    });

    // 被拉进群 / 添加好友时打招呼（通过 event_id 被动回复，不占主动消息额度）
    ctx.on("notice", async (e) => {
      if (e.type === "GROUP_ADD_ROBOT" || e.type === "FRIEND_ADD") {
        await e.reply("你好，我是机器人，发送 /help 查看可用命令。").catch((err) => ctx.logger.warn("欢迎消息发送失败", err));
      }
    });
  },
});

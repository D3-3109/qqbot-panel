import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function pluginTemplate(id: string, description = "新插件"): string {
  return `import { definePlugin } from "#sdk";

export default definePlugin({
  name: ${JSON.stringify(id)},
  version: "0.1.0",
  description: ${JSON.stringify(description)},
  // 在面板「插件」页可编辑这些配置，修改后插件自动重载
  config: {
    greeting: { type: "string", label: "问候语", default: "你好" },
  },
  setup(ctx) {
    ctx.command(${JSON.stringify(id)}, { description: "示例命令", usage: "/${id} [内容]" }, async (e) => {
      await e.reply(\`\${ctx.config.greeting}，你说的是：\${e.argText || "(空)"}\`);
    });

    ctx.on("message", (e) => {
      ctx.logger.debug(\`收到 \${e.scene} 消息: \${e.content}\`);
    });
  },
});
`;
}

/** 在插件目录下创建 <id>/index.ts，返回文件路径 */
export function createPluginScaffold(pluginsDir: string, id: string, description?: string): string {
  if (!PLUGIN_ID_RE.test(id)) throw new Error("插件 ID 只能包含小写字母、数字、- 和 _，且以字母或数字开头");
  const dir = join(pluginsDir, id);
  if (existsSync(dir) || existsSync(join(pluginsDir, `${id}.ts`)) || existsSync(join(pluginsDir, `${id}.js`))) {
    throw new Error(`插件 ${id} 已存在`);
  }
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "index.ts");
  writeFileSync(file, pluginTemplate(id, description));
  return file;
}

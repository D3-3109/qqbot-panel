// 用法：npm run new-plugin -- <插件ID> [描述]
import { relative } from "node:path";
import { resolvePaths } from "../src/config.ts";
import { createPluginScaffold } from "../src/plugins/template.ts";

const [id, ...desc] = process.argv.slice(2);
if (!id) {
  console.error("用法：npm run new-plugin -- <插件ID> [描述]");
  process.exit(1);
}
try {
  const file = createPluginScaffold(resolvePaths().pluginsDir, id, desc.join(" ") || undefined);
  console.log(`已创建 ${relative(process.cwd(), file)}，运行中的面板会自动加载它`);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

// 让插件的相对 import 继承入口文件的 ?v= 版本号，重载时插件内部依赖也会重新执行
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

let installed = false;
const roots = new Set<string>();
const sdkUrl = new URL("../sdk.ts", import.meta.url).href;

export function installPluginHooks(pluginsDir: string): void {
  roots.add(pathToFileURL(pluginsDir).href.replace(/\/?$/, "/"));
  if (installed) return;
  installed = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      // 插件目录可能不在项目内，#sdk 统一映射到同一个模块实例
      if (specifier === "#sdk" || specifier === "qqbot-panel/sdk") {
        return { url: sdkUrl, shortCircuit: true };
      }
      const result = nextResolve(specifier, context);
      const parent = context.parentURL;
      if (!parent || !parent.includes("?v=")) return result;
      if (!result.url.startsWith("file:") || result.url.includes("/node_modules/")) return result;
      const target = new URL(result.url);
      const inRoot = [...roots].some((r) => target.href.startsWith(r));
      if (!inRoot) return result;
      const v = new URL(parent).searchParams.get("v");
      if (v) target.searchParams.set("v", v);
      return { ...result, url: target.href };
    },
  });
}

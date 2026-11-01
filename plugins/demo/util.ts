// 插件内的相对模块在重载时会一并重新加载
export function formatCount(n: number): string {
  return `这是你第 ${n} 次使用 /count`;
}

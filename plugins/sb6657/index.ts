import { randomInt } from "node:crypto";
import { definePlugin } from "#sdk";

// sb6657.cn 前端「全部烂梗」页面用的接口；站点自带的 /machine/getRandOne 只在最近几十条里抽，不是全量随机
const API_BASE = "https://api.hguofichp.cn";
const TIMEOUT_MS = 8000;
// 总条数变化很慢，缓存一会儿可以让每次抽梗只发一个请求
const TOTAL_TTL_MS = 3600_000;

interface Barrage {
  id: number;
  barrage: string;
}

interface PageResult {
  list: Barrage[];
  total: number;
}

async function fetchPage(pageNum: number): Promise<PageResult> {
  const res = await fetch(`${API_BASE}/machine/Page?pageNum=${pageNum}&pageSize=1`, {
    headers: { Referer: "https://sb6657.cn/" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { code?: number; msg?: string; data?: Partial<PageResult> };
  if (body.code !== 200 || !body.data) throw new Error(`接口返回 code=${body.code} ${body.msg ?? ""}`);
  return { list: Array.isArray(body.data.list) ? body.data.list : [], total: Number(body.data.total) || 0 };
}

export default definePlugin({
  name: "sb6657",
  version: "1.0.0",
  description: "发 /6657 从 sb6657.cn 全部烂梗里随机抽一条",
  setup(ctx) {
    let total = 0;
    let totalAt = 0;

    async function randomBarrage(): Promise<Barrage> {
      if (!total || Date.now() - totalAt > TOTAL_TTL_MS) {
        const first = await fetchPage(1);
        if (!first.total) throw new Error("烂梗总数为 0");
        total = first.total;
        totalAt = Date.now();
      }
      const page = await fetchPage(randomInt(1, total + 1));
      const item = page.list[0];
      if (item?.barrage) return item;
      // 抽到的页为空，说明有梗被删了，下次重新取总数
      total = 0;
      throw new Error("抽到的页为空");
    }

    ctx.command(
      "6657",
      // 群里直接发 /6657 就触发，不用 @ 机器人；面板「连接设置」里可以按命令改回需要 @
      { description: "随机来一条 6657 烂梗", groupRequireAt: false },
      async (e) => {
        let item: Barrage;
        try {
          item = await randomBarrage();
        } catch (err) {
          ctx.logger.warn("获取烂梗失败", err);
          return e.reply("烂梗库暂时连不上，稍后再试");
        }
        await e.reply(item.barrage.trim());
      },
    );
  },
});

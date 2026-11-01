import { randomInt } from "node:crypto";
import { definePlugin } from "#sdk";

// 平台单次禁言最长 30 天
const MAX_SECONDS = 30 * 24 * 3600;

/** 平台示例使用北京时间的 RFC3339，例如 2026-08-05T11:23:05+08:00 */
export function beijingRFC3339(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().replace(/\.\d{3}Z$/, "+08:00");
}

export function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m && s) return `${m} 分 ${s} 秒`;
  return m ? `${m} 分钟` : `${s} 秒`;
}

/** 把配置换算成秒并修正非法值（顺序颠倒、超出平台上限等） */
export function durationRange(minMinutes: unknown, maxMinutes: unknown): [number, number] {
  const toSec = (v: unknown, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(MAX_SECONDS, Math.round(n * 60)) : fallback;
  };
  const a = toSec(minMinutes, 60);
  const b = toSec(maxMinutes, 300);
  return a <= b ? [a, b] : [b, a];
}

/** 弹巢 2~100 个，子弹 0~弹巢数 */
export function revolverSpec(chambers: unknown, bullets: unknown): { chambers: number; bullets: number } {
  const c = Math.min(100, Math.max(2, Math.round(Number(chambers)) || 6));
  const b = Math.round(Number(bullets));
  return { chambers: c, bullets: Number.isFinite(b) ? Math.min(c, Math.max(0, b)) : 1 };
}

export interface Cylinder {
  /** 还没打过的弹巢 */
  left: number;
  /** 其中的子弹 */
  bullets: number;
}

/** 扣一次扳机。rand(n) 返回 [0, n) 的整数 */
export function pull(cyl: Cylinder, rand: (n: number) => number): { hit: boolean; next: Cylinder } {
  const hit = cyl.bullets > 0 && rand(cyl.left) < cyl.bullets;
  return { hit, next: { left: cyl.left - 1, bullets: cyl.bullets - (hit ? 1 : 0) } };
}

interface SavedCylinder extends Cylinder {
  chambers: number;
  total: number;
}

export default definePlugin({
  name: "lottery",
  version: "2.1.0",
  description: "群聊俄罗斯轮盘赌：发 /lottery 扣一次扳机，空枪没事，中弹随机禁言（机器人需是群管理员）",
  config: {
    chambers: { type: "number", label: "弹巢数", default: 6 },
    bullets: { type: "number", label: "子弹数", description: "中弹几率 = 子弹数 / 弹巢数，默认 1/6", default: 1 },
    respin: {
      type: "boolean",
      label: "每次重新转轮",
      description: "关闭后每个群共用一把左轮，打过的弹巢不再转回来，越往后越危险，打出子弹后自动重新装弹",
      default: true,
    },
    minMinutes: { type: "number", label: "中弹最短禁言（分钟）", default: 1 },
    maxMinutes: { type: "number", label: "中弹最长禁言（分钟）", default: 5 },
  },
  setup(ctx) {
    ctx.command(
      ["lottery", "抽奖", "轮盘"],
      // 群里不用 @ 机器人也能玩；面板「连接设置」里可以按命令改回需要 @
      { description: "俄罗斯轮盘赌，中弹随机禁言（仅群聊）", groupRequireAt: false },
      async (e) => {
        if (e.scene !== "group" || !e.groupOpenid) return e.reply("这个命令只能在群里使用");

        const spec = revolverSpec(ctx.config.chambers, ctx.config.bullets);
        const respin = ctx.config.respin !== false;
        const fresh = (): SavedCylinder => ({ left: spec.chambers, bullets: spec.bullets, chambers: spec.chambers, total: spec.bullets });
        const key = `cylinder:${e.groupOpenid}`;

        let cyl: Cylinder = fresh();
        if (!respin) {
          const saved = ctx.storage.get<SavedCylinder>(key);
          // 配置改过或者状态异常时重新装弹
          const valid = saved && saved.chambers === spec.chambers && saved.total === spec.bullets && saved.left > 0 && saved.bullets > 0;
          if (valid) cyl = { left: saved.left, bullets: saved.bullets };
        }

        // 回复里不透露中弹几率，保持悬念
        const { hit, next } = pull(cyl, (n) => randomInt(n));

        let tail = "";
        if (!respin) {
          const reload = next.bullets <= 0 || next.left <= 0;
          ctx.storage.set(key, reload ? fresh() : { ...next, chambers: spec.chambers, total: spec.bullets });
          if (reload) tail = "\n左轮已重新装弹";
        }

        const who = e.author.name ?? "你";
        if (!hit) return e.reply(`咔哒……空枪。${who} 活了下来${tail}`);

        const [lo, hi] = durationRange(ctx.config.minMinutes, ctx.config.maxMinutes);
        const seconds = randomInt(lo, hi + 1);
        const bang = `砰！${who} 中弹了`;

        // 平台只允许禁言普通成员
        if (e.author.role === "owner" || e.author.role === "admin") {
          return e.reply(`${bang}，不过机器人禁言不了群主和管理员，这次算你命大${tail}`);
        }

        // 调试台的模拟事件不调用真实接口
        if (e.simulated) {
          ctx.logger.info(`[模拟] 跳过真实禁言 ${e.author.openid} ${seconds}s`);
          return e.reply(`${bang}，禁言 ${formatDuration(seconds)}（模拟，未真正禁言）${tail}`);
        }

        try {
          await ctx.bot.api.setGroupMemberMute(e.groupOpenid, [
            { op: "add", member_openid: e.author.openid, mute_expire_at: beijingRFC3339(Date.now() + seconds * 1000) },
          ]);
        } catch (err) {
          const code = (err as { code?: number }).code;
          const detail = (err as { body?: { message?: string } }).body?.message ?? (err as Error).message;
          ctx.logger.warn(`禁言 ${e.author.openid} 失败`, err);
          return e.reply(`${bang}，但禁言失败${code !== undefined ? `（err_code=${code}）` : ""}：${detail}。请确认机器人是群管理员`);
        }
        ctx.logger.info(`已禁言 ${e.author.openid} ${seconds}s`);
        await e.reply(`${bang}，禁言 ${formatDuration(seconds)}${tail}`);
      },
    );
  },
});

// 简单图片操作，对应原插件的 matchers/image_operations.py
import type { CommandEvent, MessageEvent, PluginContext } from "#sdk";
import { MemeError, type ImageInfo, type MemeClient } from "./api.ts";
import { applyNames, type ImageRef } from "./input.ts";
import { parseCrop, parseGifSpeed, parseResize } from "./parse.ts";

export interface OperationDeps {
  client: MemeClient;
  /** 多图结果最多发送几张 */
  limit(): number;
  gather(e: CommandEvent): { texts: string[]; names: string[]; images: ImageRef[] };
  upload(e: MessageEvent, images: ImageRef[]): Promise<{ name: string; id: string }[] | null>;
  replyImage(e: MessageEvent, data: Uint8Array, content?: string): Promise<void>;
  replyMemeError(e: MessageEvent, err: unknown): Promise<void>;
}

interface OpInput {
  ids: string[];
  text: string;
  info: () => Promise<ImageInfo>;
}

interface Operation {
  names: string[];
  /** 1 表示一张图，2 表示至少两张 */
  images: 1 | 2;
  /** 需要一段文字参数，如尺寸、倍率 */
  needText?: string;
  /** 返回服务端接口名和请求体，或者给用户的错误提示 */
  build(input: OpInput): Promise<[string, Record<string, unknown>] | string>;
}

const num = (s: string) => (s && Number.isFinite(Number(s)) ? Number(s) : undefined);

const OPERATIONS: Operation[] = [
  { names: ["水平翻转", "左翻", "右翻"], images: 1, build: async ({ ids }) => ["flip_horizontal", { image_id: ids[0] }] },
  { names: ["竖直翻转", "上翻", "下翻"], images: 1, build: async ({ ids }) => ["flip_vertical", { image_id: ids[0] }] },
  { names: ["旋转"], images: 1, build: async ({ ids, text }) => ["rotate", { image_id: ids[0], degrees: num(text) ?? null }] },
  {
    names: ["缩放"],
    images: 1,
    needText: "尺寸或百分比，如 100x100、200x、150%",
    build: async ({ ids, text, info }) => {
      const r = parseResize(text, await info());
      return typeof r === "string" ? r : ["resize", { image_id: ids[0], width: r.width ?? null, height: r.height ?? null }];
    },
  },
  {
    names: ["裁剪"],
    images: 1,
    needText: "尺寸或比例，如 100x100、2:1",
    build: async ({ ids, text, info }) => {
      const r = parseCrop(text, await info());
      return typeof r === "string" ? r : ["crop", { image_id: ids[0], ...r }];
    },
  },
  { names: ["灰度图", "黑白"], images: 1, build: async ({ ids }) => ["grayscale", { image_id: ids[0] }] },
  { names: ["反相", "反色"], images: 1, build: async ({ ids }) => ["invert", { image_id: ids[0] }] },
  { names: ["横向拼接"], images: 2, build: async ({ ids }) => ["merge_horizontal", { image_ids: ids }] },
  { names: ["纵向拼接"], images: 2, build: async ({ ids }) => ["merge_vertical", { image_ids: ids }] },
  { names: ["gif分解"], images: 1, build: async ({ ids }) => ["gif_split", { image_id: ids[0] }] },
  { names: ["gif合成"], images: 2, build: async ({ ids, text }) => ["gif_merge", { image_ids: ids, duration: num(text) ?? null }] },
  { names: ["gif倒放", "倒放"], images: 1, build: async ({ ids }) => ["gif_reverse", { image_id: ids[0] }] },
  {
    names: ["gif变速"],
    images: 1,
    needText: "倍率或帧率，如 0.5x、50%、20fps、0.05s",
    build: async ({ ids, text, info }) => {
      const d = parseGifSpeed(text, await info());
      return typeof d === "string" ? d : ["gif_change_duration", { image_id: ids[0], duration: d }];
    },
  },
];

export function registerImageOperations(ctx: PluginContext<any>, deps: OperationDeps): void {
  ctx.command(["图片操作", "图片工具"], { groupRequireAt: false, description: "简单图片操作的帮助" }, (e) =>
    e.reply("简单图片操作，支持的操作：\n" + OPERATIONS.map((op, i) => `${i + 1}、${op.names.join("/")}`).join("\n")),
  );

  for (const op of OPERATIONS) {
    const usage = `/${op.names[0]}${op.needText ? " <参数>" : ""} + ${op.images === 2 ? "至少两张图片" : "图片"}`;
    ctx.command(op.names, { usage, groupRequireAt: false }, async (e) => {
      const got = deps.gather(e);
      applyNames(got.images, got.names);
      const text = got.texts[0] ?? "";
      if (op.images === 1 ? got.images.length < 1 : got.images.length < 2) {
        return e.reply(`用法：${usage}\n可以发图片、@某人、“自己”，或者引用一条带图片的消息`);
      }
      if (op.needText && !text) return e.reply(`请提供${op.needText}`);
      const ids = (await deps.upload(e, op.images === 1 ? got.images.slice(0, 1) : got.images))?.map((x) => x.id);
      if (!ids) return;
      try {
        let info: ImageInfo | undefined;
        const built = await op.build({ ids, text, info: async () => (info ??= await deps.client.inspect(ids[0]!)) });
        if (typeof built === "string") return e.reply(built);
        const out = await deps.client.operate(built[0], built[1]);
        const limit = deps.limit();
        for (let i = 0; i < Math.min(limit, out.length); i++) {
          const note = i === 0 && out.length > limit ? `共 ${out.length} 张，只发送前 ${limit} 张` : undefined;
          await deps.replyImage(e, out[i]!, note);
        }
      } catch (err) {
        if (!(err instanceof MemeError)) throw err;
        await deps.replyMemeError(e, err);
      }
    });
  }
}

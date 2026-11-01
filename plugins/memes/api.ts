// meme-generator-rs 的 HTTP 服务客户端，接口见 meme_generator_server/src/server.rs

export type OptionValue = boolean | string | number;

export interface ParserFlags {
  short: boolean;
  long: boolean;
  short_aliases: string[];
  long_aliases: string[];
}

export interface MemeOption {
  type: "boolean" | "string" | "integer" | "float";
  name: string;
  default?: OptionValue | null;
  description?: string | null;
  choices?: string[] | null;
  minimum?: number | null;
  maximum?: number | null;
  parser_flags: ParserFlags;
}

export interface MemeParams {
  min_images: number;
  max_images: number;
  min_texts: number;
  max_texts: number;
  default_texts: string[];
  options: MemeOption[];
}

export interface MemeShortcut {
  /** Python 风格正则，命名分组为 (?P<name>...) */
  pattern: string;
  humanized?: string | null;
  names: string[];
  texts: string[];
  options: Record<string, OptionValue>;
}

export interface MemeInfo {
  key: string;
  params: MemeParams;
  keywords: string[];
  shortcuts: MemeShortcut[];
  tags: string[];
  date_created: string;
  date_modified: string;
}

export interface ImageInfo {
  width: number;
  height: number;
  is_multi_frame: boolean;
  frame_count?: number | null;
  average_duration?: number | null;
}

export type SortBy = "key" | "keywords" | "keywords_pinyin" | "date_created" | "date_modified";

export interface RenderListParams {
  meme_properties: Record<string, { disabled: boolean; hot: boolean; new: boolean }>;
  exclude_memes: string[];
  sort_by: SortBy;
  sort_reverse: boolean;
  text_template: string;
  add_category_icon: boolean;
}

/** code 与服务端 ErrorResponse 一致；0 表示连不上服务 */
export class MemeError extends Error {
  readonly code: number;
  readonly data: Record<string, any>;

  constructor(code: number, message: string, data: Record<string, any> = {}) {
    super(message);
    this.name = "MemeError";
    this.code = code;
    this.data = data;
  }
}

export function numRange(min: number, max: number): string {
  return min === max ? String(min) : `${min} ~ ${max}`;
}

/** 回复给用户的提示，措辞沿用原插件 */
export function describeMemeError(err: unknown): string {
  if (!(err instanceof MemeError)) return "表情制作出错";
  const d = err.data;
  switch (err.code) {
    case 0:
      return "表情服务暂时不可用，请联系管理员检查 meme-generator 是否在运行";
    case 510:
      return `图片解码出错：${d.error}`;
    case 520:
      return `图片编码出错：${d.error}`;
    case 530:
      return `缺少图片资源：${d.path}`;
    case 540:
      return `表情选项解析出错：${d.error}`;
    case 550:
      return `图片数量不符，应为 ${numRange(d.min, d.max)}，实际传入 ${d.actual}`;
    case 551:
      return `文字数量不符，应为 ${numRange(d.min, d.max)}，实际传入 ${d.actual}`;
    case 560: {
      const text = String(d.text ?? "");
      return `文字过长：${text.length <= 10 ? text : text.slice(0, 10) + "..."}`;
    }
    case 570:
      return String(d.feedback ?? err.message);
    default:
      return "请求出错";
  }
}

export class MemeClient {
  readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.trim().replace(/\/+$/, "");
  }

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        // 大 GIF 生成可能要十几秒
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      throw new MemeError(0, `无法连接 meme-generator（${this.baseUrl}）：${(err as Error).message}`);
    }
    if (res.ok) return res;
    const text = await res.text().catch(() => "");
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      // 404 等情况返回的是纯文本
    }
    if (data && typeof data.code === "number") throw new MemeError(data.code, String(data.message ?? ""), data.data ?? {});
    throw new MemeError(res.status, `meme-generator 返回 HTTP ${res.status}：${text.slice(0, 200)}`);
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await (await this.call(method, path, body)).json()) as T;
  }

  private async imageResult(method: string, path: string, body?: unknown): Promise<Uint8Array> {
    const { image_id } = await this.json<{ image_id: string }>(method, path, body);
    return this.image(image_id);
  }

  version(): Promise<string> {
    return this.call("GET", "/meme/version").then((r) => r.text());
  }

  infos(): Promise<MemeInfo[]> {
    return this.json("GET", "/meme/infos");
  }

  search(query: string, includeTags: boolean): Promise<string[]> {
    const q = new URLSearchParams({ query, include_tags: String(includeTags) });
    return this.json("GET", `/meme/search?${q}`);
  }

  async upload(data: Uint8Array): Promise<string> {
    const b64 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
    const res = await this.json<{ image_id: string }>("POST", "/image/upload", { type: "data", data: b64 });
    return res.image_id;
  }

  async image(id: string): Promise<Uint8Array> {
    const res = await this.call("GET", `/image/${encodeURIComponent(id)}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  generate(key: string, images: { name: string; id: string }[], texts: string[], options: Record<string, OptionValue>): Promise<Uint8Array> {
    return this.imageResult("POST", `/memes/${encodeURIComponent(key)}`, { images, texts, options });
  }

  preview(key: string): Promise<Uint8Array> {
    return this.imageResult("GET", `/memes/${encodeURIComponent(key)}/preview`);
  }

  renderList(params: RenderListParams): Promise<Uint8Array> {
    return this.imageResult("POST", "/tools/render_list", params);
  }

  renderStatistics(title: string, type: "meme_count" | "time_count", data: [string, number][]): Promise<Uint8Array> {
    return this.imageResult("POST", "/tools/render_statistics", { title, statistics_type: type, data });
  }

  inspect(imageId: string): Promise<ImageInfo> {
    return this.json("POST", "/tools/image_operations/inspect", { image_id: imageId });
  }

  /** 图片操作，返回一张或多张图（gif_split） */
  async operate(op: string, body: Record<string, unknown>): Promise<Uint8Array[]> {
    const res = await this.json<{ image_id?: string; image_ids?: string[] }>("POST", `/tools/image_operations/${op}`, body);
    const ids = res.image_ids ?? (res.image_id ? [res.image_id] : []);
    const out: Uint8Array[] = [];
    for (const id of ids) out.push(await this.image(id));
    return out;
  }
}

import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";

/** 原子写：先写临时文件再 rename，避免进程中断时留下半个文件 */
export function writeJsonAtomic(file: string, data: unknown, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode });
  renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch (err) {
    throw new Error(`无法解析 ${file}: ${(err as Error).message}`);
  }
}

/** 单个 JSON 文件为后端的 KV 存储，写入做了合并防抖 */
export class JsonStore<T extends Record<string, unknown> = Record<string, unknown>> {
  private data: T;
  private timer: NodeJS.Timeout | null = null;
  readonly file: string;
  private readonly delay: number;

  constructor(file: string, initial: T, delay = 500) {
    this.file = file;
    this.delay = delay;
    this.data = { ...initial, ...readJson<Partial<T>>(file, {}) } as T;
  }

  get<K extends keyof T>(key: K): T[K] {
    return this.data[key];
  }

  set<K extends keyof T>(key: K, value: T[K]): void {
    this.data[key] = value;
    this.schedule();
  }

  delete(key: keyof T): boolean {
    if (!(key in this.data)) return false;
    delete this.data[key];
    this.schedule();
    return true;
  }

  keys(): string[] {
    return Object.keys(this.data);
  }

  all(): T {
    return this.data;
  }

  replace(next: T): void {
    this.data = next;
    this.schedule();
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.delay);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    writeJsonAtomic(this.file, this.data);
  }
}

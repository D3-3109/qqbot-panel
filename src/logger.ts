import { EventEmitter } from "node:events";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogEntry {
  id: number;
  time: number;
  level: LogLevel;
  source: string;
  message: string;
}

export interface Logger {
  debug(msg: string, ...extra: unknown[]): void;
  info(msg: string, ...extra: unknown[]): void;
  warn(msg: string, ...extra: unknown[]): void;
  error(msg: string, ...extra: unknown[]): void;
  child(source: string): Logger;
}

function formatExtra(extra: unknown[]): string {
  if (extra.length === 0) return "";
  return (
    " " +
    extra
      .map((e) => {
        if (e instanceof Error) return e.stack ?? e.message;
        if (typeof e === "string") return e;
        try {
          return JSON.stringify(e);
        } catch {
          return String(e);
        }
      })
      .join(" ")
  );
}

/** 带环形缓冲的日志中心，面板通过 subscribe 实时读取 */
export class LogHub extends EventEmitter {
  private buffer: LogEntry[] = [];
  private seq = 0;
  level: LogLevel = "info";
  readonly capacity: number;
  console = true;

  constructor(capacity = 2000) {
    super();
    this.capacity = capacity;
    this.setMaxListeners(100);
  }

  write(level: LogLevel, source: string, message: string): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    const entry: LogEntry = { id: ++this.seq, time: Date.now(), level, source, message };
    this.buffer.push(entry);
    if (this.buffer.length > this.capacity) this.buffer.splice(0, this.buffer.length - this.capacity);
    if (this.console) {
      const line = `${new Date(entry.time).toISOString()} ${level.toUpperCase().padEnd(5)} [${source}] ${message}`;
      (level === "error" || level === "warn" ? process.stderr : process.stdout).write(line + "\n");
    }
    this.emit("entry", entry);
  }

  recent(limit = 500): LogEntry[] {
    return this.buffer.slice(-limit);
  }

  logger(source: string): Logger {
    const make = (src: string): Logger => ({
      debug: (m, ...x) => this.write("debug", src, m + formatExtra(x)),
      info: (m, ...x) => this.write("info", src, m + formatExtra(x)),
      warn: (m, ...x) => this.write("warn", src, m + formatExtra(x)),
      error: (m, ...x) => this.write("error", src, m + formatExtra(x)),
      child: (s) => make(`${src}:${s}`),
    });
    return make(source);
  }
}

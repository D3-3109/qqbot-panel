import { reactive } from "vue";

export const toasts = reactive({ list: [], seq: 0 });

export function toast(message, kind = "info", ms = 3200) {
  const id = ++toasts.seq;
  toasts.list.push({ id, message, kind });
  setTimeout(() => {
    const i = toasts.list.findIndex((t) => t.id === id);
    if (i >= 0) toasts.list.splice(i, 1);
  }, ms);
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const auth = reactive({ checked: false, initialized: true, authed: false });

export async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "qqbot-panel",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/api/auth/")) auth.authed = false;
    throw new ApiError(res.status, (data && data.error) || `HTTP ${res.status}`);
  }
  return data;
}

export const get = (p) => api("GET", p);
export const post = (p, b) => api("POST", p, b ?? {});
export const put = (p, b) => api("PUT", p, b ?? {});
export const del = (p) => api("DELETE", p);

/** 包装异步操作：失败时弹出错误提示 */
export async function run(fn, okMessage) {
  try {
    const r = await fn();
    if (okMessage) toast(okMessage, "ok");
    return r;
  } catch (err) {
    toast(err.message || String(err), "err", 5000);
    return undefined;
  }
}

/** SSE 实时事件，断线自动重连（EventSource 自带） */
export const live = reactive({ connected: false, logs: [], events: [], sent: [], statusTick: 0, pluginsTick: 0 });
let source = null;

export function connectStream() {
  if (source) return;
  source = new EventSource("/api/stream");
  source.addEventListener("hello", () => (live.connected = true));
  source.addEventListener("error", () => {
    live.connected = false;
    if (!auth.authed && source) {
      source.close();
      source = null;
    }
  });
  const push = (arr, item, max) => {
    arr.push(item);
    if (arr.length > max) arr.splice(0, arr.length - max);
  };
  source.addEventListener("log", (e) => push(live.logs, JSON.parse(e.data), 2000));
  source.addEventListener("event", (e) => push(live.events, JSON.parse(e.data), 300));
  source.addEventListener("sent", (e) => push(live.sent, JSON.parse(e.data), 300));
  source.addEventListener("status", () => live.statusTick++);
  source.addEventListener("plugins", () => live.pluginsTick++);
}

export function disconnectStream() {
  source?.close();
  source = null;
  live.connected = false;
}

export function fmtTime(ts, withDate = false) {
  if (!ts) return "-";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  const t = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return withDate ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${t}` : t;
}

export function fmtDuration(ms) {
  if (!ms && ms !== 0) return "-";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d} 天 ${h} 小时`;
  if (h) return `${h} 小时 ${m} 分`;
  if (m) return `${m} 分 ${s % 60} 秒`;
  return `${s} 秒`;
}

export function fmtBytes(n) {
  if (!n) return "-";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

export async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("已复制", "ok", 1500);
  } catch {
    toast("复制失败，请手动选择复制", "err");
  }
}

/** 消息体的简短文字描述 */
export function describeBody(body) {
  if (!body) return "";
  if (body.msg_type === 2) return body.markdown?.content ?? "[Markdown]";
  if (body.msg_type === 7) return `[富媒体] ${body.content ?? ""}`;
  return body.content ?? "";
}

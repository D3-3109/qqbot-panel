import assert from "node:assert/strict";
import { test } from "node:test";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { LogHub } from "../src/logger.ts";
import { QQApi } from "../src/qq/api.ts";
import { Gateway } from "../src/qq/gateway.ts";
import { TokenManager } from "../src/qq/token.ts";
import { fakeQQ, waitFor } from "./helpers.ts";

/** 最小化的模拟网关：Hello → Identify/Resume → READY/RESUMED，可推送事件、断开连接 */
function fakeGateway() {
  const wss = new WebSocketServer({ port: 0 });
  const received: any[] = [];
  const sockets: WsSocket[] = [];
  let seq = 0;
  wss.on("connection", (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 200 } }));
    ws.on("message", (raw) => {
      const p = JSON.parse(String(raw));
      received.push(p);
      if (p.op === 2) ws.send(JSON.stringify({ op: 0, s: ++seq, t: "READY", d: { version: 1, session_id: "S1", user: { id: "BOT1", username: "bot", bot: true }, shard: [0, 1] } }));
      if (p.op === 6) ws.send(JSON.stringify({ op: 0, s: ++seq, t: "RESUMED", d: "" }));
      if (p.op === 1) ws.send(JSON.stringify({ op: 11 }));
    });
  });
  const port = () => (wss.address() as { port: number }).port;
  return {
    url: () => `ws://127.0.0.1:${port()}`,
    received,
    push: (t: string, d: unknown) => sockets.at(-1)!.send(JSON.stringify({ op: 0, s: ++seq, t, id: `E${seq}`, d })),
    closeLast: (code: number) => sockets.at(-1)!.close(code, "test"),
    connections: () => sockets.length,
    close: () => new Promise<void>((r) => wss.close(() => r())),
  };
}

function makeGateway(url: string, intents = 1 << 25) {
  const logs = new LogHub();
  logs.console = false;
  const log = logs.logger("t");
  const { impl } = fakeQQ();
  const token = new TokenManager({ appId: "1", secret: "secret", logger: log, fetchImpl: impl });
  const api = new QQApi({ token, logger: log, fetchImpl: impl });
  return { gw: new Gateway({ api, token, intents, logger: log, urlOverride: url }), token };
}

test("网关：Identify、心跳、事件分发、断线后 Resume", async () => {
  const srv = fakeGateway();
  const { gw, token } = makeGateway(srv.url(), (1 << 25) | (1 << 26));
  const events: any[] = [];
  gw.on("dispatch", (p) => events.push(p));
  gw.start();
  try {
    await waitFor(() => gw.state.status === "ready", 3000, "ready");
    const identify = srv.received.find((p) => p.op === 2);
    assert.equal(identify.d.token, "QQBot TOKEN1");
    assert.equal(identify.d.intents, (1 << 25) | (1 << 26));
    assert.deepEqual(identify.d.shard, [0, 1]);
    assert.equal(gw.state.sessionId, "S1");

    srv.push("C2C_MESSAGE_CREATE", { id: "M1", content: "hi" });
    await waitFor(() => events.length === 1, 2000, "dispatch");
    assert.equal(events[0].t, "C2C_MESSAGE_CREATE");

    await waitFor(() => srv.received.some((p) => p.op === 1), 2000, "heartbeat");
    const hb = srv.received.find((p) => p.op === 1);
    assert.equal(typeof hb.d, "number");

    // 4009 连接过期：应 Resume 而不是重新 Identify
    srv.closeLast(4009);
    await waitFor(() => srv.received.some((p) => p.op === 6), 4000, "resume");
    const resume = srv.received.find((p) => p.op === 6);
    assert.equal(resume.d.session_id, "S1");
    assert.equal(typeof resume.d.seq, "number");
    await waitFor(() => gw.state.status === "ready", 2000, "resumed");
    assert.equal(srv.received.filter((p) => p.op === 2).length, 1);
  } finally {
    gw.stop();
    token.stop();
    await srv.close();
  }
});

test("网关：4014 intent 无权限时停止重连", async () => {
  const srv = fakeGateway();
  const { gw, token } = makeGateway(srv.url());
  gw.start();
  try {
    await waitFor(() => gw.state.status === "ready", 3000, "ready");
    srv.closeLast(4014);
    await waitFor(() => gw.state.status === "fatal", 2000, "fatal");
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(srv.connections(), 1);
  } finally {
    gw.stop();
    token.stop();
    await srv.close();
  }
});

test("网关：4007 seq 错误时重新 Identify", async () => {
  const srv = fakeGateway();
  const { gw, token } = makeGateway(srv.url());
  gw.start();
  try {
    await waitFor(() => gw.state.status === "ready", 3000, "ready");
    srv.closeLast(4007);
    await waitFor(() => srv.received.filter((p) => p.op === 2).length === 2, 4000, "re-identify");
    assert.equal(srv.received.some((p) => p.op === 6), false);
  } finally {
    gw.stop();
    token.stop();
    await srv.close();
  }
});

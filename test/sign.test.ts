import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveSeed, publicKeyHex, signPayload, verifyPayload } from "../src/qq/sign.ts";
import { handleWebhook } from "../src/qq/webhook.ts";

// 官方文档 webhook.html 的回调地址验证示例
const DOC_SECRET = "DG5g3B4j9X2KOErG";
const DOC_SIG_PREFIX = "87befc99c42c651b3aac0278e71ada338433ae26fcb24307bdc5ad38c1adc2d0";
const DOC_SIG_SUFFIX = "6909ffc2d652c706";

test("种子派生与官方 Go 实现一致", () => {
  assert.equal(deriveSeed("naOC0ocQE3shWLAfffVLB1rhYPG7").toString(), "naOC0ocQE3shWLAfffVLB1rhYPG7naOC");
  assert.equal(deriveSeed("abc").toString(), "abcabcabcabcabcabcabcabcabcabcab");
});

test("公钥与 sign.html 示例一致", () => {
  assert.equal(publicKeyHex("naOC0ocQE3shWLAfffVLB1rhYPG7"), "d7c362fe78aef81ff23287b493628b5db02a3c4fe30b215e4d19609b5d76673a");
});

test("op 13 回调验证签名与文档示例一致", () => {
  const sig = signPayload(DOC_SECRET, "1725442341", "Arq0D5A61EgUu4OxUvOp");
  assert.equal(sig.length, 128);
  assert.ok(sig.startsWith(DOC_SIG_PREFIX));
  assert.ok(sig.endsWith(DOC_SIG_SUFFIX));
});

test("handleWebhook 处理 op 13", () => {
  const body = Buffer.from('{"d":{"plain_token":"Arq0D5A61EgUu4OxUvOp","event_ts":"1725442341"},"op":13}');
  const r = handleWebhook({ secret: DOC_SECRET, appId: "11111111", headers: { "x-bot-appid": "11111111" }, rawBody: body, verifySignature: true });
  assert.equal(r.status, 200);
  const out = r.body as { plain_token: string; signature: string };
  assert.equal(out.plain_token, "Arq0D5A61EgUu4OxUvOp");
  assert.ok(out.signature.startsWith(DOC_SIG_PREFIX));
});

test("签名校验：正确签名通过，篡改后失败", () => {
  const secret = "naOC0ocQE3shWLAfffVLB1rhYPG7";
  const body = Buffer.from('{"op":0,"d":{},"t":"GATEWAY_EVENT_NAME"}');
  const sig = signPayload(secret, "1725442341", body);
  assert.equal(verifyPayload(secret, sig, "1725442341", body), true);
  assert.equal(verifyPayload(secret, sig, "1725442342", body), false);
  assert.equal(verifyPayload(secret, sig, "1725442341", Buffer.from(body.toString() + " ")), false);
  assert.equal(verifyPayload("other-secret", sig, "1725442341", body), false);
  assert.equal(verifyPayload(secret, "zz", "1725442341", body), false);
  assert.equal(verifyPayload(secret, undefined, "1725442341", body), false);
});

test("handleWebhook：op 0 需要签名，返回 op 12 ACK 并交出事件", () => {
  const secret = "test-secret-123";
  const body = Buffer.from(JSON.stringify({ op: 0, id: "E1", t: "C2C_MESSAGE_CREATE", d: { id: "M1", content: "hi", author: {} } }));
  const ts = "1725442341";
  const ok = handleWebhook({
    secret,
    headers: { "x-signature-ed25519": signPayload(secret, ts, body), "x-signature-timestamp": ts },
    rawBody: body,
    verifySignature: true,
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { op: 12, d: 0 });
  assert.equal(ok.dispatch?.t, "C2C_MESSAGE_CREATE");

  const bad = handleWebhook({ secret, headers: { "x-signature-ed25519": "00".repeat(64), "x-signature-timestamp": ts }, rawBody: body, verifySignature: true });
  assert.equal(bad.status, 401);
  assert.equal(bad.dispatch, undefined);

  const appMismatch = handleWebhook({ secret, appId: "1", headers: { "x-bot-appid": "2" }, rawBody: body, verifySignature: false });
  assert.equal(appMismatch.status, 403);
});

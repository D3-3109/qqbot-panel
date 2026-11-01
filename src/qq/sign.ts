// Ed25519 签名，算法见 https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/sign.html
import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";

const SEED_SIZE = 32;
// PKCS#8 DER 前缀，后接 32 字节 Ed25519 种子
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export interface BotKeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
}

/** 与官方 Go 实现一致：secret 不断自我重复直到 >= 32 字节，再截取前 32 字节作为种子 */
export function deriveSeed(secret: string): Buffer {
  if (!secret) throw new Error("bot secret is empty");
  let seed = secret;
  while (Buffer.byteLength(seed) < SEED_SIZE) seed = seed.repeat(2);
  return Buffer.from(seed).subarray(0, SEED_SIZE);
}

const keyCache = new Map<string, BotKeyPair>();

export function keyPairFromSecret(secret: string): BotKeyPair {
  const cached = keyCache.get(secret);
  if (cached) return cached;
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, deriveSeed(secret)]),
    format: "der",
    type: "pkcs8",
  });
  const pair = { privateKey, publicKey: createPublicKey(privateKey) };
  keyCache.clear();
  keyCache.set(secret, pair);
  return pair;
}

export function publicKeyHex(secret: string): string {
  const der = keyPairFromSecret(secret).publicKey.export({ format: "der", type: "spki" });
  return der.subarray(der.length - 32).toString("hex");
}

/** 签名 timestamp + body，返回 hex */
export function signPayload(secret: string, timestamp: string, body: string | Buffer): string {
  const msg = Buffer.concat([Buffer.from(timestamp), Buffer.isBuffer(body) ? body : Buffer.from(body)]);
  return sign(null, msg, keyPairFromSecret(secret).privateKey).toString("hex");
}

/** 校验回调请求签名（X-Signature-Ed25519 / X-Signature-Timestamp） */
export function verifyPayload(
  secret: string,
  signatureHex: string | undefined,
  timestamp: string | undefined,
  body: Buffer,
): boolean {
  if (!signatureHex || !timestamp || !/^[0-9a-fA-F]+$/.test(signatureHex)) return false;
  const sig = Buffer.from(signatureHex, "hex");
  if (sig.length !== 64 || (sig[63]! & 224) !== 0) return false;
  const msg = Buffer.concat([Buffer.from(timestamp), body]);
  try {
    return verify(null, msg, keyPairFromSecret(secret).publicKey, sig);
  } catch {
    return false;
  }
}

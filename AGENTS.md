# AGENTS.md

Guide for AI coding agents working on this repository. Read this before changing code. User-facing docs are in `README.md`; this file covers architecture, invariants, and how to verify changes.

## What this is

A QQ bot framework for the QQ Open Platform API v2 (`https://bot.q.qq.com/wiki/develop/api-v2/`), with:

- Two transports: WebSocket gateway and Webhook callbacks
- Local TypeScript/JS plugins with hot reload, plus HTTP "external" plugins
- A web control panel (Vue 3, no build step)
- Single Node.js process, intended for a VPS

Scope covered: C2C (single chat) messages, group @ messages, interaction (button) callbacks, and group/friend notice events. Guild (channel) messaging is **not** implemented beyond passing raw events through.

## Runtime and tooling

- Node.js >= 22.18. Source is TypeScript executed directly by Node's type stripping (`node src/main.ts`). There is no build step and no bundler.
- Because of type stripping, **only erasable TypeScript syntax is allowed**: no `enum`, no `namespace`, no constructor parameter properties (`constructor(private x)`), no decorators. `tsconfig.json` sets `erasableSyntaxOnly` and `verbatimModuleSyntax`, so `tsc` will flag violations. Use `import type` for type-only imports.
- Relative imports must include the `.ts` extension (`import { x } from "./foo.ts"`).
- `ESM` only (`"type": "module"`).
- Runtime dependencies: `fastify`, `@fastify/static`, `vue` (served to the browser from `node_modules`). Dev: `typescript`, `@types/node`, `ws` (used only by tests to fake the gateway). The runtime uses Node's global `WebSocket` and `fetch`; do not add `ws`/`axios`/`node-fetch` to runtime code.

Commands:

```bash
npm start           # run (PANEL_PORT / PANEL_HOST env vars override config)
npm test            # node:test, all tests in test/*.test.ts, run serially
npm run typecheck   # tsc --noEmit
npm run new-plugin -- <id> [description]
```

Always run `npm run typecheck` and `npm test` before declaring a change done.

## Directory map

```
src/
  main.ts            Entry: builds BotRuntime + Fastify server, listens, starts bot, signal handling
  bot.ts             BotRuntime: owns config, token, api, gateway, plugins, dispatcher; ingest() is the single event entry
  config.ts          AppConfig shape, defaults, env overrides, ConfigManager (persists data/config.json), password hashing
  dispatcher.ts      Command parsing + dispatch order (commands → local plugin handlers → HTTP plugins → auto-ack)
  events.ts          normalize(): raw Payload → BotEvent (MessageEvent / InteractionEvent / NoticeEvent) with reply()/ack()
  sdk.ts             Public plugin API types + definePlugin/httpResponse. Plugins import it as "#sdk"
  logger.ts          LogHub: ring buffer + EventEmitter, feeds the panel log view
  store.ts           JsonStore (debounced atomic JSON file KV) + writeJsonAtomic
  qq/
    sign.ts          Ed25519 key derivation from AppSecret, sign/verify
    token.ts         AccessToken fetch + refresh scheduling
    api.ts           OpenAPI client (QQApi) + QQApiError
    gateway.ts       WebSocket gateway client (Identify/Resume/heartbeat/reconnect)
    webhook.ts       Framework-agnostic webhook handler (op 13 validation, op 0 dispatch, op 12 ack)
    types.ts         Payload, OpCode, Intents, message/interaction shapes
  plugins/
    manager.ts       Discovery, load/unload/reload, context creation, file watcher, route matching
    loader.ts        module.registerHooks resolver: "#sdk" mapping + cache-busting for plugin-relative imports
    http.ts          HTTP external plugin delivery + HMAC signing
    template.ts      Scaffold for new plugins
  web/
    server.ts        Fastify app: raw-body parser, /webhook, /healthz, /p/<plugin>/*, static panel
    api.ts           Panel REST API (/api/*), SSE stream, external plugin callback API (/api/ext/*)
    auth.ts          Session cookie (HMAC), login rate limiter, bearer comparison
    simulate.ts      Builds realistic fake payloads for the debug console
public/              Panel frontend (Vue 3 ESM via import map, no build). js/views/*.js are pages
plugins/             Bundled plugins: core (help/ping/whoami/welcome), demo (echo/count/vote/routes), lottery, memes (meme-generator-rs HTTP client; see plugins/memes/README.md)
examples/http-plugin Zero-dependency HTTP plugin server example
deploy/              systemd unit, Caddyfile, nginx.conf
test/                node:test suites + helpers (fake QQ API, fake gateway, temp dirs)
data/                Runtime state (gitignored): config.json, plugins/<id>/storage.json
```

## Data flow

```
WebSocket gateway ─┐
Webhook POST ──────┼─► BotRuntime.ingest(payload, source)
Panel simulator ───┘        │  dedup (real sources only)
                            │  normalize() → BotEvent, with an Outbox
                            │    real source → OpenAPI outbox
                            │    simulator   → fake outbox (nothing sent to QQ)
                            ▼
                      Dispatcher.dispatch(event)
                        1. parse command; if matched, run handler, then stopPropagation()
                        2. local plugin handlers by priority: message / message.c2c|group / interaction / notice / raw
                        3. HTTP plugins (filtered by event list), apply their reply/ack/block
                        4. interactions type 11/12 not yet acked → ack(0)
                            ▼
                      EventRecord (with trace + replies) → recentEvents, emitted to SSE
```

All three sources share the same path. When you add behavior, put it in `ingest`, `normalize`, or `Dispatcher`, not in a transport.

## QQ protocol facts (verified)

These were checked against the official docs and, where noted, against the live platform. Don't change them without re-checking the docs.

**AccessToken** (`qq/token.ts`)
- `POST https://api.bot.qq.com/app/getAppAccessToken` with `{ appId, clientSecret }` (configurable as `bot.tokenUrl`).
- Errors come back as **HTTP 200** with `{ code, message }`. Check for `access_token`, not the status code.
- `expires_in` may be a string (`"7200"`). Parse with `Number()`.
- A new token is only issued in the last 60s before expiry, and the old one keeps working for 60s. We refresh ~50s before expiry and coalesce concurrent refreshes.
- Auth header for OpenAPI and for gateway Identify: `QQBot <token>`.
- Live-verified: works with the real AppID.

**OpenAPI** (`qq/api.ts`)
- Default base is `https://api.bot.qq.com` (configurable as `bot.apiBase`). Live-verified for `/users/@me` and `/gateway`. Note that `/gateway` returns a different host for the socket (`wss://api.sgroup.qq.com/websocket`); always use the returned URL rather than hardcoding one.
- Errors: HTTP >= 400 and/or a body with `err_code`/`code`. Never decide by `message` text.
- On 401 or token-class error codes, refresh the token once and retry.
- Send endpoints: `POST /v2/users/{openid}/messages`, `POST /v2/groups/{group_openid}/messages`.
- Upload: `POST /v2/users|groups/{id}/files` with `{ file_type, url, srv_send_msg }` → `file_info`, then send with `msg_type: 7, media: { file_info }`. File info is not interchangeable between C2C and group.
- Binary upload (`QQApi.uploadC2CData` / `uploadGroupData`): same endpoint with `{ file_type, file_name, file_data: base64, srv_send_msg }` instead of `url`. Max 5MB (`MAX_FILE_DATA_BYTES`); `file_name` is required. Doc pages: `/wiki/develop/api-v2/autogen/api/v2_users_user_openid_files.post.html` and `v2_groups_group_openid_files.post.html`. Plugins use it through `ReplyOptions.image: Uint8Array` or `media.data`; `Outbox.upload` takes a `MediaSource` (`{ url }` or `{ data, name }`). The simulator outbox keeps binary media in memory (`BotRuntime.getSimMedia`, last 60 items / 64MB) with `file_info = "SIM_MEDIA:<type>:<id>"`, served at `GET /api/sim-media/:id` so the debug console can show images. Not yet live-verified.
- Interaction ack: `PUT /interactions/{interaction_id}` with `{ code }`. `interaction_id` is `d.id` of the event.
- Group member mute (`QQApi.setGroupMemberMute`): `POST /v2/groups/{group_openid}/restrict_chat_setting` with `{ members: [{ op: "add"|"update"|"del", member_openid, mute_expire_at }] }`. `mute_expire_at` is an **absolute RFC3339 timestamp**, not a duration; max 30 days; `op: "del"` with `""` unmutes immediately. Max 20 members per call, 60 QPM. The bot must be a group admin, and only ordinary members can be muted (not owner, admins, or bots). The docs list no error codes. Doc page: `/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_restrict_chat_setting.post.html`. Live-verified 2026-11-01: `op: "add"` with a `+08:00` RFC3339 expiry returned HTTP 200 for an ordinary member when the bot was a group admin.
- The doc site sidebar is rendered client-side, so fetching a page often doesn't show API links. The full page index (titles and `regularPath`) is in the site's `app.<hash>.js` bundle; search it for the Chinese page title.

**Passive replies** (`events.ts`)
- Message events reply with `msg_id = d.id`. Interaction and some notice events (`GROUP_ADD_ROBOT`, `GROUP_MSG_RECEIVE`, `FRIEND_ADD`, `C2C_MSG_RECEIVE`) reply with `event_id = payload.id` (the top-level id).
- Every reply to the same `msg_id`/`event_id` needs an increasing `msg_seq`, or the platform dedups it (40054005). `SeqTracker` handles this; keep using it.
- Windows: C2C 60 min, max 4 replies per message; group 5 min, max 5 replies.
- `GROUP_AT_MESSAGE_CREATE` `content` arrives with the @bot mention stripped and usually a leading space. We `trim()`.
- `GROUP_MESSAGE_CREATE` (full group messages, live-observed) does **not** strip the mention: `content` looks like `"<@BOT_MEMBER_OPENID> /ping "`, and `mentions[]` marks the bot with `is_you: true`. `normalize()` sets `isAtBot` from `is_you` and removes only the bot's `<@...>` token. Every message in the group is pushed, so for group messages with `isAtBot === false` the `Dispatcher` only runs a matched command if `groupRequiresAt(cmd, cfg)` (in `dispatcher.ts`) returns `false`. Precedence: `config.groupCommandOverrides[cmd.name]` (panel, keyed by primary command name, lowercase) > `CommandOptions.groupRequireAt` (plugin) > `config.groupCommandRequireAt` (global, default `true`). When a command is blocked, `trace.skipped = { command, reason }` is recorded and shown in the panel. Plugins still receive all group messages through `message` handlers and should check `e.isAtBot` themselves.
- Passive `msg_id` replies to `GROUP_MESSAGE_CREATE` were live-verified both for messages that @ the bot and for messages that don't (with full-group-message permission).
- The same message can arrive as both `GROUP_AT_MESSAGE_CREATE` and `GROUP_MESSAGE_CREATE`; `dedupKey()` maps both to one key.

**WebSocket gateway** (`qq/gateway.ts`)
- `GET /gateway` → URL. Flow: Hello (op 10, `heartbeat_interval`) → Identify (op 2: token, intents, shard `[0,1]`, properties) → `READY` (op 0) with `session_id`.
- Heartbeat op 1 with `d = last seq` (or null); server replies op 11. Missing ACK triggers reconnect.
- Resume (op 6: token, session_id, seq) → `RESUMED`.
- Close codes: 4009 and other unknown codes → resume; 4006/4007/4900–4913 → clear session and re-identify; 4001/4002/4010–4014/4914/4915 → **fatal, stop reconnecting** (status `fatal`).
- Intents bits are in `qq/types.ts`. `1 << 30` must be made unsigned with `>>> 0`.
- Live-verified: Identify, READY, heartbeat ACK, and event dispatch with intents `GROUP_AND_C2C_EVENT | INTERACTION`.

**Webhook** (`qq/webhook.ts`, `qq/sign.ts`)
- Ed25519 seed: repeat the AppSecret until it's >= 32 bytes, take the first 32. We build the key via a PKCS#8 DER prefix + seed with `node:crypto`.
- op 13 validation: respond `{ plain_token, signature: hex(sign(event_ts + plain_token)) }`. Not subject to `verifySignature`.
- Other requests: verify `X-Signature-Ed25519` over `X-Signature-Timestamp + rawBody`. **Signature must be computed over the raw bytes**; that's why `server.ts` registers a Buffer content parser for all types. Never re-serialize JSON before verifying.
- Response to op 0: `{"op":12,"d":0}` immediately; the event is processed asynchronously. `d:1` would make the platform retry.
- `test/sign.test.ts` holds the official test vectors (public key derivation and op 13 signature). If you touch signing, these must still pass.
- Not yet live-verified: Webhook against the real platform (needs a public HTTPS URL).

**Dedup**: the platform can push the same message more than once. `dedupKey()` = `t + d.id + msg_idx`. Simulator events skip dedup.

## Plugin system

Plugin contract (see `src/sdk.ts`, the source of truth):

```ts
import { definePlugin } from "#sdk";
export default definePlugin({
  name, version, description, priority /* lower runs first, default 100 */,
  config: { key: { type: "string"|"secret"|"text"|"number"|"boolean"|"select", default, label, options } },
  setup(ctx) { /* register commands, handlers, routes, timers */ },
});
```

- Discovery: `plugins/<id>.ts|js|mjs` or `plugins/<id>/index.ts|js|mjs`. IDs match `/^[a-z0-9][a-z0-9_-]{0,63}$/i`. Names starting with `.` or `_` are ignored.
- Loading uses `import(fileUrl + "?v=<counter>")`. `plugins/loader.ts` installs a `module.registerHooks` resolve hook that:
  - maps `#sdk` (and `qqbot-panel/sdk`) to `src/sdk.ts`, so plugins outside the repo still resolve it;
  - copies the parent's `?v=` onto relative imports inside the plugins directory, so a plugin's own helper modules reload with it.
  Node never evicts old module versions from memory. Each reload leaks a little; that's acceptable for development-time reloads but don't reload in a loop.
- Unload runs registered cleanups in reverse (timers from `ctx.setInterval/setTimeout`, `ctx.onUnload` callbacks) and flushes storage. Anything a plugin starts outside these APIs (raw `setInterval`, sockets) leaks across reloads. When writing plugins, always use the ctx APIs.
- Hot reload: `fs.watch` recursive on the plugins dir, 300ms debounce per plugin id, ignores `.json`, `.tmp`, `.swp`, `node_modules`.
- Enabled state and per-plugin config live in `config.plugins[id]`. Changing config via the panel reloads the plugin; `ctx.config` is frozen.
- Plugin errors are caught per handler in `Dispatcher`, counted in `inst.stats`, and logged. They must never crash the process.
- Commands: first matching prefix (longest first, `""` means no prefix), then name or alias, case-insensitive. A matched command stops propagation, so other plugins' `message` handlers don't run for it.
- Plugin HTTP routes: `/p/<id><path>`, supports `:param` and trailing `*`. Default requires panel login; `{ public: true }` makes it public. Return a plain value (JSON) or `httpResponse(body, { status, headers })`.

HTTP external plugins (`plugins/http.ts`):
- POST JSON `{ plugin, event, raw, callback }` with `X-QQBot-Timestamp` and `X-QQBot-Signature = hex(HMAC-SHA256(secret, ts + "." + body))`.
- The response can be 204/empty (ignore), JSON `{ reply, ack, block }`, or plain text (one reply).
- Callback API: `POST /api/ext/<id>/send` and `/api/ext/<id>/ack` with `Authorization: Bearer <secret>`.
- They run after local plugins and are skipped if a local command or handler stopped propagation.

## Web server and panel

- `server.ts` replaces all content-type parsers with a raw Buffer parser. Every route handler must parse JSON itself; in `api.ts` use the `json(req)` helper.
- Auth: the session cookie `qqbot_session` = `base64url(payload).HMAC`, keyed by `sessionSecret + passwordHash`, so a password change invalidates sessions. 7-day TTL.
- All `/api/*` routes except `/api/auth/*` and `/api/ext/*` require a session. Non-GET also requires the `X-Requested-With: qqbot-panel` header (CSRF guard). The frontend's `api()` helper in `public/js/api.js` sets it. If you add endpoints, keep them under `/api/` so the hook applies.
- Never return `bot.secret` or HTTP plugin secrets in list endpoints. `/api/settings` returns `secretSet` and `secretMasked` only. `GET /api/http-plugins/:id/secret` is the one deliberate exception.
- SSE `/api/stream` emits `log`, `event`, `sent`, `status`, `plugins`. The panel reloads data on `status` and `plugins` ticks.
- Frontend: plain ES modules, `vue` resolved by an import map to `/vendor/vue/vue.esm-browser.prod.js`. Components use template strings (runtime compiler build). No build tool; do not introduce one without asking. Pages are `public/js/views/<page>.js`, registered in `ROUTES` in `public/js/app.js`. Hash routing (`#/page`).
- Styles live in `public/style.css` (CSS variables, light/dark via `prefers-color-scheme`). Animations use transform/opacity only and respect `prefers-reduced-motion`.

## Config

- File: `data/config.json` (mode 0600, atomic writes). Shape: `AppConfig` in `config.ts`. Missing keys are filled from `defaultConfig()` via deep merge.
- Env vars override file values at load (`QQBOT_APP_ID`, `QQBOT_SECRET`, `QQBOT_MODE`, `PANEL_HOST`, `PANEL_PORT`, `PANEL_PASSWORD`, `TRUST_PROXY`, `PUBLIC_URL`, `QQBOT_DATA_DIR`, `QQBOT_PLUGINS_DIR`). Env-provided credentials are **not** written back to disk (`ConfigManager` keeps a separate `diskCfg`).
- When you add a config field: add it to the interface and to `defaultConfig()`, expose it in `GET/PUT /api/settings` if it's user-editable, and add a control in `public/js/views/settings.js`.
- Changing `appId`, `secret`, `mode`, `apiBase`, `tokenUrl`, or `intents` via `PUT /api/settings` calls `bot.connect()`, which rebuilds the token manager, API client, and gateway. `trustProxy`, `host`, and `port` need a process restart.

## Testing

- Framework: `node:test` + `node:assert/strict`. Tests run serially (`--test-concurrency=1`) because they bind ports and use temp dirs.
- `test/helpers.ts`:
  - `tempEnv(config)` creates an isolated root with `data/` and `plugins/`.
  - `fakeQQ()` is an injectable `fetch` that implements token, `/users/@me`, `/gateway`, send, upload, and interaction endpoints and records calls.
  - `waitFor(fn)` polls a condition.
- `BotRuntime` accepts `{ fetchImpl, WebSocketImpl }` for injection. `Gateway` accepts `urlOverride`. Use these instead of network calls.
- `test/gateway.test.ts` runs a real `ws` server that speaks the gateway protocol (Hello/Identify/READY/Resume/heartbeat) and can close with arbitrary codes.
- Web routes are tested with `fastify.inject()`; no real port is needed.
- Set `bot.logs.console = false` in tests to keep output clean.
- What to add when you change things:
  - protocol behavior → a unit test in `sign.test.ts` / `gateway.test.ts`, or a new file;
  - dispatch/reply semantics → `bot.test.ts`, asserting on `fakeQQ().calls` bodies (`msg_id`, `msg_seq`, `event_id`);
  - panel API → an `inject()` test including the auth/CSRF expectations.

## Manual verification

1. `PANEL_PORT=18080 PANEL_HOST=127.0.0.1 npm start`
2. Open `http://127.0.0.1:18080`, set or enter the panel password.
3. Debug console (`#/console`): send `/help`, `/echo hi`, `/vote`, then click a vote button. Replies show in the chat pane; the trace line shows which plugin handled it.
4. With real credentials: Settings → Test credentials, then check that Overview shows gateway status "在线" and a recent heartbeat ACK.
5. Real messages: in QQ, DM the bot or @ it in a sandbox group. Check "事件与消息" for source `WS`, and the sent tab for success. Errors show up in the Logs page with the platform `err_code`.

Scripted check without the browser:

```bash
curl -s -c /tmp/c -X POST localhost:18080/api/auth/login -H 'Content-Type: application/json' -d '{"password":"..."}'
curl -s -b /tmp/c localhost:18080/api/status
curl -s -b /tmp/c -X POST localhost:18080/api/simulate -H 'Content-Type: application/json' \
  -H 'X-Requested-With: qqbot-panel' -d '{"kind":"message","scene":"c2c","content":"/ping"}'
```

## Rules for changes

- Keep transports thin. Normalization, dedup, reply semantics, and dispatch logic belong in `events.ts`, `bot.ts`, and `dispatcher.ts`.
- Don't break the `src/sdk.ts` surface. Plugins in the wild depend on it. Add fields; don't rename or remove them. If you must, update `plugins/`, `README.md`, and this file.
- Don't log secrets or tokens. `QQApi` logs method, path, and status only.
- Untrusted input: webhook bodies, HTTP plugin responses, plugin route bodies, and panel inputs are all validated before use. Keep it that way, and keep the 2 MB body limit.
- Simulated events must never reach the real OpenAPI. They use `simOutbox()` in `bot.ts`. If you add a new side effect to events (for example a new upload type), route it through the `Outbox` interface so the simulator stays offline.
- Match existing style: Chinese user-facing strings and log messages, sparse comments that explain *why*, 2-space indent, double quotes, semicolons.
- Don't add a frontend build step, a database, or new runtime dependencies without asking the maintainer.

## Known gaps / good next tasks

- Guild (channel) send/receive: add scene `guild` to `normalize()` with `AT_MESSAGE_CREATE`/`DIRECT_MESSAGE_CREATE`, and to the `Outbox` (`/channels/{id}/messages`, `/dms/{guild_id}/messages`).
- Chunked media upload (`upload_prepare` → PUT parts → `upload_part_finish` → merge). Currently URL upload only.
- Gateway sharding (multiple `Gateway` instances with `[i, n]`). Currently fixed at `[0, 1]`.
- Stream messages (`/v2/users/{openid}/stream_messages`) and message recall helpers on events.
- Live-verified over WebSocket (2026-11-01): AccessToken, `/users/@me`, `/gateway`, Identify/READY/heartbeat ACK; `C2C_MESSAGE_CREATE` and `GROUP_MESSAGE_CREATE` (both @-ed and not @-ed); passive text replies (`msg_type: 0`) in C2C and group, including replies to group messages that did not @ the bot; Markdown + inline keyboard reply (`msg_type: 2`); `INTERACTION_CREATE` from callback buttons in C2C and group (several members); `PUT /interactions/{id}` ack; `event_id` replies; group member mute. Not yet live-verified: `GROUP_AT_MESSAGE_CREATE` (this bot receives full group messages instead), media upload, active (non-reply) messages, and the whole Webhook path (needs a public HTTPS URL).

# QQ Bot 控制面板

基于 [QQ 机器人开放平台 API v2](https://bot.q.qq.com/wiki/develop/api-v2/) 的机器人框架，带 Web 控制面板和插件系统。

- 两种接入方式：WebSocket 网关、Webhook 回调，在面板里切换
- 覆盖场景：群聊 @ 消息、C2C 单聊、消息按钮互动回调，以及加群、加好友等通知事件
- 本地 TypeScript/JavaScript 插件，保存文件后自动热重载
- HTTP 外部插件：事件 POST 给任意语言写的服务，服务可以在响应里直接回复，也可以调用回调 API
- 调试台：不连平台也能模拟单聊、群聊、按钮点击，完整走一遍命令和插件流程
- 单进程，Node.js 22.18+ 直接运行 `.ts` 源码，不需要构建步骤

## 快速开始

```bash
npm ci
npm start            # 默认监听 0.0.0.0:8080
```

打开 `http://127.0.0.1:8080`：

1. 首次访问设置面板密码（至少 8 位）
2. 进入「连接设置」，填写开放平台的 AppID 和 AppSecret，点「测试凭证」
3. 选择接入方式后保存
4. 在「调试台」发送 `/help`，确认插件正常

不填凭证也能用调试台开发插件，此时把接入方式设为「不连接」。

## 接入方式

### WebSocket（推荐用于开发和小规模部署）

服务主动连接 `wss://api.bot.qq.com/websocket`，不需要公网 HTTPS。已实现的协议细节：

- Identify（op 2）/ Resume（op 6）/ 心跳（op 1, 11）/ Reconnect（op 7）/ Invalid Session（op 9）
- 断线指数退避重连；4009 等可恢复的关闭码走 Resume，4006/4007/49xx 重新 Identify
- 4013、4014（intent 无权限）、4914、4915（下架/封禁）等不可恢复的错误会停止重连，在面板上标红

面板里勾选要订阅的 Intents。群聊和单聊机器人一般选 `GROUP_AND_C2C_EVENT` 和 `INTERACTION`。订阅了没有权限的 intent，网关会直接断开连接（4014）。

### Webhook

平台把事件 POST 到 `https://<你的域名>/webhook`。

1. 用 Caddy 或 Nginx 反代并配置 HTTPS（平台要求 HTTPS，端口只能是 80、443、8080、8443）
2. 面板「连接设置」选 Webhook，填写「对外访问地址」，勾选「部署在反向代理之后」
3. 在开放平台「开发 → 回调配置」中填写面板显示的回调地址，勾选事件

回调地址验证（op 13）会自动应答。之后的事件都校验 `X-Signature-Ed25519` 签名，然后立刻回 `{"op":12,"d":0}`，事件在后台处理。签名算法已经对照官方文档里的测试向量验证过（见 `test/sign.test.ts`）。

## 部署到 VPS

### systemd

```bash
sudo useradd -r -s /usr/sbin/nologin qqbot
sudo mkdir -p /opt/qqbot && sudo cp -r . /opt/qqbot && sudo chown -R qqbot:qqbot /opt/qqbot
cd /opt/qqbot && sudo -u qqbot npm ci --omit=dev
sudo -u qqbot cp .env.example .env && sudo -u qqbot nano .env
sudo cp deploy/qqbot.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now qqbot
journalctl -u qqbot -f
```

### Docker

```bash
cp .env.example .env    # 填写凭证
docker compose up -d --build
```

`data/` 保存配置和插件数据，`plugins/` 挂载进容器，宿主机上修改插件会自动重载。

### Docker 镜像 + Caddy（不在 VPS 上构建）

推送到 `main` 或打 `v*` 标签时，GitHub Actions（`.github/workflows/docker.yml`）会先跑类型检查和测试，再构建 `linux/amd64`、`linux/arm64` 镜像推到 `ghcr.io/d3-3109/qqbot-panel`，标签有 `latest`、`sha-<短哈希>` 和版本号。

`deploy/vps/` 里是直接用镜像部署的 Compose 和 Caddyfile，Caddy 自动申请 HTTPS 证书：

```bash
# 在 VPS 上，把 deploy/vps/ 的三个文件放到 /opt/qqbot
cd /opt/qqbot && cp .env.example .env && nano .env
echo <有 read:packages 权限的 PAT> | docker login ghcr.io -u D3-3109 --password-stdin   # 私有仓库才需要
docker compose up -d
docker compose pull && docker compose up -d                                             # 以后更新
```

用 Webhook 接入时，开放平台回调地址填 `https://<域名>/webhook`。

### HTTPS 反代

- Caddy：`deploy/Caddyfile`，自动申请证书
- Nginx：`deploy/nginx.conf`，`/api/stream` 需要关闭缓冲

反代后建议 `PANEL_HOST=127.0.0.1`，只让反代访问服务。

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `QQBOT_APP_ID` / `QQBOT_SECRET` | 机器人凭证。设置后面板中不可修改，也不会写入 `data/config.json` |
| `QQBOT_MODE` | `websocket` / `webhook` / `none` |
| `PANEL_HOST` / `PANEL_PORT` | 监听地址，默认 `0.0.0.0:8080` |
| `PANEL_PASSWORD` | 直接指定面板密码 |
| `TRUST_PROXY` | 反代后设为 `1` |
| `PUBLIC_URL` | 对外地址，用于生成 Webhook 地址和 HTTP 插件回调地址 |
| `QQBOT_DATA_DIR` / `QQBOT_PLUGINS_DIR` | 自定义数据和插件目录 |

## 插件开发

### 本地插件

插件放在 `plugins/` 下，可以是单文件 `plugins/foo.ts`，也可以是目录 `plugins/foo/index.ts`。用面板的「新建插件」或命令行创建：

```bash
npm run new-plugin -- weather "天气查询"
```

最小示例：

```ts
import { definePlugin } from "#sdk";

export default definePlugin({
  name: "weather",
  version: "0.1.0",
  config: {
    city: { type: "string", label: "默认城市", default: "北京" },
  },
  setup(ctx) {
    ctx.command(["weather", "天气"], { description: "查天气", usage: "/weather [城市]" }, async (e) => {
      const city = e.args[0] ?? ctx.config.city;
      await e.reply(`${city}：晴`);
    });
  },
});
```

保存后插件自动重载，插件内部用相对路径 import 的模块也会一起重新加载。插件抛出的异常会被捕获并记录，不会影响其他插件和进程。

### 插件上下文 `ctx`

| API | 说明 |
| --- | --- |
| `ctx.command(name \| names[], [options], handler)` | 注册命令。`options`：`description`、`usage`、`aliases`、`scenes`（限定 `c2c` / `group`）、`groupRequireAt`（群聊是否必须 @） |
| `ctx.on(event, handler)` | 监听事件：`message`、`message.c2c`、`message.group`、`interaction`、`notice`、`raw` |
| `ctx.config` | 插件配置，在面板里编辑，保存后插件自动重载 |
| `ctx.storage` | 持久化 KV：`get(key, fallback)`、`set`、`delete`、`keys`，存到 `data/plugins/<id>/storage.json` |
| `ctx.bot.send({ scene, target }, message)` | 主动发消息（受平台主动消息额度限制） |
| `ctx.bot.api` | OpenAPI 客户端，`ctx.bot.api.request(method, path, body)` 可以调用任意接口 |
| `ctx.route(method, path, handler, { public? })` | 注册 HTTP 路由，挂载在 `/p/<插件id><path>`，默认需要面板登录 |
| `ctx.setInterval` / `ctx.setTimeout` | 定时器，插件重载或停用时自动清除 |
| `ctx.onUnload(fn)` | 卸载前的清理逻辑 |
| `ctx.logger` | 日志，会显示在面板「日志」页 |
| `ctx.listCommands()` | 列出所有已注册命令 |

### 事件对象

所有事件都有 `type`（原始事件名）、`scene`、`userOpenid`、`groupOpenid`、`raw`、`reply()`、`stopPropagation()`。

**消息事件**（`message`）：`content`、`messageId`、`author.openid`、`author.role`、`attachments`、`isAtBot`。命令事件还有 `command`、`args`、`argText`、`prefix`。

如果机器人开通了全量群消息（`GROUP_MESSAGE_CREATE`），群里每条消息都会推送过来。框架会去掉 `content` 里对机器人的 `<@...>` 标记，并用 `isAtBot` 标出是否 @ 了机器人。插件的 `message` 处理器会收到所有群消息，需要自己判断 `e.isAtBot`。

群聊里某个命令是否必须 @ 机器人才触发，按以下顺序决定，前面的优先：

1. 面板「连接设置 → 命令与插件」里按命令的设置（默认 / 需要 @ / 不需要 @）
2. 插件注册命令时的声明：`ctx.command("ping", { groupRequireAt: false }, handler)`
3. 全局开关「群聊中只有 @ 机器人才触发命令」，默认开启

命令没有触发时，调试台和「事件与消息」的处理记录里会写明原因，例如「群聊中未 @ 机器人」。调试台的群聊模式可以取消勾选「@机器人」，模拟不 @ 的群消息。

**互动事件**（`interaction`）：`buttonId`、`buttonData`、`interactionType`、`ack(code)`。对于按钮（type 11）和快捷菜单（type 12），如果插件没有调用 `ack()`，框架会在处理结束后自动回应 `code=0`，避免客户端按钮一直转圈。

**通知事件**（`notice`）：`GROUP_ADD_ROBOT`、`FRIEND_ADD`、`GROUP_MSG_RECEIVE` 等，`data` 为原始数据。

### 回复

`e.reply()` 自动选择被动回复方式：消息事件带 `msg_id`，互动和通知事件带 `event_id`。同一条消息多次回复时，`msg_seq` 自动递增，避免被平台去重。

```ts
await e.reply("纯文本");
await e.reply({ markdown: "**加粗**" });                // msg_type=2，需要 Markdown 权限
await e.reply({ image: "https://example.com/a.png" });  // 先上传富媒体再发送
await e.reply({ content: "说明", image: pngBytes });     // Uint8Array 走二进制直传（最大 5MB），调试台里能直接预览
await e.reply({ content: "选一个", keyboard: { content: { rows: [...] } } });
await e.reply({ raw: { msg_type: 0, content: "直接控制请求体" } });
```

被动回复有时效：单聊 60 分钟内最多 4 条，群聊 5 分钟内最多 5 条。超出时需要用 `ctx.bot.send()` 发主动消息。

处理顺序：先匹配命令（命中后默认不再分发给其他插件），再按插件 `priority`（数字越小越先）依次调用事件处理器，最后推送给 HTTP 外部插件。

完整示例见：

- `plugins/core`：帮助、ping、欢迎语
- `plugins/demo`：参数解析、存储、按钮投票、定时任务、HTTP 路由
- `plugins/memes`：表情包制作，移植自 nonebot-plugin-memes。需要另外运行 [meme-generator-rs](https://github.com/MemeCrafters/meme-generator-rs) 服务（`docker-compose.yml` 已包含），用法见 `plugins/memes/README.md`
- `plugins/lottery`：群聊俄罗斯轮盘赌。发 `/lottery`（或 `/抽奖`、`/轮盘`）扣一次扳机，不用 @ 机器人。默认 6 个弹巢装 1 发子弹，空枪什么都不发生，中弹随机禁言 1~5 分钟。插件配置里可以改弹巢数、子弹数和禁言时长；关闭「每次重新转轮」后，每个群共用一把左轮，打过的弹巢不再转回来，中弹几率逐枪升高，打出子弹后自动重新装弹。机器人必须是群管理员；平台只允许禁言普通成员，群主和管理员中弹时只会收到提示。调试台里的模拟消息不会真的禁言。

### HTTP 外部插件

在面板「插件 → HTTP 外部插件」中添加，事件会以 JSON POST 到指定地址：

```json
{
  "plugin": "my-service",
  "event": { "kind": "message", "type": "C2C_MESSAGE_CREATE", "scene": "c2c", "content": "你好", "messageId": "...", "userOpenid": "..." },
  "raw": { "op": 0, "t": "C2C_MESSAGE_CREATE", "d": { } },
  "callback": "https://bot.example.com/api/ext/my-service"
}
```

请求头：

- `X-QQBot-Event`：事件类型
- `X-QQBot-Timestamp`：Unix 秒
- `X-QQBot-Signature`：`hex(HMAC-SHA256(密钥, 时间戳 + "." + 请求体))`

响应方式：

- 返回 `204` 或空响应，表示不处理
- 返回 `{"reply": "文本"}`，`reply` 也可以是 `ReplyOptions` 对象或数组；加上 `"block": true` 可以阻止后续插件处理；互动事件可以返回 `"ack": 0`
- 返回纯文本，作为一条回复

耗时任务可以先返回 204，之后调用回调 API：

```bash
curl -X POST https://bot.example.com/api/ext/my-service/send \
  -H "Authorization: Bearer <插件密钥>" -H "Content-Type: application/json" \
  -d '{"scene":"c2c","target":"<openid>","msgId":"<可选，被动回复>","message":{"content":"处理完成"}}'
```

`POST /api/ext/<id>/ack` 用于回应互动事件：`{"interactionId": "...", "code": 0}`。

零依赖示例服务：`examples/http-plugin/server.mjs`。

## 安全

- 面板密码用 scrypt 哈希存储，会话 Cookie 为 HttpOnly + SameSite=Strict，HTTPS 下自动加 Secure
- 登录失败限速：每个 IP 15 分钟内最多 10 次
- 面板写操作要求 `X-Requested-With` 头，防 CSRF
- 设置接口不返回 AppSecret 明文；`data/config.json` 以 0600 权限写入
- Webhook 默认校验 Ed25519 签名，并检查 `X-Bot-Appid`
- 本地插件与主进程同权限运行，只安装你信任的插件代码

## 目录结构

```
src/
  qq/           协议层：sign（Ed25519）、token、api、gateway（WebSocket）、webhook
  plugins/      插件管理器、热重载钩子、HTTP 外部插件、插件模板
  web/          Fastify 服务、面板 API、鉴权、调试台事件构造
  bot.ts        运行时：串联连接、事件分发和发送
  dispatcher.ts 命令解析与插件分发
  events.ts     事件归一化、reply / ack 实现
  sdk.ts        插件 SDK 类型（插件中 import "#sdk"）
public/         控制面板（Vue 3，免构建）
plugins/        本地插件
examples/       HTTP 外部插件示例
deploy/         systemd、Caddy、Nginx 配置
test/           node:test 测试
```

## 开发

```bash
npm test            # 签名向量、Webhook、模拟网关、插件热重载、HTTP 插件、面板 API
npm run typecheck
```

## 真实平台验证情况

已在真实平台上通过 WebSocket 方式验证：

- 获取 AccessToken、网关连接与心跳
- 单聊：接收消息、文本回复、Markdown + 按钮回复、按钮回调、互动事件回应
- 群聊（全量群消息）：@ 机器人的命令、不 @ 机器人的命令（设为不需要 @ 时）、Markdown + 按钮回复、多个成员点按钮的回调
- 群禁言：机器人为群管理员时，`/lottery` 禁言普通成员成功；群主和管理员只收到提示

尚未在真实平台上验证：富媒体上传、主动消息、Webhook 方式。

## 尚未实现

- 频道（guild）场景的消息收发。频道事件会以 `notice` 原样分发，可以通过 `ctx.bot.api.request()` 自行调用频道接口
- 富媒体的分片上传，目前支持 URL 上传和 5MB 以内的二进制直传
- 多分片（shard）网关连接，目前固定 `[0, 1]`

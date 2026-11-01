# memes：表情包制作

移植自 [nonebot-plugin-memes](https://github.com/MemeCrafters/nonebot-plugin-memes)（MIT），表情生成交给独立部署的 [meme-generator-rs](https://github.com/MemeCrafters/meme-generator-rs) HTTP 服务，做法同 [nonebot-plugin-memes-api](https://github.com/MemeCrafters/nonebot-plugin-memes-api)。

## 部署 meme-generator

任选一种：

- Docker Compose：仓库的 `docker-compose.yml` 已经包含 `meme-generator` 服务，`docker compose up -d` 即可，插件通过 `MEME_GENERATOR_BASE_URL` 连接
- 单独跑 Docker：`docker run -d -p 127.0.0.1:2233:2233 meetwq/meme-generator-rs:0.2.3`
- 二进制：从 [Releases](https://github.com/MemeCrafters/meme-generator-rs/releases) 下载 `meme-generator-cli`，先 `meme download` 下载素材（约 400MB），再 `meme run --host 127.0.0.1 --port 2233`

服务地址默认 `http://127.0.0.1:2233`，可在面板的插件配置里改。服务没起来时插件照常加载，每分钟重试一次，日志里会显示连接结果和可用表情数。

## 用法

表情关键词默认可以带 `/` 也可以不带。群聊里带前缀的（如 `/摸 @某人`）不用 @ 机器人，消息里 @ 的人就是表情对象；不带前缀的默认要 @ 机器人，免得开了全量群消息后随口一句话就触发（插件配置「群聊中不带前缀的关键词需要 @ 机器人」）。管理类命令和图片操作在群里也不用 @ 机器人，面板「连接设置」里可以按命令改回需要 @。

群里不 @ 机器人也能触发，需要机器人开通全量群消息（`GROUP_MESSAGE_CREATE`）；没开通时平台只推送 @ 机器人的消息。

- `摸 自己`、`摸 @某人`、`摸` + 图片：制作表情。`@` 加 openid 也可以，如 `摸 @xxxx`
- 引用一条带图片或文字的消息再发关键词，引用内容会作为输入
- `#名字` 指定图片名，如 `小天使 #阿尼亚 自己`
- 表情选项：`摸 -圆 自己`、`看扁 --ratio 3 自己`，可用选项见「表情详情」
- 快捷指令：`一直一直 自己`、`我推的xx 自己`、`低情商xx高情商xx` 等
- `/表情包制作`（`/表情列表`）：表情列表图
- `/表情详情 摸`：参数说明和预览
- `/表情搜索 摸 [页码]`：搜索
- `/禁用表情 摸`、`/启用表情 摸`：在当前群或单聊开关（群主、管理员、超级用户，单聊中本人）
- `/全局禁用表情 摸`、`/全局启用表情 摸`：设为白名单 / 黑名单模式（超级用户）
- `/随机表情 自己`：在数量符合的表情里随机选一个
- `/[我的][全局][日|本日|周|本周|月|本月|年|本年]表情调用统计 [表情名]`：调用统计图，如 `/我的今日表情调用统计 摸`
- `/图片操作`：水平翻转、竖直翻转、旋转、缩放、裁剪、灰度图、反相、横向/纵向拼接、gif 分解/合成/倒放/变速

调试台里没有真实头像和图片附件，可以用 `摸 自己` 测试（头像接口会返回默认头像），生成的图片直接显示在对话里。

## 与原插件的差异

- 图片和文字数量不符时的处理方式、缺图用发送者头像等配置保留，在面板里设置。默认同原插件：不符时静默忽略
- 「继续发送文字/图片」的多轮索要保留；表情搜索的翻页改成带页码参数，避免占用被动回复次数
- 同名表情需要选择时，改为列出候选让用户用表情名重发
- QQ 不能一条消息发多张图，也不支持合并转发。gif 分解等多图结果最多发送「多图结果最多发送张数」张（默认 4），不打包 zip
- 生成的图片通过富媒体二进制接口上传，单张不能超过 5MB
- 用户昵称取平台推送的 `username`，取不到时图片名为空
- 调用记录存在 `data/plugins/memes/records.jsonl`，保留一年多；开关状态存在插件 storage
- 引用消息的读取依据 nonebot-adapter-qq 的实现（`message_type=103` + `msg_elements`），尚未在真实平台验证

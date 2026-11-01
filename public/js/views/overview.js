import { computed } from "vue";
import { copy, fmtBytes, fmtDuration, fmtTime, live } from "../api.js";

const GW_TEXT = {
  idle: "未启动",
  connecting: "连接中",
  identifying: "鉴权中",
  ready: "在线",
  reconnecting: "重连中",
  stopped: "已停止",
  fatal: "不可恢复错误",
};

export default {
  props: ["status"],
  setup(props) {
    const s = computed(() => props.status);
    const gw = computed(() => s.value?.gateway);
    const recent = computed(() => live.events.slice(-8).reverse());
    const gwBadge = computed(() => {
      const st = gw.value?.status;
      return st === "ready" ? "ok" : st === "fatal" ? "err" : "warn";
    });
    return { s, gw, recent, gwBadge, GW_TEXT, fmtTime, fmtDuration, fmtBytes, copy };
  },
  template: `
  <div class="page-head">
    <h1>概览</h1>
    <span class="sub" v-if="s?.bot">{{ s.bot.username }} · {{ s.bot.id }}</span>
  </div>
  <div v-if="!s" class="empty">加载中…</div>
  <div v-else class="stack">
    <div v-if="!s.configured" class="card card-body row">
      <span class="badge warn">未配置</span>
      <span>还没有填写 AppID 和 AppSecret，机器人不会连接平台。</span>
      <a href="#/settings" class="btn primary small" style="margin-left:auto">去填写</a>
    </div>

    <div class="grid grid-4">
      <div class="card stat"><div class="label">接入方式</div><div class="value">{{ s.mode === 'websocket' ? 'WebSocket' : s.mode === 'webhook' ? 'Webhook' : '未连接' }}</div></div>
      <div class="card stat"><div class="label">收到事件</div><div class="value">{{ s.counters.events }}</div></div>
      <div class="card stat"><div class="label">收到消息</div><div class="value">{{ s.counters.messages }}</div></div>
      <div class="card stat"><div class="label">发出消息 / 失败</div><div class="value">{{ s.counters.sent }} / {{ s.counters.sendErrors }}</div></div>
      <div class="card stat"><div class="label">已加载插件</div><div class="value">{{ s.plugins.loaded }} / {{ s.plugins.total }}</div></div>
      <div class="card stat"><div class="label">已注册命令</div><div class="value">{{ s.plugins.commands }}</div></div>
      <div class="card stat"><div class="label">运行时长</div><div class="value" style="font-size:18px">{{ fmtDuration(s.uptime) }}</div></div>
      <div class="card stat"><div class="label">内存占用</div><div class="value" style="font-size:18px">{{ fmtBytes(s.memory) }}</div></div>
    </div>

    <div class="grid grid-2">
      <div class="card">
        <div class="card-head"><h2>连接状态</h2></div>
        <div class="card-body">
          <dl class="kv" v-if="s.mode === 'websocket'">
            <dt>网关状态</dt><dd><span class="badge" :class="gwBadge">{{ GW_TEXT[gw?.status] ?? '-' }}</span></dd>
            <dt>Session</dt><dd class="mono">{{ gw?.sessionId ?? '-' }}</dd>
            <dt>最新序号 s</dt><dd>{{ gw?.seq ?? '-' }}</dd>
            <dt>上次心跳 ACK</dt><dd>{{ fmtTime(gw?.lastHeartbeatAck) }}</dd>
            <dt>重连次数</dt><dd>{{ gw?.reconnects ?? 0 }}</dd>
            <dt>最近错误</dt><dd>{{ gw?.lastError ?? '无' }}</dd>
          </dl>
          <dl class="kv" v-else-if="s.mode === 'webhook'">
            <dt>回调地址</dt><dd><span class="mono">{{ s.webhookUrl }}</span> <button class="btn small ghost" @click="copy(s.webhookUrl)">复制</button></dd>
            <dt>上次收到事件</dt><dd>{{ fmtTime(s.lastWebhookAt, true) }}</dd>
            <dt>请求数 / 拒绝</dt><dd>{{ s.counters.webhookRequests }} / {{ s.counters.webhookRejected }}</dd>
          </dl>
          <div v-else class="sub">连接已关闭，仅面板和调试台可用。</div>
          <dl class="kv" style="margin-top:12px">
            <dt>AppID</dt><dd class="mono">{{ s.appId || '-' }}</dd>
            <dt>Token 过期</dt><dd>{{ s.tokenExpiresAt ? fmtTime(s.tokenExpiresAt, true) : '-' }}</dd>
            <dt>Node.js</dt><dd>{{ s.node }}</dd>
          </dl>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>最近事件</h2><div class="actions"><a href="#/events" class="btn small ghost">全部</a></div></div>
        <div v-if="!recent.length" class="empty">面板打开后还没有收到事件</div>
        <table v-else class="table">
          <tr><th>时间</th><th>类型</th><th>内容</th></tr>
          <tr v-for="e in recent" :key="e.id">
            <td>{{ fmtTime(e.time) }}</td>
            <td><span class="badge" :class="e.source==='simulator' ? '' : 'info'">{{ e.type }}</span></td>
            <td class="truncate">{{ e.summary?.content ?? e.summary?.buttonData ?? '' }}</td>
          </tr>
        </table>
      </div>
    </div>
  </div>`,
};

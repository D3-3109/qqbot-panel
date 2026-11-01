import { createApp, computed, onMounted, ref, watch } from "vue";
import { auth, connectStream, disconnectStream, get, live, post, run, toasts } from "./api.js";
import Overview from "./views/overview.js";
import Settings from "./views/settings.js";
import Plugins from "./views/plugins.js";
import Console from "./views/console.js";
import Events from "./views/events.js";
import Logs from "./views/logs.js";

const ROUTES = [
  { key: "overview", label: "概览", comp: Overview },
  { key: "settings", label: "连接设置", comp: Settings },
  { key: "plugins", label: "插件", comp: Plugins },
  { key: "console", label: "调试台", comp: Console },
  { key: "events", label: "事件与消息", comp: Events },
  { key: "logs", label: "日志", comp: Logs },
];

const Login = {
  setup() {
    const password = ref("");
    const confirm = ref("");
    const busy = ref(false);
    const error = ref("");
    const submit = async () => {
      error.value = "";
      if (!auth.initialized) {
        if (password.value.length < 8) return (error.value = "密码至少 8 位");
        if (password.value !== confirm.value) return (error.value = "两次输入不一致");
      }
      busy.value = true;
      try {
        await post(auth.initialized ? "/api/auth/login" : "/api/auth/setup", { password: password.value });
        auth.initialized = true;
        auth.authed = true;
      } catch (err) {
        error.value = err.message;
      } finally {
        busy.value = false;
      }
    };
    return { auth, password, confirm, busy, error, submit };
  },
  template: `
  <div class="auth-wrap">
    <form class="card auth-card" @submit.prevent="submit">
      <h1>{{ auth.initialized ? '登录控制面板' : '设置面板密码' }}</h1>
      <div class="sub">{{ auth.initialized ? 'QQ Bot 控制面板' : '首次使用，请设置一个至少 8 位的管理密码' }}</div>
      <div class="field">
        <label>密码</label>
        <input type="password" v-model="password" autocomplete="current-password" autofocus />
      </div>
      <div class="field" v-if="!auth.initialized">
        <label>确认密码</label>
        <input type="password" v-model="confirm" autocomplete="new-password" />
      </div>
      <div class="field" v-if="error"><span class="badge err">{{ error }}</span></div>
      <button class="btn primary" style="width:100%" :disabled="busy || !password">{{ auth.initialized ? '登录' : '设置并进入' }}</button>
    </form>
  </div>`,
};

const App = {
  components: { Login },
  setup() {
    const route = ref(location.hash.slice(2) || "overview");
    window.addEventListener("hashchange", () => (route.value = location.hash.slice(2) || "overview"));
    const current = computed(() => ROUTES.find((r) => r.key === route.value) ?? ROUTES[0]);
    const go = (key) => (location.hash = `#/${key}`);
    const status = ref(null);

    const refreshStatus = async () => {
      if (!auth.authed) return;
      status.value = await get("/api/status").catch(() => status.value);
    };

    onMounted(async () => {
      const s = await get("/api/auth/state").catch(() => ({ initialized: true, authed: false }));
      auth.initialized = s.initialized;
      auth.authed = s.authed;
      auth.checked = true;
    });

    watch(
      () => auth.authed,
      (v) => {
        if (v) {
          connectStream();
          refreshStatus();
        } else disconnectStream();
      },
    );
    watch(() => live.statusTick, refreshStatus);
    setInterval(refreshStatus, 15000);

    const conn = computed(() => {
      const s = status.value;
      if (!s) return { cls: "", text: "加载中" };
      if (!s.configured) return { cls: "warn", text: "未配置凭证" };
      if (s.mode === "websocket") {
        const st = s.gateway?.status;
        if (st === "ready") return { cls: "ok", text: "WebSocket 在线" };
        if (st === "fatal") return { cls: "err", text: "WebSocket 失败" };
        return { cls: "warn", text: `WebSocket ${st ?? ""}` };
      }
      if (s.mode === "webhook") return { cls: "ok", text: "Webhook 模式" };
      return { cls: "", text: "未连接" };
    });

    const logout = async () => {
      await run(() => post("/api/auth/logout"));
      auth.authed = false;
    };

    return { auth, routes: ROUTES, route, current, go, status, conn, logout, live, toasts, refreshStatus };
  },
  template: `
  <template v-if="auth.checked">
    <Login v-if="!auth.authed" />
    <div v-else class="layout">
      <aside class="sidebar">
        <div class="brand"><div class="logo">QQ</div><div>Bot 控制面板</div></div>
        <button v-for="r in routes" :key="r.key" class="nav-item" :class="{active: current.key===r.key}" @click="go(r.key)">
          {{ r.label }}
        </button>
        <div class="spacer"></div>
        <div class="nav-item" style="cursor:default"><span class="dot" :class="conn.cls"></span>{{ conn.text }}</div>
        <div class="nav-item" style="cursor:default"><span class="dot" :class="live.connected ? 'ok' : 'err'"></span>{{ live.connected ? '实时推送已连接' : '实时推送断开' }}</div>
        <button class="nav-item" @click="logout">退出登录</button>
      </aside>
      <main class="main">
        <component :is="current.comp" :status="status" @refresh-status="refreshStatus" />
      </main>
    </div>
  </template>
  <div class="toasts">
    <TransitionGroup name="toast">
      <div v-for="t in toasts.list" :key="t.id" class="toast" :class="t.kind">{{ t.message }}</div>
    </TransitionGroup>
  </div>`,
};

createApp(App).mount("#app");

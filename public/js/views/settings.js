import { onMounted, ref } from "vue";
import { copy, get, post, put, run } from "../api.js";

const INTENT_DESC = {
  GROUP_AND_C2C_EVENT: "群聊 @ 消息、单聊消息、好友/群增删",
  INTERACTION: "消息按钮等互动回调",
  PUBLIC_GUILD_MESSAGES: "频道 @ 消息（公域）",
  GUILDS: "频道与子频道变更",
  GUILD_MEMBERS: "频道成员变更",
  GUILD_MESSAGES: "频道全部消息（仅私域）",
  GUILD_MESSAGE_REACTIONS: "频道表情表态",
  DIRECT_MESSAGE: "频道私信",
  MESSAGE_AUDIT: "消息审核结果",
  FORUMS_EVENT: "论坛事件（仅私域）",
  AUDIO_ACTION: "音频事件",
};

export default {
  emits: ["refresh-status"],
  setup(_props, { emit }) {
    const s = ref(null);
    const form = ref(null);
    const busy = ref(false);
    const testResult = ref(null);
    const pwd = ref({ oldPassword: "", newPassword: "" });

    const commands = ref([]);

    const load = async () => {
      s.value = await run(() => get("/api/settings"));
      if (!s.value) return;
      const cmds = await run(() => get("/api/commands"));
      commands.value = (cmds?.commands ?? []).map((c) => ({
        name: c.name,
        plugin: c.plugin,
        declared: c.groupRequireAt,
        choice: c.groupOverride === null ? "default" : c.groupOverride ? "require" : "free",
      }));
      form.value = {
        appId: s.value.bot.appId,
        secret: "",
        mode: s.value.bot.mode,
        intents: [...s.value.bot.intents],
        verifySignature: s.value.bot.verifySignature,
        apiBase: s.value.bot.apiBase,
        tokenUrl: s.value.bot.tokenUrl,
        publicUrl: s.value.panel.publicUrl,
        trustProxy: s.value.panel.trustProxy,
        prefixes: s.value.commandPrefixes.join(" "),
        allowNoPrefix: s.value.commandPrefixes.includes(""),
        groupCommandRequireAt: s.value.groupCommandRequireAt,
        hotReload: s.value.hotReload,
        logLevel: s.value.logLevel,
      };
    };
    onMounted(load);

    const toggleIntent = (name) => {
      const list = form.value.intents;
      const i = list.indexOf(name);
      if (i >= 0) list.splice(i, 1);
      else list.push(name);
    };

    const save = async () => {
      busy.value = true;
      const f = form.value;
      const prefixes = f.prefixes.split(/\s+/).filter(Boolean);
      if (f.allowNoPrefix) prefixes.push("");
      const r = await run(
        () =>
          put("/api/settings", {
            bot: {
              appId: f.appId,
              secret: f.secret,
              mode: f.mode,
              intents: f.intents,
              verifySignature: f.verifySignature,
              apiBase: f.apiBase,
              tokenUrl: f.tokenUrl,
            },
            panel: { publicUrl: f.publicUrl, trustProxy: f.trustProxy },
            commandPrefixes: prefixes,
            groupCommandRequireAt: f.groupCommandRequireAt,
            groupCommandOverrides: Object.fromEntries(
              commands.value.filter((c) => c.choice !== "default").map((c) => [c.name, c.choice === "require"]),
            ),
            hotReload: f.hotReload,
            logLevel: f.logLevel,
          }),
        "已保存",
      );
      busy.value = false;
      if (r) {
        await load();
        emit("refresh-status");
      }
    };

    const test = async () => {
      testResult.value = null;
      busy.value = true;
      testResult.value = await run(() => post("/api/connection/test"));
      busy.value = false;
    };

    const restart = async () => {
      await run(() => post("/api/connection/restart"), "已重新连接");
      emit("refresh-status");
    };

    const changePassword = async () => {
      const r = await run(() => post("/api/auth/password", pwd.value), "密码已修改");
      if (r) pwd.value = { oldPassword: "", newPassword: "" };
    };

    // "默认"选项实际生效的值：插件声明优先，否则跟随全局开关
    const defaultLabel = (c) => {
      const need = c.declared ?? form.value.groupCommandRequireAt;
      return `${need ? "需要 @" : "不需要 @"}${c.declared !== undefined && c.declared !== null ? "，插件声明" : ""}`;
    };

    return { s, form, busy, testResult, toggleIntent, save, test, restart, copy, INTENT_DESC, pwd, changePassword, commands, defaultLabel };
  },
  template: `
  <div class="page-head">
    <h1>连接设置</h1>
    <div class="actions">
      <button class="btn" @click="restart" :disabled="busy">重新连接</button>
      <button class="btn primary" @click="save" :disabled="busy || !form">保存</button>
    </div>
  </div>
  <div v-if="!form" class="empty">加载中…</div>
  <div v-else class="grid grid-2" style="align-items:start">
    <div class="stack">
      <div class="card">
        <div class="card-head"><h2>机器人凭证</h2>
          <div class="actions"><button class="btn small" @click="test" :disabled="busy">测试凭证</button></div>
        </div>
        <div class="card-body">
          <div class="field">
            <label>AppID</label>
            <input type="text" v-model="form.appId" :disabled="s.envLocked.appId" placeholder="开放平台 → 开发设置 中的 AppID" />
            <span class="hint" v-if="s.envLocked.appId">由环境变量 QQBOT_APP_ID 提供</span>
          </div>
          <div class="field">
            <label>AppSecret</label>
            <input type="password" v-model="form.secret" :disabled="s.envLocked.secret" autocomplete="new-password"
              :placeholder="s.bot.secretSet ? '已设置（' + s.bot.secretMasked + '），留空不修改' : '开放平台中的 AppSecret'" />
            <span class="hint" v-if="s.envLocked.secret">由环境变量 QQBOT_SECRET 提供</span>
          </div>
          <div v-if="testResult" class="field">
            <span class="badge ok">AccessToken 获取成功（{{ testResult.tokenMs }}ms）</span>
            <span class="hint" v-if="testResult.me?.username">机器人：{{ testResult.me.username }} ({{ testResult.me.id }})</span>
            <span class="hint" v-else-if="testResult.me?.error">获取机器人信息失败：{{ testResult.me.error }}</span>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>接入方式</h2></div>
        <div class="card-body">
          <div class="field">
            <div class="seg">
              <button :class="{on: form.mode==='websocket'}" @click="form.mode='websocket'">WebSocket</button>
              <button :class="{on: form.mode==='webhook'}" @click="form.mode='webhook'">Webhook</button>
              <button :class="{on: form.mode==='none'}" @click="form.mode='none'">不连接</button>
            </div>
          </div>
          <template v-if="form.mode==='websocket'">
            <div class="field">
              <label>订阅的事件（Intents）</label>
              <div class="chips">
                <span v-for="it in s.availableIntents" :key="it.name" class="chip" :class="{on: form.intents.includes(it.name)}"
                  @click="toggleIntent(it.name)" :title="INTENT_DESC[it.name]">{{ it.name }}</span>
              </div>
              <span class="hint">群聊/单聊机器人通常选 GROUP_AND_C2C_EVENT 和 INTERACTION。订阅了未获授权的 intent 会被网关断开（4014）。</span>
            </div>
          </template>
          <template v-else-if="form.mode==='webhook'">
            <div class="field">
              <label>回调地址</label>
              <div class="row"><code>{{ s.webhookUrl }}</code><button class="btn small ghost" @click="copy(s.webhookUrl)">复制</button></div>
              <span class="hint">在开放平台「开发 → 回调配置」中填写此地址，并勾选需要的事件。平台要求 HTTPS，端口只能是 80、443、8080 或 8443，一般用 Caddy/Nginx 反代到本服务。</span>
            </div>
            <div class="field">
              <label class="check"><input type="checkbox" v-model="form.verifySignature" />校验回调签名（Ed25519）</label>
              <span class="hint">生产环境请保持开启。地址验证请求（op 13）不受此开关影响。</span>
            </div>
          </template>
          <div v-else class="sub">不与平台建立连接，可以在调试台里用模拟消息开发插件。</div>
        </div>
      </div>
    </div>

    <div class="stack">
      <div class="card">
        <div class="card-head"><h2>面板与部署</h2></div>
        <div class="card-body">
          <div class="field">
            <label>对外访问地址</label>
            <input type="url" v-model="form.publicUrl" placeholder="https://bot.example.com" />
            <span class="hint">用于生成 Webhook 地址和 HTTP 插件的回调地址；留空时按当前访问地址推断。</span>
          </div>
          <div class="field">
            <label class="check"><input type="checkbox" v-model="form.trustProxy" />部署在反向代理之后（信任 X-Forwarded-*）</label>
            <span class="hint">修改后需要重启进程生效。</span>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>命令与插件</h2></div>
        <div class="card-body">
          <div class="field">
            <label>命令前缀</label>
            <input type="text" v-model="form.prefixes" placeholder="/ #" />
            <span class="hint">多个前缀用空格分隔。</span>
          </div>
          <div class="field"><label class="check"><input type="checkbox" v-model="form.allowNoPrefix" />允许不带前缀直接触发命令</label></div>
          <div class="field">
            <label class="check"><input type="checkbox" v-model="form.groupCommandRequireAt" />群聊中只有 @ 机器人才触发命令</label>
            <span class="hint">开通全量群消息后，群里每条消息都会推送过来。关闭此项后，群成员不 @ 机器人也能用命令。</span>
          </div>
          <div class="field" v-if="commands.length">
            <label>按命令设置群聊是否需要 @</label>
            <table class="table">
              <tr><th>命令</th><th>插件</th><th>群聊中</th></tr>
              <tr v-for="c in commands" :key="c.name">
                <td class="mono">{{ c.name }}</td>
                <td class="sub">{{ c.plugin }}</td>
                <td>
                  <select v-model="c.choice" style="width:auto">
                    <option value="default">默认（{{ defaultLabel(c) }}）</option>
                    <option value="require">需要 @</option>
                    <option value="free">不需要 @</option>
                  </select>
                </td>
              </tr>
            </table>
            <span class="hint">这里的设置优先于插件声明和上面的全局开关，保存后立即生效。</span>
          </div>
          <div class="field"><label class="check"><input type="checkbox" v-model="form.hotReload" />插件文件变化时自动重载</label></div>
          <div class="field">
            <label>日志级别</label>
            <select v-model="form.logLevel"><option>debug</option><option>info</option><option>warn</option><option>error</option></select>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>修改面板密码</h2></div>
        <div class="card-body">
          <div class="field"><label>原密码</label><input type="password" v-model="pwd.oldPassword" autocomplete="current-password" /></div>
          <div class="field"><label>新密码</label><input type="password" v-model="pwd.newPassword" autocomplete="new-password" /></div>
          <button class="btn" @click="changePassword" :disabled="!pwd.oldPassword || pwd.newPassword.length < 8">修改密码</button>
        </div>
      </div>

      <details class="card">
        <summary class="card-head" style="cursor:pointer"><h2>高级</h2></summary>
        <div class="card-body">
          <div class="field"><label>OpenAPI 地址</label><input type="text" v-model="form.apiBase" /></div>
          <div class="field"><label>AccessToken 地址</label><input type="text" v-model="form.tokenUrl" /></div>
          <div class="field" v-if="s.bot.publicKey">
            <label>回调签名公钥（由 AppSecret 推导）</label>
            <code style="word-break:break-all">{{ s.bot.publicKey }}</code>
          </div>
        </div>
      </details>
    </div>
  </div>`,
};

import { onMounted, ref, watch } from "vue";
import { copy, del, fmtTime, get, live, post, put, run } from "../api.js";
import { Modal } from "./shared.js";

const STATUS = { loaded: ["ok", "运行中"], disabled: ["", "已停用"], error: ["err", "出错"] };

export default {
  components: { Modal },
  setup() {
    const data = ref(null);
    const detail = ref(null);
    const configDraft = ref({});
    const creating = ref(null);
    const httpEdit = ref(null);
    const revealed = ref({});

    const load = async () => {
      data.value = await run(() => get("/api/plugins"));
      if (detail.value) detail.value = data.value?.local.find((p) => p.id === detail.value.id) ?? null;
    };
    onMounted(load);
    watch(() => live.pluginsTick, load);

    const act = async (p, action) => {
      await run(() => post(`/api/plugins/${encodeURIComponent(p.id)}/${action}`), action === "reload" ? `${p.id} 已重载` : undefined);
      await load();
    };

    const openDetail = (p) => {
      detail.value = p;
      configDraft.value = { ...p.config };
    };

    const saveConfig = async () => {
      const values = {};
      for (const [k, f] of Object.entries(detail.value.configSchema)) {
        let v = configDraft.value[k];
        if (f.type === "number") v = v === "" || v === undefined ? undefined : Number(v);
        if (v !== undefined) values[k] = v;
      }
      const r = await run(() => put(`/api/plugins/${encodeURIComponent(detail.value.id)}/config`, values), "配置已保存，插件已重载");
      if (r) await load();
    };

    const create = async () => {
      const r = await run(() => post("/api/plugins/create", creating.value), "插件已创建");
      if (r) {
        creating.value = null;
        await load();
      }
    };

    const newHttp = () => (httpEdit.value = { isNew: true, id: "", name: "", url: "", events: "", timeoutMs: 5000, enabled: true });
    const editHttp = (p) => (httpEdit.value = { ...p, isNew: false, events: p.events.join(" "), secret: "" });
    const saveHttp = async () => {
      const h = httpEdit.value;
      const body = { id: h.id, name: h.name, url: h.url, enabled: h.enabled, timeoutMs: Number(h.timeoutMs), events: h.events.split(/[\s,]+/).filter(Boolean) };
      if (h.secret) body.secret = h.secret;
      const r = await run(() => (h.isNew ? post("/api/http-plugins", body) : put(`/api/http-plugins/${encodeURIComponent(h.id)}`, body)), "已保存");
      if (r) {
        httpEdit.value = null;
        await load();
      }
    };
    const toggleHttp = async (p) => {
      await run(() => put(`/api/http-plugins/${encodeURIComponent(p.id)}`, { enabled: !p.enabled }));
      await load();
    };
    const removeHttp = async (p) => {
      if (!confirm(`删除 HTTP 插件 ${p.id}？`)) return;
      await run(() => del(`/api/http-plugins/${encodeURIComponent(p.id)}`), "已删除");
      await load();
    };
    const revealSecret = async (p) => {
      const r = await run(() => get(`/api/http-plugins/${encodeURIComponent(p.id)}/secret`));
      if (r) revealed.value = { ...revealed.value, [p.id]: r.secret };
    };

    return {
      data, detail, configDraft, creating, httpEdit, revealed, STATUS,
      load, act, openDetail, saveConfig, create, newHttp, editHttp, saveHttp, toggleHttp, removeHttp, revealSecret, copy, fmtTime,
      rescan: async () => { await run(() => post("/api/plugins/rescan")); await load(); },
    };
  },
  template: `
  <div class="page-head">
    <h1>插件</h1>
    <span class="sub">本地插件放在 plugins/ 目录，保存文件后自动重载</span>
    <div class="actions">
      <button class="btn" @click="rescan">重新扫描</button>
      <button class="btn primary" @click="creating = { id: '', description: '' }">新建插件</button>
    </div>
  </div>
  <div v-if="!data" class="empty">加载中…</div>
  <div v-else class="stack">
    <div class="card">
      <div class="card-head"><h2>本地插件</h2><span class="badge">{{ data.local.length }}</span></div>
      <div v-if="!data.local.length" class="empty">plugins/ 目录下还没有插件</div>
      <table v-else class="table">
        <tr><th>插件</th><th>状态</th><th>命令</th><th>事件</th><th>处理 / 出错</th><th style="width:1%"></th></tr>
        <tr v-for="p in data.local" :key="p.id" class="clickable" @click="openDetail(p)">
          <td>
            <div><b>{{ p.name }}</b> <span class="sub" v-if="p.version">v{{ p.version }}</span></div>
            <div class="sub">{{ p.description || p.entry }}</div>
          </td>
          <td><span class="badge" :class="STATUS[p.status][0]">{{ STATUS[p.status][1] }}</span></td>
          <td><span v-for="c in p.commands" :key="c.name" class="badge" style="margin:0 4px 4px 0">{{ c.name }}</span></td>
          <td class="sub">{{ p.events.join(', ') || '-' }}</td>
          <td>{{ p.stats.events }} / <span :style="p.stats.errors ? 'color:var(--err)' : ''">{{ p.stats.errors }}</span></td>
          <td @click.stop>
            <div class="row" style="flex-wrap:nowrap">
              <button class="btn small" @click="act(p, 'reload')" :disabled="!p.enabled">重载</button>
              <button class="btn small" v-if="p.enabled" @click="act(p, 'disable')">停用</button>
              <button class="btn small primary" v-else @click="act(p, 'enable')">启用</button>
            </div>
          </td>
        </tr>
      </table>
    </div>

    <div class="card">
      <div class="card-head">
        <h2>HTTP 外部插件</h2><span class="badge">{{ data.http.length }}</span>
        <div class="actions"><button class="btn small" @click="newHttp">添加</button></div>
      </div>
      <div class="card-body sub" style="padding-bottom:0">
        事件会以 JSON POST 到外部服务，请求头 X-QQBot-Signature = HMAC-SHA256(密钥, 时间戳 + "." + 请求体)。外部服务可以在响应里返回 {"reply": "..."}，
        也可以带 Authorization: Bearer 密钥 调用 /api/ext/&lt;id&gt;/send 主动发消息。
      </div>
      <div v-if="!data.http.length" class="empty">还没有 HTTP 插件</div>
      <table v-else class="table" style="margin-top:12px">
        <tr><th>ID</th><th>地址</th><th>事件过滤</th><th>调用 / 失败</th><th>密钥</th><th style="width:1%"></th></tr>
        <tr v-for="p in data.http" :key="p.id">
          <td><b>{{ p.name }}</b><div class="sub">{{ p.id }}</div></td>
          <td class="mono truncate" :title="p.url">{{ p.url }}</td>
          <td class="sub">{{ p.events.join(', ') || '全部' }}</td>
          <td>
            {{ p.stats?.calls ?? 0 }} / {{ p.stats?.errors ?? 0 }}
            <div class="sub" v-if="p.stats?.lastError" style="color:var(--err)">{{ p.stats.lastError }}</div>
          </td>
          <td>
            <template v-if="revealed[p.id]"><code>{{ revealed[p.id] }}</code> <button class="btn small ghost" @click="copy(revealed[p.id])">复制</button></template>
            <button v-else class="btn small ghost" @click="revealSecret(p)">显示</button>
          </td>
          <td>
            <div class="row" style="flex-wrap:nowrap">
              <button class="btn small" @click="toggleHttp(p)">{{ p.enabled ? '停用' : '启用' }}</button>
              <button class="btn small" @click="editHttp(p)">编辑</button>
              <button class="btn small danger" @click="removeHttp(p)">删除</button>
            </div>
          </td>
        </tr>
      </table>
    </div>
  </div>

  <Modal :open="!!detail" wide @close="detail = null" :title="detail?.name">
    <template v-if="detail">
      <div class="card-body stack">
        <dl class="kv">
          <dt>ID</dt><dd class="mono">{{ detail.id }}</dd>
          <dt>文件</dt><dd class="mono">plugins/{{ detail.entry }}</dd>
          <dt>状态</dt><dd><span class="badge" :class="STATUS[detail.status][0]">{{ STATUS[detail.status][1] }}</span>
            <span class="sub" v-if="detail.loadedAt"> 加载于 {{ fmtTime(detail.loadedAt, true) }}</span></dd>
          <dt>优先级</dt><dd>{{ detail.priority }}</dd>
          <dt v-if="detail.author">作者</dt><dd v-if="detail.author">{{ detail.author }}</dd>
          <dt v-if="detail.stats.lastError">最近错误</dt><dd v-if="detail.stats.lastError" style="color:var(--err)">{{ detail.stats.lastError }}</dd>
        </dl>
        <pre v-if="detail.error" class="code">{{ detail.error }}</pre>
        <div v-if="detail.commands.length">
          <h3 style="margin-bottom:8px">命令</h3>
          <table class="table">
            <tr><th>命令</th><th>别名</th><th>说明</th><th>用法</th></tr>
            <tr v-for="c in detail.commands" :key="c.name">
              <td class="mono">{{ c.name }}</td><td class="sub">{{ c.aliases.join(', ') || '-' }}</td>
              <td>{{ c.description || '-' }}</td><td class="mono sub">{{ c.usage || '-' }}</td>
            </tr>
          </table>
        </div>
        <div v-if="detail.routes.length">
          <h3 style="margin-bottom:8px">HTTP 路由</h3>
          <div v-for="r in detail.routes" :key="r.method + r.path" class="row">
            <span class="badge">{{ r.method }}</span><a class="mono" :href="r.path" target="_blank">{{ r.path }}</a>
            <span class="badge" :class="r.public ? 'warn' : ''">{{ r.public ? '公开' : '需登录' }}</span>
          </div>
        </div>
        <div v-if="Object.keys(detail.configSchema).length">
          <h3 style="margin-bottom:8px">配置</h3>
          <div v-for="(f, k) in detail.configSchema" :key="k" class="field">
            <label>{{ f.label || k }} <span class="sub mono">{{ k }}</span></label>
            <label v-if="f.type==='boolean'" class="check"><input type="checkbox" v-model="configDraft[k]" />启用</label>
            <select v-else-if="f.type==='select'" v-model="configDraft[k]"><option v-for="o in f.options" :key="o" :value="o">{{ o }}</option></select>
            <textarea v-else-if="f.type==='text'" v-model="configDraft[k]"></textarea>
            <input v-else :type="f.type==='number' ? 'number' : f.type==='secret' ? 'password' : 'text'" v-model="configDraft[k]" />
            <span class="hint" v-if="f.description">{{ f.description }}</span>
          </div>
        </div>
      </div>
    </template>
    <template #foot>
      <button class="btn" @click="detail = null">关闭</button>
      <button class="btn primary" v-if="detail && Object.keys(detail.configSchema).length" @click="saveConfig">保存配置</button>
    </template>
  </Modal>

  <Modal :open="!!creating" @close="creating = null" title="新建插件">
    <div class="card-body" v-if="creating">
      <div class="field">
        <label>插件 ID</label>
        <input type="text" v-model="creating.id" placeholder="my-plugin" />
        <span class="hint">小写字母、数字、- 和 _。会创建 plugins/&lt;ID&gt;/index.ts，并注册同名示例命令。</span>
      </div>
      <div class="field"><label>描述</label><input type="text" v-model="creating.description" /></div>
    </div>
    <template #foot>
      <button class="btn" @click="creating = null">取消</button>
      <button class="btn primary" @click="create" :disabled="!creating?.id">创建</button>
    </template>
  </Modal>

  <Modal :open="!!httpEdit" @close="httpEdit = null" :title="httpEdit?.isNew ? '添加 HTTP 插件' : '编辑 HTTP 插件'">
    <div class="card-body" v-if="httpEdit">
      <div class="field"><label>ID</label><input type="text" v-model="httpEdit.id" :disabled="!httpEdit.isNew" placeholder="my-service" /></div>
      <div class="field"><label>名称</label><input type="text" v-model="httpEdit.name" /></div>
      <div class="field"><label>推送地址</label><input type="url" v-model="httpEdit.url" placeholder="http://127.0.0.1:9000/qqbot" /></div>
      <div class="field">
        <label>事件过滤</label>
        <input type="text" v-model="httpEdit.events" placeholder="留空 = 全部；如 message interaction C2C_MESSAGE_CREATE message.group" />
      </div>
      <div class="field"><label>超时（毫秒）</label><input type="number" v-model="httpEdit.timeoutMs" min="500" max="30000" /></div>
      <div class="field">
        <label>密钥</label>
        <input type="text" v-model="httpEdit.secret" :placeholder="httpEdit.isNew ? '留空自动生成' : '留空不修改'" />
      </div>
      <label class="check"><input type="checkbox" v-model="httpEdit.enabled" />启用</label>
    </div>
    <template #foot>
      <button class="btn" @click="httpEdit = null">取消</button>
      <button class="btn primary" @click="saveHttp" :disabled="!httpEdit?.id || !httpEdit?.url">保存</button>
    </template>
  </Modal>`,
};

import { computed, nextTick, ref } from "vue";
import { describeBody, fmtTime, post, run } from "../api.js";
import { JsonView } from "./shared.js";

export default {
  components: { JsonView },
  props: ["status"],
  setup() {
    // ---- 模拟对话 ----
    const sim = ref({ scene: "c2c", userOpenid: "SIM_USER_OPENID", groupOpenid: "SIM_GROUP_OPENID", role: "member", atBot: true, content: "" });
    const chat = ref([]);
    const chatEl = ref(null);
    const busy = ref(false);
    const lastRecord = ref(null);

    const scroll = () => nextTick(() => chatEl.value && (chatEl.value.scrollTop = chatEl.value.scrollHeight));

    const pushRecord = (rec) => {
      lastRecord.value = rec;
      if (!rec) return;
      const t = rec.trace;
      for (const r of rec.replies ?? []) {
        // 插件用二进制发的图片在调试台里暂存于内存，可以直接预览
        const media = /^SIM_MEDIA:1:([0-9a-f]{16})$/.exec(r.body.media?.file_info ?? "");
        chat.value.push({
          who: "bot",
          image: media ? `/api/sim-media/${media[1]}` : null,
          text: media ? (r.body.content ?? "") : describeBody(r.body) || "(空消息)",
          keyboard: r.body.keyboard?.content?.rows ?? null,
          meta: r.error ? `发送失败：${r.error}` : `msg_type=${r.body.msg_type}${r.body.msg_seq ? ` · msg_seq=${r.body.msg_seq}` : ""}`,
          error: !!r.error,
        });
      }
      const parts = [];
      if (t?.command) parts.push(`命令 ${t.command.name} → ${t.command.plugin}`);
      if (t?.skipped) parts.push(`命令 ${t.skipped.command} 未触发：${t.skipped.reason}`);
      if (t?.handledBy?.length) parts.push(`处理：${t.handledBy.join(", ")}`);
      if (t?.errors?.length) parts.push(`出错：${t.errors.map((e) => `${e.plugin}: ${e.message}`).join("; ")}`);
      if (!rec.replies?.length) parts.push("没有回复");
      if (t) parts.push(`${t.ms}ms`);
      chat.value.push({ who: "sys", text: parts.join(" · ") });
      scroll();
    };

    const simulate = async (payload, label) => {
      busy.value = true;
      if (label) chat.value.push({ who: "me", text: label });
      scroll();
      const r = await run(() => post("/api/simulate", payload));
      busy.value = false;
      if (r) pushRecord(r.record);
    };

    const sendSim = async () => {
      const text = sim.value.content;
      if (!text.trim()) return;
      sim.value.content = "";
      const label = sim.value.scene === "group" ? `${sim.value.atBot ? "@机器人 " : ""}${text}` : text;
      await simulate({ kind: "message", ...sim.value, content: text }, label);
    };

    const clickButton = (btn) => {
      const a = btn.action ?? {};
      if (a.type === 2) {
        // 指令按钮：模拟用户发送 data
        return simulate({ kind: "message", ...sim.value, content: a.data }, a.data);
      }
      if (a.type === 1) {
        return simulate(
          { kind: "interaction", ...sim.value, buttonId: btn.id, buttonData: a.data },
          `[点击按钮] ${btn.render_data?.label ?? btn.id}`,
        );
      }
      if (a.type === 0 && a.data) window.open(a.data, "_blank", "noopener");
    };

    const notice = (type) => simulate({ kind: "notice", ...sim.value, noticeType: type }, `[事件] ${type}`);

    const rawJson = ref('{\n  "t": "C2C_MESSAGE_CREATE",\n  "d": {\n    "id": "SIM_MSG",\n    "author": { "user_openid": "SIM_USER_OPENID" },\n    "content": "/help",\n    "timestamp": "2026-01-01T00:00:00+08:00"\n  }\n}');
    const sendRaw = async () => {
      let raw;
      try {
        raw = JSON.parse(rawJson.value);
      } catch (e) {
        return run(() => Promise.reject(new Error("JSON 格式错误：" + e.message)));
      }
      await simulate({ kind: "raw", raw }, `[原始事件] ${raw.t ?? ""}`);
    };

    // ---- 真实发送 ----
    const real = ref({ scene: "c2c", target: "", msgId: "", content: "", markdown: false });
    const sendReal = async () => {
      const r = real.value;
      const message = r.markdown ? { markdown: r.content } : { content: r.content };
      const res = await run(() => post("/api/send", { scene: r.scene, target: r.target, msgId: r.msgId, message }), "已发送");
      if (res) lastRecord.value = res;
    };

    // ---- OpenAPI ----
    const oa = ref({ method: "GET", path: "/users/@me", body: "" });
    const oaResult = ref(null);
    const callOpenapi = async () => {
      let body;
      if (oa.value.body.trim()) {
        try {
          body = JSON.parse(oa.value.body);
        } catch (e) {
          return run(() => Promise.reject(new Error("请求体 JSON 格式错误：" + e.message)));
        }
      }
      oaResult.value = await run(() => post("/api/openapi", { method: oa.value.method, path: oa.value.path, body }));
    };

    const placeholder = computed(() =>
      sim.value.scene === "group"
        ? sim.value.atBot ? "模拟群成员 @机器人 发言，例如 /help" : "模拟群成员不 @ 机器人发言（全量群消息）"
        : "模拟用户私聊机器人，例如 /help",
    );

    return {
      sim, chat, chatEl, busy, lastRecord, sendSim, clickButton, notice, rawJson, sendRaw,
      real, sendReal, oa, oaResult, callOpenapi, placeholder, fmtTime, scroll,
      clear: () => (chat.value = []),
    };
  },
  template: `
  <div class="page-head">
    <h1>调试台</h1>
    <span class="sub">模拟事件会经过完整的命令和插件流程，但回复不会真正发给 QQ</span>
  </div>
  <div class="grid grid-2" style="align-items:start">
    <div class="card">
      <div class="card-head">
        <h2>模拟对话</h2>
        <div class="actions">
          <div class="seg">
            <button :class="{on: sim.scene==='c2c'}" @click="sim.scene='c2c'">单聊</button>
            <button :class="{on: sim.scene==='group'}" @click="sim.scene='group'">群聊</button>
          </div>
          <button class="btn small ghost" @click="clear">清空</button>
        </div>
      </div>
      <div class="chat" ref="chatEl">
        <div v-if="!chat.length" class="bubble sys">发送一条消息试试，比如 /help</div>
        <div v-for="(m, i) in chat" :key="i" class="bubble" :class="m.who" :style="m.error ? 'border-color:var(--err)' : ''">
          <div v-if="m.text || !m.image">{{ m.text }}</div>
          <a v-if="m.image" :href="m.image" target="_blank" rel="noopener"><img :src="m.image" class="media" alt="图片" @load="scroll" /></a>
          <div v-if="m.keyboard" class="kb">
            <div v-for="(row, ri) in m.keyboard" :key="ri" class="kb-row">
              <button v-for="b in row.buttons" :key="b.id" class="btn small" @click="clickButton(b)">{{ b.render_data?.label }}</button>
            </div>
          </div>
          <div v-if="m.meta" class="meta">{{ m.meta }}</div>
        </div>
      </div>
      <form class="card-body row" style="flex-wrap:nowrap" @submit.prevent="sendSim">
        <label v-if="sim.scene==='group'" class="check" style="white-space:nowrap"><input type="checkbox" v-model="sim.atBot" />@机器人</label>
        <input type="text" v-model="sim.content" :placeholder="placeholder" />
        <button class="btn primary" :disabled="busy || !sim.content.trim()">发送</button>
      </form>
      <details class="card-body" style="border-top:1px solid var(--border)">
        <summary style="cursor:pointer" class="sub">身份与其他事件</summary>
        <div class="grid" style="grid-template-columns:1fr 1fr;margin-top:12px">
          <div class="field"><label>用户 openid</label><input type="text" v-model="sim.userOpenid" /></div>
          <div class="field"><label>群 openid</label><input type="text" v-model="sim.groupOpenid" /></div>
        </div>
        <div class="field">
          <label>群身份</label>
          <select v-model="sim.role"><option value="member">成员</option><option value="admin">管理员</option><option value="owner">群主</option></select>
        </div>
        <div class="row">
          <button class="btn small" @click="notice(sim.scene==='group' ? 'GROUP_ADD_ROBOT' : 'FRIEND_ADD')">{{ sim.scene==='group' ? '机器人被拉进群' : '用户添加好友' }}</button>
          <button class="btn small" @click="notice(sim.scene==='group' ? 'GROUP_MSG_RECEIVE' : 'C2C_MSG_RECEIVE')">开启主动消息</button>
        </div>
        <div class="field" style="margin-top:14px">
          <label>原始事件 JSON（op 0 的 t 和 d）</label>
          <textarea v-model="rawJson" rows="8"></textarea>
        </div>
        <button class="btn small" @click="sendRaw">注入原始事件</button>
      </details>
    </div>

    <div class="stack">
      <div class="card">
        <div class="card-head"><h2>最近一次处理结果</h2></div>
        <div class="card-body">
          <div v-if="!lastRecord" class="sub">发送模拟消息后这里会显示事件和回复详情</div>
          <JsonView v-else :value="lastRecord" />
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>真实发送</h2><span class="badge warn">会真的发出</span></div>
        <div class="card-body">
          <div class="row" style="margin-bottom:14px">
            <div class="seg">
              <button :class="{on: real.scene==='c2c'}" @click="real.scene='c2c'">单聊</button>
              <button :class="{on: real.scene==='group'}" @click="real.scene='group'">群聊</button>
            </div>
            <label class="check"><input type="checkbox" v-model="real.markdown" />Markdown</label>
          </div>
          <div class="field"><label>{{ real.scene==='c2c' ? '用户 openid' : '群 openid' }}</label><input type="text" v-model="real.target" /></div>
          <div class="field">
            <label>回复的 msg_id（可选）</label>
            <input type="text" v-model="real.msgId" placeholder="留空则作为主动消息发送，受主动消息额度限制" />
          </div>
          <div class="field"><label>内容</label><textarea v-model="real.content" rows="3" style="font-family:inherit"></textarea></div>
          <button class="btn primary" @click="sendReal" :disabled="!real.target || !real.content || !status?.configured">发送</button>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>调用 OpenAPI</h2></div>
        <div class="card-body">
          <div class="row" style="flex-wrap:nowrap;margin-bottom:10px">
            <select v-model="oa.method" style="width:110px"><option>GET</option><option>POST</option><option>PUT</option><option>DELETE</option><option>PATCH</option></select>
            <input type="text" v-model="oa.path" placeholder="/users/@me" />
            <button class="btn" @click="callOpenapi" :disabled="!status?.configured">调用</button>
          </div>
          <textarea v-model="oa.body" rows="3" placeholder="请求体 JSON（可选）"></textarea>
          <div v-if="oaResult" style="margin-top:10px"><JsonView :value="oaResult" /></div>
        </div>
      </div>
    </div>
  </div>`,
};

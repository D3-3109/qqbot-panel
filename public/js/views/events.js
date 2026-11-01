import { computed, onMounted, ref, watch } from "vue";
import { describeBody, fmtTime, get, live, run } from "../api.js";
import { JsonView, Modal } from "./shared.js";

const SOURCE = { websocket: ["info", "WS"], webhook: ["info", "Webhook"], simulator: ["", "模拟"] };

export default {
  components: { JsonView, Modal },
  setup() {
    const tab = ref("events");
    const events = ref([]);
    const sent = ref([]);
    const calls = ref([]);
    const filter = ref("");
    const hideSim = ref(false);
    const detail = ref(null);

    const load = async () => {
      const [e, s, c] = await Promise.all([
        run(() => get("/api/events")),
        run(() => get("/api/sent")),
        run(() => get("/api/api-calls")),
      ]);
      if (e) events.value = e.events;
      if (s) sent.value = s.sent;
      if (c) calls.value = c.calls;
    };
    onMounted(load);

    // 合并实时推送的新记录
    watch(() => live.events.length, () => {
      const known = new Set(events.value.map((x) => x.id));
      const fresh = live.events.filter((x) => !known.has(x.id)).reverse();
      events.value = [...fresh, ...events.value].slice(0, 300);
    });
    watch(() => live.sent.length, () => {
      const known = new Set(sent.value.map((x) => x.id));
      const fresh = live.sent.filter((x) => !known.has(x.id)).reverse();
      sent.value = [...fresh, ...sent.value].slice(0, 300);
    });

    const match = (obj) => !filter.value || JSON.stringify(obj).toLowerCase().includes(filter.value.toLowerCase());
    const shownEvents = computed(() => events.value.filter((e) => (!hideSim.value || e.source !== "simulator") && match(e)));
    const shownSent = computed(() => sent.value.filter((e) => (!hideSim.value || !e.simulated) && match(e)));
    const shownCalls = computed(() => calls.value.filter(match));

    return { tab, filter, hideSim, detail, shownEvents, shownSent, shownCalls, load, fmtTime, describeBody, SOURCE };
  },
  template: `
  <div class="page-head">
    <h1>事件与消息</h1>
    <div class="seg">
      <button :class="{on: tab==='events'}" @click="tab='events'">收到的事件</button>
      <button :class="{on: tab==='sent'}" @click="tab='sent'">发出的消息</button>
      <button :class="{on: tab==='calls'}" @click="tab='calls'">API 调用</button>
    </div>
    <div class="actions">
      <input type="text" v-model="filter" placeholder="搜索" style="width:200px" />
      <label class="check"><input type="checkbox" v-model="hideSim" />隐藏模拟</label>
      <button class="btn" @click="load">刷新</button>
    </div>
  </div>

  <div class="card" v-if="tab==='events'">
    <div v-if="!shownEvents.length" class="empty">暂无事件</div>
    <table v-else class="table">
      <tr><th style="width:90px">时间</th><th style="width:70px">来源</th><th>类型</th><th>场景 / 发送者</th><th>内容</th><th>处理</th></tr>
      <tr v-for="e in shownEvents" :key="e.id" class="clickable" @click="detail = { title: e.type, value: e }">
        <td>{{ fmtTime(e.time) }}</td>
        <td><span class="badge" :class="SOURCE[e.source][0]">{{ SOURCE[e.source][1] }}</span></td>
        <td class="mono">{{ e.type }}</td>
        <td class="sub mono truncate" style="max-width:220px">{{ e.summary?.scene }} {{ e.summary?.userOpenid ?? '' }}</td>
        <td class="truncate">{{ e.summary?.content ?? e.summary?.buttonData ?? '' }}</td>
        <td>
          <span v-if="e.trace?.command" class="badge info">{{ e.trace.command.name }}</span>
          <span v-if="e.trace?.errors?.length" class="badge err">{{ e.trace.errors.length }} 个错误</span>
          <span v-if="e.replies?.length" class="sub"> 回复 {{ e.replies.length }}</span>
        </td>
      </tr>
    </table>
  </div>

  <div class="card" v-else-if="tab==='sent'">
    <div v-if="!shownSent.length" class="empty">暂无发出的消息</div>
    <table v-else class="table">
      <tr><th style="width:90px">时间</th><th style="width:70px">场景</th><th>目标</th><th>内容</th><th>结果</th></tr>
      <tr v-for="s in shownSent" :key="s.id" class="clickable" @click="detail = { title: '发送记录', value: s }">
        <td>{{ fmtTime(s.time) }}</td>
        <td><span class="badge">{{ s.scene }}</span></td>
        <td class="mono sub truncate" style="max-width:200px">{{ s.target }}</td>
        <td class="truncate">{{ describeBody(s.body) }}</td>
        <td>
          <span v-if="s.simulated" class="badge">模拟</span>
          <span v-else-if="s.error" class="badge err" :title="s.error">失败</span>
          <span v-else class="badge ok">成功</span>
        </td>
      </tr>
    </table>
  </div>

  <div class="card" v-else>
    <div v-if="!shownCalls.length" class="empty">暂无 OpenAPI 调用</div>
    <table v-else class="table">
      <tr><th style="width:90px">时间</th><th style="width:80px">方法</th><th>路径</th><th style="width:70px">状态</th><th style="width:70px">耗时</th><th>错误</th></tr>
      <tr v-for="(c, i) in shownCalls" :key="i">
        <td>{{ fmtTime(c.time) }}</td>
        <td><span class="badge">{{ c.method }}</span></td>
        <td class="mono truncate">{{ c.path }}</td>
        <td><span class="badge" :class="c.error ? 'err' : 'ok'">{{ c.status || '-' }}</span></td>
        <td>{{ c.ms }}ms</td>
        <td class="sub truncate" :title="c.error">{{ c.error ?? '' }}</td>
      </tr>
    </table>
  </div>

  <Modal :open="!!detail" wide :title="detail?.title" @close="detail = null">
    <div class="card-body" v-if="detail"><JsonView :value="detail.value" /></div>
  </Modal>`,
};

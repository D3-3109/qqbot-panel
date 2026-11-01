import { computed, nextTick, onMounted, ref, watch } from "vue";
import { fmtTime, get, live, run } from "../api.js";

const LEVELS = ["debug", "info", "warn", "error"];

export default {
  setup() {
    const base = ref([]);
    const level = ref("info");
    const filter = ref("");
    const follow = ref(true);
    const box = ref(null);

    const load = async () => {
      const r = await run(() => get("/api/logs?limit=1000"));
      if (r) base.value = r.logs;
      scroll();
    };
    onMounted(load);

    const all = computed(() => {
      const last = base.value.at(-1)?.id ?? 0;
      return [...base.value, ...live.logs.filter((l) => l.id > last)];
    });
    const shown = computed(() => {
      const min = LEVELS.indexOf(level.value);
      const q = filter.value.toLowerCase();
      return all.value
        .filter((l) => LEVELS.indexOf(l.level) >= min && (!q || `${l.source} ${l.message}`.toLowerCase().includes(q)))
        .slice(-1500);
    });

    const scroll = () => nextTick(() => {
      if (follow.value && box.value) box.value.scrollTop = box.value.scrollHeight;
    });
    watch(() => shown.value.length, scroll);

    return { shown, level, filter, follow, box, load, fmtTime, LEVELS, clear: () => { base.value = []; live.logs.splice(0); } };
  },
  template: `
  <div class="page-head">
    <h1>日志</h1>
    <div class="actions">
      <input type="text" v-model="filter" placeholder="搜索来源或内容" style="width:220px" />
      <select v-model="level" style="width:110px"><option v-for="l in LEVELS" :key="l" :value="l">{{ l }} 及以上</option></select>
      <label class="check"><input type="checkbox" v-model="follow" />自动滚动</label>
      <button class="btn" @click="load">刷新</button>
      <button class="btn" @click="clear">清屏</button>
    </div>
  </div>
  <div class="card">
    <div class="logs" ref="box">
      <div v-if="!shown.length" class="empty">没有日志</div>
      <div v-for="l in shown" :key="l.id" class="log-line">
        <span class="t">{{ fmtTime(l.time) }}</span>
        <span class="lv" :class="'lv-' + l.level">{{ l.level.toUpperCase() }}</span>
        <span class="src" :title="l.source">{{ l.source }}</span>
        <span :class="l.level === 'error' ? 'lv-error' : l.level === 'warn' ? 'lv-warn' : ''">{{ l.message }}</span>
      </div>
    </div>
  </div>`,
};

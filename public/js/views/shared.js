import { onBeforeUnmount, onMounted } from "vue";

export const Modal = {
  props: { open: Boolean, title: String, wide: Boolean },
  emits: ["close"],
  setup(_props, { emit }) {
    const onKey = (e) => {
      if (e.key === "Escape") emit("close");
    };
    onMounted(() => window.addEventListener("keydown", onKey));
    onBeforeUnmount(() => window.removeEventListener("keydown", onKey));
  },
  template: `
  <Teleport to="body">
    <Transition name="modal">
      <div v-if="open" class="modal-mask" @mousedown.self="$emit('close')">
        <div class="card modal" :class="{wide}">
          <div class="card-head"><h2>{{ title }}</h2>
            <div class="actions"><button class="btn small ghost" @click="$emit('close')" aria-label="关闭">✕</button></div>
          </div>
          <slot />
          <div class="modal-foot" v-if="$slots.foot"><slot name="foot" /></div>
        </div>
      </div>
    </Transition>
  </Teleport>`,
};

export const JsonView = {
  props: { value: null },
  template: `<pre class="code">{{ JSON.stringify(value, null, 2) }}</pre>`,
};

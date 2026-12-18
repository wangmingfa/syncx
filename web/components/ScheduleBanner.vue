<script setup lang="ts">
/**
 * 顶部横幅:此刻因「同步时段」而不进行同步时出现,一句话回答三件事 ——
 * 为什么不同步、什么时候自动恢复、能不能马上破例。
 *
 * 刻意只在「没有任何目录在同步且原因确实是时段」时出现(判据在后端
 * scheduleBannerState):多目录机器上「部分目录在时段外」是常态,常驻横幅就成了噪音。
 * 临时放行生效期间横幅也要留着(带倒计时与一键取消),否则用户会以为放行没生效。
 *
 * 时长选择收在展开面板里(低频操作不占常驻空间)。
 */
import { computed, onUnmounted, ref } from 'vue';
import { NButton, NInputNumber } from 'naive-ui';
import { useStatusContext } from '../composables/statusContext';

const { status, busy, setScheduleOverride } = useStatusContext();
const panelOpen = ref(false);
const minutes = ref(60);

/**
 * 正在提交的放行动作标识(如 'q60' / 'custom' / 'cancel'),null = 空闲。
 *
 * 另立本地状态而不是直接用全局 busy:一是 busy 是全页共用的,别的操作在跑时会让这几个
 * 按钮凭空转起来;二是四个时长按钮 + 「开始」是同一个动作,只有按标识区分才能
 * 「点哪个转哪个」(若用分钟数值,15 分钟和自定义 15 会一起转)。
 */
const pending = ref<string | null>(null);
/** 有请求在飞:此时所有放行入口都不可再点(包了连点,也让后端不会收到重复写)。 */
const submitting = computed(() => pending.value !== null);

const QUICK = [15, 30, 60, 240];

/**
 * 每秒心跳:倒计时是纯时间推导(Date.now()),computed 不会因为「时间过去了」
 * 而重算 —— 没有这颗心跳,剩余时间只能在状态快照更新时跳一下(WS 推送或
 * 4s 兜底轮询),看起来像卡住。挂载期间每秒拨一次,卸载即停。
 */
const nowTick = ref(Date.now());
const tickTimer = setInterval(() => {
  nowTick.value = Date.now();
}, 1000);
onUnmounted(() => clearInterval(tickTimer));

const banner = computed(() => status.value.scheduleBanner);
/** 放行中:横幅必须留着让用户看见倒计时,并能一键取消。 */
const overriding = computed(() => (banner.value?.overrideUntil ?? 0) > nowTick.value);
const shown = computed(() => {
  const b = banner.value;
  return !!b && (b.visible || overriding.value);
});

/** 恢复时刻文案:今天内的边界给 HH:MM,跨天的带日期。 */
const resumeText = computed(() => {
  const at = banner.value?.nextChangeAt;
  if (!at) return '到点自动恢复';
  const d = new Date(at);
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay ? `${time} 自动恢复` : `${d.getMonth() + 1}月${d.getDate()}日 ${time} 自动恢复`;
});

/** 放行剩余时间(mm:ss / h:mm:ss),随每秒心跳逐秒倒数。 */
const remainText = computed(() => {
  const until = banner.value?.overrideUntil ?? 0;
  const left = Math.max(0, Math.floor((until - nowTick.value) / 1000));
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
});

/**
 * 提交一次放行/取消。loading 挂在按钮上,持续到后端回话(或 20s 超时):
 * 这个动作要重算全局暂停态,慢机器上确实会跑一阵,没反馈就会被当成「没点上」而反复点。
 */
async function applyOverride(value: number, tag: string): Promise<void> {
  if (submitting.value) return;
  pending.value = tag;
  try {
    const ok = await setScheduleOverride(value);
    // 失败时面板留着:用户填的分钟数还在,改一下就能重试。
    // 成功也不手动收起:放行生效后 overriding 转真,面板自己会隐掉。
    if (ok && value > 0) panelOpen.value = false;
  } finally {
    pending.value = null;
  }
}
</script>

<template>
  <div v-if="shown" class="sched-banner" :class="{ 'sched-banner--live': overriding }">
    <div class="sched-banner__row">
      <span class="sched-banner__text">
        <span v-if="overriding" class="sched-banner__pulse" aria-hidden="true"></span>
        <template v-if="overriding">
          临时放行中,剩余 {{ remainText }} —— 到时按同步时段自动暂停
        </template>
        <template v-else>
          当前不在同步时段内,{{ banner!.blockedBySchedule }} / {{ banner!.total }} 个目录暂停同步 · {{ resumeText }}
        </template>
      </span>

      <span class="sched-banner__actions">
        <button
          v-if="overriding"
          class="sched-banner__cancel"
          :disabled="busy || submitting"
          @click="applyOverride(0, 'cancel')"
        >
          <span v-if="pending === 'cancel'" class="sched-banner__spin" aria-hidden="true"></span>
          {{ pending === 'cancel' ? '取消中' : '取消放行' }}
        </button>
        <n-button v-else size="tiny" :disabled="busy || submitting" @click="panelOpen = !panelOpen">
          {{ panelOpen ? '收起' : '临时开启同步' }}
        </n-button>
      </span>
    </div>

    <!-- 时长收在展开面板:低频,不该常驻占位 -->
    <div v-if="panelOpen && !overriding" class="sched-banner__panel">
      <span class="sched-banner__hint">放行时长</span>
      <n-button
        v-for="q in QUICK"
        :key="q"
        size="tiny"
        :disabled="busy || submitting"
        :loading="pending === `q${q}`"
        @click="applyOverride(q, `q${q}`)"
      >
        {{ q < 60 ? `${q} 分钟` : `${q / 60} 小时` }}
      </n-button>
      <n-input-number v-model:value="minutes" size="tiny" class="sched-banner__minutes" :min="1" :max="1440" :show-button="false" :disabled="busy || submitting" />
      <span class="sched-banner__hint">分钟</span>
      <n-button size="tiny" type="primary" :disabled="busy || submitting || !minutes" :loading="pending === 'custom'" @click="applyOverride(minutes ?? 60, 'custom')">开始</n-button>
      <p class="sched-banner__note">
        只解除时段限制,不会解除你手动暂停的目录,也不会绕过计费网络 / 低电量的自动挂起。
      </p>
    </div>
  </div>
</template>

<style scoped>
/* 仅本组件使用的类,故 scoped(口径同 AGENTS.md)。 */
.sched-banner {
  display: flex;
  flex-direction: column;
  gap: 6px;
  /* 上下都留间距:之前只有上边距,横幅贴住下方的概览胶囊 */
  margin: 10px 0;
  padding: 9px 12px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border));
  border-left: 4px solid var(--accent);
  border-radius: 10px;
  background: color-mix(in srgb, var(--accent) 10%, var(--card-hi));
  color: var(--text);
  font-size: 13px;
  font-weight: 500;
}

/* 放行中是「例外状态正在生效」,用品牌渐变高亮:一眼能从页面里认出来 */
.sched-banner--live {
  border: none;
  border-left: 4px solid rgb(255 255 255 / 0.55);
  background: linear-gradient(90deg, var(--accent), var(--accent-2));
  color: #fff;
  font-weight: 600;
  box-shadow: 0 2px 10px color-mix(in srgb, var(--accent) 35%, transparent);
}

.sched-banner__row {
  display: flex;
  align-items: center;
  gap: 10px;
  justify-content: space-between;
  flex-wrap: wrap;
}
.sched-banner__text {
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

/* 白色脉冲点:纯色彩之外再给一个「活着」的动态线索 */
.sched-banner__pulse {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #fff;
  animation: sched-pulse 1.4s ease-in-out infinite;
}

@keyframes sched-pulse {
  0%,
  100% {
    opacity: 1;
    box-shadow: 0 0 0 0 rgb(255 255 255 / 0.6);
  }
  50% {
    opacity: 0.55;
    box-shadow: 0 0 0 5px rgb(255 255 255 / 0);
  }
}

/* 渐变底上的幽灵按钮:naive-ui 的主题色在这里会看不见,直接用原生按钮自绘 */
.sched-banner__cancel {
  flex: none;
  display: inline-flex;
  align-items: center;
  border: 1px solid rgb(255 255 255 / 0.7);
  border-radius: 6px;
  background: transparent;
  color: #fff;
  font-size: 12px;
  line-height: 18px;
  padding: 1px 10px;
  cursor: pointer;
}

.sched-banner__cancel:hover:not(:disabled) {
  background: rgb(255 255 255 / 0.18);
}

.sched-banner__cancel:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* 取消按钮是原生自绘的,拿不到 naive-ui 的 loading 圈,这里自己补一个 */
.sched-banner__spin {
  display: inline-block;
  width: 8px;
  height: 8px;
  margin-right: 5px;
  border: 1.5px solid rgb(255 255 255 / 0.4);
  border-top-color: #fff;
  border-radius: 50%;
  vertical-align: -1px;
  animation: sched-spin 0.7s linear infinite;
}

@keyframes sched-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .sched-banner__spin {
    animation-duration: 1.4s;
  }
}

.sched-banner__actions {
  flex: none;
}
.sched-banner__panel {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.sched-banner__hint {
  opacity: 0.7;
  font-size: 12px;
}
.sched-banner__minutes {
  width: 62px;
}
.sched-banner__note {
  flex-basis: 100%;
  margin: 2px 0 0;
  font-size: 12px;
  opacity: 0.65;
}
</style>

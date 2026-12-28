<script setup lang="ts">
import { nextTick, ref, computed } from 'vue';
import { NButton, NInput, NTooltip } from 'naive-ui';
import OsIcon from './OsIcon.vue';
import BackendIcon from './BackendIcon.vue';
import PairQrModal from './PairQrModal.vue';
import { useStatusContext } from '../composables/statusContext';
import { getDirectDropTarget, setDirectDropTarget } from '../composables/directDropTarget';
import { osIconLabel } from '../utils/os-icon';
import { backendIconLabel } from '../utils/backend-icon';
import type { DeviceInfo } from '../types';

const {
  status,
  busy,
  addDeviceOpen,
  toggleAddDevice,
  newDeviceId,
  newDeviceHost,
  newDevicePort,
  addDevice,
  addDiscovered,
  askRemoveDevice,
  askUpgrade,
  reconnect,
  openEditDevice,
  deviceFolderCount,
  monogram,
  deviceAddrLine,
  direct,
  hoverDevices,
  hoverDeviceId,
  onDeviceEnter,
  onDeviceLeave,
} = useStatusContext();

// 本机配对二维码:展示给「对方」扫的,与添加表单并列,方便两台设备面对面操作
const qrOpen = ref(false);

/** 列表滚动层:栏头现在常驻,列表可能停在深处,此时点「＋ 添加」要把表单滚回视野。 */
const scrollEl = ref<HTMLElement | null>(null);

function openAddDevice(): void {
  toggleAddDevice();
  if (addDeviceOpen.value) void nextTick(() => scrollEl.value?.scrollTo({ top: 0 }));
}

// 收件箱入口上的数字 = 待确认文件 + 未读内容。只有未读才脉冲:待确认的文件一直挂着,
// 长闪反而练出用户对动画的免疫力;未读是「还不知道有它」,才需要定期提醒。
const pendingDirect = computed(() => status.value.direct?.pending.length ?? 0);
const unreadDirect = computed(() => status.value.direct?.unread ?? 0);
const inboxCount = computed(() => pendingDirect.value + unreadDirect.value);
const inboxTitle = computed(() => {
  const parts = [
    unreadDirect.value ? `${unreadDirect.value} 条未读` : '',
    pendingDirect.value ? `${pendingDirect.value} 条待确认` : '',
  ].filter(Boolean);
  return parts.length ? `收件箱有 ${parts.join('、')}` : '查看收到的文本与文件';
});
/**
 * 本机后端是否提供直发 —— **由后端自己声明**,不按后端形态猜。
 *
 * `/api/status` 里带 `direct` 快照才说明这套 daemon 有收件箱与 `/api/direct`;
 * 没有就该把入口整个藏掉:留着按钮只会让用户点了拿到 404 再看到「发送失败」,
 * 把「这个后端没这功能」误读成「发送坏了」。这样移植到哪个后端就在哪儿亮起来,
 * 前端不必跟着改。对端能不能收仍由 direct.canDirect 判(它看对端宣告的 direct1)。
 */
const directSupported = computed(() => status.value.direct !== undefined);
// 拖拽悬停的设备 ID:在线可直发、或离线可排队的卡片都能接,避免拖到旧设备后松手没反应。
const dragOverId = ref<string | null>(null);

/** 能接收拖入的文件:在线直发,或离线先排队。 */
function canSendTo(p: DeviceInfo): boolean {
  return directSupported.value && (direct.canDirect(p) || direct.canQueue(p));
}

function isFileDrag(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files');
}
function onDragEnter(e: DragEvent, deviceId: string, canSend: boolean): void {
  if (!canSend || !isFileDrag(e)) return;
  e.preventDefault();
  dragOverId.value = deviceId;
  setDirectDropTarget(deviceId);
}
function onDragOver(e: DragEvent, canSend: boolean): void {
  // 必须 preventDefault 才允许 drop;但只在可直发的卡片上接,旧设备照常显示「禁止」光标。
  if (canSend && isFileDrag(e)) {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  }
}
function onDragLeave(e: DragEvent, deviceId: string): void {
  // dragleave 会在跨子元素时反复触发,只有真正离开卡片(relatedTarget 不在其中)才清高亮。
  const el = e.currentTarget as HTMLElement;
  if (el.contains(e.relatedTarget as Node | null)) return;
  if (dragOverId.value === deviceId) dragOverId.value = null;
  if (getDirectDropTarget() === deviceId) setDirectDropTarget(null);
}
function onDrop(e: DragEvent, deviceId: string, canSend: boolean): void {
  e.preventDefault();
  // 别让这一投冒到 window 的 DropOverlay:否则 .tgz 会被同时当成安装包上传。
  e.stopPropagation();
  if (dragOverId.value === deviceId) dragOverId.value = null;
  setDirectDropTarget(null);
  if (!canSend) return;
  const files = Array.from(e.dataTransfer?.files ?? []);
  if (!files.length) return;
  const device = status.value.devices.find((d) => d.deviceId === deviceId);
  if (device) direct.openSend(device, files);
}
</script>

<template>
  <section class="col col--devices">
    <div class="col-head">
      <!-- 标题+徽标绑成一组(.col-head__lead):与 FolderList 同构,窄屏 wrap 时同进退 -->
      <div class="col-head__lead">
        <span>设备</span>
        <span class="badge">{{ status.devices.length }}</span>
      </div>
      <span class="col-head__actions">
        <n-button v-if="directSupported" size="small" quaternary class="inbox-toggle" :class="{ 'has-unread': unreadDirect > 0 }" :disabled="busy" :title="inboxTitle" @click="direct.openInbox()">收件箱<span v-if="inboxCount" class="inbox-badge" :class="{ 'is-unread': unreadDirect > 0 }">{{ inboxCount }}</span></n-button>
        <n-button v-if="status.devices.length > 0" class="add-toggle" :class="{ 'is-invisible': addDeviceOpen }" :disabled="busy" :tabindex="addDeviceOpen ? -1 : 0" @click="openAddDevice">＋ 添加</n-button>
      </span>
    </div>

    <!-- 列表滚动区:栏头固定,滚动条收在这一层里(页面本身不再出外层滚动条) -->
    <div ref="scrollEl" class="col-scroll">

      <!-- 粘贴对方设备 ID 或 syncx:// 配对串即可配对(双方各加一次,mutual)。跨网段/无 mDNS 时填对方地址:ws://(前缀) + IP + :端口(默认 22000) -->
      <form v-if="addDeviceOpen || status.devices.length === 0" class="add-device" @submit.prevent="addDevice">
        <n-input v-model:value="newDeviceId" placeholder="粘贴对方设备 ID / syncx:// 配对串" />
        <div class="addr-group">
          <n-input v-model:value="newDeviceHost" placeholder="对方 IP" class="device-host">
            <template #prefix>ws://</template>
          </n-input>
          <span class="addr-colon">:</span>
          <n-input v-model:value="newDevicePort" placeholder="22000" class="device-port" />
        </div>
        <div class="add-form-actions">
          <n-button quaternary :disabled="busy" title="弹出本机配对二维码,给对方扫" @click="qrOpen = true">
            <template #icon>
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="4" y="4" width="6" height="6" rx="1" />
                <rect x="14" y="4" width="6" height="6" rx="1" />
                <rect x="4" y="14" width="6" height="6" rx="1" />
                <path d="M14 14h3v3h-3zM20 14v0M17 20h3v-3" />
              </svg>
            </template>
            本机二维码
          </n-button>
          <!-- 与目录表单同一处修正:取消只在**用户自己点开**时渲染。显隐条件是
               `addDeviceOpen || 设备列表为空`,而取消走 toggle —— 空列表时点它会把 false 翻成
               true,画面被后半句撑着不动,残留的 true 还会让第一个设备加完后表单关不掉。 -->
          <n-button v-if="addDeviceOpen" quaternary :disabled="busy" @click="toggleAddDevice">取消</n-button>
          <n-button type="primary" attr-type="submit" :disabled="busy">添加</n-button>
        </div>
      </form>

      <!-- 附近发现的设备:mDNS 扫到、但还没配对的邻居,一键添加(带学到的直连地址) -->
      <div v-if="status.discovered?.length" class="discovered">
        <div class="discovered-head">
          <span>附近发现的设备</span>
          <span class="badge">{{ status.discovered.length }}</span>
        </div>
        <div class="discovered-list">
          <div v-for="d in status.discovered" :key="d.deviceId" class="discovered-item">
            <span class="avatar online" aria-hidden="true">{{ monogram(d.deviceId) }}</span>
            <span class="discovered-body">
              <span class="discovered-line">
                <span class="discovered-id mono" :title="`${d.deviceId} · ${d.host}:${d.port}`">{{ d.deviceId }}</span>
                <span class="discovered-addr mono">{{ d.host }}</span>
              </span>
              <!-- IP 单独一行:mDNS 学到的 host 是对端裸 hostname(不保证解析得了),
                   而 IP 是它此刻实际发包用的地址,核对与手动填地址都靠这个 -->
              <span
                v-if="d.address"
                class="discovered-sub mono"
                :title="`发现到该设备发包使用的地址(数据面端口 ${d.port})`"
              >{{ d.address }}</span>
            </span>
            <n-button size="tiny" type="primary" tertiary :disabled="busy" @click="addDiscovered(d)">添加</n-button>
          </div>
        </div>
      </div>

      <div v-if="status.devices.length === 0" class="empty">还没有设备 · 在上方粘贴对方设备 ID 添加</div>
      <div
        v-for="p in status.devices"
        :key="p.deviceId"
        class="item-card"
        :data-device-card="canSendTo(p) ? 'true' : undefined"
        :class="{
          'is-linked': hoverDevices.includes(p.deviceId) || hoverDeviceId === p.deviceId,
          'is-drop-target': dragOverId === p.deviceId,
          'is-offline': !p.online,
        }"
        @mouseenter="onDeviceEnter(p.deviceId)"
        @mouseleave="onDeviceLeave()"
        @dragenter="onDragEnter($event, p.deviceId, canSendTo(p))"
        @dragover="onDragOver($event, canSendTo(p))"
        @dragleave="onDragLeave($event, p.deviceId)"
        @drop="onDrop($event, p.deviceId, canSendTo(p))"
      >
        <!-- 状态改用目录卡同款悬浮徽标:只有在线才挂,离线卡的「离线」由整卡灰显表达,
             不再占标题行一个胶囊的位置(那一行本来就挤着发送/编辑/重连/移除) -->
        <div v-if="p.online" class="card-floats">
          <span class="float-badge online-float" title="在线:已建立连接,可直接发送文本与文件">在线</span>
        </div>
        <div class="item-top">
          <span class="avatar" :class="p.online ? 'online' : 'offline'">
            <!-- 对端宣告了平台就画系统图标;旧版本对端不发该字段(undefined)则保持字母头像,
                 不留空位。在线/离线仍由头像底色的 online/offline 表达,图标只额外去个色。 -->
            <OsIcon
              v-if="p.platform"
              :platform="p.platform"
              :offline="!p.online"
              :size="18"
              :hint="`${osIconLabel(p.platform)} · ${p.deviceId}`"
            />
            <template v-else>{{ monogram(p.deviceId) }}</template>
          </span>
          <span class="item-title mono">{{ p.deviceId }}</span>
          <!-- 动作紧跟标题右侧(整组贴右缘),不再让状态胶囊占位 -->
          <span class="item-actions">
            <!-- 直发只发给在线且宣告 direct1 的对端;旧版本给禁用按钮 + 明确升级提示,
                 避免「点了没反应」被误判成功能坏了。本机后端不提供直发时整组不渲染。 -->
            <template v-if="directSupported">
              <n-button
                v-if="direct.canDirect(p)"
                size="small"
                type="primary"
                tertiary
                class="btn-inline"
                :disabled="busy"
                title="发送文本或文件到对方收件箱；也可以把文件拖到这张卡片上"
                @click="direct.openSend(p)"
              >发送</n-button>
              <n-tooltip v-else-if="p.online" :show-arrow="false" trigger="hover">
                <template #trigger>
                  <n-button size="small" tertiary class="btn-inline" disabled>发送</n-button>
                </template>
                对方版本不支持直发,请升级后再试
              </n-tooltip>
              <!-- 离线设备也能发:内容先在本机排队,等它上线自动投递(24 小时内有效)。 -->
              <n-button
                v-else
                size="small"
                type="primary"
                tertiary
                class="btn-inline"
                :disabled="busy"
                title="对方离线：内容会先在本机排队，等它上线自动投递（24 小时内有效）"
                @click="direct.openSend(p)"
              >发送</n-button>
            </template>
            <!-- 编辑只改对端 IP/端口,设备 ID 不变;与「移除」这类破坏性操作拉开 -->
            <n-button size="small" tertiary class="btn-inline" :disabled="busy" @click="openEditDevice(p)">编辑</n-button>
            <n-button
              v-if="!p.online"
              size="small"
              tertiary
              class="btn-inline"
              :disabled="busy"
              @click="reconnect(p.deviceId)"
            >
              重连
            </n-button>
            <n-button size="small" type="error" tertiary class="btn-inline" :disabled="busy" @click="askRemoveDevice(p.deviceId)">移除</n-button>
          </span>
        </div>
        <div class="item-meta">
          <span class="item-sub">共享 {{ deviceFolderCount(p.deviceId) }} 个目录</span>
          <span class="item-addr">
            <span class="addr-label">版本</span><span class="addr-value mono">{{ p.version ?? '未知' }}</span>
          </span>
          <!-- 后端标识:对端宣告了 runtime 才渲染。旧版本对端不发该字段(undefined),
               此时整块不出现 —— 留一个「后端 未知」的空位只会占据本已紧张的一行。 -->
          <span v-if="p.runtime" class="item-addr backend-tag">
            <span class="addr-label">后端</span>
            <span class="backend-tag__value">
              <BackendIcon :runtime="p.runtime" :offline="!p.online" :size="13" :hint="`${backendIconLabel(p.runtime)} 后端 · ${p.deviceId}`" />
              <span class="addr-value mono">{{ backendIconLabel(p.runtime) }}</span>
            </span>
          </span>
        </div>
        <!-- 地址行:优先用配置里持久化的地址(编辑弹窗也是这个来源),没有才回退到当前会话地址。
             反向发现会把入站握手学到的端口写进会话地址,否则卡片端口会和编辑框对不上。
             两者都没有时才退回只显示 hostname(旧版对端/从未记录地址)。 -->
        <div v-if="p.url || p.address || p.hostname" class="item-addr">
          <span class="addr-label">{{ p.url || p.address ? '地址' : '主机名' }}</span><span class="addr-value mono">{{ deviceAddrLine(p) }}</span>
        </div>
        <div v-if="p.online && p.canUpgrade" class="actions">
          <n-button size="small" type="warning" :disabled="busy" class="btn-upgrade" @click="askUpgrade(p)">
            <template #icon>
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 19V5" />
                <path d="m5 12 7-7 7 7" />
              </svg>
            </template>
            升级到 {{ p.version }}
          </n-button>
        </div>
      </div>
    </div>

    <!-- 本机配对二维码(给对方扫 / 复制配对串) -->
    <PairQrModal :open="qrOpen" @close="qrOpen = false" />
  </section>
</template>

<style scoped>
/* 在线徽标:复用目录卡的悬浮徽标骨架(.card-floats 定位 + .float-badge 外形),
   只给颜色。描边与淡底都从 var(--online) 推,深色主题把该 token 提亮后徽标自动跟随,
   不必另写 html[data-theme='dark'] 覆盖。类名全仓只有本组件用,故 scoped 成立。 */
.online-float {
  color: var(--online);
  border-color: color-mix(in srgb, var(--online) 55%, transparent);
  background: color-mix(in srgb, var(--online) 12%, transparent);
}

/* 离线设备整卡灰显:不再用红色「离线」胶囊喊状态 —— 灰底 + 没有在线徽标就是离线。
   只动底色与文字色,不碰 border-color / box-shadow:拓扑联动(.is-linked)与拖放高亮
   (.is-drop-target)仍要在离线卡上正常点亮。动作按钮保持原色 —— 离线仍能发送
   (先排队)、重连、编辑、移除,不该跟着一起灰掉。 */
.item-card.is-offline {
  background: var(--bg-soft);
  color: var(--muted-strong);
}

/* 版本/地址是底比卡片还亮的 chip,整卡变灰后它会跳出来,跟着降一档 */
.item-card.is-offline .item-addr .addr-value {
  color: var(--muted-strong);
}

/* 拖文件到在线设备卡:卡片描边点亮,松手直接打开发送弹窗并预填队列。 */
.item-card.is-drop-target {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px rgb(74 127 192 / 0.35), var(--shadow);
}

/* 收件箱与「＋ 添加」并成一组:窄屏时整组换行,而不是把标题挤出去。 */
.col-head__actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

/* 手机栏头收成一行(style.css 的 ≤600 规则已放开「标题独占一行」):
   动作组自己贴右缘,与目录栏那颗「＋ 添加」的落点对齐;「＋ 添加」收成 28px,
   与旁边的「收件箱」(small)同高。 */
@media (max-width: 600px) {
  .col-head__actions {
    margin-left: auto;
  }

  .col-head .add-toggle {
    --n-height: 28px !important;
    font-size: 13px !important;
  }

  /* 标题行在手机上再挤一档,把「离线四连按钮」(发送/编辑/重连/移除)排回一行:
     卡片内衬已全局收到 12/10(见 style.css ≤600 的 .item-card),375 下卡内容宽
     375-28(容器)-20(栏)-20(卡内衬)-2(描边)=305,头像 28 + 间距 16 + ID 保底 84
     之后留给操作组 177;四颗 12px 两字按钮收到 0 4 内衬 + 2px 间距只要 32×4+6=134,
     360(290)也放得下。窗口再窄(<约 332)就仍是整组换行,ID 不会再被拆成竖排。
     头像跟目录卡手机端同款 28,顺带省 2px。 */
  .item-top {
    column-gap: 8px;
  }

  .item-top .avatar {
    width: 28px;
    height: 28px;
  }

  .item-top .item-actions {
    gap: 2px;
  }

  .item-top .btn-inline.n-button {
    --n-padding: 0 4px !important;
  }
}
.inbox-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  margin-left: 5px;
  padding: 0 4px;
  border-radius: 8px;
  background: var(--accent);
  color: var(--accent-contrast, #fff);
  font-size: 10px;
  line-height: 1;
}

/* 未读 = 用户还不知道它到了:红底 + 周期脉冲把入口推到眼前。脉冲节奏定义在
   style.css 的 @keyframes inbox-unread-pulse(与手机端 tab 标记共用),这里只挂。
   按钮文字一并转红,提醒不只落在 16px 的角标上。 */
.inbox-toggle.has-unread {
  color: var(--offline);
}
.inbox-badge.is-unread {
  /* 往黑里压一档:10px 白字直接落在 --offline 上对比度不够。 */
  background: color-mix(in srgb, var(--offline) 75%, #000);
  animation: inbox-unread-pulse 4s ease-in-out infinite;
}
@media (prefers-reduced-motion: reduce) {
  .inbox-badge.is-unread {
    animation: none;
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--offline) 45%, transparent);
  }
}

/* 设备卡把「共享 N 个目录」「版本」「后端」并成一行,省两档竖向空间。
   .item-sub / .item-addr / .addr-* 的视觉骨架来自 style.css(多组件共用),
   这里只管本卡的排布:左侧文字可收缩省略,版本 / 后端 chip 保持完整不换行。
   允许 wrap:窄屏上三块并排放不下时,后端整块落到第二行,而不是把设备卡撑宽
   (整行的 flex-basis 都按内容算,不给 wrap 就只能溢出卡片)。 */
.item-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  row-gap: 4px;
  min-width: 0;
}
.item-meta .item-sub {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.item-meta .item-addr {
  flex: 0 0 auto;
}
/* 「共享 N 个目录」和「版本」是两块内容,用中点隔开(同 OffersPanel
   「来自 A · B」的写法),避免挤在一起被误读成一整句。 */
.item-meta .item-addr::before {
  content: '·';
  color: var(--muted);
}

/* 后端标签把图标和文字并成一组:图标是扫读入口,文字是色觉障碍用户的兜底。
   gap 取 4px 而不是 6px —— 图标紧贴它自己的文字,才不会与左侧「版本」的值
   读成「v0.4.1 Rust」一整串。 */
.backend-tag__value {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
</style>


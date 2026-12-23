<template>
  <div class="flex flex-col h-full">
    <header
      class="drag-region relative flex items-center gap-3 px-5 h-14 bg-gradient-to-r from-blue-600 to-indigo-600 text-white shadow-md flex-none select-none"
    >
      <span class="font-bold text-[15px] tracking-wide">教学伴侣</span>
      <Avatar
        :avatar="store.self.avatar"
        :name="store.self.name || '我'"
        :size="30"
        class="no-drag"
      />
      <span class="text-white/80 text-[13px]"
        >{{ store.self.name }} · {{ store.self.host || store.self.ip }}</span
      >
      <div class="no-drag ml-auto flex items-center gap-1">
        <button
          class="win-btn"
          title="最小化到托盘"
          @click="onMinimize"
        >
          <el-icon><Minus /></el-icon>
        </button>
        <button
          class="win-btn"
          title="最大化 / 还原"
          @click="onToggleMax"
        >
          <el-icon><FullScreen /></el-icon>
        </button>
        <button
          class="win-btn win-close"
          title="关闭（最小化到托盘）"
          @click="onClose"
        >
          <el-icon><Close /></el-icon>
        </button>
      </div>
    </header>
    <main class="flex-1 flex min-h-0">
      <!-- 左侧主导航：聊天 / 广播 / 设置 -->
      <nav
        class="w-[64px] flex-none bg-slate-50 border-r border-slate-200 flex flex-col items-center py-3 gap-2 select-none"
      >
        <button
          class="nav-btn"
          :class="{ active: currentTab === 'chat' }"
          title="聊天"
          @click="currentTab = 'chat'"
        >
          <el-icon><ChatRound /></el-icon>
          <span class="nav-label">聊天</span>
        </button>
        <button
          class="nav-btn"
          :class="{ active: currentTab === 'broadcast' }"
          title="广播"
          @click="currentTab = 'broadcast'"
        >
          <el-icon><Monitor /></el-icon>
          <span class="nav-label">广播</span>
        </button>
        <button
          class="nav-btn"
          :class="{ active: currentTab === 'record' }"
          title="录屏"
          @click="currentTab = 'record'"
        >
          <el-icon><VideoCamera /></el-icon>
          <span class="nav-label">录屏</span>
        </button>
        <button
          class="nav-btn"
          title="网络自检"
          @click="showDiagnostics = true"
        >
          <el-icon><Odometer /></el-icon>
          <span class="nav-label">自检</span>
        </button>
        <div class="mt-auto flex flex-col items-center gap-2">
          <button
            class="nav-btn"
            title="设置"
            @click="showSettings = true"
          >
            <el-icon><Setting /></el-icon>
            <span class="nav-label">设置</span>
          </button>
          <!-- 更新下载进度环：点击可重新打开更新弹窗。
               仅在「用户已选后台下载、且正在下载或已就绪」且弹窗未显示时出现。 -->
          <button
            v-if="store.update.bgDownload && (store.update.downloading || store.update.downloaded) && !store.update.visible"
            class="update-ring"
            :title="store.update.downloaded ? '更新已就绪，点击查看' : '正在下载更新 ' + Math.floor(store.update.percent) + '%'"
            @click="store.reopenUpdateDialog()"
          >
            <svg viewBox="0 0 36 36" class="w-9 h-9 -rotate-90">
              <circle cx="18" cy="18" r="15" fill="none" stroke="#e2e8f0" stroke-width="3" />
              <circle
                cx="18" cy="18" r="15" fill="none"
                :stroke="store.update.downloaded ? '#10b981' : '#3b82f6'"
                stroke-width="3" stroke-linecap="round"
                :stroke-dasharray="circumference"
                :stroke-dashoffset="circumference * (1 - Math.min(100, store.update.percent) / 100)"
              />
            </svg>
            <span class="update-ring-label">{{ store.update.downloaded ? '✓' : Math.floor(store.update.percent) + '%' }}</span>
          </button>
        </div>
      </nav>

      <!-- 主内容区：聊天 / 广播 / 录屏 三视图切换 -->
      <div class="flex-1 min-h-0 flex">
        <template v-if="currentTab === 'chat'">
          <DeviceList class="w-[260px] flex-none" />
          <ChatPanel class="flex-1 min-w-0" />
        </template>
        <BroadcastView
          v-else-if="currentTab === 'broadcast'"
          class="flex-1 min-w-0"
          @open-settings="showSettings = true"
        />
        <RecorderView v-else class="flex-1 min-w-0" />
      </div>
    </main>

    <SettingsModal
      v-if="showSettings"
      @close="showSettings = false"
      @open-diagnostics="openDiagnostics"
    />
    <DiagnosticsModal
      v-if="showDiagnostics"
      @close="showDiagnostics = false"
    />

    <!-- 全局更新提示弹窗（自动检查 / 手动检查的结果都在此展示） -->
    <UpdateDialog
      :visible="store.update.visible"
      :channel="store.update.channel"
      :data="store.update.data"
      @update:visible="onUpdateVisible"
      @install="store.installUpdate"
      @background="store.backgroundUpdate"
    />
  </div>
</template>

<script setup>
import { ref, watch, onMounted } from 'vue'
import { useStore } from './store/index.js'
import { loadAvatars } from './avatars.js'
import DeviceList from './components/DeviceList.vue'
import ChatPanel from './components/ChatPanel.vue'
import BroadcastView from './components/BroadcastView.vue'
import RecorderView from './components/RecorderView.vue'
import SettingsModal from './components/SettingsModal.vue'
import DiagnosticsModal from './components/DiagnosticsModal.vue'
import UpdateDialog from './components/UpdateDialog.vue'
import Avatar from './components/Avatar.vue'

const store = useStore()
const currentTab = ref('chat')
const showSettings = ref(false)
const showDiagnostics = ref(false)

function openDiagnostics() {
  showSettings.value = false
  showDiagnostics.value = true
}

// 更新弹窗圆环周长：r=15 → 2πr ≈ 94.25
const circumference = 2 * Math.PI * 15

// 更新事件统一由 store.onUpdateEvent 处理；这里只负责把监听转交过去
function onUpdateEvent(payload) {
  store.onUpdateEvent(payload)
}
// 弹窗可见性变化：用户主动关闭时清掉「已重新打开」标记，恢复后台静默行为
function onUpdateVisible(v) {
  if (v) store.update.visible = true
  else store.dismissUpdateDialog()
}

onMounted(() => {
  store.init()
  loadAvatars()
  if (window.api && window.api.onUpdateEvent) {
    window.api.onUpdateEvent(onUpdateEvent)
  }
  // 广播状态只存在于渲染层，上报给主进程用于「退出前确认」
  reportBroadcast()
  watch(
    () => store.broadcast.teacherActive,
    () => reportBroadcast()
  )
  // 录屏悬浮控制球的指令（暂停 / 继续 / 停止 / 标注）：由主进程转发到这里，
  // 路由到 store 的录屏控制动作。App 常驻，即便切到别的标签页 / 窗口最小化也照常生效。
  if (window.api && window.api.onRecorderControl) {
    window.api.onRecorderControl((cmd) => {
      const a = cmd && cmd.action
      if (a === 'pause') store.recorderPause()
      else if (a === 'resume') store.recorderResume()
      else if (a === 'stop') store.recorderStop()
      else if (a === 'annotate') {
        // 画笔：唤起屏幕框选截屏，便于边录边标注
        if (window.api && window.api.beginScreenshot) {
          window.api.beginScreenshot()
        }
      } else if (a === 'sync') {
        // 悬浮球挂载后主动请求一次状态，补回「开始录制」时可能丢失的初始推送
        store.recorderResend()
      }
    })
  }
})

function reportBroadcast() {
  if (window.api && window.api.reportActivity) {
    window.api.reportActivity('broadcast', !!store.broadcast.teacherActive)
  }
}

function onMinimize() {
  if (window.api) window.api.windowMinimize()
}
function onToggleMax() {
  if (window.api) window.api.windowMaximize()
}
function onClose() {
  if (window.api) window.api.windowClose()
}
</script>

<style scoped>
/* 深色渐变标题栏上的按钮：Element Plus 默认配色不适用，需在此覆盖。
   注意：Tailwind v4 的工具类位于 @layer utilities，优先级低于未分层的
   Element Plus 组件样式，因此覆盖组件外观要用 scoped 而不是工具类 class。 */
.header-btn {
  background-color: rgba(255, 255, 255, 0.15);
  border-color: rgba(255, 255, 255, 0.3);
  color: #ffffff;
}
.header-btn:hover,
.header-btn:focus {
  background-color: rgba(255, 255, 255, 0.25);
  border-color: rgba(255, 255, 255, 0.4);
  color: #ffffff;
}
/* 自定义窗口控制按钮内的图标尺寸对齐 */
.win-btn :deep(.el-icon) {
  font-size: 15px;
}

/* 左侧主导航按钮 */
.nav-btn {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  width: 52px;
  height: 52px;
  border-radius: 12px;
  border: none;
  background: transparent;
  color: #64748b;
  cursor: pointer;
  transition: background-color 0.15s, color 0.15s;
}
.nav-btn:hover {
  background: #f1f5f9;
  color: #2563eb;
}
.nav-btn.active {
  background: #eff6ff;
  color: #2563eb;
}
.nav-btn :deep(.el-icon) {
  font-size: 22px;
  line-height: 1;
}
.nav-label {
  font-size: 11px;
  line-height: 1;
}

/* 左侧工具栏底部的更新进度环 */
.update-ring {
  position: relative;
  width: 38px;
  height: 38px;
  padding: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  border-radius: 50%;
}
.update-ring:hover {
  background: #f1f5f9;
}
.update-ring svg {
  display: block;
}
.update-ring-label {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 600;
  color: #475569;
  pointer-events: none;
}
</style>

<template>
  <section class="flex flex-col bg-slate-50 min-h-0">
    <!-- 页头 -->
    <div
      class="px-5 py-3 bg-white border-b border-slate-200 flex items-center gap-2 flex-none"
    >
      <span class="font-semibold text-[15px] text-slate-800">屏幕广播</span>
      <span class="text-[12px] text-slate-400">局域网实时共享屏幕</span>
      <div v-if="store.broadcast.teacherActive" class="ml-auto flex items-center gap-2">
        <span
          class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-rose-50 text-rose-600 text-[11px] font-medium"
        >
          <span class="w-1.5 h-1.5 rounded-full bg-rose-500 live-dot"></span>广播中
        </span>
        <span class="text-[12px] text-slate-500 tabular-nums">{{ liveDuration }}</span>
      </div>
    </div>

    <div class="flex-1 overflow-auto p-5 space-y-4">
      <!-- 学生端：已加入某位老师的广播（画面在独立窗口中放大播放） -->
      <div v-if="store.broadcast.role === 'student'" class="space-y-4">
        <!-- 已加入：显示当前观看的老师（无论观看窗口是否开着都保留这张卡片） -->
        <div
          v-if="store.broadcast.teacherInfo"
          class="bg-white border rounded-2xl p-4 shadow-sm"
          :class="store.broadcast.viewerOpen ? 'border-slate-200' : 'border-amber-200'"
        >
          <div class="flex items-start gap-3">
            <div
              class="w-9 h-9 rounded-xl grid place-items-center flex-none"
              :class="store.broadcast.viewerOpen ? 'bg-emerald-50 text-emerald-600' : 'bg-amber-50 text-amber-600'"
            >
              <el-icon :size="18"><Monitor /></el-icon>
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <span class="font-semibold text-[14px] text-slate-800 truncate">
                  {{ store.broadcast.teacherInfo.name }}
                </span>
                <span
                  class="px-2 py-0.5 rounded-full text-[11px] font-medium flex-none"
                  :class="store.broadcast.viewerOpen ? 'bg-emerald-50 text-emerald-600' : 'bg-amber-50 text-amber-700'"
                >
                  {{ store.broadcast.viewerOpen ? '正在观看' : '窗口已关闭' }}
                </span>
              </div>
              <div class="text-[12px] text-slate-400 mt-0.5">
                {{ store.broadcast.teacherInfo.ip }}
              </div>
            </div>
          </div>
          <p
            class="text-[12px] mt-3 leading-relaxed"
            :class="store.broadcast.viewerOpen ? 'text-slate-500' : 'text-amber-700'"
          >
            {{
              store.broadcast.viewerOpen
                ? '画面已在独立窗口打开，可自由缩放 / 全屏。'
                : '观看窗口已关闭，但你和老师的连接关系仍然保留 —— 点下方按钮可重新打开继续观看。'
            }}
          </p>
          <div class="flex gap-2 mt-4">
            <el-button type="primary" @click="reopen">
              <el-icon class="mr-1"><FullScreen /></el-icon>{{
                store.broadcast.viewerOpen ? '重新打开观看窗口' : '打开观看窗口'
              }}
            </el-button>
            <el-button type="danger" @click="leave">
              <el-icon class="mr-1"><SwitchButton /></el-icon>离开广播
            </el-button>
          </div>
        </div>

        <!-- 未加入：列出正在广播的老师 -->
        <div v-else class="bg-white border border-slate-200 rounded-2xl p-4 shadow-sm">
          <div class="flex items-center gap-2">
            <span class="font-semibold text-[14px] text-slate-800">可加入的广播</span>
            <span
              v-if="store.broadcast.invitingTeachers.length"
              class="px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 text-[11px] font-medium"
            >
              {{ store.broadcast.invitingTeachers.length }} 位老师
            </span>
          </div>
          <div v-if="store.broadcast.invitingTeachers.length" class="mt-3 space-y-2">
            <div
              v-for="t in store.broadcast.invitingTeachers"
              :key="t.id"
              class="source-card flex items-center gap-2.5 p-3 border border-slate-200 rounded-xl"
            >
              <span class="w-2 h-2 rounded-full bg-amber-500 flex-none"></span>
              <div class="min-w-0">
                <div class="font-medium text-[13px] text-slate-800 truncate">{{ t.name }}</div>
                <div class="text-[12px] text-slate-400">{{ t.ip }}</div>
              </div>
              <el-button type="primary" class="ml-auto" @click="join(t)">
                <el-icon class="mr-1"><Right /></el-icon>进入
              </el-button>
            </div>
          </div>
          <p v-else class="text-[12px] text-slate-400 leading-relaxed mt-3">
            暂无老师开播。等待广播邀请，或切换到「老师」身份自己开播。
          </p>
        </div>
      </div>

      <!-- 老师端 / 未开播 -->
      <div v-else class="space-y-4">
        <!-- ① 开播控制台 -->
        <div class="bg-white border border-slate-200 rounded-2xl p-4 shadow-sm">
          <div class="flex items-start gap-3">
            <div
              class="w-9 h-9 rounded-xl bg-blue-50 text-blue-600 grid place-items-center flex-none"
            >
              <el-icon :size="18"><Monitor /></el-icon>
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <span class="font-semibold text-[14px] text-slate-800">
                  以老师身份广播屏幕
                </span>
                <span
                  v-if="store.broadcast.teacherActive"
                  class="px-2 py-0.5 rounded-full bg-blue-50 text-blue-600 text-[11px] font-medium flex-none"
                >
                  正在推流
                </span>
              </div>
              <p class="text-[12px] text-slate-400 mt-0.5 leading-relaxed">
                选择要共享的整个屏幕或某个窗口，开始后局域网内的学生会在独立窗口中实时观看。
              </p>
            </div>
          </div>

          <div class="mt-4 flex items-center gap-2">
            <el-select
              v-model="selectedSource"
              class="broadcast-source"
              placeholder="选择要分享的画面"
              :disabled="store.broadcast.teacherActive"
            >
              <el-option
                v-for="s in store.sources"
                :key="s.id"
                :label="s.name"
                :value="s.id"
              />
            </el-select>
            <el-button
              v-if="!store.broadcast.teacherActive"
              type="primary"
              class="flex-none"
              :loading="busy"
              :disabled="!selectedSource"
              @click="start"
            >
              <el-icon class="mr-1"><VideoCamera /></el-icon>开始广播
            </el-button>
            <el-button v-else type="danger" class="flex-none" @click="stop">
              <el-icon class="mr-1"><VideoPause /></el-icon>停止广播
            </el-button>
            <el-tooltip
              v-if="!store.broadcast.teacherActive"
              content="刷新可共享的屏幕与窗口"
              placement="top"
            >
              <el-button class="flex-none" :loading="refreshing" @click="refreshSources">
                <el-icon><Refresh /></el-icon>
              </el-button>
            </el-tooltip>
          </div>

          <div class="mt-3 flex items-center gap-1.5 text-[12px] text-slate-400 flex-wrap">
            <span>当前 {{ qualityLabel }}</span>
            <span class="text-slate-300">·</span>
            <span>{{ store.broadcastFps }} 帧/秒</span>
            <span class="text-slate-300">·</span>
            <button type="button" class="text-link" @click="emit('open-settings')">
              调整画质
            </button>
            <span v-if="store.broadcast.teacherActive" class="ml-auto text-slate-500 tabular-nums">
              已广播 {{ liveDuration }}
            </span>
          </div>
        </div>

        <!-- ② 其它老师正在广播（可加入） -->
        <div
          v-if="!store.broadcast.teacherActive && store.broadcast.invitingTeachers.length"
          class="bg-white border border-amber-200 rounded-2xl p-4 shadow-sm"
        >
          <div class="flex items-center gap-2">
            <span class="w-2 h-2 rounded-full bg-amber-500 flex-none"></span>
            <span class="font-semibold text-[14px] text-slate-800">其它老师正在广播</span>
            <span class="text-[12px] text-slate-400">可随时加入观看</span>
          </div>
          <div class="mt-3 space-y-2">
            <div
              v-for="t in store.broadcast.invitingTeachers"
              :key="t.id"
              class="source-card flex items-center gap-2.5 p-3 border border-slate-200 rounded-xl"
            >
              <div class="min-w-0">
                <div class="font-medium text-[13px] text-slate-800 truncate">{{ t.name }}</div>
                <div class="text-[12px] text-slate-400">{{ t.ip }}</div>
              </div>
              <el-button type="primary" class="ml-auto" @click="join(t)">
                <el-icon class="mr-1"><Right /></el-icon>进入
              </el-button>
            </div>
          </div>
        </div>

        <!-- ③ 画面预览：未开播用浅色空态引导，开播后才切深色画面衬底 -->
        <div class="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
          <div class="px-4 py-2.5 border-b border-slate-100 flex items-center gap-2">
            <span class="text-[13px] font-medium text-slate-700">画面预览</span>
            <span v-if="store.broadcast.teacherActive" class="text-[11px] text-slate-400">
              本地预览 · 学生端画面同步显示
            </span>
            <span v-else class="ml-auto text-[11px] text-slate-400">待机中</span>
            <div
              v-if="store.broadcast.teacherActive"
              class="ml-auto flex items-center gap-2 text-[11px] text-slate-500"
            >
              <span class="inline-flex items-center gap-1 text-rose-600 font-medium">
                <span class="w-1.5 h-1.5 rounded-full bg-rose-500 live-dot"></span>LIVE
              </span>
              <span class="tabular-nums">{{ liveDuration }}</span>
              <span class="text-slate-300">|</span>
              <span>{{ store.broadcast.viewers.length }} 人观看</span>
            </div>
          </div>

          <!-- 空态引导 -->
          <div
            v-if="!store.broadcast.localStream"
            class="px-6 py-12 bg-gradient-to-b from-slate-50 to-white flex flex-col items-center text-center"
          >
            <div
              class="w-16 h-16 rounded-2xl bg-blue-50 text-blue-500 ring-1 ring-blue-100 grid place-items-center mb-4"
            >
              <svg
                viewBox="0 0 48 48"
                width="30"
                height="30"
                fill="none"
                stroke="currentColor"
                stroke-width="2.2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <rect x="5" y="8" width="38" height="26" rx="3" />
                <path d="M17 40h14M24 34v6" />
                <path d="M21 16l9 5-9 5V16z" fill="currentColor" stroke="none" />
              </svg>
            </div>
            <div class="text-[15px] font-semibold text-slate-800">准备开始屏幕广播</div>
            <p class="text-[12px] text-slate-400 mt-1.5 max-w-[380px] leading-relaxed">
              在上方选择要共享的整个屏幕或某个窗口，点击「开始广播」后，局域网内的学生将收到提示并可在独立窗口观看。
            </p>
            <div class="mt-5 flex items-center gap-2 text-[11px] text-slate-500">
              <span class="step-item"><b>1</b> 选择画面</span>
              <span class="text-slate-300">→</span>
              <span class="step-item"><b>2</b> 开始广播</span>
              <span class="text-slate-300">→</span>
              <span class="step-item"><b>3</b> 学生观看</span>
            </div>
            <el-button
              v-if="selectedSource"
              type="primary"
              class="mt-5"
              :loading="busy"
              @click="start"
            >
              <el-icon class="mr-1"><VideoCamera /></el-icon>立即开始广播
            </el-button>
          </div>

          <!-- 开播态：深色 16:9 舞台仅作为真实画面的衬底 -->
          <div v-else class="bg-slate-950 aspect-video flex items-center justify-center">
            <video
              ref="teacherVideo"
              autoplay
              playsinline
              muted
              class="w-full h-full object-contain"
            ></video>
          </div>
        </div>

        <!-- ④ 老师端观看状态面板：列出正在观看的学生、连接质量/卡顿/重连状态，支持一键提醒或断开 -->
        <div
          v-if="store.broadcast.teacherActive"
          class="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm"
        >
          <div
            class="px-3 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center gap-2 flex-wrap"
          >
            <span class="font-semibold text-[13px] text-slate-700">
              观看状态（{{ store.broadcast.viewers.length }} 人）
            </span>
            <span class="text-[11px] text-emerald-600">流畅 {{ countQuality('good') }}</span>
            <span class="text-[11px] text-amber-600">一般 {{ countQuality('fair') }}</span>
            <span class="text-[11px] text-rose-600">卡顿 {{ countQuality('poor') }}</span>
            <span v-if="countStatus('reconnecting')" class="text-[11px] text-orange-600">
              重连中 {{ countStatus('reconnecting') }}
            </span>
            <div class="ml-auto flex gap-1">
              <el-button
                size="small"
                :disabled="!store.broadcast.viewers.length"
                @click="remind('all')"
              >
                <el-icon class="mr-1"><Bell /></el-icon>提醒全员
              </el-button>
              <el-button
                size="small"
                type="danger"
                plain
                :disabled="!store.broadcast.viewers.length"
                @click="kick('all')"
              >
                断开全部
              </el-button>
            </div>
          </div>

          <div
            v-if="!store.broadcast.viewers.length"
            class="px-3 py-5 text-center text-[12px] text-slate-400"
          >
            暂无学生观看，广播已就绪，学生进入后会自动显示在这里。
          </div>
          <div v-else class="divide-y divide-slate-100 max-h-[260px] overflow-auto">
            <div
              v-for="v in store.broadcast.viewers"
              :key="v.id"
              class="px-3 py-2 flex items-center gap-2.5 text-[12px]"
            >
              <span class="w-2 h-2 rounded-full flex-none" :class="statusDot(v)"></span>
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5">
                  <span class="font-medium text-slate-800 truncate">{{ v.name }}</span>
                  <span
                    class="px-1.5 py-0.5 rounded text-[10px] font-medium flex-none"
                    :class="qualityClass(v)"
                  >
                    {{ viewerQualityLabel(v) }}
                  </span>
                </div>
                <div class="text-[11px] text-slate-400 truncate">
                  {{ v.ip }}
                  <template v-if="v.status === 'connected'">
                    · 延迟 {{ v.rtt || 0 }} ms · {{ v.fps || 0 }} fps · 观看
                    {{ fmtDuration(v.connectedAt) }}
                  </template>
                  <template v-else>· {{ statusLabel(v.status) }}</template>
                </div>
              </div>
              <div class="flex gap-1 flex-none">
                <el-button size="small" text bg title="发送提醒" @click="remind(v.id)">
                  提醒
                </el-button>
                <el-button
                  size="small"
                  text
                  bg
                  type="danger"
                  title="断开该学生的观看"
                  @click="kick(v.id)"
                >
                  断开
                </el-button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup>
import { ref, watch, onMounted, onBeforeUnmount, computed, nextTick } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useStore } from '../store/index.js'
import { getQualityProfile } from '../webrtc.js'

const emit = defineEmits(['open-settings'])
const store = useStore()
const teacherVideo = ref(null)
const selectedSource = ref('')
const busy = ref(false)
const refreshing = ref(false)
const now = ref(Date.now())
let ticker = null

// 当前画质档位说明（含码率上限），用于在面板上直观展示
const qualityLabel = computed(() => {
  const p = getQualityProfile(store.broadcastQuality)
  return `${p.label}（${Math.round(p.maxBitrate / 1000)} kbps 上限）`
})

// 广播时长：仅在开播期间每秒刷新一次
const liveDuration = computed(() => {
  const start = store.broadcast.startedAt
  if (!start) return '0:00'
  const sec = Math.max(0, Math.floor((now.value - start) / 1000))
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
})

function syncTicker(active) {
  if (ticker) {
    clearInterval(ticker)
    ticker = null
  }
  if (active) {
    now.value = Date.now()
    ticker = setInterval(() => {
      now.value = Date.now()
    }, 1000)
  }
}

onMounted(async () => {
  syncTicker(store.broadcast.teacherActive)
  try {
    const sources = await store.loadSources()
    const screen = sources.find((s) => s.id.startsWith('screen')) || sources[0]
    if (screen) selectedSource.value = screen.id
  } catch (e) {
    console.error('load sources failed', e)
  }
  await nextTick()
  if (store.broadcast.localStream && teacherVideo.value)
    teacherVideo.value.srcObject = store.broadcast.localStream
})

onBeforeUnmount(() => {
  if (ticker) clearInterval(ticker)
})

watch(
  () => store.broadcast.teacherActive,
  (active) => syncTicker(active)
)

async function refreshSources() {
  refreshing.value = true
  try {
    const sources = await store.loadSources()
    const stillValid = sources.some((s) => s.id === selectedSource.value)
    if (!stillValid) {
      const screen = sources.find((s) => s.id.startsWith('screen')) || sources[0]
      selectedSource.value = screen ? screen.id : ''
    }
    ElMessage.success('已刷新画面源')
  } catch (e) {
    ElMessage.error('刷新画面源失败：' + ((e && e.message) || e))
  } finally {
    refreshing.value = false
  }
}

// 屏幕采集可用性自检。
// Chromium 在「远程桌面(RDP) / 虚拟机无 3D 加速 / 显卡驱动不支持」等环境下，
// DXGI 桌面复制(DxgiDuplicator)会初始化失败。此时 getUserMedia 仍会成功返回流对象，
// 但一帧画面都取不到（控制台不停刷 screen_capturer_win_directx 报错），
// 用户只看到黑屏却毫无提示。这里用 requestVideoFrameCallback 数帧来识别这种情况。
// 返回帧数；浏览器不支持该 API 时返回 null 表示无法判断。
async function probeFrameFlow(video, ms = 1500) {
  if (!video || typeof video.requestVideoFrameCallback !== 'function') return null
  let frames = 0
  let finished = false
  let timer = null
  const start = performance.now()
  await new Promise((resolve) => {
    const tick = () => {
      frames++
      if (finished) return
      if (performance.now() - start >= ms) {
        finished = true
        resolve()
        return
      }
      video.requestVideoFrameCallback(tick)
    }
    timer = setTimeout(() => {
      finished = true
      resolve()
    }, ms)
    video.requestVideoFrameCallback(tick)
  })
  if (timer) clearTimeout(timer)
  return frames
}

async function start() {
  if (!selectedSource.value) return
  busy.value = true
  try {
    await store.startBroadcast(selectedSource.value)
    // 等本地预览元素拿到流之后自检：1.5 秒内一帧都没有 = 当前环境采不到画面
    await nextTick()
    if (teacherVideo.value)
      teacherVideo.value.srcObject = store.broadcast.localStream
    const frames = await probeFrameFlow(teacherVideo.value, 1500)
    if (frames !== null && frames <= 1) {
      store.stopBroadcast()
      ElMessageBox.alert(
        '已开启广播，但检测不到任何画面帧，当前环境很可能不支持屏幕采集。\n\n' +
          '常见原因：\n' +
          '· 本机正通过「远程桌面」被控制 —— RDP 会话没有可采集的物理桌面，' +
          '请改为在老师本机控制台上直接运行；\n' +
          '· 本机是虚拟机且未启用 3D 加速；\n' +
          '· 显卡驱动过旧或不支持 DXGI 桌面复制。',
        '采集不到画面',
        { type: 'warning', confirmButtonText: '知道了' }
      )
    }
  } catch (e) {
    const raw = e && e.message ? e.message : String(e)
    ElMessageBox.alert(
      '开始广播失败：' +
        raw +
        '\n\n采集单个窗口时请确保：\n' +
        '· 目标窗口未被最小化，且保持可见；\n' +
        '· 目标窗口没有被关闭；\n' +
        '· 若目标是管理员权限的程序，请调整两端运行权限一致。\n' +
        '若仍失败，可改选「整个屏幕」重试。',
      '开始广播失败',
      { type: 'error', confirmButtonText: '知道了' }
    )
  } finally {
    busy.value = false
  }
}

function stop() {
  store.stopBroadcast()
}

function join(t) {
  store.joinBroadcast(t)
}

// 用户手动关掉观看窗口后，可从这里重新打开
function reopen() {
  store.reopenBroadcastWindow()
}

function leave() {
  store.leaveBroadcast()
}

// ===== 老师端观看状态面板 =====
function countQuality(q) {
  return store.broadcast.viewers.filter((v) => v.quality === q).length
}
function countStatus(s) {
  return store.broadcast.viewers.filter((v) => v.status === s).length
}
function viewerQualityLabel(v) {
  if (v.status === 'connecting') return '连接中'
  if (v.status === 'reconnecting') return '重连中'
  if (v.status === 'failed') return '已断开'
  if (v.stalled) return '画面停滞'
  return { good: '流畅', fair: '一般', poor: '卡顿', unknown: '检测中' }[v.quality] || '检测中'
}
function qualityClass(v) {
  const q = v.quality
  if (v.status !== 'connected') return 'bg-slate-100 text-slate-500'
  if (q === 'good') return 'bg-emerald-50 text-emerald-600'
  if (q === 'fair') return 'bg-amber-50 text-amber-600'
  return 'bg-rose-50 text-rose-600'
}
function statusDot(v) {
  if (v.status === 'connected' && v.quality === 'good') return 'bg-emerald-500'
  if (v.status === 'connected' && v.quality === 'fair') return 'bg-amber-500'
  if (v.status === 'reconnecting' || v.status === 'connecting') return 'bg-orange-500'
  return 'bg-rose-500'
}
function statusLabel(s) {
  return { connecting: '正在建立连接', reconnecting: '连接中断，正在重连', failed: '连接失败' }[s] || s
}
function fmtDuration(ts) {
  if (!ts) return '0:00'
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}

async function remind(id) {
  try {
    const { value } = await ElMessageBox.prompt(
      id === 'all' ? '向所有正在观看的学生发送提醒：' : '向该学生发送提醒：',
      '课堂提醒',
      {
        confirmButtonText: '发送',
        cancelButtonText: '取消',
        inputValue: '老师提醒：请认真听课',
        inputMaxLength: 80
      }
    )
    const n = store.remindStudent(id, (value || '').trim())
    if (n) ElMessage.success(id === 'all' ? `已提醒 ${n} 名学生` : '提醒已发送')
  } catch {
    /* 用户取消 */
  }
}

async function kick(id) {
  const isAll = id === 'all'
  const name = isAll
    ? `所有 ${store.broadcast.viewers.length} 名学生`
    : (store.broadcast.viewers.find((v) => v.id === id)?.name || '该学生')
  try {
    await ElMessageBox.confirm(
      `确定断开「${name}」的观看吗？对方窗口将自动关闭。`,
      '断开观看',
      { type: 'warning', confirmButtonText: '断开', cancelButtonText: '取消' }
    )
    store.kickStudent(id)
  } catch {
    /* 用户取消 */
  }
}

watch(
  () => store.broadcast.localStream,
  async (s) => {
    await nextTick()
    if (teacherVideo.value) teacherVideo.value.srcObject = s
  },
  { flush: 'post' }
)
</script>

<style scoped>
/* Tailwind v4 工具类位于 @layer utilities，优先级低于未分层的 Element Plus 样式，
   el-select 的宽度/弹性须在 scoped 中覆盖 */
.broadcast-source {
  --el-select-width: 100%;
  flex: 1 1 0%;
  min-width: 0;
}
.text-link {
  color: #2563eb;
  cursor: pointer;
  padding: 0;
  border: none;
  background: none;
  font-size: 12px;
}
.text-link:hover {
  text-decoration: underline;
}
.step-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  background: #f1f5f9;
}
.step-item b {
  display: inline-grid;
  place-items: center;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #dbeafe;
  color: #2563eb;
  font-size: 10px;
  font-weight: 600;
}
.live-dot {
  animation: live-pulse 1.6s ease-in-out infinite;
}
@keyframes live-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.35;
  }
}
.source-card {
  transition: border-color 0.15s ease, background-color 0.15s ease;
}
.source-card:hover {
  border-color: #bfdbfe;
  background-color: #f8fafc;
}
</style>

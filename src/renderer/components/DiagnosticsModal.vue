<template>
  <div class="fixed inset-0 bg-black/40 grid place-items-center z-50">
    <div
      class="bg-white rounded-2xl shadow-2xl w-[760px] max-w-[94vw] h-[580px] max-h-[86vh] overflow-hidden flex flex-col"
    >
      <!-- 标题栏 -->
      <div
        class="px-5 py-3 border-b border-slate-200 flex items-center gap-2 flex-none"
      >
        <span class="font-semibold text-[15px] text-slate-800">网络自检</span>
        <span
          v-if="result"
          class="px-2 py-0.5 rounded-full text-[11px] font-medium"
          :class="errorCount ? 'bg-rose-50 text-rose-700' : warnCount ? 'bg-amber-50 text-amber-700' : 'bg-emerald-50 text-emerald-700'"
        >
          {{ errorCount ? `${errorCount} 项异常` : warnCount ? `${warnCount} 项注意` : '状态正常' }}
        </span>
        <div class="ml-auto flex items-center gap-1">
          <el-button size="small" :loading="running" @click="run">
            <el-icon class="mr-1"><Refresh /></el-icon>重新检测
          </el-button>
          <el-button text size="small" title="关闭" @click="$emit('close')">
            <el-icon><Close /></el-icon>
          </el-button>
        </div>
      </div>

      <!-- 内容区 -->
      <div class="flex-1 min-h-0 overflow-auto px-5 py-4 space-y-3">
        <div v-if="running && !result" class="py-16 text-center text-slate-400 text-[13px]">
          正在检查端口、防火墙、网卡与发现包统计…
        </div>
        <template v-else-if="result">
          <!-- 发现包统计概览 -->
          <div class="grid grid-cols-4 gap-2">
            <div class="stat-card">
              <div class="stat-label">发现包发送</div>
              <div class="stat-value">{{ result.stats.sent }}</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">发现包接收</div>
              <div class="stat-value">{{ result.stats.received }}</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">在线设备</div>
              <div class="stat-value">{{ result.stats.onlineDevices }}</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">运行时间</div>
              <div class="stat-value">{{ result.stats.uptimeSec }} 秒</div>
            </div>
          </div>

          <!-- 检查项列表 -->
          <div
            v-for="item in result.items"
            :key="item.id"
            class="border rounded-xl p-3"
            :class="itemBorder(item.status)"
          >
            <div class="flex items-center gap-2">
              <span
                class="px-1.5 py-0.5 rounded text-[11px] font-medium flex-none"
                :class="itemBadge(item.status)"
              >
                {{ statusLabel(item.status) }}
              </span>
              <span class="font-medium text-[13px] text-slate-800">{{ item.title }}</span>
              <span
                v-if="item.fixable"
                class="ml-auto text-[11px] text-blue-600 flex-none"
              >
                可一键修复
              </span>
            </div>
            <div class="text-[12px] text-slate-600 mt-1.5 whitespace-pre-wrap leading-relaxed">
              {{ item.detail }}
            </div>
            <div
              v-if="item.advice"
              class="text-[12px] text-amber-700 mt-1.5 leading-relaxed"
            >
              建议：{{ item.advice }}
            </div>
          </div>

          <!-- 环境信息 -->
          <details class="text-[12px] text-slate-500 border border-slate-200 rounded-xl px-3 py-2">
            <summary class="cursor-pointer font-medium text-slate-600">环境与版本信息</summary>
            <div class="mt-2 space-y-0.5 whitespace-pre-wrap leading-relaxed">
              {{ envText }}
            </div>
          </details>
        </template>
      </div>

      <!-- 底部操作栏 -->
      <div
        class="px-5 py-3 border-t border-slate-200 flex items-center gap-2 flex-none"
      >
        <el-button
          type="primary"
          :loading="fixing"
          :disabled="!result || !result.items.some((i) => i.fixable)"
          @click="fix"
        >
          <el-icon class="mr-1"><Tools /></el-icon>一键修复
        </el-button>
        <el-button :disabled="!result" @click="copyReport">复制报告</el-button>
        <el-button :disabled="!result" @click="exportReport">
          <el-icon class="mr-1"><Download /></el-icon>导出诊断报告
        </el-button>
        <el-button class="ml-auto" @click="$emit('close')">关闭</el-button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { ElMessage } from 'element-plus'

defineEmits(['close'])
const result = ref(null)
const running = ref(false)
const fixing = ref(false)

const errorCount = computed(() =>
  result.value ? result.value.items.filter((i) => i.status === 'error').length : 0
)
const warnCount = computed(() =>
  result.value ? result.value.items.filter((i) => i.status === 'warn').length : 0
)
const envText = computed(() => {
  if (!result.value) return ''
  const e = result.value.environment
  return [
    `系统：${e.platform} ${e.arch} ${e.osRelease} · 版本 ${e.appVersion}`,
    `程序路径：${e.execPath}`,
    `数据目录：${e.userData}`,
    `本机设备 ID：${e.selfId} · 昵称：${e.selfName}`,
    `宣告 IP：${e.lanIp} · 网卡：${e.selectedIp || '自动'} · 管理员权限：${e.admin === null ? '不适用' : e.admin ? '是' : '否'}`
  ].join('\n')
})

function statusLabel(s) {
  return { ok: '正常', warn: '注意', error: '异常', info: '提示' }[s] || s
}
function itemBorder(s) {
  return {
    ok: 'border-emerald-100 bg-emerald-50/30',
    warn: 'border-amber-200 bg-amber-50/40',
    error: 'border-rose-200 bg-rose-50/40',
    info: 'border-slate-200 bg-slate-50/50'
  }[s] || 'border-slate-200'
}
function itemBadge(s) {
  return {
    ok: 'bg-emerald-100 text-emerald-700',
    warn: 'bg-amber-100 text-amber-700',
    error: 'bg-rose-100 text-rose-700',
    info: 'bg-slate-200 text-slate-600'
  }[s] || 'bg-slate-200 text-slate-600'
}

async function run() {
  if (!window.api || !window.api.diagRun) return
  running.value = true
  try {
    result.value = await window.api.diagRun()
    if (result.value && result.value.error) {
      ElMessage.error('自检失败：' + result.value.error)
    }
  } catch (e) {
    ElMessage.error('自检失败：' + ((e && e.message) || e))
  } finally {
    running.value = false
  }
}

async function fix() {
  fixing.value = true
  try {
    const res = await window.api.diagFix()
    if (res && res.ok) {
      ElMessage.success('修复完成，正在重新检测…')
    } else {
      ElMessage.warning('部分修复未生效，请按提示手动处理')
    }
    if (res && res.hints && res.hints.length) {
      ElMessage.warning(res.hints.join('；'))
    }
    await run()
  } finally {
    fixing.value = false
  }
}

async function copyReport() {
  if (!result.value) return
  try {
    await navigator.clipboard.writeText(result.value.report || '')
    ElMessage.success('诊断报告已复制到剪贴板')
  } catch {
    ElMessage.error('复制失败，请使用「导出诊断报告」')
  }
}

async function exportReport() {
  if (!result.value) return
  try {
    const p = await window.api.diagExport(result.value.report || '')
    if (p) ElMessage.success('诊断报告已保存：' + p)
  } catch {
    ElMessage.error('导出失败')
  }
}

onMounted(run)
</script>

<style scoped>
.stat-card {
  border: 1px solid #e2e8f0;
  border-radius: 12px;
  padding: 10px 12px;
  background: #f8fafc;
}
.stat-label {
  font-size: 11px;
  color: #94a3b8;
}
.stat-value {
  font-size: 18px;
  font-weight: 600;
  color: #1e293b;
  margin-top: 2px;
}
</style>

import dgram from 'node:dgram'
import net from 'node:net'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { dialog, app } from 'electron'
import { writeFileSync } from 'node:fs'
import { listInterfaces, getLanIp, getSelectedIp, getBroadcastFor } from './lan.js'

const DISCOVERY_PORT = 41234
const SIGNAL_PORT = 41235
const FIREWALL_RULES = [
  { name: '教学伴侣 信令端口', protocol: 'TCP', localport: '41235' },
  { name: '教学伴侣 发现端口', protocol: 'UDP', localport: '41234' }
]

function runCmd(cmd, args, timeout = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && err.code,
        out: String(stdout || ''),
        err: String(stderr || '')
      })
    })
  })
}

// 试绑 UDP 端口，判断是空闲还是被其他程序占用
function probeUdp(port) {
  return new Promise((resolve) => {
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: false })
    let done = false
    const finish = (r) => {
      if (done) return
      done = true
      try {
        s.close()
      } catch {
        /* ignore */
      }
      resolve(r)
    }
    s.once('error', (e) => finish(e.code === 'EADDRINUSE' ? 'occupied' : 'error'))
    s.bind(port, '0.0.0.0', () => finish('free'))
    setTimeout(() => finish('timeout'), 1500)
  })
}

function probeTcp(port) {
  return new Promise((resolve) => {
    const s = net.createServer()
    let done = false
    const finish = (r) => {
      if (done) return
      done = true
      try {
        s.close()
      } catch {
        /* ignore */
      }
      resolve(r)
    }
    s.once('error', (e) => finish(e.code === 'EADDRINUSE' ? 'occupied' : 'error'))
    s.listen(port, '0.0.0.0', () => finish('free'))
    setTimeout(() => finish('timeout'), 1500)
  })
}

function probeTcpConnect(port, host = '127.0.0.1', timeout = 1500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port })
    let done = false
    const finish = (ok) => {
      if (done) return
      done = true
      try {
        s.destroy()
      } catch {
        /* ignore */
      }
      resolve(ok)
    }
    s.once('connect', () => finish(true))
    s.once('error', () => finish(false))
    s.setTimeout(timeout, () => finish(false))
  })
}

function isUdpBound(socket) {
  try {
    const a = socket && socket.address()
    return !!(a && a.port === DISCOVERY_PORT)
  } catch {
    return false
  }
}

function isTcpListening(signaling) {
  try {
    const srv = signaling && signaling.wss && signaling.wss._server
    return !!(srv && srv.listening)
  } catch {
    return false
  }
}

// Windows 管理员权限检测：net session 成功即为提权
async function isAdmin() {
  if (process.platform !== 'win32') return null
  const r = await runCmd('net', ['session'], 2500)
  return r.ok
}

// 解析 netsh 防火墙状态输出：中英文、空格或冒号分隔均兼容
// 中文形如「专用配置文件 设置:」「状态                                  关闭」
// 英文形如「Private Profile Settings:」「State                                 OFF」
function parseFirewallState(text) {
  const profiles = []
  let current = ''
  for (const line of String(text || '').split(/\r?\n/)) {
    const head = line.match(
      /^\s*(域|专用|公用|Domain|Private|Public)\s*(?:配置文件|Profile)?\s*(?:设置|Settings)?\s*[:：]?\s*$/i
    )
    if (head) {
      current = head[1]
      continue
    }
    const st = line.match(/^\s*(?:State|状态)\s*[:：]?\s*(ON|OFF|启用|关闭|禁用)/i)
    if (st) {
      profiles.push({ profile: current || '当前配置文件', on: /^(?:ON|启用)$/i.test(st[1]) })
      current = ''
    }
  }
  return profiles
}

// 检查防火墙规则是否存在且启用、程序路径是否指向当前 exe
// 关键：防火墙关闭时入站连接不受拦截，缺少放行规则属于正常，不应报异常
async function checkFirewall() {
  if (process.platform !== 'win32') {
    return {
      id: 'firewall',
      status: 'info',
      title: '系统防火墙规则',
      detail: '当前非 Windows 系统，无需检查 netsh 防火墙规则。',
      advice: '',
      fixable: false,
      firewallState: 'na'
    }
  }
  // 以当前生效的网络配置文件为准；读不到时退回全部配置文件
  let state = await runCmd('netsh', ['advfirewall', 'show', 'currentprofile'])
  let profiles = parseFirewallState(state.out)
  let scope = '当前配置文件'
  if (!profiles.length) {
    state = await runCmd('netsh', ['advfirewall', 'show', 'allprofiles', 'state'])
    profiles = parseFirewallState(state.out)
    scope = '全部配置文件'
  }
  const enabledProfiles = profiles.filter((p) => p.on)
  const firewallState = profiles.length ? (enabledProfiles.length ? 'on' : 'off') : 'unknown'
  const stateText =
    firewallState === 'off'
      ? `未开启（${scope}均为关闭，入站连接不受拦截）`
      : firewallState === 'on'
        ? `已开启（${enabledProfiles.map((p) => p.profile).join('、')}）`
        : '无法读取'

  if (firewallState === 'off') {
    return {
      id: 'firewall',
      status: 'ok',
      title: '系统防火墙规则',
      detail:
        `防火墙状态：${stateText}\n` +
        '当前无需放行规则；若日后开启系统防火墙，可再点击「一键修复」补加规则。',
      advice: '',
      fixable: false,
      firewallState
    }
  }

  const details = []
  let missing = 0
  let mismatch = 0
  for (const r of FIREWALL_RULES) {
    const res = await runCmd('netsh', [
      'advfirewall',
      'firewall',
      'show',
      'rule',
      `name="${r.name}"`
    ])
    const text = res.out || ''
    const found = /Rule Name:|规则名称\s*[:：]/i.test(text)
    if (!found) {
      missing++
      details.push(`${r.name}：未找到规则`)
      continue
    }
    const enabled = /Enabled:\s*Yes|已启用\s*[:：]\s*是/i.test(text)
    const program = (text.match(/(?:Program|程序)\s*[:：]\s*(.+)/i) || [])[1] || ''
    const action = /Action:\s*Allow|操作\s*[:：]\s*允许/i.test(text)
    if (!enabled || !action) {
      missing++
      details.push(`${r.name}：规则未启用或非允许`)
    } else if (
      program &&
      program.trim().replace(/^"|"$/g, '').toLowerCase() !== process.execPath.toLowerCase()
    ) {
      mismatch++
      details.push(`${r.name}：指向的程序与当前 exe 不同`)
    } else {
      details.push(`${r.name}：已放行（${r.protocol} ${r.localport}）`)
    }
  }
  // 读不到防火墙状态时保守降为「注意」，避免误报异常
  const status =
    firewallState === 'unknown'
      ? missing || mismatch
        ? 'warn'
        : 'ok'
      : missing > 0
        ? 'error'
        : mismatch > 0
          ? 'warn'
          : 'ok'
  return {
    id: 'firewall',
    status,
    title: '系统防火墙规则',
    detail: `防火墙状态：${stateText}\n` + details.join('\n'),
    advice:
      status === 'ok'
        ? ''
        : firewallState === 'unknown'
          ? '无法确认防火墙是否开启；若已开启，请点击「一键修复」添加放行规则。'
          : '点击「一键修复」可重新添加放行规则；若修复后仍未生效，请以管理员身份运行本程序后重试。',
    fixable: status !== 'ok',
    firewallState
  }
}

// 拼接纯文本诊断报告
function buildReport(result) {
  const e = result.environment
  const lines = [
    '教学伴侣 · 网络诊断报告',
    '========================================',
    `生成时间：${new Date(result.generatedAt).toLocaleString()}`,
    `系统：${e.platform} ${e.arch} ${e.osRelease}`,
    `版本：${e.appVersion}  进程：${e.pid}  管理员权限：${e.admin === null ? '不适用' : e.admin ? '是' : '否'}`,
    `程序路径：${e.execPath}`,
    `数据目录：${e.userData}`,
    `本机设备 ID：${e.selfId}  昵称：${e.selfName}`,
    `当前网卡：${e.selectedIp || '自动（全部网卡）'}  宣告 IP：${e.lanIp}`,
    `在线设备数：${e.deviceCount}`,
    '',
    '【检查项】',
    ...result.items.map(
      (it, i) =>
        `${i + 1}. [${STATUS_TEXT[it.status] || it.status}] ${it.title}\n` +
        String(it.detail || '')
          .split('\n')
          .map((s) => `   ${s}`)
          .join('\n') +
        (it.advice ? `\n   建议：${it.advice}` : '')
    ),
    '',
    '【网卡列表】',
    ...(result.interfaces.length
      ? result.interfaces.map(
          (n) =>
            `· ${n.name}  ${n.address}  掩码 ${n.netmask}  广播 ${getBroadcastFor(n.address)}`
        )
      : ['（未检测到非内部 IPv4 网卡）']),
    '',
    '【发现包统计（UDP 41234）】',
    `发送：${result.stats.sent}  接收：${result.stats.received}  hello：${result.stats.helloReceived}  bye：${result.stats.byeReceived}  错误：${result.stats.errors}`,
    `运行：${result.stats.uptimeSec} 秒  最近发送：${result.stats.lastSentAt ? new Date(result.stats.lastSentAt).toLocaleTimeString() : '无'}  最近接收：${result.stats.lastReceivedAt ? new Date(result.stats.lastReceivedAt).toLocaleTimeString() : '无'}`,
    '',
    '【排查建议】',
    '1. 确认所有电脑连在同一交换机/网段，且未开启「AP 隔离」或「访客网络」。',
    ...(result.firewallState === 'off'
      ? []
      : ['2. Windows 首次运行请允许防火墙弹窗，或以管理员身份运行后点「一键修复」。']),
    '3. 设置 → 通信网卡 中选择与教室网络对应的那块网卡。',
    '4. 若端口被其他程序占用，请关闭占用 41234/41235 的程序后重新检测。'
  ]
  return lines.join('\n')
}

const STATUS_TEXT = {
  ok: '正常',
  warn: '注意',
  error: '异常',
  info: '提示'
}

// 完整自检：端口 / 防火墙 / 网卡 / 发现包统计 / 环境
export async function runDiagnostics({ discovery, signaling, self }) {
  const items = []
  const admin = await isAdmin()
  const ifaces = listInterfaces()
  const lanIp = getLanIp()
  const selectedIp = getSelectedIp()

  // 1) UDP 41234 发现端口
  const udpBound = isUdpBound(discovery && discovery.socket)
  let udpStatus = 'ok'
  let udpDetail = '本程序已正常监听 0.0.0.0:41234（UDP 设备发现）。'
  let udpAdvice = ''
  if (!udpBound) {
    const p = await probeUdp(DISCOVERY_PORT)
    if (p === 'occupied') {
      udpStatus = 'error'
      udpDetail = 'UDP 41234 被其他程序占用，本程序无法接收局域网发现包。'
      udpAdvice = '请关闭占用该端口的程序后重新检测。'
    } else if (p === 'free') {
      udpStatus = 'error'
      udpDetail = '本程序尚未监听 UDP 41234，发现服务可能未启动成功。'
      udpAdvice = '请重启程序或切换通信网卡后重试。'
    } else {
      udpStatus = 'warn'
      udpDetail = '无法确认 UDP 41234 的占用状态。'
      udpAdvice = '请重启程序后重新检测。'
    }
  }
  items.push({
    id: 'port-udp',
    title: '发现端口 UDP 41234',
    status: udpStatus,
    detail: udpDetail,
    advice: udpAdvice,
    fixable: false
  })

  // 2) TCP 41235 信令端口
  const tcpListening = isTcpListening(signaling)
  let tcpStatus = 'ok'
  let tcpDetail = '本程序已正常监听 0.0.0.0:41235（TCP 聊天 / 文件 / 广播信令）。'
  let tcpAdvice = ''
  if (!tcpListening) {
    const p = await probeTcp(SIGNAL_PORT)
    if (p === 'occupied') {
      tcpStatus = 'error'
      tcpDetail = 'TCP 41235 被其他程序占用，聊天、文件传输与屏幕广播将无法连接。'
      tcpAdvice = '请关闭占用该端口的程序后重新检测。'
    } else if (p === 'free') {
      tcpStatus = 'error'
      tcpDetail = '本程序尚未监听 TCP 41235，信令服务可能未启动成功。'
      tcpAdvice = '请重启程序后重新检测。'
    } else {
      tcpStatus = 'warn'
      tcpDetail = '无法确认 TCP 41235 的占用状态。'
    }
  }
  items.push({
    id: 'port-tcp',
    title: '信令端口 TCP 41235',
    status: tcpStatus,
    detail: tcpDetail,
    advice: tcpAdvice,
    fixable: false
  })

  // 3) 本机信令回环连通性
  const loopback = tcpListening ? await probeTcpConnect(SIGNAL_PORT) : false
  items.push({
    id: 'loopback',
    title: '本机信令回环',
    status: loopback ? 'ok' : 'error',
    detail: loopback
      ? '可连接 127.0.0.1:41235，本机信令服务工作正常。'
      : '无法连接 127.0.0.1:41235，信令服务不可达。',
    advice: loopback ? '' : '请检查是否有安全软件拦截本机回环连接。',
    fixable: false
  })

  // 4) 防火墙规则
  const firewall = await checkFirewall()
  items.push(firewall)

  // 5) 网卡连通性
  const ifaceOk = ifaces.length > 0
  const selectedValid = !selectedIp || ifaces.some((n) => n.address === selectedIp)
  const ifaceDetail = ifaceOk
    ? ifaces
        .map(
          (n) =>
            `· ${n.name}  ${n.address}  掩码 ${n.netmask}  广播 ${getBroadcastFor(n.address)}`
        )
        .join('\n')
    : '未检测到可用的非回环 IPv4 网卡。'
  items.push({
    id: 'interfaces',
    title: '网卡与地址',
    status: !ifaceOk ? 'error' : selectedValid ? 'ok' : 'warn',
    detail:
      `宣告 IP：${lanIp}${selectedIp ? `（手动指定 ${selectedIp}）` : '（自动）'}\n` +
      ifaceDetail,
    advice: !ifaceOk
      ? '请检查网络连接。'
      : selectedValid
        ? ''
        : '所选网卡已不存在或已断开，请在「设置 → 通信网卡」切回自动或重新选择。',
    fixable: !selectedValid
  })

  // 6) 发现包收发统计
  const stats = discovery ? discovery.getStats() : {
    sent: 0,
    received: 0,
    helloReceived: 0,
    byeReceived: 0,
    errors: 0,
    startedAt: Date.now(),
    lastSentAt: 0,
    lastReceivedAt: 0,
    onlineDevices: 0,
    uptimeSec: 0
  }
  const running = stats.uptimeSec >= 15
  let statsStatus = 'info'
  let statsAdvice = ''
  if (stats.errors > 0) {
    statsStatus = 'warn'
    statsAdvice = '发现 socket 报告过错误，请查看控制台日志或重启程序。'
  } else if (running && stats.sent > 0 && stats.received === 0) {
    statsStatus = 'warn'
    statsAdvice =
      '已持续广播但未收到任何邻居包：请确认局域网内有其他运行本程序的电脑，' +
      '且两端在同一网段、防火墙已放行、未开启 AP 隔离。'
  } else if (stats.helloReceived > 0) {
    statsStatus = 'ok'
  }
  items.push({
    id: 'discovery-stats',
    title: '发现包收发',
    status: statsStatus,
    detail:
      `发送 ${stats.sent} 包 / 接收 ${stats.received} 包（hello ${stats.helloReceived}，bye ${stats.byeReceived}，错误 ${stats.errors}）\n` +
      `当前在线设备 ${stats.onlineDevices} 台，已运行 ${stats.uptimeSec} 秒`,
    advice: statsAdvice,
    fixable: false
  })

  // 7) 管理员权限提示（仅信息，不影响功能）
  if (process.platform === 'win32' && admin === false) {
    const fwOff = firewall.firewallState === 'off'
    items.push({
      id: 'admin',
      title: '运行权限',
      status: 'info',
      detail: fwOff
        ? '当前不是管理员权限运行；因系统防火墙已关闭，不影响局域网通信。'
        : '当前不是管理员权限运行，程序启动时的自动防火墙补规则会静默失败。',
      advice: fwOff
        ? ''
        : '安装器已以管理员权限添加规则；若规则缺失，请以管理员身份运行后点「一键修复」。',
      fixable: false
    })
  }

  const result = {
    ok: !items.some((i) => i.status === 'error'),
    generatedAt: Date.now(),
    firewallState: firewall.firewallState,
    environment: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      appVersion: app.getVersion(),
      execPath: process.execPath,
      pid: process.pid,
      userData: app.getPath('userData'),
      selfId: (self && self.id) || '',
      selfName: (self && self.name) || '',
      lanIp,
      selectedIp,
      deviceCount: stats.onlineDevices,
      admin
    },
    items,
    stats,
    interfaces: ifaces,
    canAutoFix: admin === true && items.some((i) => i.fixable)
  }
  result.report = buildReport(result)
  return result
}

// 一键修复：重新写入防火墙放行规则（需管理员）；端口占用与网卡问题由提示引导人工处理
export async function autoFix({
  ensureFirewallRule,
  unfixableItems = [],
  firewallState = 'unknown'
}) {
  const actions = []
  const hints = []
  if (process.platform === 'win32') {
    if (firewallState === 'off') {
      actions.push('系统防火墙已关闭，无需添加放行规则')
    } else {
      const ok = await ensureFirewallRule()
      actions.push(
        ok
          ? '已重新添加防火墙放行规则（TCP 41235 / UDP 41234）'
          : '防火墙规则添加失败（可能需要管理员权限）'
      )
    }
  }
  const portIssues = unfixableItems.filter((i) => i.id === 'port-udp' || i.id === 'port-tcp')
  if (portIssues.length) {
    hints.push('端口被其他程序占用需要手动关闭占用程序，无法自动修复')
  }
  const ifaceIssue = unfixableItems.find((i) => i.id === 'interfaces' && i.fixable)
  if (ifaceIssue) hints.push('请在「设置 → 通信网卡」中重新选择有效网卡')
  return { ok: actions.length > 0 && !actions.some((a) => a.includes('失败')), actions, hints }
}

// 导出诊断报告为 txt 文件
export async function exportReport(report) {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: '导出网络诊断报告',
    defaultPath: `教学伴侣-网络诊断-${stamp}.txt`,
    filters: [{ name: '文本文件', extensions: ['txt'] }]
  })
  if (canceled || !filePath) return null
  writeFileSync(filePath, report || '', 'utf8')
  return filePath
}

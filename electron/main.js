import {
  app,
  BrowserWindow,
  desktopCapturer,
  ipcMain,
  dialog,
  shell,
  Menu,
  Tray,
  clipboard,
  nativeImage,
  screen
} from 'electron'
import { join, extname, basename } from 'node:path'
import os from 'node:os'
import {
  readFileSync,
  writeFileSync,
  unlinkSync,
  createWriteStream,
  mkdirSync,
  renameSync,
  existsSync,
  statSync,
  readdirSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import {
  listAvDevices,
  startRecording,
  stopRecording,
  killRecording,
  isRecording,
  isActive,
  pauseRecording,
  resumeRecording,
  onLevel
} from './recorder.js'
import {
  LanDiscovery,
  getLanIp,
  getSelectedIp,
  setSelectedIp,
  listInterfaces
} from './lan.js'
import { Signaling } from './signaling.js'
import { getAppIcon } from './icon.js'
import { createPersistence } from './persist.js'
import { setupAutoUpdater } from './updater.js'
import { runDiagnostics, autoFix, exportReport } from './diagnostics.js'

// CJS 环境下 __dirname 为内置全局，无需自行定义
const DIST = join(__dirname, '../renderer')
const RENDERER_DEV_URL = process.env.ELECTRON_RENDERER_URL

const SIGNAL_PORT = 41235
const CHUNK_SIZE = 24 * 1024 // base64 前的二进制分片大小

let win = null
let tray = null
let forceQuit = false
const trayIcon = getAppIcon()
// 本机设备 ID：必须跨重启保持稳定！
// 若每次启动都换新 ID，对端会认为「你」变成了一台全新设备，旧的那条记录会永久
// 残留在双方联系人表里 —— 表现为联系人列表出现大量同名重复项。
// 因此启动时从 userData 目录读写一个固定 ID（见 loadOrCreateSelfId）。
let SELF_ID = ''
let myName = ''
let myAvatar = ''
let discovery = null
let signaling = null
let persist = null // 本地持久化后端（SQLite 或 JSON 文件）
// 窗口位置 / 全屏状态记忆（跨重启、跨多显示器，持久化在 kv 表 ui_state）
let uiState = { mainBounds: null, viewerBounds: null, viewerFullscreen: false }

// 允许 Electron 在无用户手势时自动播放音频（收到新消息的提示音）
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

// 窗口捕获稳定性：Chromium 会把被遮挡/不可见的窗口判定为"无需绘制"，
// 导致 Windows Graphics Capture 单窗口取帧失败
// (wgc_capture_session: ProcessFrame failed, using existing frame: 0x80004005)。
// 关闭该遮挡优化，使被遮挡的窗口仍可正常采集。
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')

// ===== 文件传输状态 =====
// 接收中：fileId -> { stream, tmp, destPath, received, total, convId, groupId, fromName, name, size, mime }
// 接收方中途取消的记录 fileId（发送方据此停发剩余分片）
const cancelledFiles = new Set()
const fileRecv = new Map()
// 发送端：已发出「传输请求」、等待对方确认的文件 fileId -> spec
//   spec = { fileId, ips, file, convId, groupId, granted:Set<ip>, rejectedCount }
const pendingOut = new Map()
// 接收端：收到的「传输请求」（等待本端确认接收）fileId -> info
const pendingIn = new Map()
// 接收端：用户在「另存为」中预先选定的落盘路径 fileId -> absolutePath
const preRecvDest = new Map()
// 发送进度累计：fileId -> { perIp, granted, done }
const sendState = new Map()

// ===== 学生端「屏幕广播」独立观看窗口 =====
let broadcastWin = null
// 观看窗口关闭的原因，随 'closed' 事件一并传给主窗口（见 createBroadcastWindow）
let closeReason = ''

// ===== 多显示器与窗口状态记忆 =====
function loadUiState() {
  if (!persist) return
  try {
    const saved = persist.getKV('ui_state', null)
    if (saved && typeof saved === 'object') uiState = { ...uiState, ...saved }
  } catch {
    /* ignore */
  }
}

function saveUiState() {
  if (!persist) return
  try {
    persist.setKV('ui_state', uiState)
  } catch {
    /* ignore */
  }
}

// 校验已保存的窗口位置：优先原显示器，若该显示器已拔掉则回退到与之重叠最多的显示器，
// 并把坐标 clamp 到工作区内，避免窗口跑到屏幕外「找不到」。
function safeBoundsForDisplay(saved, fallbackW, fallbackH) {
  if (!saved || !Number.isFinite(saved.x) || !Number.isFinite(saved.y)) return null
  const displays = screen.getAllDisplays() || []
  if (!displays.length) return null
  let display = displays.find((d) => d.id === saved.displayId)
  if (!display) {
    const w = saved.width || fallbackW
    const h = saved.height || fallbackH
    let best = 0
    for (const d of displays) {
      const a = d.workArea
      const inter =
        Math.max(0, Math.min(saved.x + w, a.x + a.width) - Math.max(saved.x, a.x)) *
        Math.max(0, Math.min(saved.y + h, a.y + a.height) - Math.max(saved.y, a.y))
      if (inter > best) {
        best = inter
        display = d
      }
    }
  }
  if (!display) display = screen.getPrimaryDisplay()
  const a = display.workArea
  const width = Math.min(Math.max(saved.width || fallbackW, 600), a.width)
  const height = Math.min(Math.max(saved.height || fallbackH, 400), a.height)
  const x = Math.min(Math.max(saved.x, a.x), a.x + a.width - width)
  const y = Math.min(Math.max(saved.y, a.y), a.y + a.height - height)
  return { x, y, width, height, displayId: display.id, maximized: !!saved.maximized }
}

function currentBounds(winObj) {
  const b = winObj.getBounds()
  let displayId = null
  try {
    displayId = screen.getDisplayMatching(b).id
  } catch {
    /* ignore */
  }
  return { ...b, displayId, maximized: winObj.isMaximized() }
}

const boundsTimers = {}
function watchWindowBounds(winObj, key, skipFullscreen = false) {
  if (!winObj) return
  const save = () => {
    if (!winObj || winObj.isDestroyed()) return
    if (skipFullscreen && winObj.isFullScreen()) return
    uiState[key] = currentBounds(winObj)
    saveUiState()
  }
  const schedule = () => {
    clearTimeout(boundsTimers[key])
    boundsTimers[key] = setTimeout(save, 400)
  }
  winObj.on('resize', schedule)
  winObj.on('move', schedule)
  winObj.on('maximize', schedule)
  winObj.on('unmaximize', schedule)
  winObj.on('enter-full-screen', schedule)
  winObj.on('leave-full-screen', schedule)
  winObj.on('close', () => {
    clearTimeout(boundsTimers[key])
    save()
  })
}

// 定位打包内置头像目录：dev 在 app.getAppPath()/assets/avatar，
// 打包后由 extraResources 放在 resources/assets/avatar。
function avatarDir() {
  const candidates = [
    join(app.getAppPath(), 'assets', 'avatar'),
    join(__dirname, '../../assets/avatar'),
    join(__dirname, '../assets/avatar'),
    join(process.resourcesPath || '', 'assets', 'avatar')
  ]
  for (const p of candidates) {
    try {
      if (p && existsSync(p) && statSync(p).isDirectory()) return p
    } catch {
      /* 尝试下一个候选路径 */
    }
  }
  return null
}

function createWindow() {
  const saved = safeBoundsForDisplay(uiState.mainBounds, 1180, 760)
  win = new BrowserWindow({
    width: saved ? saved.width : 1180,
    height: saved ? saved.height : 760,
    ...(saved ? { x: saved.x, y: saved.y } : {}),
    minWidth: 900,
    minHeight: 600,
    title: '教学伴侣',
    frame: false, // 无边框窗口，标题栏由 Web 自绘
    icon: trayIcon,
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  if (saved && saved.maximized) win.maximize()
  watchWindowBounds(win, 'mainBounds')
  if (RENDERER_DEV_URL) win.loadURL(RENDERER_DEV_URL)
  else win.loadFile(join(DIST, 'index.html'))
  // 关闭时不真正退出，而是最小化到托盘（仅托盘菜单「退出」才真正退出）
  win.on('close', (e) => {
    if (!forceQuit) {
      e.preventDefault()
      if (win) {
        win.setSkipTaskbar(true)
        win.hide()
      }
    }
  })
  win.on('closed', () => {
    win = null
  })
}

// 从托盘恢复窗口
function showWindow() {
  if (!win) createWindow()
  win.setSkipTaskbar(false)
  win.show()
  win.focus()
}

// ===== 退出确认：避免误中断进行中的任务 =====
// 广播状态只存在于渲染层（store.broadcast.teacherActive），主进程看不到，
// 因此由渲染层在状态变化时通过 activity:report 主动上报。
let broadcastActive = false
let quitting = false

// 汇总当前正在进行、会被退出打断的任务
function collectActiveTasks() {
  const tasks = []
  // 录屏（ffmpeg 子进程，含已暂停但会话未结束的情况）
  try {
    if (isActive()) tasks.push('正在录屏')
  } catch {
    /* ignore */
  }
  // 文件接收：正在收 / 等本端点确认
  if (fileRecv.size > 0) tasks.push(`正在接收文件（${fileRecv.size} 个）`)
  if (pendingIn.size > 0) {
    tasks.push(`有 ${pendingIn.size} 个文件等待你确认接收`)
  }
  // 文件发送：已发请求且对方已确认、还没发完（sendState 会在发完后删除）
  let sending = 0
  for (const fileId of sendState.keys()) {
    const spec = pendingOut.get(fileId)
    if (spec && spec.granted && spec.granted.size > 0) sending++
  }
  if (sending > 0) tasks.push(`正在发送文件（${sending} 个）`)
  // 屏幕广播（渲染层上报）
  if (broadcastActive) tasks.push('正在屏幕广播')
  return tasks
}

// 真正的退出动作（确认通过后或本来就没有任务时调用）
function doQuit() {
  quitting = true
  forceQuit = true
  // 录屏中的 ffmpeg 子进程：不杀会残留进程，并继续写出残缺的 mp4
  try {
    if (killRecording()) console.log('[quit] 已终止录屏进程（ffmpeg）')
  } catch {
    /* ignore */
  }
  try {
    if (discovery) discovery.destroy()
  } catch {
    /* ignore */
  }
  try {
    if (signaling) signaling.destroy()
  } catch {
    /* ignore */
  }
  app.quit()
}

// 退出入口：有任务在跑时先弹确认框
async function confirmAndQuit() {
  if (quitting) return
  const tasks = collectActiveTasks()
  if (tasks.length > 0) {
    // 窗口可能已最小化到托盘，先拉回来，否则确认框会藏在后面看不见
    showWindow()
    if (win) {
      try {
        win.focus()
      } catch {
        /* ignore */
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    const opts = {
      type: 'warning',
      buttons: ['取消', '仍然退出'],
      defaultId: 0,
      cancelId: 0,
      title: '确认退出',
      message: `当前有 ${tasks.length} 项任务正在进行`,
      detail:
        `· ${tasks.join('\n· ')}\n\n` +
        '退出会立即中断上述任务，文件可能无法完整送达。'
    }
    const res = win
      ? await dialog.showMessageBox(win, opts)
      : await dialog.showMessageBox(opts)
    // 只认第二项「仍然退出」
    if (res.response !== 1) return
  }
  doQuit()
}

// 学生端「屏幕广播」独立观看窗口。
// 主窗口只做控制（谁在播、加入 / 离开），老师画面在这里单独开一个大窗展示，
// 避免挤在右侧小面板里细节看不清。
// 注意：学生端的 WebRTC 握手（offer / ice / bye）都路由到这个窗口处理。
function createBroadcastWindow(info = {}) {
  if (broadcastWin && !broadcastWin.isDestroyed()) {
    broadcastWin.show()
    broadcastWin.focus()
    return broadcastWin
  }
  const saved = safeBoundsForDisplay(uiState.viewerBounds, 1280, 740)
  broadcastWin = new BrowserWindow({
    width: saved ? saved.width : 1280,
    height: saved ? saved.height : 740,
    ...(saved ? { x: saved.x, y: saved.y } : {}),
    minWidth: 640,
    minHeight: 420,
    title: info.name ? `${info.name} 的屏幕广播` : '屏幕广播',
    icon: trayIcon,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  // 恢复上次观看窗口的位置 / 显示器 / 全屏状态
  watchWindowBounds(broadcastWin, 'viewerBounds', true)
  // 窗口级全屏（Electron setFullScreen）与 DOM Fullscreen API 不一定同步，
  // 由主进程直接监听全屏事件来记忆，最可靠
  broadcastWin.on('enter-full-screen', () => {
    uiState.viewerFullscreen = true
    saveUiState()
  })
  broadcastWin.on('leave-full-screen', () => {
    uiState.viewerFullscreen = false
    saveUiState()
  })
  if (uiState.viewerFullscreen) {
    try {
      broadcastWin.setFullScreen(true)
    } catch {
      /* ignore */
    }
  }
  // 通过 query 把老师信息带进渲染层，供窗口自行完成「请求推流 → 收流」的握手
  const query = {
    broadcast: '1',
    tid: info.id || '',
    tip: info.ip || '',
    tname: info.name || ''
  }
  if (RENDERER_DEV_URL) {
    const url = new URL(RENDERER_DEV_URL)
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
    broadcastWin.loadURL(url.toString())
  } else {
    broadcastWin.loadFile(join(DIST, 'index.html'), { query })
  }
  broadcastWin.on('closed', () => {
    broadcastWin = null
    // 通知主窗口：区分「学生自己关掉了观看窗口」与「老师停播」——
    // 前者要保留学生身份（主窗口仍显示「重新打开观看窗口」），后者才彻底退出。
    if (win) win.webContents.send('lan:broadcast-closed', { reason: closeReason })
    closeReason = ''
  })
  return broadcastWin
}

// reason: 'closed'（学生手动关窗，默认） | 'teacher-stopped'（老师停播） | 'leave'（主动离开广播）
function closeBroadcastWindow(reason = 'closed') {
  const w = broadcastWin
  if (!w || w.isDestroyed()) {
    // 窗口已不存在也要把状态同步给主窗口，否则主窗口会一直以为窗口还开着
    broadcastWin = null
    if (win) win.webContents.send('lan:broadcast-closed', { reason })
    return
  }
  closeReason = reason
  broadcastWin = null
  try {
    w.close()
  } catch {
    /* ignore */
  }
}

// ===== 录屏悬浮控制球 =====
// 一个透明无边框、常驻置顶的小窗口，录屏时浮在屏幕上显示时长，
// 鼠标悬停展开「暂停 / 停止」按钮。关键点：setContentProtection(true) 把本窗口
// 排除在屏幕捕获（gdigrab / ddagrab）之外，否则球会被自己录进视频里。
let floatWin = null

function createFloatWindow() {
  if (floatWin && !floatWin.isDestroyed()) {
    floatWin.show()
    floatWin.focus()
    return floatWin
  }
  floatWin = new BrowserWindow({
    width: 248,
    height: 80,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  // 排除屏幕捕获：避免悬浮球被录屏录进去
  try {
    floatWin.setContentProtection(true)
  } catch {
    /* ignore */
  }
  floatWin.setAlwaysOnTop(true, 'screen-saver')
  floatWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  const query = { float: 'recorder' }
  if (RENDERER_DEV_URL) {
    const url = new URL(RENDERER_DEV_URL)
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
    floatWin.loadURL(url.toString())
  } else {
    floatWin.loadFile(join(DIST, 'index.html'), { query })
  }
  // 默认放在主屏右上角：窗口右边缘贴屏幕右、顶部贴顶，
  // 小球固定在窗口右侧，故小球严格位于屏幕右上角（方案 B）。
  try {
    const disp = screen.getPrimaryDisplay()
    const b = disp.workAreaSize
    floatWin.setPosition(Math.max(0, b.width - 248), 0)
  } catch {
    /* ignore */
  }
  floatWin.on('closed', () => {
    floatWin = null
  })
  return floatWin
}

function closeFloatWindow() {
  const w = floatWin
  floatWin = null
  if (w && !w.isDestroyed()) {
    try {
      w.destroy()
    } catch {
      /* ignore */
    }
  }
}

function selfInfo() {
  return {
    id: SELF_ID,
    // host：电脑设备名，作为“这台电脑”的稳定可读标识（与昵称、IP 无关）
    host: os.hostname(),
    name: myName,
    ip: getLanIp(),
    port: SIGNAL_PORT,
    avatar: myAvatar
  }
}

// 文件名去重：若已存在则追加 (n)
function uniqueName(dir, name) {
  const ext = extname(name)
  const base = basename(name, ext)
  let candidate = join(dir, name)
  let n = 1
  while (existsSync(candidate)) {
    candidate = join(dir, `${base} (${n})${ext}`)
    n++
  }
  return candidate
}

// 根据扩展名推断 MIME（聊天内联显示图片、判断文件卡片形态都要用）
const MIME_MAP = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml'
}
function mimeOf(p) {
  const ext = extname(p || '').replace(/^\./, '').toLowerCase()
  return MIME_MAP[ext] || 'application/octet-stream'
}

// 尽力而为地放行本程序入站端口（先删后加，幂等、指向当前 exe）：
//   · TCP 41235：聊天 / 文件 / WebRTC 信令服务端口（含文件传输反向 accept）。
//   · UDP 41234：局域网设备发现（hello/bye 广播）。Windows 在 Public 网络配置下
//     默认拦截入站，若不单独放行，会出现「一端看得见另一端、另一端看不见」的
//     单向在线 + 单向发不出消息的现象。
// 安装器已以管理员权限加好规则；这里再补一道：开发模式或已安装但未走安装器的副本，
// 若以管理员运行也能自动补上。非管理员时 netsh 会静默失败，不阻塞启动、无副作用。
// 返回 Promise<boolean>：启动时火忘式调用，网络自检「一键修复」则等待结果
function ensureFirewallRule() {
  if (process.platform !== 'win32') return Promise.resolve(false)
  const rules = [
    { name: '教学伴侣 信令端口', protocol: 'TCP', localport: '41235' },
    { name: '教学伴侣 发现端口', protocol: 'UDP', localport: '41234' }
  ]
  const apply = (r) =>
    new Promise((resolve) => {
      const nameArg = `name="${r.name}"`
      const addArgs = [
        'advfirewall',
        'firewall',
        'add',
        'rule',
        nameArg,
        'dir=in',
        'action=allow',
        `protocol=${r.protocol}`,
        `localport=${r.localport}`,
        `program="${process.execPath}"`
      ]
      try {
        execFile('netsh', ['advfirewall', 'firewall', 'delete', 'rule', nameArg], () => {
          execFile('netsh', addArgs, (err) => resolve(!err))
        })
      } catch {
        resolve(false)
      }
    })
  return Promise.all(rules.map(apply)).then((rs) => rs.every(Boolean))
}

// 接收端：处理文件相关消息。
// 与旧实现的关键差异：对端先发 offer（仅元信息），本端弹「接收 / 另存为」，
// 用户确认后回 accept，对端才开始分片传输 —— 避免未经同意就被灌文件。
function handleFileMessage(msg) {
  const fromIp = msg._from

  // 会话 id 归一化：本端 messages 以「对端设备 id」（单聊）或 groupId（群聊）为键。
  // 对端发来的 convId 是「对端的会话键」——单聊时它等于本端设备 id，若直接使用会把
  // 文件卡片写进本端自己的会话桶，对方界面上什么都看不到。这里统一改正：
  //   群聊 -> groupId；单聊 -> 发送方设备 id（msg.from），兜底用来源 IP。
  if (msg.groupId) {
    msg.convId = msg.groupId
  } else if (msg.from) {
    msg.convId = msg.from
  }

  // 1) 传输请求：登记待确认状态，交给渲染层询问用户
  if (msg.action === 'offer') {
    pendingIn.set(msg.fileId, {
      fileId: msg.fileId,
      convId: msg.convId,
      groupId: msg.groupId || null,
      name: msg.name,
      size: msg.size,
      mime: msg.mime,
      total: msg.total || 0,
      fromIp,
      from: msg.from,
      fromName: msg.fromName || '对方'
    })
    if (win) {
      win.webContents.send('lan:file-offer', {
        fileId: msg.fileId,
        name: msg.name,
        size: msg.size,
        mime: msg.mime,
        total: msg.total || 0,
        convId: msg.convId,
        groupId: msg.groupId || null,
        from: msg.from,
        fromName: msg.fromName || '对方',
        fromAvatar: msg.fromAvatar || '',
        awaiting: true
      })
    }
    return
  }

  // 2) 对方同意接收：开始真正的分片传输
  if (msg.action === 'accept') {
    startFileTransfer(msg.fileId, fromIp)
    return
  }

  // 3) 对方拒绝接收
  if (msg.action === 'reject') {
    const spec = pendingOut.get(msg.fileId)
    if (!spec) return
    spec.rejectedCount = (spec.rejectedCount || 0) + 1
    // 所有目标都拒绝且无人同意 → 通知发送方「对方已拒绝」
    if (spec.granted.size === 0 && spec.rejectedCount >= spec.ips.length) {
      pendingOut.delete(msg.fileId)
      sendState.delete(msg.fileId)
      if (win) {
        win.webContents.send('lan:file-rejected', {
          fileId: msg.fileId,
          convId: spec.convId,
          groupId: spec.groupId
        })
      }
    }
    return
  }

  // 4) 接收方中途取消：立刻停止发送剩余分片
  if (msg.action === 'cancel') {
    cancelledFiles.add(msg.fileId)
    // 稍后清理，避免同 fileId 长期残留
    setTimeout(() => cancelledFiles.delete(msg.fileId), 60000)
    if (win) {
      win.webContents.send('lan:file-cancelled', {
        fileId: msg.fileId,
        convId: msg.convId || (pendingOut.get(msg.fileId) || {}).convId
      })
    }
    return
  }

  if (msg.action !== 'chunk') return

  let rec = fileRecv.get(msg.fileId)
  if (!rec) {
    // 「另存为」时用户已选定目标路径，直接写入该路径；
    // 否则先写临时文件，全部收齐后再挪到「下载/教学伴侣」目录。
    const destPath = preRecvDest.get(msg.fileId) || null
    const tmp = join(app.getPath('temp'), `lanfile-${msg.fileId}.part`)
    rec = {
      stream: createWriteStream(destPath || tmp),
      tmp,
      destPath,
      // 记录来源，接收方取消时要据此通知发送方停发
      fromIp: msg._from,
      received: 0,
      total: msg.total || 1,
      convId: msg.convId,
      groupId: msg.groupId,
      fromName: msg.fromName || '对方',
      name: msg.name,
      size: msg.size,
      mime: msg.mime
    }
    fileRecv.set(msg.fileId, rec)
    preRecvDest.delete(msg.fileId)
    // 通知渲染层「文件开始到达」。
    // 普通文件此前已通过 lan:file-offer 在聊天区建过卡片，这里只需把状态从
    // 「待接收」切到「接收中」；而图片等免确认直传的场景没有 offer 事件，
    // 就靠这条通知在聊天区即时新建消息 —— 否则接收方界面会毫无反应。
    if (win) {
      win.webContents.send('lan:file-incoming', {
        fileId: msg.fileId,
        name: msg.name,
        size: msg.size,
        mime: msg.mime,
        total: msg.total || 1,
        convId: msg.convId,
        groupId: msg.groupId,
        from: msg.from,
        fromName: rec.fromName,
        fromAvatar: msg.fromAvatar || ''
      })
    }
  }
  rec.stream.write(Buffer.from(msg.data, 'base64'))
  rec.received++
  if (win) {
    win.webContents.send('lan:file-progress', {
      fileId: msg.fileId,
      received: rec.received,
      total: rec.total
    })
  }
  if (rec.received >= rec.total) {
    rec.stream.end(() => {
      let finalPath = rec.destPath
      if (!finalPath) {
        const dir = join(app.getPath('downloads'), '教学伴侣')
        mkdirSync(dir, { recursive: true })
        finalPath = uniqueName(dir, msg.name)
        try {
          renameSync(rec.tmp, finalPath)
        } catch {
          /* 跨盘符 rename 失败兜底：直接读临时文件复制 */
          try {
            const buf = readFileSync(rec.tmp)
            writeFileSync(finalPath, buf)
            unlinkSync(rec.tmp)
          } catch {
            /* ignore */
          }
        }
      }
      fileRecv.delete(msg.fileId)
      if (win) {
        win.webContents.send('lan:file-done', {
          fileId: msg.fileId,
          name: msg.name,
          size: msg.size,
          mime: msg.mime || mimeOf(finalPath),
          path: finalPath,
          convId: msg.convId,
          groupId: msg.groupId,
          from: msg.from,
          fromName: rec.fromName,
          ts: Date.now()
        })
      }
    })
  }
}

// 免确认直发（图片）：不等对方点「接收」，立即开始分片传输。
// 接收端在收到第一片时会自行补出消息（见 handleFileMessage 里的 lan:file-incoming）。
async function directSend(spec) {
  const perIp = Math.max(1, Math.ceil((spec.file.size || 0) / CHUNK_SIZE))
  // 仍登记到 pendingOut：便于 startFileTransfer / reject 等既有逻辑复用同一份结构
  pendingOut.set(spec.fileId, {
    fileId: spec.fileId,
    ips: spec.ips,
    file: spec.file,
    convId: spec.convId,
    groupId: spec.groupId || null,
    granted: new Set(spec.ips),
    rejectedCount: 0
  })
  sendState.set(spec.fileId, { perIp, granted: spec.ips.length, done: 0 })
  if (win) {
    win.webContents.send('lan:file-send-start', {
      fileId: spec.fileId,
      convId: spec.convId,
      groupId: spec.groupId,
      name: spec.file.name,
      size: spec.file.size
    })
  }
  await sendFileToIps(
    spec.ips,
    spec.file,
    spec.fileId,
    spec.convId,
    spec.groupId || null
  )
  pendingOut.delete(spec.fileId)
  sendState.delete(spec.fileId)
  if (win) {
    win.webContents.send('lan:file-send-done', {
      fileId: spec.fileId,
      convId: spec.convId
    })
  }
}

// 发送端：把待发文件登记为「待确认」，并给每个目标发一条只含元信息的传输请求。
// 真正的数据要等对方回 accept（见 startFileTransfer）才发送。
function queueFileSend(spec) {
  const perIp = Math.max(1, Math.ceil((spec.file.size || 0) / CHUNK_SIZE))
  pendingOut.set(spec.fileId, {
    fileId: spec.fileId,
    ips: spec.ips,
    file: spec.file,
    convId: spec.convId,
    groupId: spec.groupId || null,
    granted: new Set(),
    rejectedCount: 0
  })
  sendState.set(spec.fileId, { perIp, granted: 0, done: 0 })
  for (const ip of spec.ips) {
    signaling.send(ip, {
      type: 'file',
      action: 'offer',
      fileId: spec.fileId,
      convId: spec.convId,
      groupId: spec.groupId || null,
      name: spec.file.name,
      size: spec.file.size,
      mime: spec.file.mime,
      total: perIp,
      from: SELF_ID,
      fromName: myName,
      fromAvatar: myAvatar
    })
  }
}

// 收到对端 accept 后：为该目标启动传输（群发场景下各自确认、各自启动）
async function startFileTransfer(fileId, ip) {
  const spec = pendingOut.get(fileId)
  if (!spec || !ip) return
  if (spec.granted.has(ip)) return
  spec.granted.add(ip)
  const st = sendState.get(fileId)
  if (st) st.granted = spec.granted.size
  // 首个目标确认时通知渲染层：文件从「等待对方接收」转为「发送中」
  if (spec.granted.size === 1 && win) {
    win.webContents.send('lan:file-send-start', {
      fileId,
      convId: spec.convId,
      groupId: spec.groupId,
      name: spec.file.name,
      size: spec.file.size
    })
  }
  await sendFileToIps([ip], spec.file, fileId, spec.convId, spec.groupId)
  if (spec.granted.size >= spec.ips.length) {
    pendingOut.delete(fileId)
    sendState.delete(fileId)
    if (win) win.webContents.send('lan:file-send-done', { fileId, convId: spec.convId })
  }
}

// 发送端底层：读文件 -> base64 分片 -> 逐个目标 IP 发送（同连接内连续发送）
async function sendFileToIps(ips, file, fileId, convId, groupId) {
  let buf
  try {
    buf = readFileSync(file.path)
  } catch {
    return false
  }
  const total = Math.max(1, Math.ceil(buf.length / CHUNK_SIZE))
  const mk = (i) => ({
    type: 'file',
    action: 'chunk',
    fileId,
    convId,
    groupId,
    name: file.name,
    size: file.size,
    mime: file.mime,
    from: SELF_ID,
    fromName: myName,
    fromAvatar: myAvatar,
    index: i,
    total,
    data: buf.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE).toString('base64')
  })
  const payloads = []
  for (let i = 0; i < total; i++) payloads.push(mk(i))
  for (const ip of ips) {
    await signaling.sendChunks(ip, payloads, () => {
      const st = sendState.get(fileId)
      if (!st) return
      st.done++
      if (win) {
        win.webContents.send('lan:file-send-progress', {
          fileId,
          done: st.done,
          // 分母随「已确认接收」的目标数动态增长，保证最终能到 100%
          total: Math.max(1, st.perIp * Math.max(1, st.granted))
        })
      }
    }, () => cancelledFiles.has(fileId))
  }
  // 接收方已取消：不再发「传输完成」，直接结束
  if (cancelledFiles.has(fileId)) return false
  // 通知接收端：本次传输的分片已全部发出
  for (const ip of ips) {
    signaling.send(ip, {
      type: 'file',
      action: 'done',
      fileId,
      convId,
      groupId,
      name: file.name
    })
  }
  return true
}

// 读取或创建本机稳定设备 ID（持久化到 userData/self-id.txt）
function loadOrCreateSelfId(userDataDir) {
  const f = join(userDataDir, 'self-id.txt')
  try {
    if (existsSync(f)) {
      const v = readFileSync(f, 'utf8').trim()
      if (v) return v
    }
  } catch {
    /* ignore */
  }
  const id = randomUUID()
  try {
    mkdirSync(userDataDir, { recursive: true })
    writeFileSync(f, id, 'utf8')
  } catch (e) {
    console.warn('[id] 无法写入 self-id.txt，本次将使用临时 ID：', (e && e.message) || e)
  }
  return id
}

app.whenReady().then(async () => {
  // 去掉 Electron 自带菜单栏
  Menu.setApplicationMenu(null)

  // 本机稳定设备 ID + 默认昵称（必须在建发现/信令服务之前就绪）
  SELF_ID = loadOrCreateSelfId(app.getPath('userData'))
  myName = '用户-' + SELF_ID.slice(0, 4)
  console.log('[id] 本机设备 ID：', SELF_ID)

  // 初始化本地持久化（node-sqlite3-wasm 单后端）。
  // 失败时不静默降级 —— 直接弹窗告知用户，否则会出现
  // 「聊天记录 / 联系人 / 设置看着正常，实际每次重启都丢」的假象。
  try {
    persist = await createPersistence(app.getPath('userData'))
  } catch (e) {
    const reason = (e && e.message) || String(e)
    console.error('[persist] 初始化失败：', reason)
    dialog.showErrorBox(
      '本地数据初始化失败',
      [
        '无法打开本地数据库，聊天记录、联系人和设置将无法保存。',
        '',
        `原因：${reason}`,
        '',
        '数据库文件：',
        join(app.getPath('userData'), 'lan-chat.db'),
        '',
        '请确认该目录可写；若文件已损坏，可将其改名备份后重新启动',
        '（注意：改名后历史数据将不再显示）。',
      ].join('\n')
    )
  }

  // 自动更新：传入窗口 getter（窗口可由托盘恢复重建，故用函数取值）
  // 与 cleanupBeforeUpdate：点「立即重启安装」时先把占资源的子进程/连接全部收掉，
  // 否则安装器会检测到"程序还在运行"并要求用户手动关闭。
  setupAutoUpdater(() => win, cleanupBeforeUpdate)

  // 恢复窗口位置 / 多显示器记忆（必须在 createWindow 之前）
  loadUiState()

  createWindow()

  // 系统托盘：最小化后驻留右下角，仅右键菜单「退出」真正退出
  tray = new Tray(trayIcon)
  tray.setToolTip('教学伴侣')
  tray.on('click', () => showWindow())
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示窗口', click: () => showWindow() },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          confirmAndQuit()
        }
      }
    ])
  )

  const self = {
    id: SELF_ID,
    name: myName,
    port: SIGNAL_PORT,
    role: 'user',
    avatar: myAvatar
  }

  // 1) 局域网发现
  discovery = new LanDiscovery(self)
  discovery.on('update', (list) => {
    if (win) win.webContents.send('lan:devices', list)
  })
  discovery.on('error', (err) => console.error('[lan] error', err))
  // 反向在线推送：本机一旦通过 UDP 发现某对端，就主动用 TCP 41235 推一条「我在线」给它。
  // 这样即便对端 UDP 入站被防火墙挡（收不到我的 UDP hello），也能经由这条 TCP 连接
  // 学到我的 IP，从而把我标为在线、并能在 devices 里拿到 IP 回消息。无需改防火墙、无需先发消息。
  // 每条对端最多每 8s 推一次，避免 hello 每 3s 触发过多连接。
  const _lastPresence = new Map()
  discovery.on('peer-seen', (peer) => {
    if (!peer || !peer.ip || !peer.id || peer.id === SELF_ID) return
    const now = Date.now()
    const last = _lastPresence.get(peer.id) || 0
    if (now - last < 8000) return
    _lastPresence.set(peer.id, now)
    signaling.send(peer.ip, {
      type: 'presence',
      id: SELF_ID,
      name: self.name,
      host: os.hostname(),
      avatar: self.avatar,
      port: SIGNAL_PORT
    })
  })

  // 2) 聊天 + 信令服务
  signaling = new Signaling(self)
  signaling.on('message', (msg) => {
    // 通过 TCP 信令反推对端在线状态与 IP：即便 UDP 发现被防火墙挡住，只要对方
    // 主动连过本机（发消息 / 文件 / 信令），本机就能学到它的 IP，从而把对方标记为
    // 在线并在 devices 中拿到 IP 以便回消息。这是发现失败时的兜底，避免「看得见
    // 对方却发不出消息 / 对方头像一直是灰的」。
    if (discovery && msg && msg.from && msg._from) {
      discovery.notePeer({
        id: msg.from,
        ip: msg._from,
        name: msg.fromName,
        port: SIGNAL_PORT
      })
    }
    if (msg.type === 'file') {
      // 文件消息与窗口是否存在无关，先处理以免主窗口隐藏时丢包
      handleFileMessage(msg)
      return
    }
    if (msg.type === 'signal') {
      const kind = msg.payload && msg.payload.kind
      // 学生端的 WebRTC 握手（offer / ice / bye）与老师端指令（notice / kick）
      // 交给独立观看窗口处理；其余（request / leave / answer / viewer-status）给主窗口
      if (
        broadcastWin &&
        !broadcastWin.isDestroyed() &&
        ['offer', 'ice', 'bye', 'notice', 'kick'].includes(kind)
      ) {
        broadcastWin.webContents.send('lan:signal', msg)
      } else if (win) {
        win.webContents.send('lan:signal', msg)
      }
      return
    }
    if (!win) return
    if (msg.type === 'chat') win.webContents.send('lan:chat', msg)
    else if (msg.type === 'group') win.webContents.send('lan:group', msg)
  })
  signaling.on('error', (err) => console.error('[signal] error', err))

  // 尽力而为地放行本程序 TCP 41235 入站（详见 build/installer.nsh 的说明）。
  // 文件传输时接收方回传的 accept 是【反向入站】到发送方该端口，若被 Windows 防火墙
  // 拦截，发送方收不到 accept、永不开始分片，接收方进度条卡 0%。安装器已以管理员权限
  // 加好规则；这里再补一道：开发模式或已安装但未走安装器的副本，若以管理员运行也能自动补上。
  // 非管理员时 netsh 会静默失败，不阻塞启动、无副作用。
  ensureFirewallRule()

  // 3) renderer -> main IPC 桥接
  ipcMain.handle('self:info', () => selfInfo())

  // 当前应用版本号（设置「关于」页展示用），取自 package.json 的 version
  ipcMain.handle('getAppVersion', () => app.getVersion())

  ipcMain.handle('self:setName', (_, name) => {
    if (typeof name === 'string' && name.trim()) {
      myName = name.trim().slice(0, 24)
      if (discovery) discovery.self.name = myName
    }
    return myName
  })

  ipcMain.handle('self:setAvatar', (_, avatar) => {
    myAvatar = avatar || ''
    if (discovery) discovery.self.avatar = myAvatar
    return myAvatar
  })

  // 读取打包内置头像目录（assets/avatar），返回 [{ id, url }]，
  // url 为 base64 data URI，可直接用于 <img src>。
  // 取值语义：avatar 字符串用 "asset:<id>" 形式，网络/存储只传小 id，
  // 渲染时再本地解析成图片，避免 UDP 广播包被大体积 base64 撑爆。
  ipcMain.handle('get:avatars', () => {
    const dir = avatarDir()
    if (!dir) return []
    let files = []
    try {
      files = readdirSync(dir)
    } catch {
      return []
    }
    const EXT_MIME = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.webp': 'image/webp'
    }
    // 按文件头（magic bytes）判定真实 MIME：用户放入的文件可能出现
    // 「扩展名与内容不符」的情况（例如 a17.jpeg 实际是 WebP 内容），
    // 仅靠扩展名会把错误的 MIME 发给浏览器，导致图片无法渲染。
    // 这里优先用文件头判定，扩展名仅作为回退。
    function detectMime(f, buf) {
      const h = buf.slice(0, 12)
      // JPEG: FF D8 FF
      if (h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return 'image/jpeg'
      // PNG: 89 50 4E 47
      if (h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47) return 'image/png'
      // WebP: 'RIFF' .... 'WEBP'
      if (h[0] === 0x52 && h[1] === 0x49 && h[2] === 0x46 && h[3] === 0x46 &&
          h[8] === 0x57 && h[9] === 0x45 && h[10] === 0x42 && h[11] === 0x50) return 'image/webp'
      // GIF: 'GIF8'
      if (h[0] === 0x47 && h[1] === 0x49 && h[2] === 0x46) return 'image/gif'
      // 回退：扩展名（含 a16.jpeg_webp 这类复合后缀按 _webp 处理）
      const lower = f.toLowerCase()
      if (lower.endsWith('_webp')) return 'image/webp'
      const ext = extname(lower)
      if (EXT_MIME[ext]) return EXT_MIME[ext]
      return null
    }
    const list = []
    for (const f of files) {
      const lower = f.toLowerCase()
      // 仅处理图片类文件（含 a16.jpeg_webp 这种复合后缀）
      if (!/\.(jpe?g|png|webp|gif)$/.test(lower) && !lower.endsWith('_webp')) continue
      try {
        const buf = readFileSync(join(dir, f))
        const mime = detectMime(f, buf)
        if (!mime) continue
        const ext = extname(lower)
        const id = basename(f, ext)
        list.push({ id, url: `data:${mime};base64,${buf.toString('base64')}` })
      } catch {
        /* 跳过读取失败的文件 */
      }
    }
    list.sort((a, b) => a.id.localeCompare(b.id))
    return list
  })

  // 读取提示音文件并返回 base64 data URI，renderer 用它播放新消息提示音
  let soundUriCache = null
  ipcMain.handle('get:sound', () => {
    if (soundUriCache) return soundUriCache
    const candidates = [
      join(app.getAppPath(), 'assets', 'sound', 'message.mp3'),
      join(__dirname, '../../assets/sound/message.mp3'),
      join(__dirname, '../assets/sound/message.mp3')
    ]
    for (const p of candidates) {
      try {
        if (existsSync(p)) {
          const b64 = readFileSync(p).toString('base64')
          soundUriCache = 'data:audio/mpeg;base64,' + b64
          return soundUriCache
        }
      } catch {
        /* 尝试下一个候选路径 */
      }
    }
    return null
  })

  // ===== 本地持久化接口（聊天记录 + 设置 + 联系人，SQLite / JSON 文件）=====
  ipcMain.handle('db:load', () => {
    try {
      return persist
        ? persist.load()
        : { settings: {}, groups: [], messages: {}, contacts: [] }
    } catch {
      return { settings: {}, groups: [], messages: {}, contacts: [] }
    }
  })
  ipcMain.handle('db:saveSettings', (_, obj) => {
    try {
      if (persist) {
        persist.saveSettings(obj)
        // 同步单会话消息保留上限，供持久化层裁剪使用
        if (obj && obj.maxMessagesPerConv !== undefined) {
          persist.setMaxMessages(obj.maxMessagesPerConv)
        }
      }
    } catch {
      /* ignore */
    }
  })

  // ===== 录屏：ffmpeg 主进程单遍采集 + 编码 =====
  // 列出可用音视频设备（视频/麦克风/系统声音），供设置页与录制选择
  // 系统音量电平 → 转发给悬浮球窗口，驱动其波形随真实音量跳动。
  // 回调在录制期间由 recorder 的电平监测进程以 ~10Hz 触发；floatWin 可能为空（未开悬浮球）。
  onLevel((level) => {
    try {
      if (floatWin && !floatWin.isDestroyed()) {
        floatWin.webContents.send('recorder:level', level)
      }
    } catch {
      /* ignore */
    }
  })

  ipcMain.handle('recorder:devices', async () => {
    try {
      return await listAvDevices()
    } catch (e) {
      return { video: [], audioInput: [], audioLoopback: [], error: String(e) }
    }
  })

  // 开始录制。opts 见 recorder.js startRecording
  ipcMain.handle('recorder:start', async (_, opts) => {
    try {
      return await startRecording(opts || {})
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) }
    }
  })

  // 停止录制，返回最终 mp4 路径
  ipcMain.handle('recorder:stop', async () => {
    try {
      if (!isActive()) return { ok: false, error: '当前没有录制' }
      return await stopRecording()
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) }
    }
  })

  // 暂停录制（分片方案：定稿当前分片，ffmpeg 退出；继续时再开新分片）
  ipcMain.handle('recorder:pause', async () => {
    try {
      return await pauseRecording()
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) }
    }
  })

  // 继续录制（开下一个分片）
  ipcMain.handle('recorder:resume', async () => {
    try {
      return await resumeRecording()
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) }
    }
  })

  // ===== 录屏悬浮控制球相关 IPC =====
  // 打开悬浮球窗口（录屏开始时由主窗口调用）
  ipcMain.handle('recorder:float-open', () => {
    createFloatWindow()
    return { ok: true }
  })
  // 关闭悬浮球窗口（录屏结束 / 停止时调用）
  ipcMain.handle('recorder:float-close', () => {
    closeFloatWindow()
    return { ok: true }
  })
  // 悬浮球发来的指令（暂停 / 继续 / 停止），转发给主窗口，
  // 由 RecorderView 真正执行（它持有录屏状态与计时）。
  ipcMain.handle('recorder:float-cmd', (_, cmd) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('recorder:control', cmd || {})
    }
    return { ok: true }
  })
  // 主窗口把最新状态（录制中 / 暂停 / 保存中）推给悬浮球，驱动其显示
  ipcMain.handle('recorder:float-state', (_, state) => {
    if (floatWin && !floatWin.isDestroyed()) {
      floatWin.webContents.send('recorder:float-state', state || {})
    }
    return { ok: true }
  })
  // 悬浮球拖动：渲染层发来期望的窗口左边缘坐标，这里按所在显示器的工作区
  // 权威 clamp 后再 setPosition（与 setPosition 同坐标系，DPI/多屏下精准贴边）
  // 返回悬浮窗当前真实位置（供渲染层在拖动开始时作为精确起点，避免累积偏移）
  ipcMain.handle('recorder:float-pos', () => {
    if (floatWin && !floatWin.isDestroyed()) {
      try {
        const [x, y] = floatWin.getPosition()
        return { ok: true, x, y }
      } catch {
        /* ignore */
      }
    }
    return { ok: false, x: 0, y: 0 }
  })

  // 悬浮球拖动（增量协议）：渲染层只转发鼠标的相对位移 dx/dy，主进程读取自己的
  // 当前真实位置后加位移并按所在显示器工作区 clamp。全程不碰绝对坐标换算，无竞态、
  // 无累积偏移；贴边后松手回拉能立刻跟手（clamp 在真实位置上生效，无死区）。
  ipcMain.handle('recorder:float-move-by', (_, { dx, dy } = {}) => {
    if (floatWin && !floatWin.isDestroyed()) {
      try {
        const [x, y] = floatWin.getPosition()
        const [w, h] = floatWin.getSize()
        let nx = Math.round(x + (dx || 0))
        let ny = Math.round(y + (dy || 0))
        const disp = screen.getDisplayNearestPoint({ x: x + w / 2, y: y + h / 2 })
        const wa = disp.workArea
        nx = Math.max(wa.x, Math.min(nx, wa.x + wa.width - w))
        ny = Math.max(wa.y, Math.min(ny, wa.y + wa.height - h))
        floatWin.setPosition(nx, ny)
      } catch {
        /* ignore */
      }
    }
    return { ok: true }
  })

  // 悬浮球拖动：渲染层算好期望的窗口左上角坐标发过来；边界 clamp 用 Electron
  // 自己的 screen 模块按窗口所在显示器工作区权威夹取（与 setPosition 同坐标系）。
  // 返回 clamp 后的实际落点，让渲染层消除「拖出边界后需往回拽一大段」的死区。
  ipcMain.handle('recorder:float-move', (_, { x, y } = {}) => {
    if (floatWin && !floatWin.isDestroyed()) {
      try {
        const [w, h] = floatWin.getSize()
        const cx = Math.round(x)
        const cy = Math.round(y)
        const disp = screen.getDisplayNearestPoint({ x: cx + w / 2, y: cy + h / 2 })
        const wa = disp.workArea
        const clampedX = Math.max(wa.x, Math.min(cx, wa.x + wa.width - w))
        const clampedY = Math.max(wa.y, Math.min(cy, wa.y + wa.height - h))
        floatWin.setPosition(clampedX, clampedY)
        return { ok: true, x: clampedX, y: clampedY }
      } catch {
        /* ignore */
      }
    }
    return { ok: false, x: 0, y: 0 }
  })
  ipcMain.handle('recorder:float-resize', (_, { w, h } = {}) => {
    if (floatWin && !floatWin.isDestroyed()) {
      try {
        const nw = Math.max(1, Math.round(w))
        const nh = Math.max(1, Math.round(h))
        const [x, y] = floatWin.getPosition()
        const [cw, ch] = floatWin.getSize()
        // 右边缘固定：悬停展开时窗口向左生长，避免面板超出屏幕右边界
        let nx = x + cw - nw
        // 按所在屏幕的工作区 clamp，保证整窗始终可见
        const disp = screen.getDisplayNearestPoint({ x: x + cw / 2, y: y + ch / 2 })
        const b = disp.workAreaSize
        nx = Math.max(0, Math.min(nx, Math.max(0, b.width - nw)))
        floatWin.setBounds({ x: nx, y, width: nw, height: nh })
      } catch {
        /* ignore */
      }
    }
    return { ok: true }
  })
  ipcMain.handle('db:replaceGroups', (_, groups) => {
    try {
      if (persist) persist.replaceGroups(groups || [])
    } catch {
      /* ignore */
    }
  })
  ipcMain.handle('db:replaceContacts', (_, list) => {
    try {
      if (persist) {
        persist.replaceContacts(list || [])
        console.log(`[persist] 已写入联系人 ${(list || []).length} 个`)
      } else {
        console.warn('[persist] replaceContacts 失败：持久化后端尚未就绪')
      }
    } catch (e) {
      // 这里不能静默吞掉——否则联系人写不进去时界面毫无察觉，很难排查
      console.error('[persist] replaceContacts 出错：', (e && e.message) || e)
    }
  })
  ipcMain.handle('db:appendMessage', (_, m) => {
    try {
      if (persist) persist.appendMessage(m)
    } catch {
      /* ignore */
    }
  })
  ipcMain.handle('db:updateMessage', (_, p) => {
    try {
      if (persist) persist.updateMessage(p)
    } catch {
      /* ignore */
    }
  })

  // 删除某会话的全部消息（右键删除联系人时同步清理聊天记录）
  ipcMain.handle('db:deleteMessages', (_, convId) => {
    try {
      if (persist) return persist.deleteMessages(convId)
    } catch (e) {
      console.error('[persist] deleteMessages 出错：', (e && e.message) || e)
    }
    return 0
  })

  // 供 renderer 主动拉取当前已发现的设备列表（消除「初始发现事件早于
  // onDevices 监听器注册」导致联系人漏存/漏标在线的问题）
  ipcMain.handle('discovery:list', () => {
    try {
      return discovery ? discovery.list() : []
    } catch {
      return []
    }
  })

  // 列出网卡 + 当前选择（设置界面用）
  ipcMain.handle('get:interfaces', () => ({
    list: listInterfaces(),
    selected: getSelectedIp() || 'auto'
  }))

  // 切换用于通信的网卡：重新绑定发现与信令服务
  ipcMain.handle('set:interface', (_, ip) => {
    setSelectedIp(ip)
    try {
      if (discovery) discovery.rebind()
    } catch (e) {
      console.error('[lan] rebind error', e)
    }
    try {
      if (signaling) signaling.rebind(getSelectedIp() || '0.0.0.0')
    } catch (e) {
      console.error('[signal] rebind error', e)
    }
    if (win) win.webContents.send('lan:devices', discovery ? discovery.list() : [])
    return getSelectedIp() || 'auto'
  })

  ipcMain.handle('get:sources', async () => {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 200, height: 120 }
    })
    return sources.map((s) => ({
      id: s.id,
      name: s.name,
      thumbnail: s.thumbnail ? s.thumbnail.toDataURL() : null
    }))
  })

  // 发送聊天 / 群聊消息
  ipcMain.on('send:chat', (_, { targetIp, payload }) => {
    if (signaling && targetIp && payload) {
      signaling.send(targetIp, { ...payload, ts: payload.ts || Date.now() })
    }
  })

  ipcMain.on('send:signal', (_, { targetIp, payload }) => {
    if (signaling && targetIp && payload) {
      signaling.send(targetIp, { type: 'signal', payload, ts: Date.now() })
    }
  })

  // 发送文件：此处只发出「传输请求」，等对方确认接收后才真正分片发送
  ipcMain.on('send:file', (_, spec) => {
    if (!signaling || !spec || !spec.ips || !spec.ips.length || !spec.file) return
    // 图片等 direct 内容不需要对方确认，直接分片发送；
    // 普通文件仍走「发请求 → 等确认」流程
    if (spec.direct) {
      directSend(spec)
      return
    }
    queueFileSend(spec)
  })

  // 接收方确认接收（saveAs=true 时先弹出「另存为」选择落盘位置）
  ipcMain.handle('file:accept', async (_, { fileId, saveAs } = {}) => {
    const info = pendingIn.get(fileId)
    if (!info) return { ok: false }
    if (saveAs) {
      const res = await dialog.showSaveDialog(win, {
        title: '另存为',
        defaultPath: info.name || 'download'
      })
      if (res.canceled || !res.filePath) return { ok: false, canceled: true }
      preRecvDest.set(fileId, res.filePath)
    }
    pendingIn.delete(fileId)
    // 关键修复：之前是火忘式发送，若对方防火墙挡住反向 41235 入站，accept 会静默
    // 丢失，接收端永远卡在「接收中 0%」。这里真正等待送达并失败可见。
    let delivered = false
    for (let attempt = 0; attempt < 3 && !delivered; attempt++) {
      if (signaling && info.fromIp) {
        delivered = await signaling.send(info.fromIp, {
          type: 'file',
          action: 'accept',
          fileId
        })
      }
      if (!delivered) await new Promise((r) => setTimeout(r, 400))
    }
    if (!delivered) {
      // 没送达：把信息放回待确认队列，方便用户在 UI 上重试
      pendingIn.set(fileId, info)
    }
    return { ok: delivered }
  })

  // 接收方拒绝接收
  ipcMain.handle('file:reject', (_, { fileId } = {}) => {
    const info = pendingIn.get(fileId)
    if (info && signaling && info.fromIp) {
      signaling.send(info.fromIp, { type: 'file', action: 'reject', fileId })
    }
    pendingIn.delete(fileId)
    preRecvDest.delete(fileId)
    return { ok: true }
  })

  // 学生端屏幕广播：独立观看窗口的打开 / 关闭
  ipcMain.handle('broadcast:open', (_, info) => {
    createBroadcastWindow(info || {})
    return true
  })
  ipcMain.handle('broadcast:close', (_, reason) => {
    closeBroadcastWindow(reason || 'closed')
    return true
  })

  // 渲染层上报活动状态：广播状态只存在于渲染层，主进程退出确认需要知道
  ipcMain.handle('activity:report', (_, { type, active } = {}) => {
    if (type === 'broadcast') broadcastActive = !!active
    return { ok: true }
  })

  // 选择文件（可多选），返回 [{ path, name, size, mime }]，未选返回 []
  ipcMain.handle('pick:file', async () => {
    const res = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      title: '选择要发送的文件'
    })
    if (res.canceled || !res.filePaths.length) return []
    return res.filePaths
      .map((p) => {
        try {
          const st = statSync(p)
          return { path: p, name: basename(p), size: st.size, mime: mimeOf(p) }
        } catch {
          return null
        }
      })
      .filter(Boolean)
  })

  // 选择文件夹（录屏保存目录）
  ipcMain.handle('pick:folder', async () => {
    const res = await dialog.showOpenDialog(win, {
      properties: ['openDirectory'],
      title: '选择录屏保存目录'
    })
    if (res.canceled || !res.filePaths.length) return null
    return res.filePaths[0]
  })

  // 保存剪贴板里的图片（Ctrl+V 粘贴截图）到临时目录，返回 { path, name, size, mime }
  ipcMain.handle('save:clipboardImage', async (_, dataUrl, mime) => {
    try {
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null
      const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
      const buf = Buffer.from(base64, 'base64')
      if (!buf.length) return null
      const type = (mime && String(mime).startsWith('image/') && mime) || 'image/png'
      const ext = type === 'image/jpeg' ? 'jpg' : type.split('/')[1] || 'png'
      const dir = join(app.getPath('temp'), 'lan-clipboard')
      mkdirSync(dir, { recursive: true })
      const name = `paste-${Date.now()}.${ext}`
      const p = join(dir, name)
      writeFileSync(p, buf)
      return { path: p, name, size: buf.length, mime: type }
    } catch (e) {
      console.error('[image] 保存剪贴板图片失败：', (e && e.message) || e)
      return null
    }
  })

  // 选择图片（可多选），聊天内联显示，返回 [{ path, name, size, mime }]，未选返回 []
  ipcMain.handle('pick:image', async () => {
    const res = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: '图片',
          extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']
        }
      ],
      title: '选择要发送的图片'
    })
    if (res.canceled || !res.filePaths.length) return []
    return res.filePaths
      .map((p) => {
        try {
          const st = statSync(p)
          return { path: p, name: basename(p), size: st.size, mime: mimeOf(p) }
        } catch {
          return null
        }
      })
      .filter(Boolean)
  })

  // 读取已落盘的图片并转成 data URI，供渲染层 <img> 直接显示
  ipcMain.handle('get:fileDataUrl', async (_, p) => {
    try {
      if (!p) return null
      // 防御：超大图片转 baseURI 会占用大量内存，超过 24MB 直接不转
      const st = statSync(p)
      if (st.size > 24 * 1024 * 1024) return null
      const buf = readFileSync(p)
      return `data:${mimeOf(p)};base64,${buf.toString('base64')}`
    } catch {
      return null
    }
  })

  // 接收方取消接收：停止写盘、删除半截临时文件，并通知发送方停发剩余分片
  ipcMain.handle('file:cancelReceive', (_, { fileId } = {}) => {
    try {
      const rec = fileRecv.get(fileId)
      if (rec) {
        try {
          rec.stream.end()
        } catch {
          /* ignore */
        }
        try {
          rec.stream.destroy()
        } catch {
          /* ignore */
        }
        // 「另存为」指定的路径还没写完也要清掉
        const partial = rec.destPath || rec.tmp
        try {
          if (partial && existsSync(partial)) unlinkSync(partial)
        } catch {
          /* ignore */
        }
        fileRecv.delete(fileId)
        // 通知发送方停止发送
        if (rec.fromIp && signaling) {
          signaling.send(rec.fromIp, { type: 'file', action: 'cancel', fileId })
        }
      }
      pendingIn.delete(fileId)
      preRecvDest.delete(fileId)
      return { ok: true }
    } catch (e) {
      console.error('[file] 取消接收失败：', (e && e.message) || e)
      return { ok: false }
    }
  })

  // 把图片复制到系统剪贴板
  ipcMain.handle('img:copy', (_, p) => {
    try {
      if (!p || !existsSync(p)) return false
      const img = nativeImage.createFromPath(p)
      if (img.isEmpty()) return false
      clipboard.writeImage(img)
      return true
    } catch (e) {
      console.error('[image] 复制到剪贴板失败：', (e && e.message) || e)
      return false
    }
  })

  // 图片「另存为」：弹出保存对话框并复制到指定位置
  ipcMain.handle('img:saveAs', async (_, { path: src, name } = {}) => {
    try {
      if (!src || !existsSync(src)) return { ok: false }
      const res = await dialog.showSaveDialog(win, {
        title: '保存图片',
        defaultPath: name || basename(src)
      })
      if (res.canceled || !res.filePath) return { ok: false, canceled: true }
      writeFileSync(res.filePath, readFileSync(src))
      return { ok: true, path: res.filePath }
    } catch (e) {
      console.error('[image] 另存为失败：', (e && e.message) || e)
      return { ok: false }
    }
  })

// ===== 框选截屏 =====
// 流程：隐藏主窗口 → 抓取鼠标所在显示器整屏 → 用一个全屏透明窗口做框选层
//      → 用户确认后按选区裁剪、写入剪贴板、可选发回主窗口。
let shotWin = null
let shotSource = null // { path, width, height, displayId }

function closeShotWindow() {
  const w = shotWin
  shotWin = null
  if (w && !w.isDestroyed()) {
    try {
      w.destroy()
    } catch {
      /* ignore */
    }
  }
}

// 恢复主窗口（截屏前会隐藏，否则会被拍进去）
async function restoreMainWindow() {
  if (win && !win.isDestroyed()) {
    try {
      if (!win.isVisible()) win.showInactive()
    } catch {
      /* ignore */
    }
  }
}

ipcMain.handle('shot:begin', async () => {
  try {
    closeShotWindow()
      const pt = screen.getCursorScreenPoint()
    const display = screen.getDisplayNearestPoint(pt) || screen.getPrimaryDisplay()
    const b = display.bounds
    // 先隐藏主窗口再抓图，否则会把聊天界面一起拍进去
    const wasVisible = win && !win.isDestroyed() && win.isVisible()
    if (wasVisible) win.hide()
    await new Promise((r) => setTimeout(r, 260))
    const ratio = Math.min(1, 2560 / b.width, 1440 / b.height)
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: Math.round(b.width * ratio), height: Math.round(b.height * ratio) }
    })
    const src =
      sources.find((s) => String(s.display_id) === String(display.id)) || sources[0]
    if (!src || !src.thumbnail || src.thumbnail.isEmpty()) {
      if (wasVisible) win.showInactive()
      return { ok: false, reason: '当前环境不支持屏幕截取（远程桌面 / 虚拟机常见）' }
    }
    const png = src.thumbnail.toPNG()
    const dir = join(app.getPath('temp'), 'lan-shot')
    mkdirSync(dir, { recursive: true })
    const p2 = (n) => String(n).padStart(2, '0')
    const d = new Date()
    const fp = join(
      dir,
      `shot-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.png`
    )
    writeFileSync(fp, png)
    shotSource = {
      path: fp,
      dataUrl: `data:image/png;base64,${png.toString('base64')}`,
      // 遮罩层 / 鼠标坐标用的是「显示器尺寸」，
      // 而落盘 PNG 可能被 ratio 缩小过，裁剪时必须换算回 PNG 像素坐标
      width: b.width,
      height: b.height,
      pngWidth: src.thumbnail.getSize().width,
      pngHeight: src.thumbnail.getSize().height
    }
    if (wasVisible) win.showInactive()

    // 全屏透明框选层
    shotWin = new BrowserWindow({
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      resizableHint: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: join(__dirname, '../preload/preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    })
    shotWin.setAlwaysOnTop(true, 'screen-saver')
    shotWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    const query = { screenshot: '1' }
    if (RENDERER_DEV_URL) {
      const url = new URL(RENDERER_DEV_URL)
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
      shotWin.loadURL(url.toString())
    } else {
      shotWin.loadFile(join(DIST, 'index.html'), { query })
    }
    shotWin.on('closed', () => {
      shotWin = null
      shotSource = null
    })
    return { ok: true }
  } catch (e) {
    console.error('[shot] 开始截屏失败：', (e && e.message) || e)
    await restoreMainWindow()
    return { ok: false, reason: (e && e.message) || String(e) }
  }
})

// 框选层向主进程取那张「底图」
ipcMain.handle('shot:image', () => {
  if (!shotSource) return null
  return { dataUrl: shotSource.dataUrl, width: shotSource.width, height: shotSource.height }
})

// 确认选区：裁剪 → 写剪贴板 → 可选发回主窗口
ipcMain.handle('shot:confirm', (_, rect) => {
  try {
    if (!shotSource || !rect) return { ok: false }
    // 选区坐标是显示器尺寸下的值，PNG 可能是缩放后的，必须按比例换算并夹紧，
    // 否则会裁到越界区域（表现为选区跑位/空白）
    const sx = (shotSource.pngWidth || shotSource.width) / shotSource.width
    const sy = (shotSource.pngHeight || shotSource.height) / shotSource.height
    const full = nativeImage.createFromPath(shotSource.path)
    const pw = full.getSize().width || shotSource.width
    const ph = full.getSize().height || shotSource.height
    const x = Math.max(0, Math.min(Math.round(rect.x * sx), pw - 1))
    const y = Math.max(0, Math.min(Math.round(rect.y * sy), ph - 1))
    const w = Math.max(1, Math.min(Math.round(rect.width * sx), pw - x))
    const h = Math.max(1, Math.min(Math.round(rect.height * sy), ph - y))
    const img = full.crop({ x, y, width: w, height: h })
    if (img.isEmpty()) return { ok: false, reason: '选区无效' }
    clipboard.writeImage(img)
    const png = img.toPNG()
    const dir = join(app.getPath('temp'), 'lan-shot')
    mkdirSync(dir, { recursive: true })
    const p2 = (n) => String(n).padStart(2, '0')
    const d = new Date()
    const name = `screenshot-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.png`
    const fp = join(dir, name)
    writeFileSync(fp, png)
    closeShotWindow()
    // 结果回传给主窗口：按需求**只放剪贴板，不自动发送**，
    // 用户可自行粘贴到聊天框；这里带上 file 供后续「顺便发送」之类功能使用。
    if (win && !win.isDestroyed()) {
      win.webContents.send('shot:result', {
        ok: true,
        file: { path: fp, name, size: png.length, mime: 'image/png' }
      })
    }
    return { ok: true }
  } catch (e) {
    console.error('[shot] 截屏确认失败：', (e && e.message) || e)
    return { ok: false, reason: (e && e.message) || String(e) }
  }
})

ipcMain.handle('shot:cancel', () => {
  closeShotWindow()
  return { ok: true }
})

// 用系统默认浏览器打开外部链接（作者主页等）。
// 做协议白名单校验：只允许 https，避免渲染层被诱导打开本地文件等危险协议。
  ipcMain.handle('shell:openExternal', async (_, url) => {
    try {
      const u = String(url || '')
      if (!/^https:\/\//i.test(u)) {
        console.warn('[shell] 拒绝打开非 https 链接：', u)
        return false
      }
      await shell.openExternal(u)
      return true
    } catch (e) {
      console.error('[shell] 打开外部链接失败：', (e && e.message) || e)
      return false
    }
  })

  ipcMain.handle('open:path', (_, p) => {
    try {
      shell.openPath(p)
    } catch {
      /* ignore */
    }
  })

  ipcMain.handle('open:folder', (_, p) => {
    try {
      shell.showItemInFolder(p)
    } catch {
      /* ignore */
    }
  })

  // 窗口控制：最小化 / 关闭 都只是隐藏到托盘，不退出
  ipcMain.on('window:minimize', () => {
    if (win) {
      win.setSkipTaskbar(true)
      win.hide()
    }
  })
  ipcMain.on('window:maximize', () => {
    if (!win) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })
  ipcMain.on('window:close', () => {
    if (win) {
      win.setSkipTaskbar(true)
      win.hide()
    }
  })

  // 观看窗口全屏状态上报（记忆到 ui_state，下次打开自动恢复）
  ipcMain.handle('viewer:fullscreen', (_, { fullscreen } = {}) => {
    uiState.viewerFullscreen = !!fullscreen
    saveUiState()
    return true
  })

  // 重置窗口位置记忆（主窗口与观看窗恢复默认尺寸并重回主显示器）
  ipcMain.handle('window:resetBounds', () => {
    uiState.mainBounds = null
    uiState.viewerBounds = null
    uiState.viewerFullscreen = false
    saveUiState()
    if (win && !win.isDestroyed()) {
      const a = screen.getPrimaryDisplay().workArea
      win.setBounds({
        x: a.x + Math.max(0, Math.floor((a.width - 1180) / 2)),
        y: a.y + Math.max(0, Math.floor((a.height - 760) / 2)),
        width: Math.min(1180, a.width),
        height: Math.min(760, a.height)
      })
    }
    return true
  })

  // ===== 内置网络自检 =====
  ipcMain.handle('diag:run', async () => {
    try {
      return await runDiagnostics({ discovery, signaling, self: selfInfo() })
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e), items: [], report: '' }
    }
  })
  ipcMain.handle('diag:fix', async () => {
    try {
      const before = await runDiagnostics({ discovery, signaling, self: selfInfo() })
      return await autoFix({
        ensureFirewallRule,
        firewallState: before.firewallState,
        unfixableItems: before.items.filter((i) => i.fixable)
      })
    } catch (e) {
      return { ok: false, actions: [], hints: [(e && e.message) || String(e)] }
    }
  })
  ipcMain.handle('diag:export', async (_, report) => {
    try {
      return await exportReport(report)
    } catch {
      return null
    }
  })

  // ===== 聊天记录导出（txt / json / csv，取自本地 SQLite 全量记录）=====
  ipcMain.handle('chat:export', async (_, { convId, convName, format = 'txt' } = {}) => {
    if (!persist) return null
    try {
      const rows = persist.exportMessages(convId || null)
      let title = convName || '全部会话'
      if (!convName && convId) {
        const data = persist.load()
        const g = (data.groups || []).find((x) => x.id === convId)
        const c = (data.contacts || []).find((x) => x.id === convId)
        title = (g && g.name) || (c && c.name) || convId
      }
      const pad = (n) => String(n).padStart(2, '0')
      const fmtTime = (ts) => {
        const d = new Date(ts || 0)
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
      }
      const msgText = (m) => {
        if (m.kind === 'sticker') return `[表情] ${m.sticker || ''}`
        if (m.kind === 'file') {
          const f = m.file || {}
          return `${String(f.mime || '').startsWith('image/') ? '[图片]' : '[文件]'} ${f.name || ''}`
        }
        return m.text || ''
      }
      let content = ''
      let ext = 'txt'
      if (format === 'json') {
        ext = 'json'
        content = JSON.stringify(
          { app: '教学伴侣', exportedAt: Date.now(), convId: convId || null, convName: title, count: rows.length, messages: rows },
          null,
          2
        )
      } else if (format === 'csv') {
        ext = 'csv'
        const esc = (v) => {
          const s = String(v == null ? '' : v)
          return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
        }
        content =
          '\ufeff' +
          ['会话', '时间', '发送者', '类型', '内容'].join(',') +
          '\n' +
          rows
            .map((m) =>
              [
                title,
                fmtTime(m.ts),
                m.mine ? '我' : m.fromName || m.from || '',
                m.kind || 'text',
                msgText(m)
              ]
                .map(esc)
                .join(',')
            )
            .join('\n')
      } else {
        content =
          [
            '教学伴侣 · 聊天记录',
            `会话：${title}`,
            `导出时间：${new Date().toLocaleString()}`,
            `消息条数：${rows.length}`,
            '----------------------------------------'
          ].join('\n') +
          '\n' +
          rows
            .map(
              (m) =>
                `[${fmtTime(m.ts)}] ${m.mine ? '我' : m.fromName || '对方'}：${msgText(m)}`
            )
            .join('\n')
      }
      const safeName = String(title).replace(/[\\/:*?"<>|]/g, '_').slice(0, 40)
      const d = new Date()
      const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: '导出聊天记录',
        defaultPath: join(app.getPath('downloads'), `聊天记录-${safeName}-${stamp}.${ext}`),
        filters: [{ name: ext.toUpperCase() + ' 文件', extensions: [ext] }]
      })
      if (canceled || !filePath) return null
      writeFileSync(filePath, content, 'utf8')
      return filePath
    } catch (e) {
      console.error('[chat:export] 导出失败', e)
      return null
    }
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  // 托盘常驻：窗口关闭（隐藏）时不退出，保持 LAN 服务与托盘继续运行
})

// ===== 更新安装：让程序"干净地消失"，避免安装器报"请手动关闭" =====
//
// 背景：electron-updater 的 quitAndInstall() 内部顺序是
//   install()      → 先 spawn 安装程序
//   setImmediate() → 再 app.quit()
// 安装器与本进程赛跑，若本进程退出慢（WebRTC / SQLite / ffmpeg 尚未释放），
// 安装器就会判定"应用还在运行"并弹出需要手动关闭的提示。
//
// 对策：见 updater.js —— 启动安装器前先调用下面这个清理函数，
// 并在 before-quit 时 app.exit(0) 强制立即退出。
function cleanupBeforeUpdate() {
  // 录屏中的 ffmpeg 子进程：不杀的话它会继续运行并写出残缺文件
  try {
    if (killRecording()) console.log('[update] 已终止录屏进程（ffmpeg）')
  } catch (e) {
    console.warn('[update] 终止录屏失败：', (e && e.message) || e)
  }
  // 局域网发现与信令服务：释放 UDP 41234 / TCP 41235
  try {
    if (discovery && typeof discovery.destroy === 'function') discovery.destroy()
  } catch {
    /* ignore */
  }
  try {
    if (signaling && typeof signaling.destroy === 'function') signaling.destroy()
  } catch {
    /* ignore */
  }
  discovery = null
  signaling = null
  console.log('[update] 资源清理完成，准备安装更新')
}

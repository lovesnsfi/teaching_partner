import dgram from 'node:dgram'
import os from 'node:os'
import { EventEmitter } from 'node:events'

const DISCOVERY_PORT = 41234
const BROADCAST_INTERVAL = 3000
const HEARTBEAT_TIMEOUT = 12000
// 退出告别包：UDP 可能丢包，连发几遍确保对方一定收到
const BYE_REPEAT = 3
const BYE_INTERVAL = 60

// 用户选定的通信网卡 IP（null 表示自动/全部网卡）
let selectedIp = null

export function setSelectedIp(ip) {
  selectedIp = ip && ip !== 'auto' ? ip : null
}
export function getSelectedIp() {
  return selectedIp
}

// 默认局域网 IPv4（优先私有网段），仅在未手动指定网卡时使用
function getDefaultLanIp() {
  const ifaces = os.networkInterfaces()
  const candidates = []
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal && typeof iface.address === 'string') {
        candidates.push(iface.address)
      }
    }
  }
  const privateIp = candidates.find((ip) =>
    /^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(ip)
  )
  return privateIp || candidates[0] || '127.0.0.1'
}

// 当前对外宣告使用的 IP：手动指定优先，否则自动
export function getLanIp() {
  if (selectedIp) return selectedIp
  return getDefaultLanIp()
}

// 列出所有非内部的 IPv4 网卡，供设置界面选择
export function listInterfaces() {
  const ifaces = os.networkInterfaces()
  const out = []
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        out.push({
          name,
          address: iface.address,
          netmask: iface.netmask,
          mac: iface.mac,
          cidr: iface.cidr
        })
      }
    }
  }
  return out
}

// 根据 IPv4 地址与子网掩码计算广播地址
function computeBroadcast(address, netmask) {
  if (!address || !netmask) return '255.255.255.255'
  const a = address.split('.').map(Number)
  const m = netmask.split('.').map(Number)
  const b = a.map((x, i) => (x | (~m[i] & 255)) & 255)
  return b.join('.')
}

// 取某 IP 所在子网的广播地址（用于定向广播，避免 255.255.255.255 全网卡泛洪）
export function getBroadcastFor(ip) {
  if (!ip) return '255.255.255.255'
  const ifaces = os.networkInterfaces()
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && iface.address === ip) {
        return computeBroadcast(ip, iface.netmask)
      }
    }
  }
  return '255.255.255.255'
}

// 局域网设备发现：UDP 广播宣告 + 接收邻居广播 + 心跳超时清理
export class LanDiscovery extends EventEmitter {
  constructor(self) {
    super()
    this.self = self // { id, name, port, role, avatar }
    this.devices = new Map() // id -> { id, name, ip, port, role, avatar, lastSeen }
    this.bindIp = getSelectedIp() || '0.0.0.0'
    // 发现包收发计数（网络自检页读取）
    this.stats = {
      sent: 0,
      received: 0,
      helloReceived: 0,
      byeReceived: 0,
      errors: 0,
      startedAt: Date.now(),
      lastSentAt: 0,
      lastReceivedAt: 0
    }
    this.on('error', () => {
      this.stats.errors++
    })
    this._start()
  }

  _start() {
    this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })

    this.socket.on('message', (msg, rinfo) => this._onMessage(msg, rinfo))
    this.socket.on('error', (err) => this.emit('error', err))

    const doBind = () => {
      this.socket.bind(DISCOVERY_PORT, this.bindIp, () => {
        try {
          this.socket.setBroadcast(true)
        } catch {
          /* ignore */
        }
        this._announce()
        this._interval = setInterval(() => this._announce(), BROADCAST_INTERVAL)
        this._cleanup = setInterval(() => this._purge(), BROADCAST_INTERVAL)
        this.emit('ready')
      })
    }

    // 绑定失败时（端口占用/地址无效）稍后重试，避免崩溃
    this.socket.on('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        setTimeout(doBind, 800)
      }
    })

    doBind()
  }

  _announce() {
    const myIp = getLanIp()
    const payload = Buffer.from(
      JSON.stringify({
        type: 'hello',
        id: this.self.id,
        // host：电脑设备名。本软件定位是「一台电脑一个实例」，主机名比昵称/IP 更适合
        // 作为“这台电脑”的可读标识（昵称和 IP 都可能被用户改动）。
        host: this.self.host || os.hostname(),
        name: this.self.name,
        port: this.self.port,
        ip: myIp,
        role: this.self.role || 'user',
        avatar: this.self.avatar || ''
      })
    )
    // 发送目标：定向广播（选中特定网卡时）+ 受限广播 255.255.255.255 双发。
    // 双发可消除「一端选了网卡、另一端没选 / 两端网卡不在同一子网」导致的单向看不见：
    // 受限广播能跨本机所有网卡送达同网段其他主机，提高发现成功率。
    const targets = []
    if (this.bindIp && this.bindIp !== '0.0.0.0') {
      targets.push(getBroadcastFor(this.bindIp))
    }
    targets.push('255.255.255.255')
    for (const target of targets) {
      this.socket.send(payload, 0, payload.length, DISCOVERY_PORT, target, (err) => {
        if (err) this.emit('error', err)
        else {
          this.stats.sent++
          this.stats.lastSentAt = Date.now()
        }
      })
    }
  }

  _onMessage(msg, rinfo) {
    let data
    try {
      data = JSON.parse(msg.toString())
    } catch {
      return
    }
    if (!data || !data.id) return
    if (data.id === this.self.id) return
    this.stats.received++
    this.stats.lastReceivedAt = Date.now()
    if (data.type === 'bye') this.stats.byeReceived++

    // 对方主动告别（正常退出）：立刻置为离线，不用干等 12s 心跳超时。
    // 这是「一方退出，其他电脑马上显示离线」的关键。
    if (data.type === 'bye') {
      if (this.devices.delete(data.id)) {
        this.emit('update', this.list())
      }
      return
    }

    if (data.type !== 'hello') return
    this.stats.helloReceived++

    const ip = rinfo.address
    const host = data.host || ''
    const existing = this.devices.get(data.id)
    if (!existing) {
      this.devices.set(data.id, {
        id: data.id,
        name: data.name,
        host,
        ip,
        port: data.port,
        role: data.role,
        avatar: data.avatar || '',
        lastSeen: Date.now()
      })
      this.emit('update', this.list())
    } else {
      existing.lastSeen = Date.now()
      if (
        existing.ip !== ip ||
        existing.name !== data.name ||
        existing.port !== data.port ||
        existing.host !== host ||
        existing.avatar !== (data.avatar || '')
      ) {
        existing.ip = ip
        existing.name = data.name
        existing.host = host
        existing.port = data.port
        existing.role = data.role
        existing.avatar = data.avatar || ''
        this.emit('update', this.list())
      }
    }

    // 收到对端 hello：通知上层（main.js）通过 TCP 41235 反向推一条「我在线」给对端。
    // 这解决了「单向发现」：若本机 UDP 入站被防火墙挡、对端收不到我的 UDP hello，
    // 但对端能收到我的 UDP（即它已发现我），就会反过来用 TCP 把这台电脑的 IP 推给我，
    // 我据此把对端标为在线、并在 devices 里拿到 IP 以便回消息。无需防火墙、无需先发消息。
    this.emit('peer-seen', {
      id: data.id,
      ip,
      name: data.name,
      host,
      port: data.port,
      role: data.role,
      avatar: data.avatar || ''
    })
  }

  // 广播下线通告：告诉所有邻居「我走了」，让它们立即把我标为离线
  _sendBye(onDone) {
    const finish = () => {
      if (typeof onDone === 'function') onDone()
    }
    // 捕获当前 socket 引用：回调里用局部变量关闭，
    // 避免期间 rebind() 换了新 socket 之后误关掉新的那个
    const sock = this.socket
    if (!sock || this._byeSent) return finish()
    this._byeSent = true
    const payload = Buffer.from(JSON.stringify({ type: 'bye', id: this.self.id }))
    const targets =
      this.bindIp && this.bindIp !== '0.0.0.0'
        ? [getBroadcastFor(this.bindIp), '255.255.255.255']
        : ['255.255.255.255']
    let sent = 0
    const sendOnce = () => {
      // 补发到点或 socket 已不可用时停止
      if (sent >= BYE_REPEAT || sock.destroyed) return finish()
      try {
        sock.send(
          payload,
          0,
          payload.length,
          DISCOVERY_PORT,
          targets[sent % targets.length],
          (err) => {
            if (err) return finish()
            sent++
            this.stats.sent++
            this.stats.lastSentAt = Date.now()
            if (sent < BYE_REPEAT) {
              setTimeout(sendOnce, BYE_INTERVAL)
            } else {
              finish()
            }
          }
        )
      } catch {
        finish()
      }
    }
    sendOnce()
  }

  // 通过 TCP 信令连接「反推」对端在线与其 IP。
  // 即便 UDP 发现被防火墙挡住（Windows 在 Public 网络配置下默认拦截入站，
  // 而文件/聊天走的是 TCP 41235 已被放行），只要对方主动连过本机
  // （发消息 / 文件 / WebRTC 信令），本机就能学到它的 IP，
  // 从而能把对方标记为在线、并在 devices 中拿到 IP 以便回消息。
  // 这是 UDP 发现失败时的兜底，保证「对方发过消息后我这边就能看到他在线并回复」。
  notePeer({ id, ip, name, avatar, host, port, role }) {
    if (!id || !ip || id === this.self.id) return
    const now = Date.now()
    const existing = this.devices.get(id)
    const defaultPort = 41235
    if (!existing) {
      this.devices.set(id, {
        id,
        name: name || '',
        host: host || '',
        ip,
        port: port || defaultPort,
        role: role || 'user',
        avatar: avatar || '',
        lastSeen: now
      })
      this.emit('update', this.list())
    } else {
      const changed =
        existing.ip !== ip ||
        (!existing.name && name) ||
        (!existing.avatar && avatar) ||
        (!existing.host && host)
      existing.ip = ip
      if (name) existing.name = name
      if (avatar) existing.avatar = avatar
      if (host) existing.host = host
      if (port) existing.port = port
      if (role) existing.role = role
      existing.lastSeen = now
      if (changed) this.emit('update', this.list())
    }
  }

  _purge() {
    const now = Date.now()
    let changed = false
    for (const [id, d] of this.devices) {
      if (now - d.lastSeen > HEARTBEAT_TIMEOUT) {
        this.devices.delete(id)
        changed = true
      }
    }
    if (changed) this.emit('update', this.list())
  }

  list() {
    return [...this.devices.values()]
  }

  // 网络自检页使用的发现层统计快照
  getStats() {
    return {
      ...this.stats,
      boundIp: this.bindIp,
      port: DISCOVERY_PORT,
      onlineDevices: this.devices.size,
      uptimeSec: Math.floor((Date.now() - this.stats.startedAt) / 1000)
    }
  }

  // 切换网卡：清空已发现设备，重新绑定到新 IP
  rebind() {
    this.bindIp = getSelectedIp() || '0.0.0.0'
    clearInterval(this._interval)
    clearInterval(this._cleanup)
    this.devices = new Map()
    try {
      this.socket.close(() => this._start())
    } catch {
      this._start()
    }
    this.emit('update', this.list())
  }

  destroy() {
    clearInterval(this._interval)
    clearInterval(this._cleanup)
    // 先把「我下线了」广播出去（连发数遍防丢包），发完再关 socket，
    // 这样对方电脑能立刻把联系人置为离线，而不是等满 12s 心跳超时。
    this._sendBye(() => {
      const sock = this.socket
      try {
        if (sock) sock.close()
      } catch {
        /* ignore */
      }
    })
  }
}

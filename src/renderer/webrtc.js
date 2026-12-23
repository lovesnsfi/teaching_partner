// WebRTC 核心：方案 A（Mesh）
// 老师端对每个观看学生单独建立一条 RTCPeerConnection 推同一路屏幕流；
// 学生端只接收当前老师的流。信令通过已建立的聊天 WebSocket 通道转发。

// 屏幕广播画质档位：分辨率上限 + 编码码率上限。
// 码率才是真正决定带宽占用与延迟的指标，分辨率只是配合它降低编码压力。
// 桌面内容文字偏多，标清较糊，默认建议「高清」。
export const BROADCAST_QUALITY = {
  sd: {
    key: 'sd',
    label: '标清',
    desc: '约 854×480，省带宽',
    maxWidth: 854,
    maxHeight: 480,
    maxBitrate: 800000 // 800 kbps
  },
  hd: {
    key: 'hd',
    label: '高清',
    desc: '约 1280×720，推荐',
    maxWidth: 1280,
    maxHeight: 720,
    maxBitrate: 2500000 // 2.5 Mbps
  },
  origin: {
    key: 'origin',
    label: '原画',
    desc: '跟随屏幕原始分辨率，最清晰也最吃带宽',
    // 不给无限值：仍保留一个很高上限，避免极端分辨率给 WGC 造成过大压力
    maxWidth: 3840,
    maxHeight: 2160,
    maxBitrate: 8000000 // 8 Mbps
  }
}

// 可选帧率：帧率越低，编码压力与带宽占用越小，延迟越低
export const BROADCAST_FPS = [15, 30, 60]

export function getQualityProfile(key) {
  return BROADCAST_QUALITY[key] || BROADCAST_QUALITY.hd
}

// 跨进程（Electron IPC）传递时必须转成「普通对象」：
// RTCSessionDescription / RTCIceCandidate 的字段（type/sdp/candidate…）是
// Blink 内部的原型访问器，不是自有可枚举属性。经结构化克隆后会被丢成空对象 {}，
// 对端 setRemoteDescription 时便报 "Failed to parse SessionDescription"（SDP 为空）。
function plainSdp(desc) {
  if (!desc) return null
  return { type: desc.type, sdp: desc.sdp }
}
function plainCandidate(c) {
  if (!c) return null
  return {
    candidate: c.candidate,
    sdpMid: c.sdpMid,
    sdpMLineIndex: c.sdpMLineIndex,
    usernameFragment: c.usernameFragment
  }
}

// 老师端广播器
export class TeacherBroadcaster {
  constructor(sendSignal, onPeersUpdate) {
    this.sendSignal = sendSignal
    this.onPeersUpdate = onPeersUpdate || null
    this.stream = null
    this.peers = new Map() // studentId -> { pc, student, stats, ... }
    this.maxBitrate = BROADCAST_QUALITY.hd.maxBitrate
    this._statsTimer = null
  }

  start(stream, maxBitrate) {
    this.stream = stream
    if (maxBitrate) this.maxBitrate = maxBitrate
    // 每 2 秒轮询一次每条 PeerConnection 的统计，用于老师端观看状态面板
    this._startStats()
    this._emitPeers()
  }

  addStudent(student) {
    // 学生每次打开观看窗口都会重新发 request。若这里还留着上一次的连接
    // （例如 leave 信号在路上丢了），必须先关掉重建，否则旧的 PeerConnection
    // 已随窗口销毁而失效，学生端会一直卡在「正在连接」。
    if (this.peers.has(student.id)) this.removeStudent(student.id)
    const pc = new RTCPeerConnection({ iceServers: [] })
    this.stream.getTracks().forEach((t) => pc.addTrack(t, this.stream))
    // 限制视频编码码率：这是决定带宽占用与延迟的关键
    this._applyBitrateToPc(pc)
    const peer = {
      pc,
      student: { ...student },
      pendingIce: [],
      remoteSet: false,
      connectedAt: Date.now(),
      viewerStatus: '', // 学生端主动上报的状态（reconnecting 等）
      stats: {
        status: 'connecting',
        quality: 'unknown',
        fps: 0,
        rtt: 0,
        lost: 0,
        freezeCount: 0,
        stalled: false
      },
      _prevFrames: 0,
      _prevFreeze: 0,
      _prevAt: Date.now()
    }
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.sendSignal(student.ip, {
          kind: 'ice',
          candidate: plainCandidate(e.candidate)
        })
      }
    }
    pc.onconnectionstatechange = () => {
      this._refreshPeerStatus(peer)
      this._emitPeers()
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.removeStudent(student.id)
      }
    }
    this.peers.set(student.id, peer)
    this._emitPeers()

    pc.createOffer()
      .then((offer) => pc.setLocalDescription(offer))
      .then(() => {
        this.sendSignal(student.ip, {
          kind: 'offer',
          sdp: plainSdp(pc.localDescription)
        })
      })
      .catch((err) => console.error('[broadcast] offer error', err))
  }

  // 学生端上报的观看连接状态（如 ICE 断开重连）
  setViewerStatus(id, status) {
    const peer = this.peers.get(id)
    if (!peer) return
    peer.viewerStatus = status || ''
    if (status === 'reconnecting') peer.connectedAt = peer.connectedAt || Date.now()
    this._refreshPeerStatus(peer)
    this._emitPeers()
  }

  // 老师端「提醒」：给学生观看窗发一条显眼提示
  notifyStudent(id, text) {
    const peer = this.peers.get(id)
    if (!peer || !peer.student.ip) return false
    this.sendSignal(peer.student.ip, {
      kind: 'notice',
      text: text || '老师提醒：请认真听课'
    })
    return true
  }

  // 老师端「断开」：先通知学生关窗，再清理本端 PeerConnection
  kickStudent(id) {
    const peer = this.peers.get(id)
    if (!peer) return false
    if (peer.student.ip) {
      this.sendSignal(peer.student.ip, { kind: 'kick' })
    }
    this.removeStudent(id)
    return true
  }

  // ===== 观看状态统计 =====
  _startStats() {
    if (this._statsTimer) return
    this._statsTimer = setInterval(() => {
      let changed = false
      for (const peer of this.peers.values()) {
        if (this._pollPeerStats(peer)) changed = true
      }
      if (changed) this._emitPeers()
    }, 2000)
  }

  _stopStats() {
    if (this._statsTimer) {
      clearInterval(this._statsTimer)
      this._statsTimer = null
    }
  }

  async _pollPeerStats(peer) {
    if (!peer || !peer.pc || peer.pc.connectionState === 'closed') return false
    const st = peer.stats
    const prevStatus = st.status
    const prevQuality = st.quality
    const prevFps = st.fps
    const prevRtt = st.rtt
    const prevStalled = st.stalled
    const prevFreeze = st.freezeCount
    try {
      const report = await peer.pc.getStats()
      let framesEncoded = 0
      let fps = 0
      let freezeCount = 0
      let rtt = 0
      let packetsLost = 0
      let packetsReceived = 0
      report.forEach((item) => {
        if (item.type === 'outbound-rtp' && item.kind === 'video') {
          framesEncoded = item.framesEncoded || 0
          fps = item.framesPerSecond || 0
          freezeCount = item.freezeCount || 0
        } else if (item.type === 'remote-inbound-rtp') {
          rtt = (item.roundTripTime || 0) * 1000
          packetsLost = item.packetsLost || 0
          packetsReceived = item.packetsReceived || 0
        } else if (item.type === 'candidate-pair' && item.nominated && !rtt) {
          rtt = (item.currentRoundTripTime || 0) * 1000
        }
      })
      const now = Date.now()
      const dt = Math.max(1, now - peer._prevAt)
      // 用帧数增量估算实际帧率：某些环境下 framesPerSecond 会滞后或为 0
      const deltaFrames = Math.max(0, framesEncoded - peer._prevFrames)
      const realFps = Math.round((deltaFrames * 1000) / dt)
      const deltaFreeze = Math.max(0, freezeCount - peer._prevFreeze)
      peer._prevFrames = framesEncoded
      peer._prevFreeze = freezeCount
      peer._prevAt = now
      st.fps = fps || realFps
      st.rtt = Math.round(rtt)
      st.lost = packetsLost
      st.freezeCount = freezeCount
      // 超过 4 秒没有新帧 → 判定为画面停滞（卡顿）
      st.stalled = deltaFrames === 0 && dt >= 4000 && peer.pc.connectionState === 'connected'
      this._refreshPeerStatus(peer)
      // 依据延迟 / 丢包 / 帧率 / 冻结次数综合给出连接质量
      const lossRatio = packetsLost / Math.max(1, packetsLost + packetsReceived)
      if (
        st.status !== 'connected' ||
        st.stalled ||
        deltaFreeze > 0 ||
        st.fps < 10 ||
        st.rtt > 300 ||
        lossRatio > 0.05
      ) {
        st.quality = 'poor'
      } else if (st.fps < 22 || st.rtt > 150 || lossRatio > 0.02) {
        st.quality = 'fair'
      } else {
        st.quality = 'good'
      }
    } catch {
      /* 统计失败不影响推流 */
    }
    return (
      prevStatus !== st.status ||
      prevQuality !== st.quality ||
      prevFps !== st.fps ||
      prevRtt !== st.rtt ||
      prevStalled !== st.stalled ||
      prevFreeze !== st.freezeCount
    )
  }

  _refreshPeerStatus(peer) {
    const cs = peer.pc.connectionState
    const ice = peer.pc.iceConnectionState
    if (cs === 'connected' || cs === 'completed' || ice === 'connected' || ice === 'completed') {
      peer.stats.status = peer.viewerStatus === 'reconnecting' ? 'reconnecting' : 'connected'
    } else if (cs === 'failed' || cs === 'closed' || ice === 'failed' || ice === 'closed') {
      peer.stats.status = 'failed'
    } else if (cs === 'disconnected' || ice === 'disconnected') {
      peer.stats.status = 'reconnecting'
    } else {
      peer.stats.status = 'connecting'
    }
  }

  // 把当前所有学生连接整理成可渲染的普通对象推给 store
  _emitPeers() {
    if (!this.onPeersUpdate) return
    try {
      this.onPeersUpdate(
        [...this.peers.values()].map((p) => ({
          id: p.student.id,
          name: p.student.name || '学生',
          ip: p.student.ip || '',
          connectedAt: p.connectedAt,
          ...p.stats
        }))
      )
    } catch {
      /* ignore */
    }
  }

  // 对单条连接设置视频码率上限。
  // degradationPreference='maintain-framerate'：带宽不足时宁可降清晰度也要保帧率，
  // 画面更连贯，避免广播卡顿感。
  _applyBitrateToPc(pc) {
    for (const sender of pc.getSenders()) {
      const track = sender.track
      if (!track || track.kind !== 'video') continue
      try {
        const params = sender.getParameters()
        if (!params.encodings || !params.encodings.length) continue
        params.encodings[0].maxBitrate = this.maxBitrate
        params.degradationPreference = 'maintain-framerate'
        sender.setParameters(params).catch(() => {})
      } catch {
        /* 某些平台不支持动态调整，忽略即可 */
      }
    }
  }

  // 运行时整体调整码率（可随时调用，无需重新协商）
  applyBitrate(bps) {
    if (!bps) return
    this.maxBitrate = bps
    for (const { pc } of this.peers.values()) this._applyBitrateToPc(pc)
  }

  // 热切换视频源（改画质/帧率）：用 replaceTrack 换掉视频轨道，
  // peer 连接不断开、也不需要重新协商，正在观看的学生无感知。
  async replaceVideo(newStream) {
    const newVideo = newStream.getVideoTracks()[0]
    if (!newVideo) throw new Error('新采集流中没有视频轨道')
    const oldVideo = this.stream ? this.stream.getVideoTracks()[0] : null

    const jobs = []
    for (const { pc } of this.peers.values()) {
      const sender = pc
        .getSenders()
        .find((s) => s.track && s.track.kind === 'video')
      if (sender) jobs.push(sender.replaceTrack(newVideo).catch(() => {}))
    }
    await Promise.all(jobs)

    // 组装新流：新视频轨 + 保留原有音频轨（若开启过系统声音）
    const merged = new MediaStream([
      newVideo,
      ...(this.stream ? this.stream.getAudioTracks() : [])
    ])
    // 旧轨道最后再停，避免在 replaceTrack 完成前推流中断
    if (oldVideo) {
      try {
        oldVideo.stop()
      } catch {
        /* ignore */
      }
    }
    this.stream = merged
    return merged
  }

  handleAnswer(fromId, sdp) {
    const peer = this.peers.get(fromId)
    if (!peer || !sdp) return
    peer.pc
      .setRemoteDescription(sdp)
      .then(() => {
        peer.remoteSet = true
        // 远端描述就绪后，补加此前到达、被暂存的 ICE 候选
        this._flushIce(peer)
      })
      .catch((e) => console.error('[broadcast] setRemote(answer) error', e))
  }

  handleIce(fromId, candidate) {
    const peer = this.peers.get(fromId)
    if (!peer || !candidate) return
    // setRemoteDescription 之前调用 addIceCandidate 会抛错，先暂存
    if (!peer.remoteSet) {
      peer.pendingIce.push(candidate)
      return
    }
    peer.pc.addIceCandidate(candidate).catch((e) => console.error(e))
  }

  _flushIce(peer) {
    if (!peer || !peer.pendingIce || !peer.pendingIce.length) return
    const list = peer.pendingIce.splice(0)
    for (const c of list) {
      peer.pc.addIceCandidate(c).catch((e) => console.error(e))
    }
  }

  removeStudent(id) {
    const peer = this.peers.get(id)
    if (peer) {
      try {
        peer.pc.close()
      } catch {
        /* ignore */
      }
      this.peers.delete(id)
      this._emitPeers()
    }
  }

  stop() {
    this._stopStats()
    for (const { pc } of this.peers.values()) {
      try {
        pc.close()
      } catch {
        /* ignore */
      }
    }
    this.peers.clear()
    this._emitPeers()
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop())
      this.stream = null
    }
  }
}

// 学生端接收器
export class StudentReceiver {
  constructor(sendSignal, onStream, onStatus) {
    this.sendSignal = sendSignal
    this.onStream = onStream
    this.onStatus = onStatus || null
    this.pc = null
    this.teacherIp = null
    this.teacherId = null
    this.pendingIce = []
    this.remoteSet = false
  }

  handleOffer(fromId, fromIp, sdp) {
    this.teacherId = fromId
    this.teacherIp = fromIp
    this.pc = new RTCPeerConnection({ iceServers: [] })
    this.remoteSet = false
    this.pendingIce = []
    this.pc.ontrack = (e) => {
      if (e.streams && e.streams[0]) this.onStream(e.streams[0])
    }
    this.pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.sendSignal(this.teacherIp, {
          kind: 'ice',
          candidate: plainCandidate(e.candidate)
        })
      }
    }
    // 把连接状态（尤其是断开重连）同步给老师端，让观看状态面板能即时反映
    this.pc.onconnectionstatechange = () => {
      const cs = this.pc.connectionState
      if (this.onStatus) {
        this.onStatus(
          cs === 'disconnected' || cs === 'failed' ? 'reconnecting' : cs
        )
      }
      if (this.onStatus && (cs === 'connected' || cs === 'completed')) {
        this.onStatus('connected')
      }
    }
    this.pc
      .setRemoteDescription(sdp)
      .then(() => {
        this.remoteSet = true
        this._flushIce()
        return this.pc.createAnswer()
      })
      .then((answer) => this.pc.setLocalDescription(answer))
      .then(() => {
        this.sendSignal(this.teacherIp, {
          kind: 'answer',
          sdp: plainSdp(this.pc.localDescription)
        })
      })
      .catch((err) => console.error('[receive] answer error', err))
  }

  handleIce(candidate) {
    if (!candidate) return
    // 还没 setRemoteDescription，先暂存，等就绪后补加
    if (!this.pc || !this.remoteSet) {
      this.pendingIce.push(candidate)
      return
    }
    this.pc.addIceCandidate(candidate).catch((e) => console.error(e))
  }

  _flushIce() {
    if (!this.pc || !this.pendingIce.length) return
    const list = this.pendingIce.splice(0)
    for (const c of list) {
      this.pc.addIceCandidate(c).catch((e) => console.error(e))
    }
  }

  stop() {
    if (this.pc) {
      try {
        this.pc.close()
      } catch {
        /* ignore */
      }
      this.pc = null
    }
    this.pendingIce = []
    this.remoteSet = false
  }
}

// 屏幕捕获（Electron desktopCapturer 提供的源）
// Windows 上「单窗口」捕获走 WGC(Windows Graphics Capture)，窗口被最小化/遮挡、
// 或分辨率帧率过高时底层会报 ProcessFrame failed (0x80004005) 并复用旧帧（画面卡住）。
// 因此这里只设上限、绝不设下限：min 约束会让小于该尺寸的窗口直接采集失败。
export async function captureScreen(sourceId, opts = {}) {
  const { withAudio = false, quality = 'hd', frameRate = 30 } = opts
  const profile = getQualityProfile(quality)
  const mandatory = {
    chromeMediaSource: 'desktop',
    chromeMediaSourceId: sourceId,
    maxFrameRate: frameRate
  }
  if (profile.maxWidth) mandatory.maxWidth = profile.maxWidth
  if (profile.maxHeight) mandatory.maxHeight = profile.maxHeight
  const constraints = {
    audio: withAudio
      ? { mandatory: { chromeMediaSource: 'desktop' } }
      : false,
    video: { mandatory }
  }
  return navigator.mediaDevices.getUserMedia(constraints)
}

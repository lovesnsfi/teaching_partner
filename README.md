# 教学伴侣

一款面向局域网（办公室 / 教室 / 会议室）的桌面沟通工具，集**设备自动发现、即时通讯、文件传输、屏幕广播、录屏与框选截屏**于一体。采用 Electron + Vue 3 开发，**无需任何中心服务器**，同一局域网内的机器打开软件即可互相发现并通信。

---

## 一、核心功能

### 1. 设备自动发现与连接
- **UDP 广播发现**：每 3 秒向局域网广播心跳，12 秒无心跳自动判定离线；正常退出连发 3 次 `bye` 告别包，其他电脑立即显示离线
- **多网卡支持**：自动枚举本机网卡并优先私有网段，可在设置中指定通信网卡；定向子网广播与 `255.255.255.255` 受限广播双发
- **防火墙兜底**：收到对端广播后用 TCP 反向推送在线信息；只要对方发过任意 TCP 消息，本端即可学到其 IP 并回消息，缓解 UDP 入站被拦截导致的「单向看不见」
- **安装器自动放行**：Windows 安装时由 NSIS 脚本添加防火墙入站规则，运行时亦会尽力补加

### 2. 即时通讯
- **单聊**：点对点文字聊天，显示对方昵称、头像与主机名
- **群聊**：任何人都能建群并拉入在线设备；支持退群，成员变更同步通知
- **联系人管理**：凡上线过的设备都会保留为联系人（区分「在线设备」与「持久化联系人」）；可删除离线联系人并同步清理其聊天记录
- **表情与贴纸**：内置 emoji 表情与贴纸
- **图片消息**：选择图片、拖拽附件、Ctrl+V 粘贴截图；图片支持预览、右键**复制 / 转发给多人 / 另存为 / 打开文件**
- **文件传输**：点对点及群发文件，带实时进度显示；文件落盘后可一键打开或在资源管理器中定位
  - **先确认后传输**：发送方先发 `offer`（仅元信息），接收方点「接收 / 另存为 / 拒绝」后才开始分片传数据；「另存为」可自选保存位置，默认落到「下载 / 教学伴侣」目录
  - **可中途取消**：接收中可取消，删除半截文件并通知发送方立刻停发剩余分片
  - 底层为 24 KB 二进制分片的 base64 传输，走同一条 WebSocket 通道
- **新消息提示音**（可开关）、**未读消息红点**、聊天背景水印、历史消息懒加载

### 3. 屏幕广播
- **一键开播**：选择「整个屏幕」或某个应用窗口作为画面源
- **Mesh 一对多**：老师端对每个观看学生单独建立一条 WebRTC 连接，复用已有的 WebSocket 信令通道，无需流媒体服务器
- **画质可调**：标清（约 854×480 / 800 kbps）、高清（约 1280×720 / 2.5 Mbps）、原画（跟随源分辨率 / 8 Mbps）
- **帧率可调**：15 / 30 / 60 帧每秒
- **热切换**：广播过程中修改画质或帧率，已观看的同事**不会断开**（底层用 `replaceTrack` 换轨，无需重新协商）
- **身份自由**：任何人点「开始广播」即成为老师，点别人的「进入」即成为学生
- **独立观看窗口**：学生加入后，老师画面在**单独的窗口**中放大播放（可自由缩放 / 全屏），主窗口只保留「谁在播 / 加入 / 离开」的控制入口；关闭观看窗后仍可重新打开

### 4. 录屏（Windows）
- **ffmpeg 单遍直出 mp4**：`ddagrab`（桌面复制 API，低 CPU）或 `gdigrab` 采屏，H.264 编码，优先 `h264_nvenc` 硬件加速（启动前实编一帧探测可用性），失败自动回退 `libx264`
- **双独立音轨**：麦克风（`dshow`）与系统声音（WASAPI loopback，比浏览器桌面采集更可靠）分别编码为 AAC；摄像头以 `dshow` 采集并通过 overlay 叠加画中画（支持小 / 大两种尺寸）
- **可配置**：分辨率（原画 / 1920×1080 / 1366×768 / 1280×720）、帧率（15 / 30 / 60）、麦克风/系统声音/摄像头设备、编码器（自动 / 软编码 / 硬加速）、保存目录（默认 `视频 / 教学伴侣`）
- **暂停 / 继续**：采用分片录制（`.segN.mp4`），停止时优先流拷贝 concat 拼接，失败则重编码拼接，保证无缝
- **右上角悬浮控制球**：开录时自动出现，严格贴屏幕右上角；悬停时操作按钮在小球**左侧向左展开**，提供暂停/继续、停止并保存、屏幕标注、计时与真实系统音量波形；支持拖拽移动，切到别的标签页或最小化主窗口仍可控制
- 开录前探测系统声音设备可用性并给出警告；录制结果可直接「打开」或「文件夹」定位

### 5. 框选截屏与屏幕标注
- 点击聊天工具栏的截屏按钮（或录屏悬浮球的「屏幕标注」）触发：主进程隐藏主窗口后抓取整屏底图，弹出全屏透明框选层，支持 8 个手柄调整选区与双击确认
- 裁剪结果**写入系统剪贴板**（不自动发送），用户自行 Ctrl+V 粘贴到聊天框；同时保留临时图片文件供后续使用

### 6. 界面与系统能力
- **左侧图标导航 + 三视图**：聊天（设备列表 + 聊天区）、广播、录屏；底部设置与更新进度环
- **无边框窗口**：自绘最小化 / 最大化 / 关闭按钮，蓝色渐变标题栏
- **托盘常驻**：关闭窗口仅最小化到托盘，只有托盘右键菜单的「退出」才真正退出；退出前会对进行中的广播 / 录屏弹确认
- **自动更新**：打包版启动约 10 秒后自动检查，设置 → 关于 可手动检查；发现新版本自动下载，弹窗支持「立即重启安装」或「后台下载」（后台下载时由左侧进度环展示进度），安装前会清理 ffmpeg / 发现 / 信令 / SQLite 句柄
- **Element Plus 界面**：按钮、输入框、下拉框、单选、开关、菜单等统一使用 Element Plus 组件

### 7. 本地持久化
- 聊天消息、群列表、联系人、全部设置项（昵称、头像、网卡、提示音、广播画质帧率、录屏参数等）均保存在本地，重启不丢数据
- 文件类消息重启后不再显示「发送中 / 接收中」

---

## 二、技术体系

| 层次 | 技术选型 |
|---|---|
| 桌面容器 | Electron 30 |
| 前端框架 | Vue 3（组合式 API）+ Pinia |
| 构建工具 | electron-vite 2 + Vite 5 |
| UI 组件 | Element Plus 2.14 + @element-plus/icons-vue |
| 样式方案 | Tailwind CSS 4（@tailwindcss/vite） |
| 屏幕广播 | WebRTC（`RTCPeerConnection`，Mesh 拓扑）+ `desktopCapturer` / `getUserMedia` |
| 录屏编码 | `@ffmpeg-installer/ffmpeg` + `fluent-ffmpeg`（ddagrab / gdigrab / dshow / wasapi） |
| 局域网发现 | Node `dgram` UDP 广播 |
| 信令与文件 | Node `ws` WebSocket |
| 本地存储 | SQLite（node-sqlite3-wasm，原生 better-sqlite3 可选）+ JSON 兜底 |
| 自动更新 | electron-updater 6（generic provider + 镜像加速） |

---

## 三、架构设计

整体为三层、**去中心化**（无服务器），每条 TCP/UDP 通道都跑在各端自己进程内：

```
各客户端对等节点（无中心服务器）
├─ 渲染层（Vue 3 + Pinia）
│    ├─ 聊天 / 群聊 / 文件 / 图片 / 截屏
│    ├─ 广播控制（教师端 WebRTC 推流）
│    ├─ 录屏视图 + 悬浮控制球（独立窗口）
│    └─ 设置 / 更新弹窗
├─ 桥接层（preload.js，contextBridge 白名单 API）
│    └─ window.api：invoke / send / on 事件订阅
└─ 主进程（Node）
     ├─ UDP 41234   设备发现、心跳、上下线
     ├─ WS  41235   聊天 / 群 / 文件分片 / WebRTC 信令
     ├─ ffmpeg      录屏采集编码、设备枚举、音量电平
     ├─ 窗口管理    主窗 / 广播观看窗 / 悬浮球 / 框选层 / 托盘
     └─ SQLite      设置、联系人、群、消息持久化
```

**进程职责**

- **主进程（`electron/`）**：窗口与托盘管理、UDP 发现广播、WebSocket 服务端与客户端、文件分片收发、ffmpeg 录屏、屏幕源枚举、框选截屏、本地持久化、系统路径调用、自动更新
- **预加载脚本（`electron/preload.js`）**：通过 `contextBridge` 暴露受控 API，渲染层不直接访问 Node
- **渲染进程（`src/renderer/`）**：三视图 UI、Pinia 状态、WebRTC 推拉流

**端到端流程**

1. 启动时向本网段 UDP `41234` 广播自身信息，并监听他人广播 → 得到在线设备列表；同时反向通过 TCP 推在线信息兜底
2. 每台机器同时在本机 `41235` 端口起一个 WebSocket 服务端，作为聊天 / 群控 / 文件传输的通道
3. 屏幕广播时，WebRTC 的 offer / answer / ICE 信令**复用第 2 步的 WebSocket 通道**转发，因此不需要额外的信令服务器
4. 老师端为每个学生单独建一路 `RTCPeerConnection`，同享一路采集流（Mesh）

---

## 四、目录结构

```
.
├─ electron/                 主进程（构建输出 CommonJS 到 out/main）
│  ├─ main.js                窗口 / 托盘 / IPC / 文件传输 / 框选截屏 / 防火墙
│  ├─ lan.js                 UDP 局域网发现、网卡枚举与切换
│  ├─ signaling.js           WebSocket 服务端与消息 / 分片发送
│  ├─ persist.js             本地持久化（SQLite 优先，JSON 兜底）
│  ├─ recorder.js            ffmpeg 录屏采集、编码、分片与音量电平
│  ├─ preload.js             contextBridge 暴露受控 API
│  ├─ updater.js             electron-updater 封装、多源探测与事件转发
│  └─ icon.js                托盘 / 窗口图标
├─ src/renderer/
│  ├─ main.js                 Vue 应用入口（注册 Element Plus 与图标）
│  ├─ App.vue                 标题栏 + 左侧导航 + 三视图切换
│  ├─ store/index.js          Pinia 状态（含持久化与全部业务动作）
│  ├─ webrtc.js               TeacherBroadcaster / StudentReceiver / captureScreen
│  ├─ components/
│  │  ├─ DeviceList.vue       设备与联系人列表、建群入口
│  │  ├─ ChatPanel.vue        聊天区、消息渲染、输入与附件
│  │  ├─ ChatImage.vue        图片消息与右键菜单
│  │  ├─ EmojiPicker.vue      表情与贴纸选择
│  │  ├─ ForwardDialog.vue    图片转发（多选会话）
│  │  ├─ GroupModal.vue       建群弹窗
│  │  ├─ BroadcastView.vue    广播控制主视图
│  │  ├─ BroadcastWindow.vue  学生端独立观看窗口
│  │  ├─ RecorderView.vue     录屏设置与控制面板
│  │  ├─ RecorderFloat.vue    右上角悬浮控制球（独立窗口）
│  │  ├─ ScreenShot.vue       全屏框选层
│  │  ├─ SettingsModal.vue    设置面板
│  │  ├─ UpdateDialog.vue     更新提示与下载进度弹窗
│  │  └─ Avatar.vue           头像显示
│  ├─ avatars.js / stickers.js  内置头像与贴纸
│  └─ style.css              Tailwind 基础样式与 Element Plus 主题对齐
├─ assets/                    内置头像、提示音、应用图标
├─ build/installer.nsh        NSIS 安装脚本（防火墙规则）
├─ out/                       构建产物（main / preload / renderer）
├─ dist/                      打包产物（NSIS 安装包）
└─ electron.vite.config.mjs   构建配置
```

---

## 五、快速开始

### 环境要求
- Node.js 18 及以上（建议 20 LTS）
- **Windows**：完整支持全部功能（录屏、系统声音、摄像头画中画依赖 Windows 采集接口）
- **同一局域网**（跨网段互相不可见）

### 安装依赖
```bash
npm install
```

### 开发运行
```bash
npm run dev
```
如需同时验证发现与广播，可在**同一网段的另一台机器**（或同一机器多开实例）重复上述步骤。开发模式跳过更新检查。

### 生产构建
```bash
npm run build        # 产物输出到 out/
npm run preview      # 本地预览构建产物
```

### 打包成安装包
```bash
npm run pack         # 输出到 dist/，Windows 下生成 NSIS 安装包
```
打包配置见 `package.json` 的 `build` 字段：`extraResources` 会把 `assets`（提示音、头像）一并打进安装包，`asarUnpack` 确保 SQLite 的 wasm 文件与 ffmpeg 能被正常读取。Windows 打包需以管理员身份运行终端，否则 `winCodeSign` 解压符号链接会失败。

### 自动更新（GitHub Releases）
- **更新源**：`electron/updater.js` 使用 `generic` provider 按数组顺序探测，优先 `ghfast.top` 加速镜像，不可用时回落 GitHub 官方 `releases/latest/download`；国内自建源可把 `{ name: '自建服务器', url: '...' }` 加到 `UPDATE_FEEDS` 首位
- **客户端**：打包版启动约 10 秒后自动检查更新；设置 → 关于 可手动检查。发现新版本自动下载，下载完成后弹「立即重启」或「后台下载」，重启即完成升级，本地聊天记录与联系人不会丢失
- **发版流程**：
  1. 递增 `package.json` 的 `version`
  2. 打 tag 并推送：`git tag v0.2.7 && git push --tags`
  3. GitHub Actions（`.github/workflows/build.yml`）在 Windows runner 上构建 NSIS 安装包并发布到 Releases（含 `latest.yml` 与 `.blockmap` 增量文件）

### 防火墙
首次安装会自动添加入站规则；开发运行或未走安装器时，请放行以下端口（或以管理员身份运行以自动补规则）：
- **UDP 41234**：设备发现
- **TCP 41235**：聊天 / 群控 / 文件 / 信令

---

## 六、数据存储

数据落在 Electron 的 `userData` 目录（Windows 下通常是 `%APPDATA%\lan-chat-broadcast`）：

| 后端 | 文件 | 说明 |
|---|---|---|
| SQLite（WASM） | `lan-chat.db` | 默认引擎，SQLite 3.53，**无需编译** |
| SQLite（原生） | `lan-chat.db` | 需安装 `better-sqlite3` 并按 Electron ABI 重建，性能更佳 |
| JSON（兜底） | `lan-chat-data.json` | 上述两者均不可用时的降级方案 |

数据表：`kv`（设置项）、`groups`（群）、`messages`（聊天消息，单会话上限 400 条，超出自动删最旧）、`contacts`（历史联系人）。内置消息/图片缓存写入 `userData` 与系统临时目录。

### 为什么默认是 WASM 版 SQLite
原生 `better-sqlite3` 必须与 Electron 的 ABI 匹配（本项目 Electron 30 对应 Node 20，即 ABI 115），而 npm 安装的是按**本机 Node** 编译的版本，直接在 Electron 里加载会报 `NODE_MODULE_VERSION` 不匹配。恢复原生需要：

```bash
npm install better-sqlite3
npm run rebuild          # @electron/rebuild，Windows 需安装 Visual Studio 生成工具
```

代码已按此优先级自动选择：**原生 SQLite → WASM SQLite → JSON**，装好原生版会自动切换，无需改代码。当前默认走免编译的 WASM 方案（同样是真正的 SQLite 文件存储）。

---

## 七、使用小贴士

- **看不到同事**：确认同一网段、防火墙已放行 UDP 41234；若有多网卡，在「设置 → 通信网卡」中切换并等待约 3 秒重新发现
- **广播卡顿/延迟高**：在「设置 → 屏幕广播」把画质降到「标清」、帧率降到 15；这三档支持广播中热切换
- **采集某个窗口失败**：目标窗口**不能处于最小化状态**且需保持可见；若目标是管理员权限程序，需与本软件权限一致。仍失败可改选「整个屏幕」
- **录屏没有系统声音**：在 Windows「声音设置 → 更多声音设置 → 录制」中启用「立体声混音」或确认 WASAPI 环流设备可用，启用后刷新设备列表
- **悬浮球不见了**：仅在录制中显示；开录时若创建失败不会阻断录制，可重启录制恢复

---

## 八、开发约定（维护者须知）

1. **Tailwind 4 不支持 `@apply`**，基础样式一律写在 `src/renderer/style.css` 的 `@layer base` 里，其余地方直接写工具类。
2. **Tailwind 的工具类位于 `@layer utilities`，优先级低于未分层的 Element Plus CSS**。因此**不要用 Tailwind 类去覆盖 `el-*` 组件的外观**（如深色标题栏上的按钮配色），应写在组件自己的 `<style scoped>` 中；布局类（`ml-auto`、`flex-1` 等）不受此限制。
3. `style.css` 中针对原生 `button / input / select` 的样式都加了 `:not([class*="el-"])` 排除，避免污染 Element Plus 组件——新增原生表单规则时请保持该约束。
4. **新增 Element Plus 图标**时，必须同步登记到 `src/renderer/main.js` 的图标清单中（图标为按需注册，否则运行时不显示）。
5. 主进程与预加载脚本**必须输出 CommonJS**（`formats: ['cjs']`），`package.json` **不要**加 `"type": "module"`。
6. 含原生代码或 `.wasm` 的依赖要在 `electron.vite.config.mjs` 的 `external` 中登记，否则打包器会尝试内联导致运行失败。
7. **悬浮球严格贴屏幕右上角**，悬停时操作按钮在小球左侧向左展开；悬浮窗尺寸固定 248×80，悬停只切 CSS，绝不在 hover 时调用主进程 resize（会触发 enter/leave 循环导致跳动）。
8. **悬浮球拖动采用增量协议**：渲染层只把相对位移 `dx/dy` 通过 `recorderFloatMoveBy` 发给主进程，由主进程读真实位置累加并按所在显示器 `workArea` clamp；不要在渲染层用 `window.screenX` 算绝对坐标，也不要用「绝对坐标 + 异步回传修正」（快速拖动会竞态）。拖动用 `@pointerdown` + IPC，不要用 `-webkit-app-region: drag`（会吞掉 hover 事件）。

---

## 九、已知限制

- WebRTC 采用 Mesh 拓扑，观看人数较多时上行带宽压力较大（适合一个班级 / 一个办公室规模）
- 不支持跨网段 / 跨互联网（需自行搭建中继或改用 SFU）
- 屏幕广播目前不包含系统声音（录屏包含）
- 文件传输仅在双方同时在线时完成，不支持离线转发
- 录屏与系统声音采集目前仅支持 Windows

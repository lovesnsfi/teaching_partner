; ============================================================
; 自定义 NSIS 安装脚本片段（由 package.json 的 build.nsis.include 引入）
;
; 解决文件传输“接收后进度永远 0%”的根因：
;   文件传输协议里，接收方点击「接收」后会向发送方回一条 accept，
;   这条 accept 是【反向入站】连接到发送方的 TCP 41235 端口。
;   Windows 防火墙默认拦截未知程序的入站连接，导致发送方收不到 accept、
;   永远不开始分片 —— 接收方进度条卡在 0%。
;   这里在安装/卸载阶段（以管理员权限运行）放行本程序 41235 入站。
; ============================================================

!macro AddFirewallRule
  DetailPrint "正在放行局域网通信端口 TCP 41235（文件传输需要）..."
  ; 先删后加，保证升级后规则指向最新路径、且不产生重复规则。
  ; $\" 是 NSIS 中对双引号的转义；整条命令用单引号包裹，避免与内部双引号冲突。
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name=$\"局域网沟通广播 信令端口$\"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name=$\"局域网沟通广播 信令端口$\" dir=in action=allow protocol=TCP localport=41235 program=$\"$INSTDIR\局域网沟通广播.exe$\"'
!macroend

!macro RemoveFirewallRule
  DetailPrint "正在移除局域网通信端口放行规则..."
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name=$\"局域网沟通广播 信令端口$\"'
!macroend

; electron-builder 会自动在“安装段”调用 customInstall、
; 在“卸载段”调用 customUnInstall（若已定义）。
!macro customInstall
  !insertmacro AddFirewallRule
!macroend

!macro customUnInstall
  !insertmacro RemoveFirewallRule
!macroend

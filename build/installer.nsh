; ============================================================
; 自定义 NSIS 安装脚本片段（由 package.json 的 build.nsis.include 引入）
;
; 放行本程序的入站端口（安装/卸载阶段以管理员权限运行）：
;   · TCP 41235：聊天 / 文件 / WebRTC 信令服务端口（含文件传输反向 accept）。
;     解决文件传输“接收后进度永远 0%”：接收方回传的 accept 是反向入站到发送方
;     该端口，被防火墙拦截会导致发送方永不开始分片。
;   · UDP 41234：局域网设备发现（hello/bye 广播）。Windows 在 Public 网络配置下
;     默认拦截入站，不单独放行会出现「一端看得见另一端、另一端看不见」的单向在线
;     + 单向发不出消息。
; ============================================================

!macro AddFirewallRule
  DetailPrint "正在放行局域网通信端口（TCP 41235 信令 / UDP 41234 发现）..."
  ; 先删后加，保证升级后规则指向最新路径、且不产生重复规则。
  ; $\" 是 NSIS 中对双引号的转义；整条命令用单引号包裹，避免与内部双引号冲突。
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name=$\"教学伴侣 信令端口$\"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name=$\"教学伴侣 信令端口$\" dir=in action=allow protocol=TCP localport=41235 program=$\"$INSTDIR\教学伴侣.exe$\"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name=$\"教学伴侣 发现端口$\"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name=$\"教学伴侣 发现端口$\" dir=in action=allow protocol=UDP localport=41234 program=$\"$INSTDIR\教学伴侣.exe$\"'
!macroend

!macro RemoveFirewallRule
  DetailPrint "正在移除局域网通信端口放行规则..."
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name=$\"教学伴侣 信令端口$\"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name=$\"教学伴侣 发现端口$\"'
!macroend

; electron-builder 会自动在“安装段”调用 customInstall、
; 在“卸载段”调用 customUnInstall（若已定义）。
!macro customInstall
  !insertmacro AddFirewallRule
!macroend

!macro customUnInstall
  !insertmacro RemoveFirewallRule
!macroend

# Donson Monitor Agent

已接入的旧探针可以继续使用，无需重装、重新注册或更换令牌。新节点从这个仓库构建 `monitor-agent`。每台机器在管理端创建独立节点，领取该节点的令牌。令牌只放在该机器上，避免写入命令参数、日志或仓库。

## 从源码构建

以下命令都在 `agent/` 目录执行。使用 Go 1.26.8 及以上的修补版本，使用 1.27 系列时至少选择 1.27.1。首次构建需要下载 `go.mod` 和 `go.sum` 锁定的依赖。测试只用合成数据和本机回环服务。

```sh
go mod download
go mod verify
go test ./...
go build -trimpath -buildvcs=false -o monitor-agent .
./monitor-agent --version
```

Windows 使用 `go build -trimpath -buildvcs=false -o monitor-agent.exe .`，再运行 `.\monitor-agent.exe --version`。自建版本默认显示 `dev`，发行时可添加 `-ldflags "-X main.Version=自己的版本号"`。

## 首次接入

把示例域名改成面板的最终 HTTPS 地址。探针向该地址主动建立连接，机器无需开放入站端口。只有本机回环地址允许明文 HTTP。请直接填写最终地址，带凭据的请求不会跟随重定向。

### Linux 与 macOS 上的 Bash

下面的命令在子 Shell 内运行。输入令牌时没有回显，按 Ctrl+C 停止前台进程，退出后变量随子 Shell 清除。

```bash
(
  export MONITOR_SERVER='https://monitor.example.org'
  read -rsp 'Node token: ' MONITOR_TOKEN || exit 1
  printf '\n'
  export MONITOR_TOKEN
  ./monitor-agent --check-config && exec ./monitor-agent
)
```

### Windows 上的 PowerShell 7

```powershell
$env:MONITOR_SERVER = 'https://monitor.example.org'
$env:MONITOR_TOKEN = Read-Host 'Node token' -MaskInput
try {
    .\monitor-agent.exe --check-config
    if ($LASTEXITCODE -eq 0) { .\monitor-agent.exe }
} finally {
    Remove-Item -LiteralPath Env:MONITOR_TOKEN -ErrorAction SilentlyContinue
}
```

`--check-config` 只校验本地参数和凭据格式，不采集指标、不连接服务器，也不改写流量文件。正式启动后，在管理端确认此节点的上报时间持续推进。默认使用 WebSocket。网络环境仅支持 HTTP 上报时可选用 `--mode=http`，地址仍使用 HTTPS。两种方式都通过 `Authorization` 请求头传递令牌。

## Linux 常驻服务

[服务模板](systemd/monitor-agent.service) 适用于支持 `LoadCredential` 和 `%d` 的 systemd。安装步骤面向全新的机器。已有服务先阅读下方升级说明，避免同时启动两个上报进程。

1. 在上一步已构建的 Linux 机器上放置程序和配置。把 `agent.env` 中的 `MONITOR_SERVER` 改为自己的地址。用编辑器在 `token` 文件中只写一行节点令牌。

   ```sh
   sudo install -m 0755 monitor-agent /usr/local/bin/monitor-agent
   sudo install -d -m 0700 /etc/donson-monitor-agent
   sudo install -m 0600 systemd/agent.env.example /etc/donson-monitor-agent/agent.env
   sudoedit /etc/donson-monitor-agent/agent.env
   sudoedit /etc/donson-monitor-agent/token
   sudo chmod 0600 /etc/donson-monitor-agent/token
   ```

2. 安装并验证服务。systemd 会将令牌以只读凭据文件的形式提供给临时低权限用户。流量状态保存在该服务独享的 `/var/lib/donson-monitor-agent/`。

   ```sh
   sudo install -m 0644 systemd/monitor-agent.service /etc/systemd/system/monitor-agent.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now monitor-agent.service
   sudo systemctl status monitor-agent.service
   ```

3. 查看最近一次上报和重连记录，可用 `sudo journalctl -u monitor-agent.service -n 30`。轮换节点令牌后更新 `token`，再执行 `sudo systemctl restart monitor-agent.service` 让 systemd 重新加载凭据。

模板默认不给进程额外权限。ICMP 任务依赖系统的 `ping` 工具和普通用户执行权限。所在主机限制 ICMP 时优先选用 TCP 或 HTTP 任务。如必须使用 ICMP，可根据主机策略通过 `sudo systemctl edit monitor-agent.service` 单独授予下述能力，保存后重启并复测该任务。

```ini
[Service]
CapabilityBoundingSet=CAP_NET_RAW
AmbientCapabilities=CAP_NET_RAW
```

## 配置与隐私

命令行显式参数优先，其次为 `MONITOR_` 环境变量，最后读取同名的 `CF_MONITOR_` 兼容变量。例如，原有的 `CF_MONITOR_SERVER` 和 `CF_MONITOR_TOKEN` 继续有效。新旧凭据来源不会混用。指定凭据文件后若无法读取，程序会退出。

| 配置 | 用途 |
| --- | --- |
| `MONITOR_SERVER` | 面板根地址，可带部署路径，禁止嵌入用户名或口令 |
| `MONITOR_TOKEN_FILE` 或 `MONITOR_TOKEN` | 二选一。文件使用单行纯文本，目录和文件只允许持有者访问 |
| `MONITOR_MODE` | 默认 `websocket`，也可用 `http` |
| `MONITOR_IP_MODE` | 默认 `local`，只上报本机网卡的公网地址。`off` 省略地址字段。`public` 主动向 ipify 和 icanhazip 查询出口地址。`legacy` 先查询出口，失败时可能上报私网地址 |
| `MONITOR_TRAFFIC_STATE_FILE` | 流量状态文件路径，默认优先取可执行文件同目录的 `traffic-state.json`。请确保目录可写且仅该进程使用 |
| `MONITOR_TRAFFIC_RESET_DAY` | 每月重置日 1 至 31。服务端下发的有效策略优先，未下发时沿用本地配置 |
| `MONITOR_NIC_INCLUDE`、`MONITOR_NIC_EXCLUDE` | 逗号分隔的网卡匹配规则。默认优先统计默认路由网卡，排除隧道和虚拟接口，防止重复累计 |
| `MONITOR_MOUNT_INCLUDE`、`MONITOR_MOUNT_EXCLUDE` | 挂载点或设备筛选规则，可用通配符 |
| `MONITOR_CONTAINER_DISK_TOTAL_BYTES` | 容器无法识别独立磁盘时，可指定已核实的容量。无法测量的用量仍为空 |
| `MONITOR_DISK_USAGE_FILE` | 可选的本地目录用量缓存。容器目录采集器单独运行，默认禁用，网络探针无需 root 权限 |
| `MONITOR_NAME` | 可选节点名称。修改名称不会改变令牌身份 |

`off` 只控制上报字段，面板及其反向代理仍能看到连接来源。启用外部询址时，外部服务会看到请求来源地址，探针不会向它们发送令牌。面板分配的 ICMP、TCP、HTTP 和网站检查由本机执行，目标经过公网地址检查。使用 `./monitor-agent --help` 查看采样、重连和本地目录采集参数。

首次采样还没有网速基线。面板会将暂时无法取得的网速和其他读数显示为 `—`，实测零值仍显示为零。断线期间，探针对已分配的任务继续测量，每个任务只保留最近的结果和测量时间。恢复连接后，服务端按测量时间和任务版本判断结果是否仍有效。

## 升级与回退

保留旧程序、服务配置和令牌，先用新版 `--version` 与 `--check-config` 验证。切换前只停止准备升级的那一个探针，备份原有 `traffic-state.json` 及其 `.bak`、`.tmp` 等同目录文件。沿用原来的 `MONITOR_TRAFFIC_STATE_FILE` 路径，或将整组文件安全迁移到服务可写的独立目录，检查权限后再启动。服务模板首次启用时使用新的状态目录，需要显式迁入旧状态才能保留本期基线。保持网卡筛选及重置日不变，重启后核对本期计数和最新上报。回退先停止新版，切回保留的旧程序和服务配置，优先沿用最新兼容计数，避免覆盖运行期间的增量。

采集和上报协议沿用 CF VPS Monitor 贡献者的实现并作了修改。许可和署名见 [LICENSE](../LICENSE) 与 [NOTICE](../NOTICE.md)。

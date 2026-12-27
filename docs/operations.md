# 自托管运维

下列命令在 Linux 的源码根目录运行。先按 [README](../README.md) 安装依赖并完成构建。请使用专用、非 root 的服务账户。

## 第一次部署

1. 准备一个空的专用 PostgreSQL 17 集群，创建数据库 `monitor_local`。安装器要在集群内建立角色，初始化账号需有创建角色及管理此库的权限。安装器拒绝已有应用角色、已有 `clients` 表或同一集群里的其他业务数据库。不要填共享数据库、远程数据库或现有生产库。
2. 准备一个仓库外、尚不存在的私有目录。以下示例的父目录必须已存在。将 HTTPS 地址改为自己的域名，末尾不要加斜杠。

```sh
umask 077
export CONF="$HOME/.monitor-private"
node local/setup.mjs prepare "$CONF" https://monitor.example.org
```

3. 在本机编辑 `$CONF/setup.json` 中的 `target`。地址只允许本机回环或绝对路径的 Unix 套接字。口令填在受保护文件里，勿放在命令行。端口字段 `port` 在顶层指 Web 服务端口，位于 `target` 内时指数据库端口。保留生成的随机密钥。安装前核实 `dedicated` 所声明的独立集群条件成立。
4. 安装程序会生成权限受限的 `runtime.json`，并在同一数据库事务中初始化结构和首个管理员。若数据库连接失败，可在确认数据库仍为空后重试。再次执行不会重置已有管理员。首次口令在 `$CONF/first-login.json`，请通过本地安全编辑器读取。

```sh
node local/setup.mjs install "$CONF"
MONITOR_CONFIG="$CONF/runtime.json" node local/server.mjs
```

5. 通过与 `origin` 一致的域名访问 `/login`。修改初始密码并启用双重验证，离线保管恢复码，移除已失效的首次口令文件。将 `setup.json` 另行加密保管。日常运行只需要 `runtime.json` 和其中指定的私有可写目录。不要把私有目录设为静态资源目录。

`runtime.json` 默认 `schedule` 为 `false`。这会暂停定时任务、手动维护、通知测试和主动网站检查，并限制外部请求。核实网站目标、通知配置和网络权限后，可改为 `true` 并重启本站服务。运行一个调度实例即可，默认约每两分钟触发一次。不要再并行启动外部 Cron。

### 入口和代理

服务只监听本机。通过隧道或反向代理终止 TLS，保留原始 `Host` 和 `Origin`，支持 WebSocket Upgrade，关闭 `/api/` 的代理缓存。只信任入口代理写入的 `CF-Connecting-IP`。代理必须覆盖访客提供的同名头，避免限流使用错误地址。一个直接面对访客的 Nginx 示例片段如下。如果前面还有 CDN，应先按其文档配置可信来源和真实地址。

```nginx
location / {
    proxy_pass http://127.0.0.1:9462;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header CF-Connecting-IP $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
}
```

上线后检查 `/api/setup/status` 中的 `provider` 为 `local-postgresql`，匿名请求 `/api/admin/clients` 返回 401，`/api/preview` 返回 404。打开两个浏览器窗口核对公开范围与退出行为。修改服务器的公开备注前，请确认其内容适合任何访客阅读。

## 配置 Go 探针

在后台添加节点。每个节点使用独立的密钥，生成的命令可能包含密钥，请在受信任的终端里运行，勿发到工单或公开日志。面板的默认安装脚本和发行文件来自上游 `kadidalax/cf-vps-monitor`。需要固定版本时在安装选项中指定标签，先验证签名或校验和。使用本仓库源码构建时，在 `agent/` 目录执行 `go build -o cf-monitor-agent .`，按 `./cf-monitor-agent -h` 查看本版本的运行参数。修改面板不会自动替所有远端机器升级探针。

### 可选的探针优先策略

网站需开启远端探针并允许其参与主状态判定。可额外将 `MONITOR_WEBSITE_POLICY` 设为权限为 0600 的绝对文件路径。内容为 JSON 数组，每项含整数 `id` 和对应完整目标 URL 的 UTF-8 SHA-256 小写十六进制摘要 `sha256`。URL 必须与数据库保存值逐字节相同。文件最多 4096 字节且最多 40 项，不需要时不设置此变量。启用前请先确认探针位置与任务范围。改址后原策略自动失配，需重新核对后再绑定。

绑定后，主状态优先依据有效窗口内的远端结果。窗口取检查周期加 30 秒、宽限期和 180 秒中的最大值。过期时等待复核，备用检查失败独立显示。未经绑定的网站保持默认规则。请把策略和配置单独备份。

## 备份与恢复

后台的加密配置导出适合迁移配置。需要完整历史、节点身份和审计记录时，使用数据库备份工具。`setup.json` 中的归档密钥和会话密钥均需离线备份。丢失会话密钥可导致已有双重验证密文无法解密。

```sh
umask 077
export MONITOR_CONFIG="$HOME/.monitor-private/setup.json"
node local/operations.mjs backup "$HOME/monitor-$(date -u +%Y%m%d-%H%M%S).signal"
```

新版整库归档固定为 20 张表，包括 18 张业务表、通知投递状态和本地探针任务号映射。活动和已退役的任务号随数据保留。归档不包括外部代理配置、运行配置、策略文件、实时连接和 Durable Objects 本地文件。单独保护这些配置。不要复制正在写入的 SQLite 文件。

归档使用 AES-256-GCM。保持副本和密钥分开，使用独立测试机或全新集群演练恢复。以下命令中，`MONITOR_CONFIG` 必须指向**恢复目标的专用配置**，保留原 `archiveKey` 与 `jwt`，更换目标数据库和运行角色口令。禁止使用现役库演练。

```sh
node local/operations.mjs init
node local/operations.mjs restore /absolute/path/to/backup.signal
node local/operations.mjs verify
```

比对表行数、序列与快照回执，并检查账户和现有探针身份。迁移验证默认要求至少一个节点。确认旧写入端已排空后，再把 `verify` 返回的 `snapshot` 和 `receipt` 分别写为 `approvedSnapshot` 与 `approvedReceipt`。执行 `node local/operations.mjs activate` 后用独立的运行配置启动目标。运行配置仅提供 `target`（用户 `cf_monitor_worker`）、`origin`、`port`、`dir`、`jwt`、`mode` 和 `schedule`。首次启用前先关闭调度。恢复工具拒绝覆盖已启用的数据库。

## 升级与回退

### 从早期 2.0.1 自托管版本升级

仅适用于使用 [上一版自托管代码](https://github.com/DonsonHH/Donson-Monitor/commit/cefed9bbffa21f7628bd4d14b57c3c9cd8bc076281c84b47e8b501a12319fa36) 安装、已启用且已核验的专用 PostgreSQL 数据库。新安装不需要运行升级程序。原始云端数据库请单独规划导入，不能直接执行本节的命令。

1. 在旧版目录用旧版 `local/operations.mjs backup` 导出 18 表归档，保存运行配置、策略及密钥。在单独的空集群用同一旧版本完成恢复和核验。新版恢复程序会拒绝不同表集的旧归档。
2. 新版本构建到独立目录。先在不接收外部流量的副本演练。在正式维护窗口停止本站应用和所有写入端，保持数据库运行。确保管理配置指向目标专用库，权限为 0600。`check` 会暂时加锁并在同一事务中试运行后回滚，避开业务高峰。

```sh
export MONITOR_CONFIG="$HOME/.monitor-private/setup.json"
node local/upgrade.mjs check
node local/upgrade.mjs apply
```

3. 核对两个命令均返回 `unchanged: true`，且 `apply` 返回 `committed: true`。程序逐表比较原有字段内容与业务序列，保存旧版数据库函数，增加新字段和本地任务映射。遇到错误应先确认当前函数和版本，再决定下一步。
4. 用原 `runtime.json` 启动新版。核验公开范围、匿名管理拒绝、登录、实时上报、网站检测和历史入库。旧版没有配置版本号的检查在「网站 → 编辑 → 过往记录」中查看，按原保留策略过期。新的可用率在收到当前配置的样本后开始计算。最后重新导出并在新集群验证 20 表归档。

### 回退到原有应用

如果需要回退，停止本站应用和其他写入，使用新版管理程序运行 `node local/upgrade.mjs rollback`，核验通过后用原运行配置启动旧应用。保留升级后已写入的记录、附加字段及当前数据库。不要恢复旧快照覆盖现库。

再次升级时，先停写并在新版目录用相同管理配置运行 `node local/upgrade.mjs resume`。回退期间写入的旧格式网站检查保留在过往记录。`rollback` 和 `resume` 只支持执行过上述原地升级的数据库。

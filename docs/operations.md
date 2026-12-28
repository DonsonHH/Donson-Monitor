# 单机运行手册

一台主机上运行一套 Web 服务和一个独立 PostgreSQL 17 集群。只发布 Web 的 HTTPS 入口。数据库用本地 Unix 套接字或回环地址，Web 进程只绑定 `127.0.0.1`。程序包、持久数据库、私有配置和异机备份分开保管。

## 全新安装

准备一个空的专用 PostgreSQL 17 集群。在该集群内创建名为 `monitor_local` 的空数据库。设置仅用于安装和备份的数据库所有者，初始化时须能创建角色、数据库对象和授权。示例使用 `postgres`，不要在共享集群运行。请使用普通操作系统用户执行 Node 命令，下面的示例目录应提前按需选择，并由该用户控制。

```sh
npm ci
npm ci --prefix local
npm run build
node local/build.mjs ../monitor-3
cd ../monitor-3
sha256sum --check SHA256SUMS
npm ci --prefix local --omit=dev --omit=optional --ignore-scripts
node local/setup.mjs prepare "$HOME/monitor-secrets" https://monitor.example.org
```

把示例网址换成自己的规范 HTTPS 来源，末尾不带路径或斜杠。`prepare` 只创建新目录，生成独立的运行密钥、数据库角色密码、归档密钥和初始登录信息。目录必须位于程序目录以外。Linux 目录权限使用 `0700`，配置文件使用 `0600`。Windows 请使用当前账号专有的目录及 ACL。

1. 用本地编辑器打开 `monitor-secrets/setup.json`。填入 `target` 中的本地数据库连接信息。默认 Web 端口为 `9462`，先确认可用。保留 `dedicated` 及生成的三个独立密钥。
2. 执行以下命令。`install` 仅初始化空库并创建初始管理员。已存在角色或数据表时会拒绝重装。初始化失败后先检查错误和已有的运行配置。

   ```sh
   node local/setup.mjs install "$HOME/monitor-secrets"
   MONITOR_CONFIG="$HOME/monitor-secrets/runtime.json" node local/server.mjs
   ```

3. 反向代理把该域名转发至 `http://127.0.0.1:9462`，保留原 `Host`、`Origin` 和 WebSocket 升级头。为 API 与 HTML 禁用共享缓存。仅对带内容哈希的静态资源设置长期缓存。清理传入的客户端地址头，并按[安全说明](../SECURITY.md)用可信来源地址覆盖。代理空闲超时应大于服务的 25 秒连接保活间隔，建议至少 75 秒。
4. 在主机上确认以下请求均成功。首页与管理入口检查应通过真正的外部 HTTPS 地址完成。

   ```sh
   curl --fail -H 'Host: monitor.example.org' http://127.0.0.1:9462/api/setup/status
   curl --fail -H 'Host: monitor.example.org' http://127.0.0.1:9462/api/public/bootstrap
   ```

5. 打开 `/admin`，用 `first-login.json` 中的账号与随机密码登录，修改初始密码并安全移除初始密码文件。建议启用双重验证，恢复码离线保存。在管理台创建节点并按[探针接入](../agent/README.md)完成绑定。
6. 常驻运行时只让低权限服务用户读取 `runtime.json`。可用 systemd 的 `LoadCredential` 传入只读副本，服务的 `MONITOR_CONFIG` 指向该副本的绝对路径。工作目录固定在已校验版本，启动命令为 `node local/server.mjs`。数据库所有者配置与归档密钥不应交给 Web 服务。

## 调度和监测结果

新安装的 `runtime.json` 默认 `schedule` 为 `false`。确认目标和通知渠道后，按需改成 `true` 并重启 Web 进程。每 15 秒扫描一次到期网站，最多同时直检 4 个目标。告警及分批清理约每 120 秒调度一次。遇到上次扫描尚未结束，下一轮接续处理。管理台的“设置 → 运行”显示最近一次扫描、最近一轮告警与清理、失败分类及资源占用。手动直检和测试通知都是即时操作，即使自动调度关闭也可能联系目标。

- 一台节点只需一个探针，默认使用 WebSocket。上报、历史持久化、连通性检查和网站检查各有独立周期。采集端的本期上传、下载与主机账单可能采用不同口径。仪表盘总量为本期收发合计，节点详情另列额度统计方式。
- 节点到期日按北京时间显示，填写纯日期时以该日北京时间零点为准。编辑其他信息会保留已存的到期时刻。采样和检查的时间按浏览器本地时间显示。
- 直接检查支持 HTTP、HTTPS 和带端口的 TCP。按地区或指定节点分配远端检查时，目标会提供给对应探针。更换目标或关键检查条件会发放新的任务标识，过期结果不会并入新历史。
- 服务端和 3.0.1 起的 Go 探针按首跳 HTTP 响应判断，不跟随跳转。检查会验证跳转地址，忽略只在浏览器内使用的片段。旧探针可能仍按最终页面判断。直检的有效期至少覆盖配置间隔、扫描等待、请求超时及 5 秒余量。只保留一小时历史、每天检查一次时，最后的状态摘要仍会保留到下一次检查到期，历史记录按保留期清理。
- 网站可用率、次数和失败数统计所选时段的所有有效检查。图表最多 720 点，保留两端，密集时段优先展示失败和慢请求。检查记录可以翻页。若监测配置或历史保留范围已改变，请返回最新记录。
- 远端判定的有效期比历史保留期长时，每个启用中的目标最多额外保留 3 条仍有效的判定依据，分别是最近一次远端检查、最近一次远端成功和最近一次直检。到期或更改监测目标后，下一轮清理会按普通保留期处理。
- 每个探针按网站顺序最多接收 20 个有效目标。管理台提示未分配或部分未分配时，检查目标地址，调整顺序或改选空闲探针。重新排序会改变谁先取得剩余名额。新探针上报实际测量时间，旧探针缺少该字段时使用该批样本的时间。
- 如需对部分网站使用远端优先，请由操作者将 `MONITOR_WEBSITE_POLICY` 指向权限为 `0600` 的绝对路径。文件是 JSON 数组，每项只包含数值 `id` 及 `sha256`，后者为数据库当前完整 URL 的 UTF-8 字节摘要，使用 64 位小写十六进制。按实际存储值计算，末尾斜杠也参与匹配。不要把目标或摘要提交到仓库。未设置此变量时采用普通判定。指定网站还须启用监测、远端检查和远端状态判定。变更文件后重启服务。启用优先规则后，备用直检单独展示，远端结果过期时等待复核。
- 通知可独立关闭。只有选择并填妥渠道后才会实际投递。留空表示保留已存凭据，清除时勾选对应选项并保存。只有确认收件人允许时才能点测试发送。

## 加密备份与隔离恢复

备份命令使用安装时保留的所有者配置，以只读一致性快照读取 20 张表。包括账号、凭据状态、告警投递、探针任务映射、业务序列和历史数据。旧主题表仅供归档兼容，页面不执行其内容。`SIGNAL1` 归档逐段压缩并以 AES-256-GCM 加密和校验。只能写入新的绝对文件路径。一次运行失败留下的文件不得当作已完成的备份。

```sh
umask 077
export MONITOR_CONFIG="$HOME/monitor-secrets/setup.json"
node local/operations.mjs inventory
node local/operations.mjs backup "$HOME/monitor-backup-01.signal"
sha256sum "$HOME/monitor-backup-01.signal"
```

将归档复制到另一个故障域并复核文件摘要。`archiveKey` 用于解密归档，原 `jwt` 也用于恢复验证器信息。将二者和可选的网站策略分别放入受保护的离线保管库。不要将密钥与密文放在同一公开位置。文件摘要一致后仍须在隔离库验证恢复。

1. 准备**另一个新的专用集群**和空库。调用 `prepare` 生成独立的恢复目录。只在该目录的 `setup.json` 中填写隔离库的 `target`、原 `archiveKey` 和原 `jwt`。保留新生成的 `runtimePassword`。恢复已有账号时跳过 `install`。
2. 运行以下命令。`init` 只创建结构和受限角色。重复恢复可重放更新的完整快照。未激活库才允许恢复，校验时检查表结构、摘要、序列及节点身份。

   ```sh
   export MONITOR_CONFIG="$HOME/restore-secrets/setup.json"
   node local/operations.mjs init
   node local/operations.mjs restore "$HOME/monitor-backup-01.signal"
   node local/operations.mjs verify
   ```

3. 保留 `verify` 返回的 `snapshot` 和 `receipt`。在隔离库中比较表数、行数、权限和采样时间。需要只读复核页面时，单独创建私有 `runtime.json`，填入 `origin`、`port`、`dir` 绝对路径、原 `jwt`、`mode` 为 `candidate`、`schedule` 为 `false`、原样的 `snapshot`。`target` 指向隔离库，用户为 `cf_monitor_worker`，密码为该库新生成的 `runtimePassword`。用单独的回环端口和匹配的 `http://127.0.0.1:端口`，或独立的受保护 HTTPS 入口。只读模式拒绝登录、上报和实时连接。
4. 日常恢复演练到此结束。灾难切换时先关闭旧写入端、排空探针请求、重做最终备份并重新恢复核验。确认不再有旧写入者后，在恢复目录的所有者配置中写入 `approvedSnapshot` 和 `approvedReceipt`，原样取自最后一次核验。执行 `node local/operations.mjs activate`。停掉只读候选，在运行配置中改用正式 HTTPS 来源和 `mode` 为 `live`，先关闭调度，启动新服务。核对探针、登录、公开范围、实时和历史后才按需开启调度。恢复命令不会自动创建运行配置或变更路由。

## 应用升级和回退

单实例把会话和实时连接保存在内存中，重启后管理员需要重新登录。新版在数据库中持有写入锁，避免第二个新版实例意外同时写入。旧版不认识这把锁，切换前仍须保证前一个进程已经退出。先在独立库验证实际安装结构和新旧写入，再做加密备份、恢复和版本清单校验。

升级兼容的本地部署时保留数据目录、运行密钥和现有配置。准备独立版本目录，停旧 Web、原子替换程序目录指针、启动新 Web。检查本机接口、外部资源哈希、探针重新上报、历史入库和检查调度。需要回退时只切回旧程序，保留最新数据库以及切换后的新增记录。跨数据库版本迁移须另做兼容验证。本工具不接管任意第三方云库。

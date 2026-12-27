# Donson Monitor

在一台机器上托管服务器监控、网站状态页与管理后台。Go 探针通过 WebSocket 上报，服务端用本地 workerd 处理请求，PostgreSQL 保存配置和历史数据。部署时无需开通 Cloudflare Workers 或 Supabase 项目。

[本地演示](#本地演示) · [部署与恢复](docs/operations.md) · [开发与测试](docs/development.md) · [安全说明](SECURITY.md) · [项目来源](NOTICE.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
  <img src="docs/images/overview.png" alt="模拟的节点概览，展示在线数、地区、吞吐量、负载和运行时间">
</picture>

## 面板能做什么

- **查看节点**　按地区、在线状态和负载筛选，进入详情查看处理器、内存、磁盘、网络和延迟历史。
- **监测网站**　区分探针结果与本地备用检查。启用探针优先后，过期样本显示「等待复核」，备用异常单独列出。
- **管理资源**　批量调整分组与可见性，管理采集凭据、延迟任务和通知规则。关闭历史记录仍可查看实时数据。
- **保护管理权限**　支持双重验证、敏感操作复核和审计日志。公开接口过滤隐藏节点与受保护的网站地址。

## 本地演示

使用 Node.js 24.12 或更高的 24.x 版本与 npm 11。请在普通用户账户下执行。演示会创建一次性 PostgreSQL 实例，所有截图均来自模拟数据。

```sh
git clone https://github.com/DonsonHH/Donson-Monitor.git
cd Donson-Monitor
npm ci --ignore-scripts
npm --prefix local ci --ignore-scripts
npm run build
npm run preview
```

打开 [本机面板](http://127.0.0.1:9462/)，点击「管理」和「进入演示后台」。端口冲突时设置 `PREVIEW_PORT`。在终端按 Ctrl+C 正常退出并清理临时库。演示会自动登录，请勿将该端口映射到公网。Linux 上首次启动前请参阅[原生依赖说明](docs/development.md#原生依赖)。

## 管理与部署

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/console-dark.png">
  <img src="docs/images/console.png" alt="模拟的服务器管理界面，含搜索、分组、排序、可见性及节点操作">
</picture>

正式部署使用独立的新 PostgreSQL 集群。安装器生成随机管理员密码、会话密钥和数据库运行凭据。服务只监听回环地址，外部访问由可信的 HTTPS 反向代理转发。调度默认关闭，配置好目标和通知后再开启。

| 目标 | 从这里开始 |
| --- | --- |
| 第一次部署 | [准备专用数据库与管理员](docs/operations.md#第一次部署) |
| 安装采集端 | [配置 Go 探针](docs/operations.md#配置-go-探针) |
| 日常维护 | [备份、恢复和升级](docs/operations.md#备份与恢复) |
| 查看手机布局 | [移动端截图](docs/images/mobile.png) |
| 参与开发 | [架构、测试和打包](docs/development.md) |

## 来源与许可

基于 [CF VPS Monitor](https://github.com/kadidalax/cf-vps-monitor) 独立维护。界面使用 [Liquid Glass UI](https://github.com/bilalgursen/liquid-glass)，WebGL 不可用时保留可操作的控件。项目采用 [MIT 许可](LICENSE)，第三方组件、地图和标识的归属见 [NOTICE](NOTICE.md)。

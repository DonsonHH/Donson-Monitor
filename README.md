# Donson Monitor

一台服务器就能运行的节点与网站监控面板。总览展示离线节点、网站故障和异常前后的网络变化。访客和探针使用公开入口。管理员通过私有连接登录独立工作台，管理探针、检查任务、告警与账号。

[本地预览](#本地预览) · [安装与回退](docs/operations.md) · [探针接入](agent/README.md) · [开发与验收](docs/development.md) · [安全边界](SECURITY.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
  <img alt="监测总览，包含网络速率、异常、资源占用与最近的网站检查" src="docs/images/overview.png" width="100%">
</picture>

## 从异常查到原因

- **节点**。查看 CPU、内存、磁盘、GPU 和网络读数。历史图可用键盘逐点浏览，连通性结果同时给出平均时延和丢包。断线时保留最近采样，并明确标示数据状态。
- **网站**。按小时或整天查看耗时曲线，逐页核对检查结果。更换目标会分隔新旧记录。指定站点可以优先采用远端探针，单列备用直检异常，远端结果过期时显示等待复核。
- **工作台**。新建和隐藏节点、调整顺序、轮换密钥、修改采样与保留策略。可用 Telegram、邮件、Webhook 接收通知。新安装默认关闭调度和外发渠道。
- **账号**。支持验证器、一次性恢复码、设备撤销和审计。重要操作在身份验证过期后要求复核。新生成的探针令牌只显示一次。

外观可切换浅色、深色或跟随系统，同一浏览器的其他标签会同步。两个标签同时编辑设置时，后提交的页面会保留草稿并提示冲突。短暂断网后，重新确认原会话即可恢复非敏感设置草稿。关闭或刷新标签会清除草稿。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/console-dark.png">
  <img src="docs/images/console.png" alt="管理台的节点列表、实时速率、计费周期和可见范围" width="100%">
</picture>

[手机界面](docs/images/mobile.png) · [网站故障详情](docs/images/website.png) · [采样与保留](docs/images/settings.png)　所有截图均为本地模拟数据。

## 本地预览

使用 Node.js 22.23 或更高版本与 npm。在支持内嵌 PostgreSQL 的系统上，以普通用户执行以下命令。

```sh
npm ci
npm ci --prefix local
npm run build
npm run preview
```

打开 [本地预览](http://127.0.0.1:9479)，从项目根目录下的 `.monitor-preview/preview-state.json` 读取本次临时账号和密码。模拟预览在同一页面展示访客和管理流程，正式部署会拆分两个入口。端口冲突时设置 `PREVIEW_PORT`。正常按 Ctrl+C 退出后，临时账号、数据库和本次运行状态都会清理。预览不向外部网站或通知渠道发请求。请勿向预览库录入真实凭据。

## 部署结构

```text
访客和 Go 探针 ── HTTPS / WSS ── 反向代理 ── 回环 9462 ──┐
                                                       ├─ Node.js ── PostgreSQL
管理员 ── 本机浏览器 ── 私有 SSH 连接 ─────── 回环 9463 ──┘
```

3.0 采用单进程原生 HTTP 与 WebSocket 服务。前端由 React、TypeScript 和 Liquid Glass UI 构建。PostgreSQL 保存身份、配置、历史和投递记录。服务端直接执行参数化查询，无需云数据库账号、边缘计算绑定或额外的兼容进程。

新部署需要独立 PostgreSQL 17 集群、HTTPS 反向代理和受保护的运行配置。按[操作手册](docs/operations.md)只代理访客端口，并从管理电脑建立私有连接。公网访问登录页和管理接口会返回 404。已有探针可继续使用原令牌和上报地址。升级前核对数据库结构，保存旧程序并验证加密归档。不要在已有数据库上执行初始化。

## 来源与许可

按 [MIT](LICENSE) 发布。探针协议、部分采集实现及兼容数据格式沿用 CF VPS Monitor 项目。页面和服务端在本仓库独立维护。完整署名、组件版本与素材说明见 [NOTICE](NOTICE.md)。

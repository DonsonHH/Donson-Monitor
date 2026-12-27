# 开发与测试

## 请求路径

React 页面通过同源 HTTP 和 WebSocket 连接本机 workerd。`local/entry.mjs` 校验主机名，处理静态资源并分发请求。`worker/src/` 负责 API、登录、通知和实时状态。`local/runtime.mjs` 建立仅监听回环的 RPC 服务，`local/db.mjs` 按 PostgreSQL 的函数签名绑定参数。实时连接和限流使用本地 Durable Objects，持久业务数据进入 PostgreSQL。

| 目录 | 负责内容 |
| --- | --- |
| `frontend/src/signal` | 公开面板、导航、搜索、登录、表单和实时状态 |
| `frontend/src/pages/admin` | 节点、网站、通知、账户和审计管理 |
| `worker/src` | Worker 请求处理、实时对象、调度和数据库接口 |
| `local` | 独立运行时、隔离预览、安装器、归档和集成测试 |
| `supabase/migrations` | 沿用上游目录名的 SQL 文件，本地直接交给 PostgreSQL |
| `agent` | Go 探针、安装脚本和测试 |

## 原生依赖

使用 64 位 Node.js 24、npm 11、Go 1.26.8 或更新的已修补版本。使用 Go 1.27 系列时，最低补丁版本为 1.27.1。开发依赖包含当前平台的 PostgreSQL 和 workerd 可执行文件。安装时不要省略 optional dependencies。若 Linux 上使用 `--ignore-scripts`，演示与测试前须恢复临时 PostgreSQL 包内的链接。

```sh
node "local/node_modules/@embedded-postgres/linux-$(node -p 'process.arch')/scripts/hydrate-symlinks.js"
```

不要以 root 身份运行临时数据库。Windows 上使用普通用户的 PowerShell 和 `npm.cmd` 即可。仓库使用 Git SHA-256 对象格式，需要支持该格式的 Git。只需源码时，也可以下载 GitHub 的源码 ZIP。

## 检查清单

```sh
npm run build
npm test
npm run test:local
npm run test:agent
node local/bench.mjs
```

`npm run build` 会重新生成迁移索引、核对组件摘要、检查 TypeScript、构建正式前端并压缩资源。`test:local` 会启动临时本机进程，覆盖空库安装、权限、登录、历史、限流、密文归档和探针策略。`bench.mjs` 使用合成节点及一个订阅客户端，Linux 可额外读取进程占用。前后端测试从本机 workerd 运行时读取兼容日期，使用模拟绑定和隔离数据库。无需配置云端凭据。测试数据不代表生产容量。

修改 SQL 时同步检查 `local/db.mjs` 的初始化清单、`local/archive.mjs` 的表和字段约束，以及旧版本归档能否安全恢复。`worker/src/generated/supabase-migrations.ts` 由脚本生成。`frontend/src/components/liquid-glass` 从固定上游版本引入，更新组件时应同时核实 `frontend/liquid-glass.lock.json` 与对应许可。

安装脚本有单独的 `npm run test:installers` 测试。Unix 服务生命周期测试适合在隔离 Linux 环境执行，Windows 任务测试需要 PowerShell。各平台会跳过部分不适用的测试，Git Bash 的进程启动开销可能使涉及许多子进程的 Unix 用例超时。请勿以生产服务账户运行安装器测试。

## 打包

```sh
npm run package -- ./release
cd release
sha256sum -c SHA256SUMS
npm --prefix local ci --ignore-scripts --omit=dev
```

输出目录必须尚不存在。生产包包含构建后的前端、运行时、SQL、依赖锁和校验清单。首次部署先在源码目录运行安装器。打包后只需在服务账户下将 `MONITOR_CONFIG` 指向运行配置并执行 `node local/server.mjs`。每个目标平台都要在该平台安装原生依赖。

仓库保留上游构建规范的静态测试样本，未绑定自动部署和发行任务。提交、构建或运行演示均不会发布 Cloudflare Worker。

# 开发与验收

从仓库根目录运行。需要 Node.js 22.23 或以上、npm、支持的内嵌 PostgreSQL 平台和 Chromium。Go 版本要求见 [探针说明](../agent/README.md)。

```sh
npm ci
npm ci --prefix local
npm run build
npm test
npm run test:agent
```

构建先核对原版组件摘要，再运行 TypeScript 与 Vite。`frontend/dist` 只含访客构建，`frontend/console` 单独提供管理界面和本机访客视图。两套文件分别预压缩。修改页面时用组件的公开参数和页面样式。不要直接修改 `frontend/src/components/liquid-glass/` 中的文件。正式部署只用已构建的静态资源。

## 浏览器工作流

关闭手动预览。使用已有 Chromium 时可将 `CHROMIUM_PATH` 指向本机可执行文件，或执行下面第一条命令安装与锁文件匹配的浏览器。

```sh
node local/node_modules/playwright/cli.js install chromium
npm run test:browser
npm run test:browser -- --expiry
node local/browser/preview-cleanup.mjs
```

测试使用新建本地数据库与临时凭据，覆盖公开页面、键盘图表、断线恢复、管理工作流、旧数据兼容、凭据遮蔽和双重验证。`--expiry` 会额外等待服务端五分钟的有效期届满。默认检查无 WebGL 时的原件降级行为。设置 `MONITOR_TEST_GPU=1` 可在支持硬件加速的环境复核玻璃效果。浏览器与应用必须使用相同机器的回环地址。测试不能传入生产站点地址。

`node local/browser/entrances.mjs` 单独检查两套构建及两个真实监听端，已纳入上面的浏览器测试。它在临时端口登录，检查会话隔离、私有实时流和两种探针启动命令。其余预览测试使用合并的模拟入口。发布时还要抽查线上管理页面、接口、管理资源和 WebSocket 均不可从公网访问。

在隔离预览上设置 `MONITOR_TEST_GPU=software`，可以用 Chromium 的 SwiftShader 跑同一套 WebGL 交互。此选项只供本机合成测试。记录首屏、首个操作、已载入页面的操作和整页刷新的各自耗时。显卡繁忙时，浏览器在交换文档和编译着色器期间仍可能长时间等待，即使 HTTP 响应已经返回。

检查顶栏时，在深色总览单击实时状态，按 Escape 收起后再次单击，再切换到浅色复测。`appearance.mjs` 会在展开期间逐帧采样面板外侧，检查是否出现实心色块，并核对焦点回到触发按钮。仅看动画结束后的截图会漏掉这类问题。弹层会从父层底色计算按压光晕，避免把高饱和浅色衬底放在触发器后面。

最后一项单独启动预览，核对进程号、回环端口和临时目录后关闭该测试创建的数据库。它检查服务是否退出、登录文件是否消失以及临时库是否清理完毕。请勿在其他预览运行时执行。

## 探针和服务端

常规测试使用真实 PostgreSQL 与回环 HTTP、WebSocket，外部请求和通知由隔离传输层模拟。先在 `agent` 下运行 `go mod download`、`go mod verify`，再在根目录设置 `MONITOR_GO_WIRE=1` 和 `MONITOR_IP_MODE=off` 运行 `npm test`，会追加 Go 协议联调。已有版本源码可以通过 `MONITOR_GO_SOURCE` 指向本地受信任的探针目录。测试不会安装系统服务。

```sh
node local/bench.mjs
node local/build.mjs ../monitor-release
node local/build.mjs ../monitor-test --test
```

基准测试创建十个模拟节点，其中一个隐藏、一个不再上报，九个发送数据。记录首帧、重连、概览与历史请求延迟、帧字节数、内存、进程 CPU 与数据库空间。发生器与 Node 服务共用进程，CPU 包含发生器，Linux 合计分摊内存包含临时数据库。发布目录必须是新路径。测试包附带隔离测试和夹具，正式包不含这些文件，也不包含 `node_modules`。

## 代码入口

| 需要修改什么 | 从哪里开始 |
| --- | --- |
| 公开页与工作台 | `frontend/src/monitor`、`frontend/src/manage` |
| 导航、实时连接、数据格式和图表 | `frontend/src/app` |
| 监听、请求边界、静态文件 | `local/server.mjs`、`local/native/serve.mjs`、`local/native/http.mjs` |
| 身份、设备、设置、审计 | `local/native/identity` |
| 探针、连通性、样本与容量 | `local/native/fleet` |
| 网站、调度和通知 | `local/native/checks` |
| 数据库、备份和恢复 | `local/database`、`local/archive.mjs`、`local/operations.mjs` |
| Go 采集端 | `agent` |

浏览器进入页面时获取一个完整快照。之后只推送变更节点的读数，机器资料或可见范围变化时更新资料或替换快照。闲置连接也有心跳。长时间收不到有效帧时浏览器会重连，并可暂时转用 HTTP 刷新。后台标签停止取数，恢复可见后重新同步。会话、连接和写入锁的生命周期见[设计决定](adr/0001-native-runtime.md)。

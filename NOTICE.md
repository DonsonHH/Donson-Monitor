# 来源与许可

- 服务端、Go 探针、数据库结构与部分前端来源于 [kadidalax/cf-vps-monitor](https://github.com/kadidalax/cf-vps-monitor)。当前后端以 [v2.0.3 的提交 3d8b29b](https://github.com/kadidalax/cf-vps-monitor/commit/3d8b29b09f667aee25e2483e4b4c1d90da2cf75e) 为基础，另有本地存储、权限隔离、调度和探针优先策略的修改。原项目贡献者署名保留在 [LICENSE](LICENSE)。
- [Liquid Glass UI](https://github.com/bilalgursen/liquid-glass/tree/2107a389cc0afecacc98e94c3ebb935123eea4d9) 由 Bilal Abdullah Gürşen 提供。组件的 [MIT 许可](frontend/liquid-glass.MIT) 与 [文件摘要](frontend/liquid-glass.lock.json) 一并保留。
- 概览地图由 `local/map.mjs` 使用 [world-atlas](https://github.com/topojson/world-atlas) 及 [Natural Earth](https://www.naturalearthdata.com/) 的公共领域地理数据生成。操作系统图标及旗帜资源沿用上游，相关商标属于各自权利人。
- `agent/testdata/upstream-release.example.txt` 为上游构建契约测试的静态输入。它不在 GitHub Actions 工作流目录内。
- 依赖项采用各自的许可证。演示截图中的节点和网站均为程序生成的示例。

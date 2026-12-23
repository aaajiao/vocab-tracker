# 依赖评估与处理（2026-12-23）

保留 React、Vite、Tailwind、Supabase、Vercel 的现有架构。本轮把全部直接依赖升级到发布满 3 天的最新版本，并刷新传递依赖，审计命中从 33 条降到 3 条。

| 项目 | 本轮版本 | 处理原因 |
| --- | --- | --- |
| React / React DOM / 类型 | 19.3.1 / 19.3.4 | 补丁更新；修复的服务端组件漏洞不影响本应用（未使用服务端组件） |
| Supabase JS | 2.120.1 | 2.119 起全局退出失败时会保留登录状态，已在 `useAuth` 中改为失败后只退出本机，并补充测试 |
| Tailwind / Vite 插件 | 4.3.5 | 补丁更新，未使用受影响的写法 |
| React Virtual | 3.15.4 | iOS 滚动修正逻辑有较大改动，已对比新旧版本的长列表滚动；真机 Safari 未测 |
| Vite / React 插件 | 8.4.4 / 6.3.1 | 修复开发服务器的多条安全公告 |
| PWA 插件 / Workbox | 2.0.0 / 7.4.1 | 大版本仅提高 Node 最低要求，发布代码与 1.3.0 相同；已验证旧版升级和离线打开 |
| Vitest / happy-dom | 5.1.2 / 21.0.4 | 修复测试工具的安全公告，完整回归通过 |
| TypeScript | 7.1.2 + 6.0.3 API | 默认原生 TS7 检查，同时保留 Vercel 构建所需 TS6 编译器 API |
| Node 类型 / 部署运行时 | 24.19.5 / 24.x（最低 24.24.0） | 与 Vercel 部署运行时一致，不改变用户机器的全局 Node |
| Bun | 1.4.5 | 1.4 系列的安全更新，只用于本地。1.5.0 刚发布且改变了本地 API 服务的默认模式，留待单独评估 |
| PGlite / fake-indexeddb | 0.6.3 / 6.2.9 | PGlite 内置数据库从 PostgreSQL 18 升到 19，只用于测试 |

直接依赖固定版本并提交 Bun 锁文件。通过上游兼容发布解决传递依赖问题，没有使用强制跨大版本覆盖。剩余 3 条中等公告来自 Workbox 构建时使用的 glob 和 minimatch，需要等 Workbox 更新。React 和 Supabase 分开打包，避免每次应用修改都使整个依赖包缓存失效。

本轮没有引入新的 UI 库、状态管理框架或单独的语音服务。当前功能不需要这些额外依赖；Codex 继续负责对话与语音，App 负责数据和复习排期。

工具链使用方法与兼容检查见 [toolchain.md](toolchain.md)。升级依据包括 [Vite 迁移文档](https://vite.dev/guide/migration)、[TypeScript 7 说明](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/)、[Vitest 迁移文档](https://vitest.dev/guide/migration/) 和 [Vercel Node 运行时说明](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)。审计结果只代表此次检查时已知的依赖公告，不代表未来不会出现新问题。

# CostHub

CostHub 是面向个人成本管理的 Windows 桌面应用，支持项目与 SKU 核算、供应商报价比对、成本基线、竞品分析、原材趋势与本地 AI 协作。

## 开发

使用 Node.js 和 npm 在根目录运行 `npm ci`，随后可运行 `npm test` 和 `npm run build`。桌面开发需要 Rust、Tauri 和 WebView2 环境，入口为 `npm run tauri:dev`。原生附件回归用的模拟文件由 `node tests/agent-upgrade/create-fixtures.mjs` 生成。

- [前端与业务逻辑](src/) · [桌面端](src-tauri/src/) · [测试](tests/)
- [使用说明](public/guide.html) · [本地 AI 运行环境](tools/dsh-runtime/) · [便携构建脚本](tools/dsh-runtime/build-portable.mjs)

便携构建需要另行安装 DSH 依赖和 Office 资源。离线语音识别需要独立的 voice 资源目录。仓库不包含业务库、原稿、用户配置、密钥、模型或安装包。请在本机设置模型服务，首次使用时修改初始登录密码。

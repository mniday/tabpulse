# Privacy Policy / 隐私政策

*Last Updated: 2026-12-30*

## English

**TabPulse** is a 100% local-first, open-source browser extension for Google Chrome, Microsoft Edge, and Chromium-based browsers.

1. **Zero Telemetry & Zero Analytics**: TabPulse runs entirely on your local device. We do not operate any backend servers, and we never collect, track, store, or sell your browsing history, tab titles, URLs, or personal data.
2. **Local Storage Only**: All tab idle timestamps, quarantine settings, domain rules, saved vault links, window snapshots, and 7-day undo records are stored exclusively in your browser's local extension storage (`chrome.storage.local`). When you export a backup JSON, your AI API key is automatically stripped.
3. **In-Page Review Hotkey Bridge (`content_scripts` / `scripting`)**: TabPulse injects a lightweight local keyboard listener (`src/content/review-hotkeys.js`) solely so single-hand triage shortcuts (`X` Close / `S` Stash / `D` Keep) continue working seamlessly when browser focus moves to the reviewed webpage. It stays 100% dormant during normal browsing and never reads, scrapes, or transmits webpage content.
4. **Optional Bring-Your-Own-Key (BYOK) AI**: AI features are strictly opt-in. Only when you explicitly configure an AI endpoint (e.g., OpenAI, DeepSeek, Gemini, or local Ollama) and trigger an AI action will TabPulse send tab metadata (tab IDs, titles, URLs, and group names) directly from your browser to your chosen AI provider.
5. **Optional Local MCP Bridge (`127.0.0.1`)**: The MCP WebSocket bridge is disabled by default and binds strictly to `127.0.0.1` (localhost loopback) only when you explicitly turn it on. Every write operation requested via MCP requires manual human approval in the browser side panel before execution.

---

## 简体中文

**TabPulse 标签管家** 是一款 100% 本地优先的开源浏览器扩展（支持 Google Chrome、Microsoft Edge 及各类 Chromium 内核浏览器）。

1. **零遥测、零数据收集**：TabPulse 无任何云端后台服务器，绝不收集、上传、追踪或出售您的任何浏览记录、标签页标题、网址或个人信息。
2. **纯本地存储**：所有标签闲置时间戳、待清理规则、免清理白名单、暂存箱网页、整窗会话快照以及 7 天撤销账本均仅保存在您本机浏览器的 `chrome.storage.local` 中；导出备份 JSON 时会自动剔除 API Key。
3. **审阅快捷键焦点桥接（`content_scripts` / `scripting`）**：扩展注入极简本地按键桥接脚本（`src/content/review-hotkeys.js`），仅用于在「待清理」逐张切换审阅网页时保持左手快捷键（`X` 关掉 / `S` 暂存 / `D` 留用）免点侧边栏连续可用；日常浏览时 100% 休眠，绝不读取或外传任何网页正文内容。
4. **可选的自带密钥（BYOK）AI 能力**：AI 功能完全自愿按需配置。仅在您自行填写大模型接口地址并主动发起 AI 操作时，扩展才会直接从本地浏览器向您指定的大模型接口（如 OpenAI、DeepSeek 或本机 Ollama）发送当前窗口的标签元数据（标题、URL 与分组名）。
5. **按需开启的本机回环 MCP 桥接（`127.0.0.1`）**：本地 MCP 桥接默认关闭，开启后严格仅连接本机 `127.0.0.1` 回环端口，且所有外部 AI 发起的标签写操作均必须在侧边栏经您人工勾选批准后才会执行。

# TabPulse 标签管家 — 智能待清理分类、全权限 AI / MCP 审批操控与会话快照扩展

<p>
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <img src="https://img.shields.io/badge/Manifest-V3-2E7D32" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/支持浏览器-Chrome%20%7C%20Edge%20%7C%20Brave%20%7C%20Arc-1A73E8" alt="Chrome & Edge" />
  <img src="https://img.shields.io/badge/零构建依赖-原生_ES_Modules-8C5832" alt="Zero Build" />
  <img src="https://img.shields.io/badge/MCP-内置_14_项标准工具-6E4F3A" alt="MCP Server" />
  <img src="https://img.shields.io/badge/协议-Apache_2.0_%2B_Commons_Clause-B45309" alt="Apache-2.0 + Commons Clause" />
</p>

**TabPulse 标签管家** 是一款原生同时支持 **Google Chrome** 与 **Microsoft Edge**（及 Brave / Arc / Vivaldi 等 Chromium 内核浏览器）的零构建依赖、零遥测 Manifest V3 开源标签页管理插件。

---

## 💡 为什么做这个工具（建项初心）

> 我本身就喜欢在浏览器里一直开着很多甚至上百个标签页不关掉，总觉得待会儿可能还要接着看；但标签攒多了之后找起来特别麻烦，直接一刀切全关掉又舍不得。
>
> 所以我搞了 **TabPulse** 这么一个工具：它不会在后台粗暴地直接把你的网页关掉，而是先把长时间没点开的散落页面温和收进折叠的 `⏳ 待清理` 标签组，并在里面自动把相关的网页分类排到一起方便整类处理，你点过去看一眼确认还有没有用时也**绝不会把原闲置时间刷新归零**。更重要的是，我给它接入了全权限 AI 与标准 MCP 工具——平时不管有什么整理想法，直接跟 AI 说句话就能跨所有分组帮你规划好，遇到拿不准的细节它会先弹选项问你，每次真正动手前都由你人工勾选拍板，而且 7 天内每一次操作都能随时独立撤销。

---

## 🖼️ 真实界面预览（默认「温润纸感」主题）

<table>
  <tr>
    <th width="33.3%">🗂 待清理 6 层智能分类 &amp; <code>[X / S / D]</code> 审阅</th>
    <th width="33.3%">📂 跨窗口秒搜、相似归类 &amp; 受保护组</th>
    <th width="33.3%">🤖 GFM 表格审批单 &amp; 就地对话微调</th>
  </tr>
  <tr>
    <td valign="top"><img src="./docs/screenshots/review-zh.png" alt="TabPulse 待清理智能分类与审阅台" /></td>
    <td valign="top"><img src="./docs/screenshots/organize-zh.png" alt="TabPulse 归类与跨窗口搜索" /></td>
    <td valign="top"><img src="./docs/screenshots/ai-agent-zh.png" alt="TabPulse AI 操控审批单与原地微调" /></td>
  </tr>
</table>

<details>
  <summary><strong>⚙️ 点击展开查看：宽屏规则、永久免清理白名单与 AI / MCP 设置中心</strong></summary>
  <p align="center">
    <img src="./docs/screenshots/options-zh.png" alt="TabPulse 规则与 AI / MCP 设置中心" width="94%" />
  </p>
</details>

---

## ✨ 与市面主流同类产品的差异对比

| 对比维度 | Tab Wrangler / Auto Tab Discard | OneTab / 会话管理类 | 开源 AI 分组插件 (`TabPilot` 等) | Browser MCP 桥接类 | **TabPulse (v2.0)** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **超期网页处理** | 到点**强行直接关页**或仅原地休眠不整理 | 手动一键**全关倾倒**成静态列表 | 无闲置时长追踪 | 无自动管理能力 | **自动归入折叠 `⏳ 待清理` 组缓冲**（可选保留在内存秒开 / 写磁盘释放内存） |
| **待清理内二次分类** | ❌ 纯时间平铺 | ❌ 按倾倒批次平铺 | ❌ 不区分活跃与待清理 | ❌ | ✅ **待清理内 6 层智能聚合**（匹配现有组/多区域云控制台/跨站主题/过期搜索页） |
| **看一眼防误刷计时** | ❌ 点开看一眼计时立刻归零 | ❌ 需重新打开网页 | ❌ | ❌ | ✅ **🔒 审阅锁定原闲置时长不刷新** + 左手 `[X / S / D]` 免点侧边栏跨网页连续审阅 |
| **保护现有分组习惯** | 仅固定页或基础锁 | 易把建好的组一锅端清空 | 常把用户原有手动分组打乱重分 | ❌ | ✅ **严密保护现有业务组 + `📌` 单页免建组持久锁 + 域名通配符免清白名单** |
| **AI 操控与安全护栏** | ❌ | ❌ | ⚠️ 黑盒一次性改组，无审批、无追问、无微调 | 仅基础拦截，无整理智能体 | ✅ **歧义先弹选项+手动输入提问 → 逐项勾选审批（关闭标红）→ 审批卡内对话微调** |
| **全操作独立后悔药** | 仅从关闭列表重开，丢原分组 | 极难按原分组无损还原 | ❌ 分错只能手动一个个拆 | ❌ | ✅ **默认 7 天全操作（AI + 手动）任意单步乱序独立撤销（连原分组一起还原）** |
| **整窗快照 & 跨窗秒搜** | ❌ | ✅ 仅会话快照 | ❌ | ❌ | ✅ **整窗全分组快照备份与新窗还原 + 跨所有窗口秒搜/拉取 + 一键复制 Markdown** |
| **内置标准 MCP Server** | ❌ | ❌ | ❌ | ✅ 仅做外部管道 | ✅ **`npx tabpulse-mcp` 暴露 14 项工具 + 离线健康预检断路器零控制台报错** |

---

## 🚀 核心功能一览

1. **精准上次打开时间 + 跨重启连续累计**：首次安装即从浏览器原生 `tab.lastAccessed` 秒级还原现存所有标签的真实未看时长（默认普通页 `24h`、搜索结果页 `2h` 短周期快清）。
2. **可选内存 / 磁盘驻留策略**：默认原样保留在内存中（切换秒开不重新加载），也可一键切换为写入磁盘缓存释放物理内存。
3. **待清理 6 层自动分类 + 顶部标签栏物理重排**：不仅侧边栏支持整类 **归入现有组 / 打包建组 / 留用 / 暂存 / 关闭 / 复制 Markdown**，还能把浏览器顶部 `⏳ 待清理` 组内的物理小图标也按相关分类挨个排到一起。
4. **仿 Chrome Gemini 极简 AI 对话舞台 + 二级历史/撤销页**：
   - 支持任意 OpenAI 兼容接口（OpenAI / DeepSeek / 火山方舟 / 局域网 Ollama）；
   - 支持 `/models` 自动拉取模型列表与自定义思考强度（默认 `high` + `600s` 长超时保护）；
   - 完整支持 GFM Markdown 渲染（含转义竖线表格、代码块、任务列表、提示块），历史记录与 7 天撤销账本收纳于右上角独立二级页，主界面清爽不拥挤。
5. **整窗会话快照、跨窗口秒搜拉取与全局快捷键**：
   - `Alt+Shift+T`：一键打开 / 切换 TabPulse 侧边栏
   - `Alt+Shift+F`：直接唤起侧边栏并聚焦**跨所有窗口标签秒搜框**（按 `Enter` 秒跳目标窗口网页，或一键 `📥 拉到本窗`）
   - `Alt+Shift+S`：后台立即归拢超期散落标签
   - 「暂存箱 → 📸 整窗快照」一键备份当前窗口全部标签组（名称、颜色、折叠态）与网页，随时在新窗口无损还原或一键复制为 Markdown 清单（直贴 Obsidian / Notion / 飞书）。
6. **中英双语实时切换 (`中 / EN`) + 三套质感主题**：内置 **温润纸感（暖棕焦糖墨色）**、**极客暗黑**、**Fluent 清爽亮色** 一键切换。

---

## 📦 安装方法（Google Chrome / Microsoft Edge 通用）

零打包编译依赖，原生源码即装即用：

1. 克隆本仓库，或在 [**Releases**](https://github.com/mniday/tabpulse/releases) 下载 `tabpulse-chrome-edge-v2.0.2.zip` 并解压。
2. 在 Chrome 打开 **`chrome://extensions`**（或在 Edge 打开 **`edge://extensions`**）。
3. 开启右上角 / 左下角的 **「开发者模式 (Developer mode)」**。
4. 点击 **「加载已解压的扩展程序 (Load unpacked)」**，选择本项目根目录（含 `manifest.json` 的文件夹）即可。

---

## 🔌 作为标准 MCP Server 接入外部 AI（Claude Code / Cursor / Codex / Antigravity）

在外部 AI 客户端的 MCP 配置中加入：

```json
{
  "mcpServers": {
    "tabpulse": {
      "command": "npx",
      "args": ["-y", "tabpulse-mcp"]
    }
  }
}
```

（若直接从本地源码运行，可将 `"command"` 设为 `"node"`，`"args"` 指向本仓库下的 `"mcp-server/tabpulse-mcp-server.mjs"`。）
随后在侧边栏「AI操控」右上角点击 **`🔌 MCP`** 即可连接，外部 AI 发起的任何标签写操作都会在浏览器侧边栏弹出可视化勾选审批单。

---

## 🧪 本地测试与构建商店发布包

需安装 **Node.js 18.18+**（推荐 Node 22）：

```bash
# 运行全部 20+ 项自动化单元测试、MCP 协议测试与开源隐私合规扫描
npm test

# 纯 Node 零依赖生成可直接上传 Chrome Web Store / Edge 商店的纯净安装包 (dist/*.zip)
npm run pack
```

---

## 🔒 隐私承诺与许可协议

- **100% 本地优先**：无任何云端追踪或遥测服务器，详见 [PRIVACY.md](./PRIVACY.md)。
- **许可协议**：本项目采用 [**Apache License 2.0 + Commons Clause v1.0（禁售附加条款）**](./LICENSE) 公开源码（同时附带强制署名声明 [NOTICE](./NOTICE)）：
  - **免费自用与学习修改**：个人及团队日常内部自用、学习研究、修改分发完全免费；
  - **强制保留署名与品牌保护**：任何分发或衍生修改必须完整保留原作者署名（`mniday / TabPulse`）、[LICENSE](./LICENSE) 与 [NOTICE](./NOTICE) 文件并显著标明修改之处，且不得盗用 `TabPulse` 名称与标识混淆视听；
  - **严禁商业售卖变现（`Commons Clause v1.0`）**：未经原作者书面授权，严禁将本软件（或其实质衍生品）直接售卖、打包进付费插件/商业产品，或作为收费托管服务对外盈利。

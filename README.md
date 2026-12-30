# TabPulse — Smart Tab Quarantine, Categorized Review, Human-Approved AI Agent & MCP Server

<p>
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <img src="https://img.shields.io/badge/Manifest-V3-2E7D32" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/Browsers-Chrome%20%7C%20Edge%20%7C%20Brave%20%7C%20Arc-1A73E8" alt="Chrome & Edge" />
  <img src="https://img.shields.io/badge/Zero_Dependencies-Pure_ES_Modules-8C5832" alt="Zero Build" />
  <img src="https://img.shields.io/badge/MCP-14_Tools_Built--In-6E4F3A" alt="MCP Server" />
  <img src="https://img.shields.io/badge/License-Apache_2.0_%2B_Commons_Clause-B45309" alt="Apache-2.0 + Commons Clause" />
</p>

**TabPulse** is a zero-telemetry, zero-build Manifest V3 browser extension for **Google Chrome** and **Microsoft Edge** designed for heavy multi-tab users. It tracks how long each tab has gone untouched across browser restarts, gently corrals overdue loose tabs into a collapsed native `⏳ Quarantine` tab group (categorized by topic/domain!), lets you review them with keyboard shortcuts without resetting their idle timers on peek, and connects a full-featured **Human-in-the-Loop AI Tab Agent & standard MCP Server** with a **7-day per-operation independent undo ledger**.

---

## 💡 Why I Built TabPulse

> I naturally like keeping dozens—often well over a hundred—tabs open in my browser without closing them, thinking *"I might need this again in a bit."* Over time, though, the tab strip gets so crowded that finding anything becomes painful, yet nuking everything with a single button feels awful.
>
> That's why I built **TabPulse**: instead of forcefully closing old tabs behind your back, it gently sweeps long-untouched pages into a collapsed Quarantine group, automatically clusters related pages together so you can handle them in batches, and locks the idle timer when you peek at a page to check if you still need it. On top of that, I wired in full AI and MCP control—so whenever you have an idea for reorganizing your tabs, you can just tell the AI in plain language, review or tweak its proposed plan item-by-item before anything runs, and undo any single operation within 7 days.

---

## 🖼️ UI Preview (Warm Paper Theme)

<table>
  <tr>
    <th width="33.3%">🗂 Categorized Quarantine &amp; <code>[X / S / D]</code> Review</th>
    <th width="33.3%">📂 Cross-Window Search, Clusters &amp; Protected Groups</th>
    <th width="33.3%">🤖 Human-Approved AI Agent &amp; In-Card Revision</th>
  </tr>
  <tr>
    <td valign="top"><img src="./docs/screenshots/review-en.png" alt="TabPulse Categorized Quarantine Review" /></td>
    <td valign="top"><img src="./docs/screenshots/organize-en.png" alt="TabPulse Organize & Cross-Window Search" /></td>
    <td valign="top"><img src="./docs/screenshots/ai-agent-en.png" alt="TabPulse Human-Approved AI Agent" /></td>
  </tr>
</table>

<details>
  <summary><strong>⚙️ Click to view Rules, Domain Whitelist &amp; AI / MCP Settings Center</strong></summary>
  <p align="center">
    <img src="./docs/screenshots/options-en.png" alt="TabPulse Settings Center" width="94%" />
  </p>
</details>

---

## ✨ How TabPulse Compares to Existing Extensions

| Capability | Tab Wrangler / Auto Tab Discard | OneTab / Session Managers | Open-Source AI Organizers (`TabPilot`, etc.) | Browser MCP Bridges | **TabPulse (v2.0)** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Overdue Tab Handling** | Hard-closes tabs or only suspends in place | Manually dumps & closes entire window | No idle-time tracking | None | **Buffers into collapsed `⏳ Quarantine` group** (choose Keep-in-RAM or Discard-to-Disk) |
| **Sub-Categorization Inside Quarantine** | ❌ Flat chronological list | ❌ Flat dump batches | ❌ No quarantine concept | ❌ | ✅ **6-tier smart grouping** (existing group affinity, multi-region cloud consoles, cross-site topics, search noise) |
| **Peek Without Resetting Idle Timer** | ❌ Peeking resets idle clock to 0s | ❌ Must reopen closed URL | ❌ | ❌ | ✅ **🔒 Inspection Lock** + single-hand `[X / S / D]` rapid review (works directly on webpages!) |
| **Respect Existing Tab Groups & Single Tabs** | Pin or basic lock only | Sweeps existing groups away | Often scrambles user's manual groups | ❌ | ✅ **Protects existing groups + `📌` group-free single-tab lock + wildcard domain whitelist** |
| **AI Control & Safety Guardrails** | ❌ | ❌ | ⚠️ Black-box 1-shot regrouping; no approval or revision | Basic permission gate; no tab agent | ✅ **Clarifying option cards → per-item human approval → in-card conversational plan revision** |
| **Granular Undo History** | Reopen from corral (loses group) | Hard to restore original groups | ❌ Manual cleanup if AI misgroups | ❌ | ✅ **7-day (configurable) per-action out-of-order undo** (restores tabs & original groups) |
| **Window Snapshots & Cross-Window Search** | ❌ | ✅ Snapshots only | ❌ | ❌ | ✅ **Full-Window Group Snapshots + Cross-Window Search/Pull + 1-click Markdown Export** |
| **Built-In Standard MCP Server** | ❌ | ❌ | ❌ | ✅ Pipe only | ✅ **`npx tabpulse-mcp` (14 tools) + offline health circuit-breaker (zero console errors)** |

---

## 🚀 Key Features

1. **Accurate Idle Tracking Across Restarts**: Bootstraps immediately from Chromium's native `tab.lastAccessed` on first install and persists across restarts (`24h` default for normal pages, `2h` short cycle for search result pages).
2. **Configurable Quarantine Residency**: Keep quarantined tabs **in RAM** (default, instant zero-reload switching) or **discard to disk** to reclaim hundreds of MBs of memory.
3. **6-Tier Categorized Quarantine Review**: Related stale tabs (e.g., 4 regional AWS consoles, cross-site research + search queries, or tabs matching your existing groups) are grouped together for 1-click **Pack into Group / Keep All / Stash All / Close All / Copy Markdown**, and physical favicons on the top tab bar align automatically.
4. **Gemini-Style Minimal AI Stage + Secondary Undo/History Views**:
   - Bring your own OpenAI-compatible API key (OpenAI, DeepSeek, Gemini, Volcengine, or local Ollama).
   - Supports `/models` auto-fetching and configurable `reasoning_effort` (defaults to `high` with a `600s` timeout).
   - Ambiguous requests trigger an **interactive multi-choice + custom input question card** first; write plans support **in-place conversational revision** before approval.
5. **Full-Window Snapshots, Cross-Window Quick Search & Global Shortcuts**:
   - `Alt+Shift+T`: Open / toggle TabPulse Side Panel
   - `Alt+Shift+F`: Open Side Panel & focus **Cross-Window Tab Search** (`Enter` jumps straight to any matching tab across all open windows, or pull tabs into your current window)
   - `Alt+Shift+S`: Sweep overdue loose tabs immediately
   - Back up every Tab Group (name, color, collapsed state) in 1 click and restore into a brand-new window or copy as clean GFM Markdown for Obsidian / Notion.
6. **Bilingual UI (`English` / `简体中文`) & 3 Tactile Themes**: Switch languages and cycle between **Warm Paper**, **Geek Dark**, and **Fluent Light** in one click.

---

## 📦 Installation (Google Chrome / Microsoft Edge / Brave / Arc)

Zero build step required—runs directly as pure ES Modules:

1. Clone this repository or download `tabpulse-chrome-edge-v2.0.2.zip` from [**Releases**](https://github.com/mniday/tabpulse/releases) and extract it.
2. Open **`chrome://extensions`** (Google Chrome) or **`edge://extensions`** (Microsoft Edge).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the project root folder (containing `manifest.json`).

---

## 🔌 Using TabPulse as an MCP Server (Claude Code / Cursor / Codex / Antigravity)

Add TabPulse to your MCP client configuration:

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

*(Or point `"command": "node"` to `"<path-to-repo>/mcp-server/tabpulse-mcp-server.mjs"` when running from source.)*
Then click **`🔌 MCP`** in the TabPulse `AI Agent` tab to connect. Read-only queries return in `< 5ms`; any tab modification pops up in the Side Panel for your approval.

---

## 🧪 Development & Packaging

Requires **Node.js 18.18+** (Node 22 recommended for built-in test runner):

```bash
# Run full unit & integration test suite (including privacy & store-compliance checks)
npm test

# Build clean Chrome Web Store / Edge Add-ons ZIP package into dist/
npm run pack
```

---

## 🔒 Privacy & License

- **100% Local-First**: Zero analytics, zero tracking servers. See [PRIVACY.md](./PRIVACY.md).
- **License**: Licensed under [**Apache License 2.0 with Commons Clause v1.0**](./LICENSE) (see also [NOTICE](./NOTICE)):
  - **Free for Personal & Internal Use**: Free to install, use, inspect, and modify.
  - **Mandatory Attribution & Trademark Protection**: Redistributions and derivative works must retain original copyright attribution (`mniday / TabPulse`), [LICENSE](./LICENSE), and [NOTICE](./NOTICE), state modifications clearly, and may not misappropriate the `TabPulse` name/branding.
  - **No Commercial Sale (`Commons Clause v1.0`)**: Selling this software, packaging it into a paid extension/product, or offering it as a paid service is strictly prohibited without explicit written permission from the author.

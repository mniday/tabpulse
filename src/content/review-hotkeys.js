/**
 * TabPulse v2.0.2 - 待清理审阅页内快捷键桥接与悬浮微胶囊 (Review Hotkey Bridge)
 *
 * 解决核心痛点：
 * Chromium (Chrome / Edge) 只要在主窗口切换到下一张待清理网页（或用户右手用鼠标滚轮/点击查看网页内容），
 * 系统键盘焦点就会从右侧 Side Panel 转移到左侧网页 WebContents，导致侧边栏内的 keydown 失效。
 *
 * 安全与零干扰铁律：
 * 1) 平时 100% 休眠（零 DOM 注入、零按键拦截），绝不影响日常浏览任何网站的原生单键快捷键（如 YouTube/GitHub）。
 * 2) 仅当「右侧 TabPulse 侧边栏正处于打开状态」且「停留在『待清理 / Review』页签」且「当前主窗口正在看的正是待清理队列中的页面」时才激活。
 * 3) 在任何输入框 (<input> / <textarea> / <select> / contentEditable) 内打字时绝不拦截。
 * 4) 按下 X (关掉) / S (暂存) / D (留用，兼容 K) 时，严格绑定当前眼前这张网页的 tabId，彻底杜绝后台盲关其他网页！
 */
(() => {
  if (globalThis.__TABPULSE_REVIEW_BRIDGE_INSTALLED__) return;
  globalThis.__TABPULSE_REVIEW_BRIDGE_INSTALLED__ = true;

  let hudState = {
    active: false,
    tabId: null,
    pos: 1,
    total: 0,
    catTitle: '',
    idleText: '',
    lang: 'zh-CN',
    theme: 'warm-paper'
  };

  let hudHostEl = null;
  let hudShadow = null;
  let lastTriggerTs = 0;

  function isEditableTarget(el) {
    if (!el || typeof el !== 'object') return false;
    if (el.isContentEditable) return true;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      const type = String(el.type || 'text').toLowerCase();
      return !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(type);
    }
    // 穿透 Shadow DOM 检查真实焦点元素
    if (el.shadowRoot && el.shadowRoot.activeElement && el.shadowRoot.activeElement !== el) {
      return isEditableTarget(el.shadowRoot.activeElement);
    }
    return false;
  }

  function removeHud() {
    if (hudHostEl) {
      hudHostEl.remove();
      hudHostEl = null;
      hudShadow = null;
    }
  }

  function getPalette(theme) {
    if (theme === 'geek-dark') {
      return {
        bg: 'rgba(19, 24, 32, 0.94)',
        border: '#445163',
        text: '#F0F4F8',
        muted: '#9AA8B8',
        keyBg: '#253040',
        close: '#E56B55',
        stash: '#D89B32',
        keep: '#56A878'
      };
    }
    if (theme === 'fluent-light') {
      return {
        bg: 'rgba(255, 255, 255, 0.95)',
        border: '#CBD5E1',
        text: '#1E293B',
        muted: '#64748B',
        keyBg: '#F1F5F9',
        close: '#DC2626',
        stash: '#D97706',
        keep: '#059669'
      };
    }
    return {
      bg: 'rgba(249, 244, 234, 0.96)',
      border: '#2B2520',
      text: '#231F1C',
      muted: '#6E655D',
      keyBg: '#EFE7D6',
      close: '#C8523B',
      stash: '#B97A22',
      keep: '#3D7D59'
    };
  }

  function renderHud() {
    if (!hudState.active) {
      removeHud();
      return;
    }
    const rootTarget = document.documentElement || document.body;
    if (!rootTarget) return;

    if (!hudHostEl || !hudHostEl.isConnected) {
      hudHostEl = document.createElement('div');
      hudHostEl.id = '__tabpulse_review_hud__';
      hudHostEl.style.cssText =
        'position:fixed !important; top:10px !important; right:14px !important; z-index:2147483646 !important; pointer-events:auto !important;';
      hudShadow = hudHostEl.attachShadow({ mode: 'open' });
      rootTarget.appendChild(hudHostEl);
    }

    const p = getPalette(hudState.theme);
    const isEn = hudState.lang === 'en';
    const stepLabel = isEn
      ? `🗂 Review ${hudState.pos}/${hudState.total}`
      : `🗂 待清理审阅 ${hudState.pos}/${hudState.total}`;
    const idlePart = hudState.idleText
      ? isEn
        ? ` · ${hudState.idleText} idle`
        : ` · ${hudState.idleText}未看`
      : '';
    const lblClose = isEn ? 'Close' : '关掉';
    const lblStash = isEn ? 'Stash' : '暂存';
    const lblKeep = isEn ? 'Keep' : '留用';

    hudShadow.innerHTML = `
      <style>
        .pill {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 5px 9px;
          border-radius: 999px;
          background: ${p.bg};
          border: 1.5px solid ${p.border};
          color: ${p.text};
          font: 600 12px/1.2 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
          box-shadow: 0 4px 14px rgba(0, 0, 0, 0.16);
          backdrop-filter: blur(6px);
          user-select: none;
        }
        .meta {
          font-size: 11.5px;
          padding-right: 4px;
          border-right: 1px solid ${p.muted}44;
          white-space: nowrap;
        }
        .idle {
          color: ${p.muted};
          font-weight: 500;
        }
        button {
          all: unset;
          display: inline-flex;
          align-items: center;
          gap: 3px;
          padding: 3px 7px;
          border-radius: 6px;
          cursor: pointer;
          font-size: 11.5px;
          font-weight: 700;
          transition: transform 0.08s ease, opacity 0.12s ease;
        }
        button:hover { opacity: 0.88; transform: translateY(-0.5px); }
        button:active { transform: translateY(0.5px); }
        .kbd {
          display: inline-block;
          padding: 1px 4px;
          border-radius: 4px;
          background: ${p.keyBg};
          border: 1px solid ${p.muted}55;
          font-family: ui-monospace, Consolas, monospace;
          font-size: 10.5px;
        }
        .b-close { color: ${p.close}; }
        .b-stash { color: ${p.stash}; }
        .b-keep { color: ${p.keep}; }
        .b-nav { color: ${p.muted}; padding: 2px 5px; }
      </style>
      <div class="pill">
        <span class="meta">${escapeText(stepLabel)}<span class="idle">${escapeText(idlePart)}</span></span>
        <button type="button" class="b-close" data-act="close"><span class="kbd">X</span>${lblClose}</button>
        <button type="button" class="b-stash" data-act="stash"><span class="kbd">S</span>${lblStash}</button>
        <button type="button" class="b-keep" data-act="keep"><span class="kbd">D</span>${lblKeep}</button>
        <button type="button" class="b-nav" data-act="prev" title="← / Q">←</button>
        <button type="button" class="b-nav" data-act="next" title="→ / E">→</button>
      </div>
    `;

    hudShadow.querySelector('.pill')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-act]');
      if (!btn) return;
      ev.preventDefault();
      ev.stopPropagation();
      dispatchReviewHotkey(btn.dataset.act);
    });
  }

  function escapeText(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function dispatchReviewHotkey(keyAction) {
    const now = Date.now();
    // 140ms 防抖：避免手抖连击在页面尚未切走前误触发多次
    if (now - lastTriggerTs < 140) return;
    lastTriggerTs = now;

    if (!chrome?.runtime?.id) {
      removeHud();
      return;
    }

    const expectedTabId = hudState.tabId;
    if (keyAction === 'close' || keyAction === 'stash' || keyAction === 'keep') {
      // 乐观隐藏当前页胶囊，防止在页面切换瞬间重复按同一页
      hudState.active = false;
      removeHud();
    }

    try {
      chrome.runtime
        .sendMessage({
          type: 'WEBPAGE_REVIEW_HOTKEY',
          keyAction,
          expectedTabId
        })
        .then((resp) => {
          if (resp?.hudState) {
            hudState = { ...hudState, ...resp.hudState };
            renderHud();
          }
        })
        .catch(() => {});
    } catch {
      removeHud();
    }
  }

  window.addEventListener(
    'keydown',
    (e) => {
      if (!hudState.active) return;
      if (e.defaultPrevented && false) return;
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;

      const key = String(e.key || '').toLowerCase();
      const code = String(e.code || '');

      let act = null;
      if (key === 'x' || code === 'KeyX') act = 'close';
      else if (key === 's' || code === 'KeyS') act = 'stash';
      else if (key === 'd' || code === 'KeyD' || key === 'k' || code === 'KeyK') act = 'keep';
      else if (e.key === 'ArrowLeft' || key === 'q' || code === 'KeyQ') act = 'prev';
      else if (e.key === 'ArrowRight' || key === 'e' || code === 'KeyE') act = 'next';

      if (!act) return;

      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat && (act === 'close' || act === 'stash' || act === 'keep')) return;
      dispatchReviewHotkey(act);
    },
    true
  );

  function pullInitialReviewState() {
    if (!chrome?.runtime?.id) return;
    try {
      chrome.runtime
        .sendMessage({ type: 'GET_WEBPAGE_REVIEW_HUD_STATE' })
        .then((resp) => {
          if (resp?.ok && resp.hudState) {
            hudState = { ...hudState, ...resp.hudState };
            renderHud();
          }
        })
        .catch(() => {});
    } catch {
      // ignore
    }
  }

  if (chrome?.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === 'TABPULSE_REVIEW_HUD_SYNC') {
        hudState = { ...hudState, ...(msg.hudState || { active: false }) };
        renderHud();
      }
    });
  }

  // document_start 立即拉取一次审阅状态，不等慢网页加载完即可秒级响应左手 X / S / D！
  pullInitialReviewState();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      if (hudState.active) renderHud();
      else pullInitialReviewState();
    }, { once: true });
  }
  window.addEventListener('focus', pullInitialReviewState);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') pullInitialReviewState();
  });
})();

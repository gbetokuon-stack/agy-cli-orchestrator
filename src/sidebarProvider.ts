import * as crypto from 'crypto';
import * as vscode from 'vscode';
import {
  checkAntigravityIntegration,
  installAntigravityIntegration,
} from './antigravityIntegration';
import { probeAntigravityQuota, probeCodexQuota } from './quotaTracker';
import { StateStore } from './stateStore';
import { ConversationMode, OrchestratorState } from './types';

export class SidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'agyOrchestrator.sidebar';
  private view?: vscode.WebviewView;
  private pollTimer?: NodeJS.Timeout;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly extensionPath: string,
    private readonly store: StateStore
  ) {}

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      switch (msg.type) {
        case 'ready':
        case 'refresh':
          await this.refreshQuotasAndPost();
          break;
        case 'toggleSetting': {
          const key = String(msg.key ?? '');
          this.store.update((s) => {
            if (key === 'globalEnabled') s.settings.globalEnabled = !s.settings.globalEnabled;
            if (key === 'preferCodex') s.settings.preferCodex = !s.settings.preferCodex;
            if (key === 'autoDisableAt20') s.settings.autoDisableAt20 = !s.settings.autoDisableAt20;
            if (key === 'compactQuota') s.settings.compactQuota = !s.settings.compactQuota;
            if (key === 'language') {
              s.settings.language = s.settings.language === 'vi' ? 'en' : 'vi';
            }
          });
          this.postState();
          break;
        }
        case 'setConversationMode': {
          const mode = msg.mode === 'edit' ? 'edit' : ('read-only' as ConversationMode);
          const convId =
            typeof msg.conversationId === 'string' && msg.conversationId.trim()
              ? msg.conversationId.trim()
              : this.store.read().settings.activeConversationId;
          this.store.setConversationMode(convId, mode);
          this.postState();
          break;
        }
        case 'setConversationId': {
          const convId =
            typeof msg.conversationId === 'string' && msg.conversationId.trim()
              ? msg.conversationId.trim()
              : 'default';
          this.store.update((s) => {
            s.settings.activeConversationId = convId;
            if (!s.settings.conversationModes[convId]) {
              s.settings.conversationModes[convId] = 'read-only';
            }
          });
          this.postState();
          break;
        }
        case 'authAction': {
          const provider = msg.provider === 'claude' ? 'claude' : 'codex';
          const action = msg.action === 'logout' ? 'logout' : 'login';
          this.runAuthInTerminal(provider, action);
          break;
        }
        case 'installIntegration': {
          const status = installAntigravityIntegration(this.extensionPath);
          this.store.update((s) => {
            s.integration = {
              mcpConfigured: status.mcpConfigured,
              rulesConfigured: status.rulesConfigured,
              lastCheckedAt: new Date().toISOString(),
            };
          });
          this.postState();
          void vscode.window.showInformationMessage(
            `Antigravity MCP & Rules installed at ${status.pluginDir}`
          );
          break;
        }
        case 'clearStats': {
          this.store.update((s) => {
            s.tokenStats = {};
            s.recentRuns = [];
          });
          this.postState();
          break;
        }
      }
    });

    webviewView.onDidDispose(() => {
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = undefined;
      }
    });

    // Periodic refresh for realtime active commands & token stats
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      if (this.view?.visible) {
        this.postState();
      }
    }, 1500);

    void this.refreshQuotasAndPost();
  }

  public async refreshQuotasAndPost(): Promise<void> {
    const current = this.store.read();
    const integration = checkAntigravityIntegration();
    const [codex, antigravity] = await Promise.all([
      probeCodexQuota(current.settings.codexCommand, current.quotas.codex),
      probeAntigravityQuota(current.quotas.antigravity),
    ]);

    const next = this.store.update((s) => {
      s.quotas.codex = codex;
      s.quotas.antigravity = antigravity;
      s.integration = {
        mcpConfigured: integration.mcpConfigured,
        rulesConfigured: integration.rulesConfigured,
        lastCheckedAt: new Date().toISOString(),
      };
    });
    this.postState(next);
  }

  public postState(state?: OrchestratorState): void {
    if (!this.view) return;
    const payload = state ?? this.store.read();
    void this.view.webview.postMessage({ type: 'state', payload });
  }

  private runAuthInTerminal(provider: 'codex' | 'claude', action: 'login' | 'logout'): void {
    const cfg = this.store.read().settings;
    const bin = provider === 'codex' ? cfg.codexCommand || 'codex' : cfg.claudeCommand || 'claude';
    const cmd =
      provider === 'codex'
        ? action === 'login'
          ? `${bin} login`
          : `${bin} logout`
        : action === 'login'
          ? `${bin} auth login`
          : `${bin} auth logout`;

    const terminal = vscode.window.createTerminal({
      name: `CLI Auth (${provider})`,
    });
    terminal.show();
    terminal.sendText(cmd);
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Antigravity CLI Orchestrator</title>
  <style>
    :root {
      --bg: var(--vscode-sideBar-background);
      --fg: var(--vscode-sideBar-foreground);
      --border: var(--vscode-panel-border, rgba(128,128,128,0.25));
      --card: var(--vscode-editorWidget-background, rgba(128,128,128,0.08));
      --muted: var(--vscode-descriptionForeground);
      --accent: var(--vscode-button-background, #2563eb);
      --accent-fg: var(--vscode-button-foreground, #ffffff);
      --ok: #22c55e;
      --warn: #eab308;
      --crit: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 10px;
      font-family: var(--vscode-font-family);
      font-size: 12px;
      color: var(--fg);
      background: var(--bg);
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 10px;
    }
    .title {
      font-weight: 700;
      font-size: 13px;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .pill-btn {
      border: 1px solid var(--border);
      background: var(--card);
      color: var(--fg);
      border-radius: 999px;
      padding: 3px 8px;
      font-size: 11px;
      cursor: pointer;
    }
    .pill-btn:hover { opacity: 0.85; }
    .primary-btn {
      background: var(--accent);
      color: var(--accent-fg);
      border: none;
      border-radius: 6px;
      padding: 6px 10px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      width: 100%;
    }
    .primary-btn:hover { opacity: 0.9; }
    .section {
      border: 1px solid var(--border);
      background: var(--card);
      border-radius: 8px;
      padding: 8px 10px;
      margin-bottom: 10px;
    }
    .section-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-weight: 600;
      margin-bottom: 8px;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
    }
    .toggle-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 0;
      border-bottom: 1px solid rgba(128,128,128,0.12);
    }
    .toggle-row:last-child { border-bottom: none; }
    .toggle-label { font-weight: 500; }
    .toggle-sub { font-size: 10px; color: var(--muted); }
    .switch {
      position: relative;
      width: 34px;
      height: 18px;
      flex-shrink: 0;
    }
    .switch input { opacity: 0; width: 0; height: 0; }
    .slider {
      position: absolute;
      inset: 0;
      background: rgba(128,128,128,0.35);
      border-radius: 999px;
      cursor: pointer;
      transition: 0.15s;
    }
    .slider:before {
      content: "";
      position: absolute;
      width: 14px;
      height: 14px;
      left: 2px;
      top: 2px;
      background: #fff;
      border-radius: 50%;
      transition: 0.15s;
    }
    input:checked + .slider { background: var(--accent); }
    input:checked + .slider:before { transform: translateX(16px); }

    .mode-group {
      display: flex;
      gap: 4px;
    }
    .mode-btn {
      border: 1px solid var(--border);
      background: transparent;
      color: var(--fg);
      border-radius: 5px;
      padding: 3px 7px;
      font-size: 11px;
      cursor: pointer;
    }
    .mode-btn.active-ro {
      background: rgba(34,197,94,0.18);
      border-color: var(--ok);
      color: var(--ok);
      font-weight: 600;
    }
    .mode-btn.active-edit {
      background: rgba(239,68,68,0.18);
      border-color: var(--crit);
      color: var(--crit);
      font-weight: 600;
    }

    .quota-card {
      padding: 7px;
      border: 1px solid var(--border);
      border-radius: 6px;
      margin-bottom: 6px;
    }
    .quota-card:last-child { margin-bottom: 0; }
    .quota-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 5px;
      gap: 6px;
    }
    .badge {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 999px;
      border: 1px solid var(--border);
    }
    .bar-row { margin-bottom: 4px; }
    .bar-label {
      display: flex;
      justify-content: space-between;
      font-size: 10px;
      color: var(--muted);
      margin-bottom: 2px;
    }
    .bar-track {
      height: 6px;
      background: rgba(128,128,128,0.2);
      border-radius: 999px;
      overflow: hidden;
    }
    .bar-fill {
      height: 100%;
      background: var(--ok);
      transition: width 0.25s;
    }
    .bar-fill.warn { background: var(--warn); }
    .bar-fill.crit { background: var(--crit); }

    @keyframes blinkWarn {
      0%, 100% { border-color: var(--warn); box-shadow: 0 0 0 0 rgba(234,179,8,0.4); }
      50% { border-color: transparent; box-shadow: 0 0 8px 1px rgba(234,179,8,0.55); }
    }
    @keyframes blinkCrit {
      0%, 100% { border-color: var(--crit); box-shadow: 0 0 0 0 rgba(239,68,68,0.45); }
      50% { border-color: transparent; box-shadow: 0 0 10px 2px rgba(239,68,68,0.65); }
    }
    .status-warn { animation: blinkWarn 1.4s infinite; }
    .status-critical { animation: blinkCrit 0.9s infinite; }

    .auth-row {
      display: flex;
      gap: 4px;
      margin-top: 6px;
    }
    .cmd-item {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      padding: 4px 6px;
      border-radius: 4px;
      background: rgba(128,128,128,0.12);
      margin-bottom: 4px;
      word-break: break-all;
    }
    .stat-row {
      display: flex;
      justify-content: space-between;
      font-size: 11px;
      padding: 3px 0;
      border-bottom: 1px dashed rgba(128,128,128,0.18);
    }
    .stat-row:last-child { border-bottom: none; }
    .conv-input {
      width: 110px;
      background: var(--bg);
      color: var(--fg);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 2px 6px;
      font-size: 11px;
    }
  </style>
</head>
<body>
  <div class="header">
    <div class="title">⚡ <span id="t-title">CLI Orchestrator</span></div>
    <div style="display:flex; gap:4px;">
      <button class="pill-btn" id="btn-lang">VI / EN</button>
      <button class="pill-btn" id="btn-refresh">↻</button>
    </div>
  </div>

  <!-- 4 Quick Toggles -->
  <div class="section">
    <div class="section-head">
      <span id="t-toggles-head">4 Công tắc nhanh</span>
    </div>

    <div class="toggle-row">
      <div>
        <div class="toggle-label" id="t-global">Bật / tắt toàn cục</div>
        <div class="toggle-sub" id="t-global-sub">Tự điều phối Codex & Claude CLI</div>
      </div>
      <label class="switch">
        <input type="checkbox" id="chk-global" />
        <span class="slider"></span>
      </label>
    </div>

    <div class="toggle-row">
      <div>
        <div class="toggle-label" id="t-prefer">Ưu tiên Codex</div>
        <div class="toggle-sub" id="t-prefer-sub">Giao cả việc khó (model mạnh)</div>
      </div>
      <label class="switch">
        <input type="checkbox" id="chk-prefer" />
        <span class="slider"></span>
      </label>
    </div>

    <div class="toggle-row">
      <div>
        <div class="toggle-label" id="t-auto20">Tự tắt ≤ 20%</div>
        <div class="toggle-sub" id="t-auto20-sub">Giữ quota Codex 5h</div>
      </div>
      <label class="switch">
        <input type="checkbox" id="chk-auto20" />
        <span class="slider"></span>
      </label>
    </div>

    <div class="toggle-row">
      <div>
        <div class="toggle-label" id="t-mode">Đọc / Sửa (hội thoại)</div>
        <div class="toggle-sub">
          ID: <input class="conv-input" id="inp-conv" value="default" />
        </div>
      </div>
      <div class="mode-group">
        <button class="mode-btn" id="btn-ro">Đọc</button>
        <button class="mode-btn" id="btn-edit">Sửa</button>
      </div>
    </div>
  </div>

  <!-- Dual Quota Tracker -->
  <div class="section">
    <div class="section-head">
      <span id="t-quota-head">Quota 2 bên (5h & Tuần)</span>
      <button class="pill-btn" id="btn-compact">Thu gọn</button>
    </div>
    <div id="quota-container"></div>
  </div>

  <!-- Realtime Stats -->
  <div class="section">
    <div class="section-head">
      <span id="t-live-head">Thống kê Realtime</span>
      <button class="pill-btn" id="btn-clear-stats">Xoá</button>
    </div>
    <div id="live-commands"></div>
    <div id="token-stats" style="margin-top:6px;"></div>
  </div>

  <!-- Antigravity Integration -->
  <div class="section">
    <div class="section-head">
      <span id="t-agy-head">Tích hợp Antigravity</span>
      <span class="badge" id="badge-agy">--</span>
    </div>
    <button class="primary-btn" id="btn-install-agy">Cài MCP & Rules vào Antigravity</button>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();

    const I18N = {
      vi: {
        title: 'Điều phối CLI',
        togglesHead: '4 Công tắc nhanh',
        global: 'Bật / tắt toàn cục',
        globalSub: 'Tự điều phối Codex & Claude CLI',
        prefer: 'Ưu tiên Codex',
        preferSub: 'Giao cả việc khó (model mạnh)',
        auto20: 'Tự tắt ≤ 20%',
        auto20Sub: 'Giữ quota Codex 5h',
        mode: 'Đọc / Sửa (hội thoại)',
        ro: 'Chỉ đọc',
        edit: 'Chế độ Sửa',
        quotaHead: 'Quota 2 bên (5h & Tuần)',
        compactOn: 'Mở rộng',
        compactOff: 'Thu gọn',
        liveHead: 'Thống kê Realtime',
        clear: 'Xoá',
        agyHead: 'Tích hợp Antigravity',
        installAgy: 'Cài / Cập nhật MCP & Rules',
        installed: 'Đã cài',
        notInstalled: 'Chưa cài',
        noActiveCmd: 'Không có lệnh đang chạy.',
        noStats: 'Chưa có thống kê token.',
        fiveHour: 'Mốc 5h',
        weekly: 'Mốc Tuần',
        remaining: 'còn',
        login: 'Đăng nhập',
        logout: 'Đăng xuất',
        newTok: 'mới',
        cacheTok: 'cache'
      },
      en: {
        title: 'CLI Orchestrator',
        togglesHead: '4 Quick Toggles',
        global: 'Global Enable',
        globalSub: 'Auto-orchestrate Codex & Claude CLI',
        prefer: 'Prefer Codex',
        preferSub: 'Delegate hard tasks (strong model)',
        auto20: 'Auto-off ≤ 20%',
        auto20Sub: 'Preserve 5h Codex quota',
        mode: 'Read / Edit (chat)',
        ro: 'Read-only',
        edit: 'Edit Mode',
        quotaHead: 'Dual Quota (5h & Weekly)',
        compactOn: 'Expand',
        compactOff: 'Compact',
        liveHead: 'Realtime Stats',
        clear: 'Clear',
        agyHead: 'Antigravity Integration',
        installAgy: 'Install / Update MCP & Rules',
        installed: 'Installed',
        notInstalled: 'Not installed',
        noActiveCmd: 'No running commands.',
        noStats: 'No token stats yet.',
        fiveHour: '5h Window',
        weekly: 'Weekly',
        remaining: 'left',
        login: 'Login',
        logout: 'Logout',
        newTok: 'new',
        cacheTok: 'cache'
      }
    };

    let currentState = null;

    function barClass(rem) {
      if (rem <= 10) return 'crit';
      if (rem <= 25) return 'warn';
      return '';
    }

    function renderQuotaCard(q, t, compact) {
      const statusCls = q.status === 'critical' ? 'status-critical' : q.status === 'warn' ? 'status-warn' : '';
      const title = q.provider === 'codex' ? 'Codex CLI' : 'Antigravity (Gemini/3P)';
      const authBadge = q.loggedIn ? (q.planLabel || 'OK') : 'Offline';

      const bars = compact
        ? \`<div class="bar-row">
            <div class="bar-label"><span>\${t.fiveHour}: \${q.fiveHour.remainingPercent}% \${t.remaining}</span><span>\${t.weekly}: \${q.weekly.remainingPercent}%</span></div>
            <div class="bar-track"><div class="bar-fill \${barClass(q.fiveHour.remainingPercent)}" style="width:\${q.fiveHour.remainingPercent}%"></div></div>
          </div>\`
        : \`<div class="bar-row">
            <div class="bar-label"><span>\${t.fiveHour}</span><span>\${q.fiveHour.remainingPercent}% \${t.remaining}</span></div>
            <div class="bar-track"><div class="bar-fill \${barClass(q.fiveHour.remainingPercent)}" style="width:\${q.fiveHour.remainingPercent}%"></div></div>
          </div>
          <div class="bar-row">
            <div class="bar-label"><span>\${t.weekly}</span><span>\${q.weekly.remainingPercent}% \${t.remaining}</span></div>
            <div class="bar-track"><div class="bar-fill \${barClass(q.weekly.remainingPercent)}" style="width:\${q.weekly.remainingPercent}%"></div></div>
          </div>\`;

      const authBtns = q.provider === 'codex' && !compact
        ? \`<div class="auth-row">
            <button class="pill-btn" data-auth="codex:login">\${t.login}</button>
            <button class="pill-btn" data-auth="codex:logout">\${t.logout}</button>
          </div>\`
        : '';

      return \`<div class="quota-card \${statusCls}">
        <div class="quota-top">
          <strong>\${title}</strong>
          <span class="badge">\${authBadge}</span>
        </div>
        \${!compact ? \`<div class="toggle-sub" style="margin-bottom:5px;">\${q.accountLabel}</div>\` : ''}
        \${bars}
        \${authBtns}
      </div>\`;
    }

    function render(state) {
      currentState = state;
      const lang = state.settings.language || 'vi';
      const t = I18N[lang] || I18N.vi;

      document.getElementById('t-title').textContent = t.title;
      document.getElementById('t-toggles-head').textContent = t.togglesHead;
      document.getElementById('t-global').textContent = t.global;
      document.getElementById('t-global-sub').textContent = t.globalSub;
      document.getElementById('t-prefer').textContent = t.prefer;
      document.getElementById('t-prefer-sub').textContent = t.preferSub;
      document.getElementById('t-auto20').textContent = t.auto20;
      document.getElementById('t-auto20-sub').textContent = t.auto20Sub;
      document.getElementById('t-mode').textContent = t.mode;
      document.getElementById('btn-ro').textContent = t.ro;
      document.getElementById('btn-edit').textContent = t.edit;
      document.getElementById('t-quota-head').textContent = t.quotaHead;
      document.getElementById('btn-compact').textContent = state.settings.compactQuota ? t.compactOn : t.compactOff;
      document.getElementById('t-live-head').textContent = t.liveHead;
      document.getElementById('btn-clear-stats').textContent = t.clear;
      document.getElementById('t-agy-head').textContent = t.agyHead;
      document.getElementById('btn-install-agy').textContent = t.installAgy;
      document.getElementById('btn-lang').textContent = lang === 'vi' ? 'VI ⇄ EN' : 'EN ⇄ VI';

      document.getElementById('chk-global').checked = !!state.settings.globalEnabled;
      document.getElementById('chk-prefer').checked = !!state.settings.preferCodex;
      document.getElementById('chk-auto20').checked = !!state.settings.autoDisableAt20;

      const convId = state.settings.activeConversationId || 'default';
      const convInput = document.getElementById('inp-conv');
      if (document.activeElement !== convInput) convInput.value = convId;

      const mode = (state.settings.conversationModes && state.settings.conversationModes[convId]) || 'read-only';
      document.getElementById('btn-ro').className = 'mode-btn ' + (mode === 'read-only' ? 'active-ro' : '');
      document.getElementById('btn-edit').className = 'mode-btn ' + (mode === 'edit' ? 'active-edit' : '');

      const qContainer = document.getElementById('quota-container');
      qContainer.innerHTML =
        renderQuotaCard(state.quotas.codex, t, state.settings.compactQuota) +
        renderQuotaCard(state.quotas.antigravity, t, state.settings.compactQuota);

      qContainer.querySelectorAll('[data-auth]').forEach((el) => {
        el.addEventListener('click', () => {
          const [provider, action] = el.getAttribute('data-auth').split(':');
          vscode.postMessage({ type: 'authAction', provider, action });
        });
      });

      const liveEl = document.getElementById('live-commands');
      if (!state.activeCommands || state.activeCommands.length === 0) {
        liveEl.innerHTML = \`<div class="toggle-sub">\${t.noActiveCmd}</div>\`;
      } else {
        liveEl.innerHTML = state.activeCommands
          .map((c) => \`<div class="cmd-item">▶ [\${c.cli}] \${c.model} (\${c.mode})<br/>\${c.command}</div>\`)
          .join('');
      }

      const statsEl = document.getElementById('token-stats');
      const entries = Object.values(state.tokenStats || {});
      if (entries.length === 0) {
        statsEl.innerHTML = \`<div class="toggle-sub">\${t.noStats}</div>\`;
      } else {
        statsEl.innerHTML = entries
          .map((s) => \`<div class="stat-row"><span>\${s.provider}:\${s.model} (\${s.runs}x)</span><span>\${s.newTok || s.newTokens} \${t.newTok} / \${s.cachedTokens} \${t.cacheTok}</span></div>\`)
          .join('');
      }

      const agyReady = state.integration && state.integration.mcpConfigured && state.integration.rulesConfigured;
      document.getElementById('badge-agy').textContent = agyReady ? t.installed : t.notInstalled;
    }

    document.getElementById('btn-lang').addEventListener('click', () => {
      vscode.postMessage({ type: 'toggleSetting', key: 'language' });
    });
    document.getElementById('btn-refresh').addEventListener('click', () => {
      vscode.postMessage({ type: 'refresh' });
    });
    document.getElementById('chk-global').addEventListener('change', () => {
      vscode.postMessage({ type: 'toggleSetting', key: 'globalEnabled' });
    });
    document.getElementById('chk-prefer').addEventListener('change', () => {
      vscode.postMessage({ type: 'toggleSetting', key: 'preferCodex' });
    });
    document.getElementById('chk-auto20').addEventListener('change', () => {
      vscode.postMessage({ type: 'toggleSetting', key: 'autoDisableAt20' });
    });
    document.getElementById('btn-compact').addEventListener('click', () => {
      vscode.postMessage({ type: 'toggleSetting', key: 'compactQuota' });
    });
    document.getElementById('btn-ro').addEventListener('click', () => {
      const convId = document.getElementById('inp-conv').value.trim() || 'default';
      vscode.postMessage({ type: 'setConversationMode', conversationId: convId, mode: 'read-only' });
    });
    document.getElementById('btn-edit').addEventListener('click', () => {
      const convId = document.getElementById('inp-conv').value.trim() || 'default';
      vscode.postMessage({ type: 'setConversationMode', conversationId: convId, mode: 'edit' });
    });
    document.getElementById('inp-conv').addEventListener('change', (e) => {
      vscode.postMessage({ type: 'setConversationId', conversationId: e.target.value });
    });
    document.getElementById('btn-clear-stats').addEventListener('click', () => {
      vscode.postMessage({ type: 'clearStats' });
    });
    document.getElementById('btn-install-agy').addEventListener('click', () => {
      vscode.postMessage({ type: 'installIntegration' });
    });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg && msg.type === 'state' && msg.payload) {
        render(msg.payload);
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }
}

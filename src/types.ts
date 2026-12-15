export type Language = 'vi' | 'en';
export type ConversationMode = 'read-only' | 'edit';
export type CliKind = 'codex' | 'claude';
export type TaskComplexity = 'light' | 'medium' | 'hard';
export type QuotaStatus = 'ok' | 'warn' | 'critical' | 'offline';

export interface OrchestratorSettings {
  globalEnabled: boolean;
  preferCodex: boolean;
  autoDisableAt20: boolean;
  activeConversationId: string;
  conversationModes: Record<string, ConversationMode>;
  language: Language;
  compactQuota: boolean;
  defaultCodexModel: string;
  strongCodexModel: string;
  defaultClaudeModel: string;
  strongClaudeModel: string;
  codexCommand: string;
  claudeCommand: string;
  autoDisableThreshold: number;
}

export interface QuotaWindow {
  usedPercent: number;
  remainingPercent: number;
  resetAt?: string;
  windowLabel?: string;
}

export interface ProviderQuota {
  provider: 'codex' | 'antigravity';
  loggedIn: boolean;
  accountLabel: string;
  planLabel?: string;
  fiveHour: QuotaWindow;
  weekly: QuotaWindow;
  status: QuotaStatus;
  lastUpdated: string;
  source: 'cli' | 'local-session' | 'antigravity-ls' | 'estimated';
}

export interface ModelTokenStats {
  model: string;
  provider: 'codex' | 'claude' | 'antigravity';
  newTokens: number;
  cachedTokens: number;
  runs: number;
}

export interface ActiveCommandInfo {
  id: string;
  cli: CliKind;
  command: string;
  mode: ConversationMode;
  model: string;
  startedAt: string;
  cwd: string;
  conversationId: string;
}

export interface RunRecord {
  id: string;
  cli: CliKind;
  model: string;
  mode: ConversationMode;
  conversationId: string;
  promptPreview: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  exitCode: number;
  newTokens: number;
  cachedTokens: number;
  hadGitDiff: boolean;
  error?: string;
}

export interface OrchestratorState {
  version: number;
  settings: OrchestratorSettings;
  quotas: {
    codex: ProviderQuota;
    antigravity: ProviderQuota;
  };
  activeCommands: ActiveCommandInfo[];
  tokenStats: Record<string, ModelTokenStats>;
  recentRuns: RunRecord[];
  integration: {
    mcpConfigured: boolean;
    rulesConfigured: boolean;
    lastCheckedAt?: string;
  };
}

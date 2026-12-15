import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ActiveCommandInfo,
  CliKind,
  ConversationMode,
  OrchestratorSettings,
  OrchestratorState,
  ProviderQuota,
  RunRecord,
  TaskComplexity,
} from './types';

export const STATE_VERSION = 1;

export function getOrchestratorDataDir(): string {
  const override = process.env.AGY_ORCHESTRATOR_HOME;
  if (override && override.trim().length > 0) {
    return override.trim();
  }
  return path.join(os.homedir(), '.agy-cli-orchestrator');
}

export function getStateFilePath(): string {
  return path.join(getOrchestratorDataDir(), 'state.json');
}

export function createDefaultSettings(): OrchestratorSettings {
  return {
    globalEnabled: true,
    preferCodex: false,
    autoDisableAt20: true,
    activeConversationId: 'default',
    conversationModes: {
      default: 'read-only',
    },
    language: 'vi',
    compactQuota: false,
    defaultCodexModel: 'gpt-5.3-codex',
    strongCodexModel: 'gpt-5.4',
    defaultClaudeModel: 'sonnet',
    strongClaudeModel: 'opus',
    codexCommand: 'codex',
    claudeCommand: 'claude',
    autoDisableThreshold: 20,
  };
}

export function createDefaultQuota(provider: 'codex' | 'antigravity'): ProviderQuota {
  return {
    provider,
    loggedIn: false,
    accountLabel: provider === 'codex' ? 'Not signed in' : 'Antigravity',
    fiveHour: {
      usedPercent: 0,
      remainingPercent: 100,
    },
    weekly: {
      usedPercent: 0,
      remainingPercent: 100,
    },
    status: provider === 'codex' ? 'offline' : 'ok',
    lastUpdated: new Date().toISOString(),
    source: 'estimated',
  };
}

export function createDefaultState(): OrchestratorState {
  return {
    version: STATE_VERSION,
    settings: createDefaultSettings(),
    quotas: {
      codex: createDefaultQuota('codex'),
      antigravity: createDefaultQuota('antigravity'),
    },
    activeCommands: [],
    tokenStats: {},
    recentRuns: [],
    integration: {
      mcpConfigured: false,
      rulesConfigured: false,
    },
  };
}

export class StateStore {
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? getStateFilePath();
  }

  public getFilePath(): string {
    return this.filePath;
  }

  public read(): OrchestratorState {
    try {
      if (!fs.existsSync(this.filePath)) {
        return createDefaultState();
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<OrchestratorState>;
      const defaults = createDefaultState();
      return {
        version: STATE_VERSION,
        settings: {
          ...defaults.settings,
          ...(parsed.settings ?? {}),
          conversationModes: {
            ...defaults.settings.conversationModes,
            ...(parsed.settings?.conversationModes ?? {}),
          },
        },
        quotas: {
          codex: {
            ...defaults.quotas.codex,
            ...(parsed.quotas?.codex ?? {}),
            fiveHour: {
              ...defaults.quotas.codex.fiveHour,
              ...(parsed.quotas?.codex?.fiveHour ?? {}),
            },
            weekly: {
              ...defaults.quotas.codex.weekly,
              ...(parsed.quotas?.codex?.weekly ?? {}),
            },
          },
          antigravity: {
            ...defaults.quotas.antigravity,
            ...(parsed.quotas?.antigravity ?? {}),
            fiveHour: {
              ...defaults.quotas.antigravity.fiveHour,
              ...(parsed.quotas?.antigravity?.fiveHour ?? {}),
            },
            weekly: {
              ...defaults.quotas.antigravity.weekly,
              ...(parsed.quotas?.antigravity?.weekly ?? {}),
            },
          },
        },
        activeCommands: Array.isArray(parsed.activeCommands) ? parsed.activeCommands : [],
        tokenStats: parsed.tokenStats ?? {},
        recentRuns: Array.isArray(parsed.recentRuns) ? parsed.recentRuns : [],
        integration: {
          ...defaults.integration,
          ...(parsed.integration ?? {}),
        },
      };
    } catch {
      return createDefaultState();
    }
  }

  public write(state: OrchestratorState): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  public update(mutator: (state: OrchestratorState) => OrchestratorState | void): OrchestratorState {
    const current = this.read();
    const result = mutator(current) ?? current;
    this.write(result);
    return result;
  }

  public getConversationMode(conversationId?: string): ConversationMode {
    const state = this.read();
    const id = conversationId || state.settings.activeConversationId || 'default';
    return state.settings.conversationModes[id] ?? 'read-only';
  }

  public setConversationMode(conversationId: string, mode: ConversationMode): OrchestratorState {
    return this.update((state) => {
      state.settings.activeConversationId = conversationId;
      state.settings.conversationModes[conversationId] = mode;
    });
  }

  public canDelegate(cli: CliKind = 'codex'): { allowed: boolean; reason?: string } {
    const state = this.read();
    if (!state.settings.globalEnabled) {
      return {
        allowed: false,
        reason: 'Global orchestration is disabled in Sidebar.',
      };
    }

    if (cli === 'codex' && state.settings.autoDisableAt20) {
      const remaining5h = state.quotas.codex.fiveHour.remainingPercent;
      const threshold = state.settings.autoDisableThreshold ?? 20;
      if (state.quotas.codex.loggedIn && remaining5h <= threshold) {
        return {
          allowed: false,
          reason: `Auto-disabled: Codex 5h quota remaining (${remaining5h.toFixed(1)}%) <= ${threshold}%.`,
        };
      }
    }

    return { allowed: true };
  }

  public selectModel(
    cli: CliKind,
    mode: ConversationMode,
    complexity: TaskComplexity = 'medium'
  ): string {
    const { settings } = this.read();
    if (cli === 'claude') {
      if (mode === 'edit' || complexity === 'hard') {
        return settings.strongClaudeModel || 'opus';
      }
      return settings.defaultClaudeModel || 'sonnet';
    }

    // Codex CLI model selection:
    // Edit mode always prioritizes strong model; Prefer Codex also unlocks strong model for hard tasks.
    if (mode === 'edit' || (settings.preferCodex && complexity === 'hard')) {
      return settings.strongCodexModel || 'gpt-5.4';
    }
    return settings.defaultCodexModel || 'gpt-5.3-codex';
  }

  public addActiveCommand(cmd: ActiveCommandInfo): void {
    this.update((state) => {
      state.activeCommands = [
        ...state.activeCommands.filter((item) => item.id !== cmd.id),
        cmd,
      ];
    });
  }

  public removeActiveCommand(id: string): void {
    this.update((state) => {
      state.activeCommands = state.activeCommands.filter((item) => item.id !== id);
    });
  }

  public recordRun(record: RunRecord): void {
    this.update((state) => {
      state.activeCommands = state.activeCommands.filter((item) => item.id !== record.id);
      state.recentRuns = [record, ...state.recentRuns].slice(0, 30);

      const key = `${record.cli}:${record.model}`;
      const existing = state.tokenStats[key] ?? {
        model: record.model,
        provider: record.cli,
        newTokens: 0,
        cachedTokens: 0,
        runs: 0,
      };
      state.tokenStats[key] = {
        ...existing,
        newTokens: existing.newTokens + record.newTokens,
        cachedTokens: existing.cachedTokens + record.cachedTokens,
        runs: existing.runs + 1,
      };
    });
  }
}

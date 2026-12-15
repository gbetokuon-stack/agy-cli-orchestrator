import * as readline from 'readline';
import { runDelegatedCli } from './cliRunner';
import { probeAntigravityQuota, probeCodexQuota } from './quotaTracker';
import { StateStore } from './stateStore';
import { TaskComplexity } from './types';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const store = new StateStore();

function sendResponse(id: string | number | null | undefined, result: unknown): void {
  if (id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function sendError(id: string | number | null | undefined, code: number, message: string): void {
  if (id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

const TOOLS = [
  {
    name: 'orchestrator_status',
    description:
      'Check Antigravity CLI Orchestrator status: global toggle, Prefer Codex, Auto-disable <= 20%, Read-only/Edit mode for the conversation, and Codex/Antigravity 5h & weekly quotas.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Optional conversation ID (defaults to active conversation).',
        },
        refreshQuota: {
          type: 'boolean',
          description: 'Whether to refresh Codex & Antigravity quota before returning status.',
        },
      },
    },
  },
  {
    name: 'delegate_to_codex',
    description:
      'Delegate repo reading, analysis, code review, drafting, or (when Edit mode is enabled) code edits to Codex CLI. Enforces Read-only by default, Auto-disable <= 20% 5h quota, and returns git diff in Edit mode.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Clear task prompt for Codex CLI.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute working directory path of the repository.',
        },
        complexity: {
          type: 'string',
          enum: ['light', 'medium', 'hard'],
          description: 'Task complexity. Hard tasks use the strong model when Prefer Codex or Edit mode is on.',
        },
        conversationId: {
          type: 'string',
          description: 'Optional conversation ID to check Read-only vs Edit mode.',
        },
      },
      required: ['prompt', 'cwd'],
    },
  },
  {
    name: 'orchestrator_configure',
    description:
      'Toggle orchestrator switches directly from Antigravity: globalEnabled, preferCodex, autoDisableAt20, conversation mode (read-only | edit), or language (vi | en).',
    inputSchema: {
      type: 'object',
      properties: {
        globalEnabled: { type: 'boolean' },
        preferCodex: { type: 'boolean' },
        autoDisableAt20: { type: 'boolean' },
        mode: { type: 'string', enum: ['read-only', 'edit'] },
        conversationId: { type: 'string' },
        language: { type: 'string', enum: ['vi', 'en'] },
      },
    },
  },
  {
    name: 'delegate_to_claude',
    description:
      'Delegate repo reading, analysis, review, drafting, or (when Edit mode is enabled) edits to Claude CLI.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Clear task prompt for Claude CLI.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute working directory path of the repository.',
        },
        complexity: {
          type: 'string',
          enum: ['light', 'medium', 'hard'],
          description: 'Task complexity.',
        },
        conversationId: {
          type: 'string',
          description: 'Optional conversation ID.',
        },
      },
      required: ['prompt', 'cwd'],
    },
  },
];

async function handleToolCall(name: string, args: Record<string, unknown>) {
  if (name === 'orchestrator_status') {
    const refresh = Boolean(args.refreshQuota);
    if (refresh) {
      const current = store.read();
      const [codex, antigravity] = await Promise.all([
        probeCodexQuota(current.settings.codexCommand, current.quotas.codex),
        probeAntigravityQuota(current.quotas.antigravity),
      ]);
      store.update((s) => {
        s.quotas.codex = codex;
        s.quotas.antigravity = antigravity;
      });
    }

    const state = store.read();
    const convId =
      typeof args.conversationId === 'string' && args.conversationId.trim()
        ? args.conversationId.trim()
        : state.settings.activeConversationId;
    const mode = store.getConversationMode(convId);
    const gate = store.canDelegate('codex');

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              allowed: gate.allowed,
              blockedReason: gate.reason,
              conversationId: convId,
              mode,
              settings: {
                globalEnabled: state.settings.globalEnabled,
                preferCodex: state.settings.preferCodex,
                autoDisableAt20: state.settings.autoDisableAt20,
              },
              quotas: state.quotas,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === 'orchestrator_configure') {
    const convId =
      typeof args.conversationId === 'string' && args.conversationId.trim()
        ? args.conversationId.trim()
        : store.read().settings.activeConversationId || 'default';

    const updated = store.update((s) => {
      if (typeof args.globalEnabled === 'boolean') s.settings.globalEnabled = args.globalEnabled;
      if (typeof args.preferCodex === 'boolean') s.settings.preferCodex = args.preferCodex;
      if (typeof args.autoDisableAt20 === 'boolean') s.settings.autoDisableAt20 = args.autoDisableAt20;
      if (args.language === 'vi' || args.language === 'en') s.settings.language = args.language;
      if (args.mode === 'read-only' || args.mode === 'edit') {
        s.settings.activeConversationId = convId;
        s.settings.conversationModes[convId] = args.mode;
      }
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              ok: true,
              activeConversationId: updated.settings.activeConversationId,
              mode: store.getConversationMode(convId),
              settings: {
                globalEnabled: updated.settings.globalEnabled,
                preferCodex: updated.settings.preferCodex,
                autoDisableAt20: updated.settings.autoDisableAt20,
                language: updated.settings.language,
              },
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === 'delegate_to_codex' || name === 'delegate_to_claude') {
    const cli = name === 'delegate_to_codex' ? 'codex' : 'claude';
    const prompt = typeof args.prompt === 'string' ? args.prompt : '';
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : process.cwd();
    const complexity = (
      args.complexity === 'light' || args.complexity === 'hard' ? args.complexity : 'medium'
    ) as TaskComplexity;
    const conversationId =
      typeof args.conversationId === 'string' ? args.conversationId : undefined;

    if (!prompt.trim()) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Error: prompt is required.' }],
      };
    }

    const res = await runDelegatedCli(store, {
      cli,
      prompt,
      cwd,
      complexity,
      conversationId,
    });

    if (res.blockedReason) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Delegation blocked: ${res.blockedReason}`,
          },
        ],
      };
    }

    const sections: string[] = [
      `[${cli.toUpperCase()} | model=${res.model} | mode=${res.mode} | exit=${res.exitCode} | duration=${res.durationMs}ms | newTokens=${res.newTokens} | cachedTokens=${res.cachedTokens}]`,
      res.output || '(no stdout output)',
    ];

    if (res.stderr) {
      sections.push(`--- STDERR ---\n${res.stderr}`);
    }
    if (res.mode === 'edit') {
      sections.push(
        `--- MANDATORY GIT DIFF REVIEW ---\nStatus:\n${res.gitDiffSummary || '(clean)'}\n\nDiff:\n${res.gitDiff || '(no diff)'}`
      );
    }

    return {
      isError: !res.ok,
      content: [{ type: 'text', text: sections.join('\n\n') }],
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  const { id, method, params } = req;

  try {
    switch (method) {
      case 'initialize':
        sendResponse(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: {
            name: 'agy-cli-orchestrator',
            version: '0.1.0',
          },
        });
        break;
      case 'notifications/initialized':
        break;
      case 'ping':
        sendResponse(id, {});
        break;
      case 'tools/list':
        sendResponse(id, { tools: TOOLS });
        break;
      case 'tools/call': {
        const toolName = String(params?.name ?? '');
        const toolArgs = (params?.arguments as Record<string, unknown> | undefined) ?? {};
        const result = await handleToolCall(toolName, toolArgs);
        sendResponse(id, result);
        break;
      }
      default:
        if (id !== undefined) {
          sendError(id, -32601, `Method not found: ${method}`);
        }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendError(id, -32603, message);
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed) as JsonRpcRequest;
    void handleRequest(req);
  } catch {
    // ignore invalid JSON
  }
});

import * as path from 'path';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { StateStore } from './stateStore';
import { CliKind, ConversationMode, RunRecord, TaskComplexity } from './types';

const execFileAsync = promisify(execFile);

export interface CliRunRequest {
  cli: CliKind;
  prompt: string;
  cwd: string;
  conversationId?: string;
  complexity?: TaskComplexity;
  timeoutMs?: number;
}

export interface CliRunResult {
  ok: boolean;
  blockedReason?: string;
  cli: CliKind;
  model: string;
  mode: ConversationMode;
  exitCode: number;
  output: string;
  stderr: string;
  newTokens: number;
  cachedTokens: number;
  durationMs: number;
  gitDiffSummary?: string;
  gitDiff?: string;
}

export function buildCliArgs(
  cli: CliKind,
  mode: ConversationMode,
  model: string,
  prompt: string
): string[] {
  if (cli === 'codex') {
    const sandbox = mode === 'edit' ? 'workspace-write' : 'read-only';
    return ['exec', '--sandbox', sandbox, '--json', '-m', model, prompt];
  }

  // Claude CLI
  if (mode === 'edit') {
    return [
      '-p',
      prompt,
      '--model',
      model,
      '--output-format',
      'stream-json',
      '--permission-mode',
      'acceptEdits',
    ];
  }

  return [
    '-p',
    prompt,
    '--model',
    model,
    '--output-format',
    'stream-json',
    '--permission-mode',
    'plan',
  ];
}

export function parseCliJsonlOutput(
  cli: CliKind,
  rawStdout: string
): { text: string; newTokens: number; cachedTokens: number } {
  const lines = rawStdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const textChunks: string[] = [];
  let newTokens = 0;
  let cachedTokens = 0;
  let parsedAnyJson = false;

  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      parsedAnyJson = true;

      if (cli === 'codex') {
        if (obj.type === 'item.completed') {
          const item = obj.item as Record<string, unknown> | undefined;
          if (item && typeof item.text === 'string') {
            textChunks.push(item.text);
          }
        }
        if (obj.type === 'turn.completed') {
          const usage = obj.usage as Record<string, unknown> | undefined;
          if (usage) {
            const input = Number(usage.input_tokens ?? 0);
            const cached = Number(usage.cached_input_tokens ?? 0);
            const output = Number(usage.output_tokens ?? 0);
            newTokens += Math.max(0, input - cached) + output;
            cachedTokens += cached;
          }
        }
      } else {
        // Claude stream-json
        if (typeof obj.result === 'string') {
          textChunks.push(obj.result);
        } else if (obj.type === 'assistant') {
          const msg = obj.message as Record<string, unknown> | undefined;
          const content = Array.isArray(msg?.content)
            ? (msg.content as Array<Record<string, unknown>>)
            : [];
          for (const part of content) {
            if (part.type === 'text' && typeof part.text === 'string') {
              textChunks.push(part.text);
            }
          }
        }
        const usage = obj.usage as Record<string, unknown> | undefined;
        if (usage) {
          const input = Number(usage.input_tokens ?? 0);
          const cached = Number(usage.cache_read_input_tokens ?? 0);
          const output = Number(usage.output_tokens ?? 0);
          newTokens += input + output;
          cachedTokens += cached;
        }
      }
    } catch {
      // non-JSON line
    }
  }

  return {
    text: textChunks.length > 0 ? textChunks.join('\n').trim() : parsedAnyJson ? rawStdout.trim() : rawStdout.trim(),
    newTokens,
    cachedTokens,
  };
}

async function captureGitDiff(cwd: string): Promise<{ summary: string; diff: string }> {
  try {
    const { stdout: statusOut } = await execFileAsync('git', ['status', '--short'], {
      cwd,
      timeout: 5000,
      windowsHide: true,
    });
    const { stdout: diffOut } = await execFileAsync('git', ['diff'], {
      cwd,
      timeout: 8000,
      maxBuffer: 1024 * 1024 * 2,
      windowsHide: true,
    });
    return {
      summary: statusOut.trim(),
      diff: diffOut.trim(),
    };
  } catch {
    return { summary: '', diff: '' };
  }
}

export async function runDelegatedCli(
  store: StateStore,
  req: CliRunRequest
): Promise<CliRunResult> {
  const gate = store.canDelegate(req.cli);
  const state = store.read();
  const conversationId = req.conversationId || state.settings.activeConversationId || 'default';
  const mode = store.getConversationMode(conversationId);
  const model = store.selectModel(req.cli, mode, req.complexity ?? 'medium');

  if (!gate.allowed) {
    return {
      ok: false,
      blockedReason: gate.reason,
      cli: req.cli,
      model,
      mode,
      exitCode: 1,
      output: '',
      stderr: gate.reason || 'Blocked by orchestrator settings.',
      newTokens: 0,
      cachedTokens: 0,
      durationMs: 0,
    };
  }

  const commandBin =
    req.cli === 'codex'
      ? state.settings.codexCommand || 'codex'
      : state.settings.claudeCommand || 'claude';
  const args = buildCliArgs(req.cli, mode, model, req.prompt);
  const id = `${req.cli}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const resolvedCwd = path.resolve(req.cwd || process.cwd());

  store.addActiveCommand({
    id,
    cli: req.cli,
    command: `${commandBin} ${args.slice(0, -1).join(' ')}`,
    mode,
    model,
    startedAt,
    cwd: resolvedCwd,
    conversationId,
  });

  const timeoutMs = req.timeoutMs ?? 180_000;

  const { exitCode, stdout, stderr } = await new Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }>((resolve) => {
    const child = spawn(commandBin, args, {
      cwd: resolvedCwd,
      windowsHide: true,
      shell: process.platform === 'win32',
    });

    let out = '';
    let err = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        resolve({ exitCode: 124, stdout: out, stderr: `${err}\nTimed out after ${timeoutMs}ms` });
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      out += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
      err += chunk.toString();
    });
    child.on('error', (e) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: 127, stdout: out, stderr: `${err}\n${e.message}` });
      }
    });
    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: code ?? 1, stdout: out, stderr: err });
      }
    });
  });

  const parsed = parseCliJsonlOutput(req.cli, stdout);
  const durationMs = Date.now() - startedMs;

  let gitDiffSummary = '';
  let gitDiff = '';
  if (mode === 'edit') {
    const diffResult = await captureGitDiff(resolvedCwd);
    gitDiffSummary = diffResult.summary;
    gitDiff = diffResult.diff;
  }

  const record: RunRecord = {
    id,
    cli: req.cli,
    model,
    mode,
    conversationId,
    promptPreview: req.prompt.slice(0, 120),
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs,
    exitCode,
    newTokens: parsed.newTokens,
    cachedTokens: parsed.cachedTokens,
    hadGitDiff: gitDiff.length > 0,
    error: exitCode !== 0 ? stderr.slice(0, 300) : undefined,
  };
  store.recordRun(record);

  return {
    ok: exitCode === 0,
    cli: req.cli,
    model,
    mode,
    exitCode,
    output: parsed.text,
    stderr: stderr.trim(),
    newTokens: parsed.newTokens,
    cachedTokens: parsed.cachedTokens,
    durationMs,
    gitDiffSummary: gitDiffSummary || undefined,
    gitDiff: gitDiff || undefined,
  };
}

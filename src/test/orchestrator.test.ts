import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StateStore } from '../stateStore';
import { buildCliArgs, parseCliJsonlOutput } from '../cliRunner';
import { computeQuotaStatus, parseCodexRateLimitsFromJsonl } from '../quotaTracker';

function makeTempStore(): { store: StateStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orch-test-'));
  return { store: new StateStore(path.join(dir, 'state.json')), dir };
}

test('StateStore defaults to read-only and blocks when Codex 5h quota <= 20%', () => {
  const { store, dir } = makeTempStore();
  try {
    assert.equal(store.getConversationMode('conv-1'), 'read-only');
    assert.equal(store.canDelegate('codex').allowed, true);

    store.update((s) => {
      s.quotas.codex.loggedIn = true;
      s.quotas.codex.fiveHour.remainingPercent = 18;
    });
    const gate = store.canDelegate('codex');
    assert.equal(gate.allowed, false);
    assert.match(gate.reason ?? '', /<= 20%/);

    store.update((s) => {
      s.settings.autoDisableAt20 = false;
    });
    assert.equal(store.canDelegate('codex').allowed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('selectModel prioritizes strong model in edit mode and when preferCodex is on for hard tasks', () => {
  const { store, dir } = makeTempStore();
  try {
    assert.equal(store.selectModel('codex', 'read-only', 'light'), 'gpt-5.3-codex');
    assert.equal(store.selectModel('codex', 'read-only', 'hard'), 'gpt-5.3-codex');
    assert.equal(store.selectModel('codex', 'edit', 'light'), 'gpt-5.4');

    store.update((s) => {
      s.settings.preferCodex = true;
    });
    assert.equal(store.selectModel('codex', 'read-only', 'hard'), 'gpt-5.4');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildCliArgs enforces read-only vs edit sandbox flags', () => {
  const roArgs = buildCliArgs('codex', 'read-only', 'gpt-5.3-codex', 'analyze repo');
  assert.ok(roArgs.includes('read-only'));
  assert.ok(!roArgs.includes('workspace-write'));

  const editArgs = buildCliArgs('codex', 'edit', 'gpt-5.4', 'fix bug');
  assert.ok(editArgs.includes('workspace-write'));

  const claudeRo = buildCliArgs('claude', 'read-only', 'sonnet', 'review');
  assert.ok(claudeRo.includes('plan'));

  const claudeEdit = buildCliArgs('claude', 'edit', 'opus', 'edit');
  assert.ok(claudeEdit.includes('acceptEdits'));
});

test('parseCliJsonlOutput extracts text, newTokens, and cachedTokens for Codex & Claude', () => {
  const codexJsonl = [
    JSON.stringify({ type: 'item.completed', item: { text: 'Analysis done.' } }),
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 200 },
    }),
  ].join('\n');

  const codexRes = parseCliJsonlOutput('codex', codexJsonl);
  assert.equal(codexRes.text, 'Analysis done.');
  assert.equal(codexRes.newTokens, 600);
  assert.equal(codexRes.cachedTokens, 600);

  const claudeJsonl = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Reviewed.' }] } }),
    JSON.stringify({
      type: 'result',
      usage: { input_tokens: 300, cache_read_input_tokens: 900, output_tokens: 150 },
    }),
  ].join('\n');

  const claudeRes = parseCliJsonlOutput('claude', claudeJsonl);
  assert.equal(claudeRes.text, 'Reviewed.');
  assert.equal(claudeRes.newTokens, 450);
  assert.equal(claudeRes.cachedTokens, 900);
});

test('parseCodexRateLimitsFromJsonl and computeQuotaStatus handle 5h & weekly windows', () => {
  const jsonl = JSON.stringify({
    type: 'event_msg',
    payload: {
      rate_limits: {
        primary: { used_percent: 82, resets_at: 1765800000 },
        secondary: { used_percent: 40, resets_at: 1766300000 },
      },
    },
  });

  const parsed = parseCodexRateLimitsFromJsonl(jsonl);
  assert.ok(parsed?.fiveHour);
  assert.equal(parsed?.fiveHour?.remainingPercent, 18);
  assert.equal(parsed?.weekly?.remainingPercent, 60);

  assert.equal(computeQuotaStatus(true, 18, 60), 'warn');
  assert.equal(computeQuotaStatus(true, 8, 60), 'critical');
  assert.equal(computeQuotaStatus(false, 100, 100), 'offline');
});

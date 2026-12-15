import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface IntegrationStatus {
  mcpConfigured: boolean;
  rulesConfigured: boolean;
  pluginDir: string;
}

export function getAntigravityPluginDir(): string {
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-cli-orchestrator');
}

export function checkAntigravityIntegration(): IntegrationStatus {
  const pluginDir = getAntigravityPluginDir();
  const mcpPath = path.join(pluginDir, 'mcp_config.json');
  const rulePath = path.join(pluginDir, 'rules', 'AGENTS.md');
  return {
    mcpConfigured: fs.existsSync(mcpPath),
    rulesConfigured: fs.existsSync(rulePath),
    pluginDir,
  };
}

export function installAntigravityIntegration(extensionPath: string): IntegrationStatus {
  const pluginDir = getAntigravityPluginDir();
  const rulesDir = path.join(pluginDir, 'rules');
  const skillDir = path.join(pluginDir, 'skills', 'cli-orchestrator');
  const assetsDir = path.join(pluginDir, 'assets');

  fs.mkdirSync(rulesDir, { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  const mcpServerPath = path.join(extensionPath, 'dist', 'mcpServer.js');
  const logoSrc = path.join(extensionPath, 'media', 'icon.svg');
  if (fs.existsSync(logoSrc)) {
    fs.copyFileSync(logoSrc, path.join(assetsDir, 'logo.svg'));
  }

  const pluginManifest = {
    name: 'agy-cli-orchestrator',
    displayName: 'CLI Orchestrator (Codex & Claude)',
    version: '0.1.0',
    description:
      'Auto-orchestrate Codex CLI and Claude CLI from Antigravity to save main model tokens and quota, with Read-only safety, git diff review, and dual 5h/weekly quota tracking.',
    logo: 'assets/logo.svg',
    suggestedPrompts: [
      'Check orchestrator status and Codex 5h/weekly quota',
      'Delegate repo analysis to Codex CLI in read-only mode',
      'Switch this conversation to Edit mode and review git diff after Codex edits',
    ],
    repository: 'https://github.com/gbetokuon-stack/agy-cli-orchestrator',
  };

  const mcpConfig = {
    mcpServers: {
      'agy-cli-orchestrator': {
        command: 'node',
        args: [mcpServerPath],
      },
    },
  };

  const agentsRule = `# Antigravity CLI Orchestrator Rules

When the \`agy-cli-orchestrator\` MCP server is available:

1. **Check status first**: Call \`orchestrator_status\` before delegating. If \`allowed\` is \`false\` (global switch off or Codex 5h quota <= 20%), handle the task directly without calling \`delegate_to_codex\`.
2. **Offload heavy context work**: Delegate repo reading, codebase exploration, code review, and drafting to \`delegate_to_codex\` (or \`delegate_to_claude\`) so the main model context stays lean and Antigravity quota is saved.
3. **Prefer Codex mode**: When \`preferCodex\` is \`true\`, delegate complex/hard analysis or implementation tasks to \`delegate_to_codex\` with \`complexity: "hard"\`.
4. **Safety & Git Diff Review**:
   - By default, conversations are **Read-only**. Never ask Codex/Claude to modify files unless Edit mode is active.
   - When Edit mode is enabled for the conversation, always inspect the returned \`git diff\` after Codex/Claude finishes before accepting or reporting changes.
`;

  const skillContent = `---
name: cli-orchestrator
description: Use when delegating repo reading, analysis, code review, drafting, or guarded edits to Codex CLI or Claude CLI via agy-cli-orchestrator MCP tools.
---

# CLI Orchestrator Workflow

1. Call \`orchestrator_status\` to verify \`allowed: true\` and check whether the active conversation is in \`read-only\` or \`edit\` mode.
2. Call \`delegate_to_codex\` (or \`delegate_to_claude\`) with a focused prompt, \`cwd\`, and \`complexity\` (\`light\`, \`medium\`, or \`hard\`).
3. If \`mode\` is \`edit\`, carefully review the \`MANDATORY GIT DIFF REVIEW\` section returned by the tool and fix or report any issues.
`;

  fs.writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify(pluginManifest, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(pluginDir, 'mcp_config.json'),
    JSON.stringify(mcpConfig, null, 2),
    'utf8'
  );
  fs.writeFileSync(path.join(rulesDir, 'AGENTS.md'), agentsRule, 'utf8');
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillContent, 'utf8');

  return checkAntigravityIntegration();
}

import * as vscode from 'vscode';
import { installAntigravityIntegration } from './antigravityIntegration';
import { SidebarProvider } from './sidebarProvider';
import { StateStore } from './stateStore';

export function activate(context: vscode.ExtensionContext): void {
  const store = new StateStore();
  syncConfigurationToStore(store);

  const sidebarProvider = new SidebarProvider(
    context.extensionUri,
    context.extensionPath,
    store
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SidebarProvider.viewType, sidebarProvider),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('agyOrchestrator')) {
        syncConfigurationToStore(store);
        sidebarProvider.postState();
      }
    }),
    vscode.commands.registerCommand('agyOrchestrator.toggleGlobal', () => {
      const next = store.update((s) => {
        s.settings.globalEnabled = !s.settings.globalEnabled;
      });
      sidebarProvider.postState(next);
    }),
    vscode.commands.registerCommand('agyOrchestrator.toggleEditMode', () => {
      const state = store.read();
      const convId = state.settings.activeConversationId || 'default';
      const current = store.getConversationMode(convId);
      const next = store.setConversationMode(convId, current === 'edit' ? 'read-only' : 'edit');
      sidebarProvider.postState(next);
    }),
    vscode.commands.registerCommand('agyOrchestrator.installAntigravityIntegration', () => {
      const status = installAntigravityIntegration(context.extensionPath);
      const next = store.update((s) => {
        s.integration = {
          mcpConfigured: status.mcpConfigured,
          rulesConfigured: status.rulesConfigured,
          lastCheckedAt: new Date().toISOString(),
        };
      });
      sidebarProvider.postState(next);
      void vscode.window.showInformationMessage(
        `Antigravity MCP & Rules installed at ${status.pluginDir}`
      );
    }),
    vscode.commands.registerCommand('agyOrchestrator.refreshQuota', () => {
      void sidebarProvider.refreshQuotasAndPost();
    })
  );
}

function syncConfigurationToStore(store: StateStore): void {
  const cfg = vscode.workspace.getConfiguration('agyOrchestrator');
  store.update((s) => {
    s.settings.codexCommand = cfg.get<string>('codexCommand', s.settings.codexCommand);
    s.settings.claudeCommand = cfg.get<string>('claudeCommand', s.settings.claudeCommand);
    s.settings.defaultCodexModel = cfg.get<string>(
      'defaultCodexModel',
      s.settings.defaultCodexModel
    );
    s.settings.strongCodexModel = cfg.get<string>('strongCodexModel', s.settings.strongCodexModel);
    s.settings.defaultClaudeModel = cfg.get<string>(
      'defaultClaudeModel',
      s.settings.defaultClaudeModel
    );
    s.settings.autoDisableThreshold = cfg.get<number>(
      'autoDisableThreshold',
      s.settings.autoDisableThreshold
    );
  });
}

export function deactivate(): void {
  // no-op
}

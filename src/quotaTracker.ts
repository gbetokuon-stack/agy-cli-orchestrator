import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { ProviderQuota, QuotaStatus, QuotaWindow } from './types';

const execFileAsync = promisify(execFile);

export function computeQuotaStatus(
  loggedIn: boolean,
  fiveHourRemaining: number,
  weeklyRemaining: number
): QuotaStatus {
  if (!loggedIn) {
    return 'offline';
  }
  const lowest = Math.min(fiveHourRemaining, weeklyRemaining);
  if (lowest <= 10) {
    return 'critical';
  }
  if (lowest <= 25) {
    return 'warn';
  }
  return 'ok';
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function getCodexHome(): string {
  return process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
}

interface CodexAuthInfo {
  loggedIn: boolean;
  accountLabel: string;
  planLabel?: string;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(base64, 'base64').toString('utf8');
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function readCodexAuthFromDisk(codexHome = getCodexHome()): CodexAuthInfo {
  const authPath = path.join(codexHome, 'auth.json');
  if (!fs.existsSync(authPath)) {
    return { loggedIn: false, accountLabel: 'Not signed in' };
  }

  try {
    const raw = JSON.parse(fs.readFileSync(authPath, 'utf8')) as Record<string, unknown>;
    if (typeof raw.OPENAI_API_KEY === 'string' && raw.OPENAI_API_KEY.trim().length > 0) {
      return {
        loggedIn: true,
        accountLabel: 'API Key',
        planLabel: 'API',
      };
    }

    const tokens = raw.tokens as Record<string, unknown> | undefined;
    const idToken = typeof tokens?.id_token === 'string' ? tokens.id_token : undefined;
    const accessToken = typeof tokens?.access_token === 'string' ? tokens.access_token : undefined;

    if (!idToken && !accessToken) {
      return { loggedIn: false, accountLabel: 'Not signed in' };
    }

    const payload = idToken ? decodeJwtPayload(idToken) : accessToken ? decodeJwtPayload(accessToken) : null;
    const email = typeof payload?.email === 'string' ? payload.email : undefined;
    const authClaim = payload?.['https://api.openai.com/auth'] as Record<string, unknown> | undefined;
    const planRaw =
      typeof authClaim?.chatgpt_plan_type === 'string'
        ? authClaim.chatgpt_plan_type
        : typeof payload?.chatgpt_plan_type === 'string'
          ? payload.chatgpt_plan_type
          : undefined;

    const planLabel = planRaw ? planRaw.charAt(0).toUpperCase() + planRaw.slice(1) : 'ChatGPT';
    return {
      loggedIn: true,
      accountLabel: email ? `${email}` : 'ChatGPT Signed In',
      planLabel,
    };
  } catch {
    return { loggedIn: false, accountLabel: 'Auth parse error' };
  }
}

function findLatestSessionFiles(dir: string, maxFiles = 5): string[] {
  if (!fs.existsSync(dir)) return [];
  const collected: { file: string; mtimeMs: number }[] = [];

  const walk = (current: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = fs.statSync(full);
          collected.push({ file: full, mtimeMs: stat.mtimeMs });
        } catch {
          // ignore unreadable file
        }
      }
    }
  };

  walk(dir, 0);
  collected.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return collected.slice(0, maxFiles).map((x) => x.file);
}

interface ParsedRateLimits {
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
}

export function parseCodexRateLimitsFromJsonl(content: string): ParsedRateLimits | null {
  const lines = content.split(/\r?\n/).reverse();
  for (const line of lines) {
    if (!line.trim() || !line.includes('rate_limits')) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const payload = (obj.payload as Record<string, unknown> | undefined) ?? obj;
      const rateLimits =
        (payload.rate_limits as Record<string, unknown> | undefined) ??
        ((payload.info as Record<string, unknown> | undefined)?.rate_limits as
          | Record<string, unknown>
          | undefined);
      if (!rateLimits) continue;

      const primary = rateLimits.primary as Record<string, unknown> | undefined;
      const secondary = rateLimits.secondary as Record<string, unknown> | undefined;

      const toWindow = (w?: Record<string, unknown>): QuotaWindow | undefined => {
        if (!w || typeof w.used_percent !== 'number') return undefined;
        const used = clampPercent(w.used_percent);
        const remaining = clampPercent(100 - used);
        const resetsAt =
          typeof w.resets_at === 'number'
            ? new Date(w.resets_at * 1000).toISOString()
            : typeof w.resets_at === 'string'
              ? w.resets_at
              : undefined;
        return {
          usedPercent: used,
          remainingPercent: remaining,
          resetAt: resetsAt,
        };
      };

      const fiveHour = toWindow(primary);
      const weekly = toWindow(secondary);
      if (fiveHour || weekly) {
        return { fiveHour, weekly };
      }
    } catch {
      // skip malformed line
    }
  }
  return null;
}

export async function probeCodexQuota(
  codexCommand = 'codex',
  previous?: ProviderQuota
): Promise<ProviderQuota> {
  const codexHome = getCodexHome();
  let auth = readCodexAuthFromDisk(codexHome);

  if (!auth.loggedIn) {
    try {
      const { stdout } = await execFileAsync(codexCommand, ['login', 'status'], {
        timeout: 4000,
        windowsHide: true,
      });
      if (/logged in/i.test(stdout)) {
        auth = {
          loggedIn: true,
          accountLabel: stdout.trim().slice(0, 60),
          planLabel: 'CLI',
        };
      }
    } catch {
      // CLI not installed or not logged in
    }
  }

  let fiveHour: QuotaWindow = previous?.fiveHour ?? { usedPercent: 0, remainingPercent: 100 };
  let weekly: QuotaWindow = previous?.weekly ?? { usedPercent: 0, remainingPercent: 100 };
  let source: ProviderQuota['source'] = previous?.source ?? 'estimated';

  const sessionFiles = findLatestSessionFiles(path.join(codexHome, 'sessions'), 5);
  for (const file of sessionFiles) {
    try {
      const content = fs.readFileSync(file, 'utf8');
      const parsed = parseCodexRateLimitsFromJsonl(content);
      if (parsed) {
        if (parsed.fiveHour) fiveHour = parsed.fiveHour;
        if (parsed.weekly) weekly = parsed.weekly;
        source = 'local-session';
        break;
      }
    } catch {
      // ignore
    }
  }

  return {
    provider: 'codex',
    loggedIn: auth.loggedIn,
    accountLabel: auth.accountLabel,
    planLabel: auth.planLabel,
    fiveHour,
    weekly,
    status: computeQuotaStatus(auth.loggedIn, fiveHour.remainingPercent, weekly.remainingPercent),
    lastUpdated: new Date().toISOString(),
    source,
  };
}

function postJsonLocal(
  address: string,
  rpcPath: string,
  csrfToken: string | undefined,
  body: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const [host, portStr] = address.split(':');
    const port = Number(portStr) || 5387;
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: host || '127.0.0.1',
        port,
        path: rpcPath,
        method: 'POST',
        timeout: 2500,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...(csrfToken ? { 'x-codeium-csrf-token': csrfToken } : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(data) as Record<string, unknown>);
              return;
            } catch {
              resolve(null);
              return;
            }
          }
          resolve(null);
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.write(payload);
    req.end();
  });
}

export async function probeAntigravityQuota(previous?: ProviderQuota): Promise<ProviderQuota> {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;

  if (lsAddr) {
    const resp = await postJsonLocal(
      lsAddr,
      '/exa.language_server_pb.LanguageServerService/GetUserStatus',
      csrf,
      {}
    );

    if (resp) {
      const userStatus = (resp.userStatus as Record<string, unknown> | undefined) ?? resp;
      const email = typeof userStatus.email === 'string' ? userStatus.email : 'Antigravity';
      const planInfo = userStatus.planStatus as Record<string, unknown> | undefined;
      const cascadeData = userStatus.cascadeModelConfigData as Record<string, unknown> | undefined;
      const clientModelConfigs = Array.isArray(cascadeData?.clientModelConfigs)
        ? (cascadeData.clientModelConfigs as Array<Record<string, unknown>>)
        : [];

      let lowestRemaining = 100;
      let resetAt: string | undefined;
      for (const cfg of clientModelConfigs) {
        const quotaInfo = cfg.quotaInfo as Record<string, unknown> | undefined;
        if (quotaInfo && typeof quotaInfo.remainingFraction === 'number') {
          const pct = clampPercent(quotaInfo.remainingFraction * 100);
          if (pct < lowestRemaining) {
            lowestRemaining = pct;
            resetAt = typeof quotaInfo.resetTime === 'string' ? quotaInfo.resetTime : undefined;
          }
        }
      }

      const used = clampPercent(100 - lowestRemaining);
      const fiveHour: QuotaWindow = {
        usedPercent: used,
        remainingPercent: lowestRemaining,
        resetAt,
      };
      const weeklyRemaining =
        typeof planInfo?.availablePromptCredits === 'number' &&
        typeof planInfo?.planInfo === 'object'
          ? lowestRemaining
          : (previous?.weekly.remainingPercent ?? lowestRemaining);

      const weekly: QuotaWindow = {
        usedPercent: clampPercent(100 - weeklyRemaining),
        remainingPercent: weeklyRemaining,
      };

      return {
        provider: 'antigravity',
        loggedIn: true,
        accountLabel: email,
        planLabel: 'Gemini / 3P',
        fiveHour,
        weekly,
        status: computeQuotaStatus(true, fiveHour.remainingPercent, weekly.remainingPercent),
        lastUpdated: new Date().toISOString(),
        source: 'antigravity-ls',
      };
    }
  }

  // Fallback when Antigravity LS env vars are not exposed to the extension host
  const fiveHour = previous?.fiveHour ?? { usedPercent: 0, remainingPercent: 100 };
  const weekly = previous?.weekly ?? { usedPercent: 0, remainingPercent: 100 };
  return {
    provider: 'antigravity',
    loggedIn: true,
    accountLabel: previous?.accountLabel || 'Antigravity (Gemini / 3P)',
    planLabel: 'Gemini / 3P',
    fiveHour,
    weekly,
    status: computeQuotaStatus(true, fiveHour.remainingPercent, weekly.remainingPercent),
    lastUpdated: new Date().toISOString(),
    source: previous?.source ?? 'estimated',
  };
}

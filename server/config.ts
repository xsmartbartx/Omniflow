import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { AdapterConfig } from '../capabilities/index.ts';
import { defaultAdapterConfig } from '../capabilities/index.ts';
import { type LogLevel, OmniflowError } from '../core/index.ts';
import type { Config } from '../gateway/context.ts';
import type { EnvironmentName } from '../schemas/index.ts';
import { generateMasterKey } from '../security/secret-broker/index.ts';
import { parseRunWebhooks, type RunWebhook } from './webhooks.ts';

export type { Config };

type Env = Record<string, string | undefined>;

/** Email confirmation for sign-ups needs a mail relay to send the link through; asking for it without one is a mistake. */
function verifyEmail(env: Record<string, string | undefined>): boolean {
  const on = bool(env, 'OMNIFLOW_SIGNUP_VERIFY_EMAIL', false);
  if (on && !env.OMNIFLOW_SMTP_URL)
    fail('OMNIFLOW_SIGNUP_VERIFY_EMAIL', 'needs OMNIFLOW_SMTP_URL, to send the confirmation link');
  return on;
}

/** An optional https page the operator points sign-up at; anything else is a configuration mistake. */
function pageUrl<K extends string>(
  env: Record<string, string | undefined>,
  name: string,
  key: K,
): { [P in K]?: string } {
  const raw = env[name]?.trim();
  if (!raw) return {};
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail(name, 'must be a full https:// URL');
  }
  if (url.protocol !== 'https:') return fail(name, 'must be a full https:// URL');
  return { [key]: url.toString() } as { [P in K]?: string };
}

function fail(name: string, message: string): never {
  throw new OmniflowError('INVALID_CONFIG', `Invalid configuration: ${name} ${message}`, {
    errorClass: 'catastrophic',
    retryable: false,
  });
}

function bool(env: Env, name: string, dflt: boolean): boolean {
  const v = env[name];
  if (v === undefined || v === '') return dflt;
  if (/^(1|true|yes|on)$/i.test(v)) return true;
  if (/^(0|false|no|off)$/i.test(v)) return false;
  return fail(name, `must be true or false (got '${v}')`);
}

function int(env: Env, name: string, dflt: number, min: number, max: number): number {
  const v = env[name];
  if (v === undefined || v === '') return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max)
    fail(name, `must be an integer between ${min} and ${max} (got '${v}')`);
  return n;
}

function json<T>(env: Env, name: string, dflt: T): T {
  const v = env[name];
  if (!v) return dflt;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fail(name, 'must be valid JSON');
  }
}

function resolveMasterKey(
  env: Env,
  dataDir: string,
  persist: boolean | undefined,
): { masterKey: string; masterKeySource: Config['masterKeySource'] } {
  const fromEnv = env.OMNIFLOW_MASTER_KEY?.trim();
  if (fromEnv) return { masterKey: fromEnv, masterKeySource: 'env' };
  const keyFile = join(dataDir, 'master.key');
  if (existsSync(keyFile)) return { masterKey: readFileSync(keyFile, 'utf8').trim(), masterKeySource: 'file' };
  const masterKey = generateMasterKey();
  if (persist === false) return { masterKey, masterKeySource: 'ephemeral' };
  writeFileSync(keyFile, `${masterKey}\n`, { mode: 0o600 });
  return { masterKey, masterKeySource: 'generated' };
}

/**
 * A path as the file system knows it: symlinks resolved as far as it exists. A link to nothing is refused, because
 * nobody can tell where it will lead once its target is created.
 */
function realPathOf(name: string, path: string): string {
  if (existsSync(path)) return realpathSync(path);
  if (lstatSync(path, { throwIfNoEntry: false }))
    fail(name, `goes through '${path}', a link whose target does not exist`);
  const parent = dirname(path);
  return parent === path ? path : join(realPathOf(name, parent), basename(path));
}

/** Whether `inner` is `outer` or lies in it. macOS and Windows take spellings that differ in case for one directory. */
export function holds(outer: string, inner: string): boolean {
  const [o, i] = [outer.toLowerCase(), inner.toLowerCase()];
  return i === o || i.startsWith(join(o, sep));
}

/** Where `file-*` steps keep their files: the operator's workspace in one directory, every other one beside it. */
export function storageRoots(env: Env, cwd: string, dataDir: string): { root: string; workspacesRoot: string } {
  const dir = (name: string, dflt: string) => resolve(cwd, env[name]?.trim() ? env[name] : join(dataDir, dflt));
  const root = dir('OMNIFLOW_STORAGE_DIR', 'files');
  const workspacesRoot = dir('OMNIFLOW_WORKSPACE_STORAGE_DIR', 'workspace-files');
  const a = realPathOf('OMNIFLOW_STORAGE_DIR', root);
  const b = realPathOf('OMNIFLOW_WORKSPACE_STORAGE_DIR', workspacesRoot);
  if (holds(a, b) || holds(b, a))
    fail(
      'OMNIFLOW_WORKSPACE_STORAGE_DIR',
      `and OMNIFLOW_STORAGE_DIR must be separate directories, neither inside the other, also when upper and lower case are ignored (got '${workspacesRoot}' and '${root}')`,
    );
  return { root, workspacesRoot };
}

function buildAdapters(env: Env, cwd: string, dataDir: string): AdapterConfig {
  const defaults = defaultAdapterConfig();
  const allowedCommands = (env.OMNIFLOW_SHELL_ALLOWED_COMMANDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const llmKey = env.OMNIFLOW_LLM_API_KEY ?? env.ANTHROPIC_API_KEY;

  const adapters: AdapterConfig = {
    ...defaults,
    allowPrivateNetworks: bool(env, 'OMNIFLOW_ALLOW_PRIVATE_EGRESS', false),
    shell: { ...defaults.shell, allowedCommands, scratchRoot: join(dataDir, 'scratch') },
    storage: { ...defaults.storage, ...storageRoots(env, cwd, dataDir) },
    datasources: json<Record<string, string>>(env, 'OMNIFLOW_DATASOURCES', {}),
    channels: json<Record<string, string>>(env, 'OMNIFLOW_CHANNELS', {}),
    email: {
      ...(env.OMNIFLOW_SMTP_URL ? { smtpUrl: env.OMNIFLOW_SMTP_URL } : {}),
      ...(env.OMNIFLOW_SMTP_FROM ? { from: env.OMNIFLOW_SMTP_FROM } : {}),
    },
    llm: {
      ...defaults.llm,
      ...(llmKey ? { apiKey: llmKey } : {}),
      ...(env.OMNIFLOW_LLM_MODEL ? { model: env.OMNIFLOW_LLM_MODEL } : {}),
      ...(env.OMNIFLOW_LLM_BASE_URL ? { baseUrl: env.OMNIFLOW_LLM_BASE_URL } : {}),
    },
  };
  for (const [name, cmd] of Object.entries(allowedCommands))
    if (!cmd.startsWith('/'))
      fail('OMNIFLOW_SHELL_ALLOWED_COMMANDS', `entry ${name} ('${cmd}') must be an absolute path`);
  return adapters;
}

function resolveMode(env: Env, environment: EnvironmentName): 'standalone' | 'nexora' {
  const mode = (env.OMNIFLOW_MODE ?? 'standalone') as 'standalone' | 'nexora';
  if (mode !== 'standalone' && mode !== 'nexora') fail('OMNIFLOW_MODE', 'must be standalone or nexora');
  const nexoraCore = (env.OMNIFLOW_NEXORA_CORE ?? '') as string;
  if (mode === 'nexora') {
    if (nexoraCore !== 'fake')
      fail('OMNIFLOW_NEXORA_CORE', 'must be fake (the only Core implementation until NEXORA publishes its contracts)');
    if (environment === 'production')
      fail('OMNIFLOW_NEXORA_CORE', 'fake is unsigned and cannot be used when OMNIFLOW_ENV=production');
  }
  return mode;
}

/** A secret shared with NEXORA. Unset turns its feature off; one short enough to guess is refused. */
function sharedSecret(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  if (value !== undefined && value.length < 32) fail(name, 'must be at least 32 characters (openssl rand -base64 48)');
  return value;
}

/** An https address without a trailing slash; plain http only for a server on this machine. */
function serviceUrl(env: Env, name: string, fallback: string): string {
  const value = (env[name] ?? fallback).trim().replace(/\/+$/, '');
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const local = url?.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url?.protocol !== 'https:' && !local) fail(name, 'must be an https:// address');
  return value;
}

/**
 * Load configuration from the environment and fail fast on anything malformed. The master key is
 * taken from `OMNIFLOW_MASTER_KEY`; if it is not set, one is generated once and stored (mode 0600)
 * in the data directory so secrets survive restarts. Production deployments should supply the key
 * from a secret manager instead.
 */
export function loadConfig(
  rawEnv: Env = process.env,
  opts: {
    version?: string;
    cwd?: string;
    /** Tooling that only reads must not invent and store a key. */
    persistMasterKey?: boolean;
  } = {},
): Config {
  // A blank value (`OMNIFLOW_ADMIN_PASSWORD=` in an env file) means "not set", never "set to nothing".
  const env: Env = Object.fromEntries(Object.entries(rawEnv).filter(([, v]) => v !== undefined && v.trim() !== ''));
  const cwd = opts.cwd ?? process.cwd();
  const environment = (env.OMNIFLOW_ENV ?? 'production') as EnvironmentName;
  if (!['development', 'staging', 'production'].includes(environment))
    fail('OMNIFLOW_ENV', 'must be development, staging or production');

  const dataDir = resolve(cwd, env.OMNIFLOW_DATA_DIR ?? './data');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const { masterKey, masterKeySource } = resolveMasterKey(env, dataDir, opts.persistMasterKey);

  const adapters = buildAdapters(env, cwd, dataDir);

  const alertChannels = (env.OMNIFLOW_ALERT_CHANNELS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const c of alertChannels)
    if (!(c in adapters.channels))
      fail('OMNIFLOW_ALERT_CHANNELS', `names channel '${c}', which is not defined in OMNIFLOW_CHANNELS`);

  const port = int(env, 'OMNIFLOW_PORT', 8080, 1, 65535);
  const logLevel = (env.OMNIFLOW_LOG_LEVEL ?? 'info') as LogLevel;
  if (!['debug', 'info', 'warn', 'error', 'silent'].includes(logLevel))
    fail('OMNIFLOW_LOG_LEVEL', 'must be debug, info, warn, error or silent');

  let runWebhooks: RunWebhook[] = [];
  try {
    runWebhooks = parseRunWebhooks(env.OMNIFLOW_RUN_WEBHOOKS, { production: environment === 'production' });
  } catch (e) {
    fail('OMNIFLOW_RUN_WEBHOOKS', (e as Error).message);
  }

  const retired = Object.keys(env).filter((k) => k.startsWith('OMNIFLOW') && k.includes('_STRIPE_'));
  if (retired.length)
    process.emitWarning(`${retired.join(', ')} ignored: plans are bought in the NEXORA Console. Remove them.`);
  const syncSecret = sharedSecret(env, 'NEXORA_SYNC_SECRET');
  const ssoSecret = sharedSecret(env, 'OMNIFLOW_NEXORA_SSO_SECRET');
  const billing: Config['billing'] = {
    enabled: bool(env, 'OMNIFLOW_BILLING_ENABLED', false) || syncSecret !== undefined,
    ...(syncSecret ? { syncSecret } : {}),
    coreUrl: serviceUrl(env, 'NEXORA_API_URL', 'https://api.onenexora.com'),
    consoleUrl: serviceUrl(env, 'NEXORA_CONSOLE_URL', 'https://console.onenexora.com'),
    syncMinutes: int(env, 'NEXORA_PLAN_SYNC_MINUTES', 60, 5, 24 * 60),
  };

  const mode = resolveMode(env, environment);
  if (mode === 'nexora' && (billing.enabled || ssoSecret))
    fail(
      'OMNIFLOW_MODE',
      'must be standalone when OMNIFLOW_BILLING_ENABLED, NEXORA_SYNC_SECRET or OMNIFLOW_NEXORA_SSO_SECRET is set; nexora mode has its own sign-in and entitlements',
    );

  return {
    environment,
    dataDir,
    host: env.OMNIFLOW_HOST ?? '0.0.0.0',
    port,
    publicUrl: env.OMNIFLOW_PUBLIC_URL ?? `http://localhost:${port}`,
    logLevel,
    masterKey,
    masterKeySource,
    previousMasterKeys: (env.OMNIFLOW_PREVIOUS_MASTER_KEYS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    admin: { email: env.OMNIFLOW_ADMIN_EMAIL ?? 'admin@omniflow.local', password: env.OMNIFLOW_ADMIN_PASSWORD },
    adapters,
    policyDir: resolve(cwd, env.OMNIFLOW_POLICY_DIR ?? './policies'),
    workflowsDir: resolve(cwd, env.OMNIFLOW_WORKFLOWS_DIR ?? './workflows'),
    seedExamples: bool(env, 'OMNIFLOW_SEED_EXAMPLES', false),
    publishApprovals: int(env, 'OMNIFLOW_PUBLISH_APPROVALS', 1, 1, 5),
    signup: {
      enabled: bool(env, 'OMNIFLOW_SIGNUP', false) && mode === 'standalone',
      maxTenants: int(env, 'OMNIFLOW_SIGNUP_MAX_TENANTS', 50, 1, 100_000),
      verifyEmail: verifyEmail(env),
      ...pageUrl(env, 'OMNIFLOW_SIGNUP_TERMS_URL', 'termsUrl'),
      ...pageUrl(env, 'OMNIFLOW_SIGNUP_PRIVACY_URL', 'privacyUrl'),
    },
    maxConcurrentRuns: int(env, 'OMNIFLOW_MAX_CONCURRENT_RUNS', 16, 1, 1000),
    maxConcurrentSteps: int(env, 'OMNIFLOW_MAX_CONCURRENT_STEPS', 32, 1, 1000),
    sessionTtlHours: int(env, 'OMNIFLOW_SESSION_TTL_HOURS', 12, 1, 24 * 30),
    rateLimitPerMinute: int(env, 'OMNIFLOW_RATE_LIMIT_PER_MIN', 600, 10, 100_000),
    trustProxy: bool(env, 'OMNIFLOW_TRUST_PROXY', false),
    metricsToken: env.OMNIFLOW_METRICS_TOKEN,
    alertChannels,
    analysisIntervalHours: int(env, 'OMNIFLOW_ANALYSIS_INTERVAL_HOURS', 24, 0, 24 * 30),
    alertIntervalSeconds: int(env, 'OMNIFLOW_ALERT_INTERVAL_SECONDS', 60, 5, 3600),
    version: opts.version ?? '1.0.0',
    mode,
    billing,
    ...(ssoSecret
      ? {
          nexoraSignIn: {
            secret: ssoSecret,
            url: serviceUrl(env, 'OMNIFLOW_NEXORA_SIGN_IN_URL', 'https://account.onenexora.com/sso/omniflow'),
          },
        }
      : {}),
    runWebhooks,
    nexora: {
      core: 'fake',
      sessionTtlMinutes: int(env, 'OMNIFLOW_NEXORA_SESSION_TTL_MINUTES', 5, 1, 60),
      assertionCookie: env.OMNIFLOW_NEXORA_ASSERTION_COOKIE ?? '__session',
    },
  };
}

# Configuration

OmniFlow is configured entirely through environment variables, read once at start-up. A malformed value
stops the server with a message naming the variable — nothing is silently ignored. Run
`omniflow admin doctor` to check a deployment. [`.env.example`](../.env.example) is a ready-to-copy template;
a test keeps it, this page and the code in step.

Docker Compose reads `.env` next to `docker-compose.yml` (or the file named by `OMNIFLOW_ENV_FILE`).

## Core

| Variable | Default | |
|---|---|---|
| `OMNIFLOW_ENV` | `production` | `development`, `staging` or `production`. Production applies the strictest publishing gates: workflows with effectful or shell steps, high criticality or high risk need a second person's approval. |
| `OMNIFLOW_DATA_DIR` | `./data` (`/data` in the image) | Database, artifacts and (if not supplied) the generated master key. Back this up. |
| `OMNIFLOW_HOST` / `OMNIFLOW_PORT` | `0.0.0.0` / `8080` | Listen address. |
| `OMNIFLOW_PUBLIC_URL` | `http://localhost:<port>` | The URL people use. `https://` marks session cookies `Secure`, and is what webhook URLs shown in the console are built from. |
| `OMNIFLOW_TRUST_PROXY` | `false` | Trust `X-Forwarded-*` from a reverse proxy, so rate limits and the audit log see real client addresses. Only enable behind a proxy you control. |
| `OMNIFLOW_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent`. Logs are JSON lines on stdout with secrets redacted. |
| `OMNIFLOW_ADMIN_EMAIL` | `admin@omniflow.local` | The first administrator, created only when there are no users. |
| `OMNIFLOW_ADMIN_PASSWORD` | *(generated)* | If unset, a random password is generated and printed once to the server's terminal; the account must change it at first sign-in. |

## Secrets and keys

| Variable | Default | |
|---|---|---|
| `OMNIFLOW_MASTER_KEY` | *(generated into the data dir)* | Base64 32-byte key encrypting stored secrets (AES-256-GCM, bound to tenant and name). Generate: `openssl rand -base64 32`. **Losing it makes stored secrets unrecoverable.** |
| `OMNIFLOW_PREVIOUS_MASTER_KEYS` | | Comma-separated older keys, kept readable during a rotation. Then run `omniflow admin rotate-master-key`. |
| `OMNIFLOW_METRICS_TOKEN` | | Bearer token for `GET /metrics`. Without it, only API keys with audit access can scrape. |

## Governance

| Variable | Default | |
|---|---|---|
| `OMNIFLOW_PUBLISH_APPROVALS` | `1` | How many distinct people must approve a production change that needs review (1–5). |
| `OMNIFLOW_SIGNUP` | `false` | Let visitors create their own account at the sign-in page (standalone mode only). Each sign-up gets a tenant of its own and is its administrator. Read the sign-up notes in [security.md](security.md) first. |
| `OMNIFLOW_SIGNUP_MAX_TENANTS` | `50` | Stop accepting sign-ups once this many accounts exist (1–100000). |
| `NEXORA_SYNC_SECRET` | | Shared with NEXORA Core, which sends each organisation's plan. At least 32 characters. Setting it turns on the Free/Pro/Team run quotas for customer workspaces. Standalone mode only. See [billing.md](billing.md). |
| `NEXORA_PLAN_SYNC_MINUTES` | `60` | How often plans are also read from NEXORA Core (5–1440). |
| `NEXORA_API_URL` | `https://api.onenexora.com` | NEXORA Core's API, for that read. |
| `NEXORA_CONSOLE_URL` | `https://console.onenexora.com` | Where the console sends people to buy or change a plan. |
| `OMNIFLOW_NEXORA_SSO_SECRET` | | Shared with NEXORA's account app. At least 32 characters. Turns on "Continue with NEXORA", which lets any NEXORA user make a workspace for their organisation. Standalone mode only. |
| `OMNIFLOW_NEXORA_SIGN_IN_URL` | `https://account.onenexora.com/sso/omniflow` | Where "Continue with NEXORA" goes. |
| `OMNIFLOW_BILLING_ENABLED` | `false` | Enforce the run quotas without `NEXORA_SYNC_SECRET`. Customer workspaces are then on Free, or on the last plan NEXORA gave them before the secret was removed. |
| `OMNIFLOW_SIGNUP_VERIFY_EMAIL` | `false` | Hold each new account until its owner follows a link emailed to them (works once, expires in 30 minutes); until then they cannot sign in. Needs `OMNIFLOW_SMTP_URL`, and the server will not start without it. |
| `OMNIFLOW_SIGNUP_TERMS_URL` | | An `https://` page of terms. With this or the privacy URL set, sign-up requires ticking an acceptance box, and the acceptance (with the URLs agreed to) is recorded on the account's creation event. People who sign in with NEXORA see this page too, instead of the product site's. |
| `OMNIFLOW_SIGNUP_PRIVACY_URL` | | An `https://` privacy policy page, handled the same way. |
| `OMNIFLOW_POLICY_DIR` | `./policies` (`/etc/omniflow/policies` in the image) | Directory of `kind: Policy` documents ([examples](../policies/examples/house-rules.yaml)). A rule that fails to parse stops the server — a broken governance rule is never silently skipped. |
| `OMNIFLOW_WORKFLOWS_DIR` | `./workflows` (`/app/workflows` in the image) | Where seeded example workflows come from. |
| `OMNIFLOW_SEED_EXAMPLES` | `false` | Publish the example workflows at start-up (those needing review are left as change requests). |

## Capacity and limits

| Variable | Default | |
|---|---|---|
| `OMNIFLOW_MAX_CONCURRENT_RUNS` | `16` | Runs executing at once (1–1000). Others queue. |
| `OMNIFLOW_MAX_CONCURRENT_STEPS` | `32` | Step attempts in flight (1–1000). |
| `OMNIFLOW_SESSION_TTL_HOURS` | `12` | Console session lifetime (1–720). |
| `OMNIFLOW_RATE_LIMIT_PER_MIN` | `600` | Per-principal API rate limit (10–100000). Login and webhooks have their own, stricter limits. |

## Insight and alerting

| Variable | Default | |
|---|---|---|
| `OMNIFLOW_CHANNELS` | `{}` | JSON object `name → webhook URL` for chat/webhook channels. Prefix a URL with `slack:`, `teams:`, `discord:` or `generic:` to choose the payload format (Slack-style is the default). Enables the `notify-channel` capability. |
| `OMNIFLOW_ALERT_CHANNELS` | | Comma-separated channel names that receive alerts. Must be defined in `OMNIFLOW_CHANNELS`. |
| `OMNIFLOW_ANALYSIS_INTERVAL_HOURS` | `24` | How often the Analysis Agent reviews run history and files improvement proposals. `0` disables it. |
| `OMNIFLOW_ALERT_INTERVAL_SECONDS` | `60` | How often alert conditions are evaluated (5–3600). |

## Capabilities

| Variable | Default | |
|---|---|---|
| `OMNIFLOW_STORAGE_DIR` | `<data dir>/files` | Root that the `file-*` capabilities are confined to in the `default` workspace. |
| `OMNIFLOW_WORKSPACE_STORAGE_DIR` | `<data dir>/workspace-files` | Holds one directory for each other workspace, which its `file-*` steps are confined to. The server does not start if this directory and `OMNIFLOW_STORAGE_DIR` are the same or one is inside the other, or if either path goes through a link to nothing. [How the directories are named](operations.md#files-of-each-workspace). |
| `OMNIFLOW_DATASOURCES` | `{}` | JSON `name → URL` (`postgres://…` or `sqlite:///path`). Enables `database-query` / `database-command`. |
| `OMNIFLOW_SMTP_URL` / `OMNIFLOW_SMTP_FROM` | | SMTP connection (`smtps://user:pass@host:465`) and sender. Enables `notify-email`, and the "Forgot your password?" email reset on the sign-in page (standalone mode). |
| `OMNIFLOW_LLM_API_KEY` (or `ANTHROPIC_API_KEY`) | | Enables `llm-inference` and AI authoring (Planner, script importer). |
| `OMNIFLOW_LLM_MODEL` | `claude-sonnet-5` | Model used for both. |
| `OMNIFLOW_LLM_BASE_URL` | `https://api.anthropic.com` | Point at a compatible gateway if you need one. |
| `OMNIFLOW_SHELL_ALLOWED_COMMANDS` | | Comma-separated **absolute** paths `shell-exec` may run. Empty disables shell steps entirely. |
| `OMNIFLOW_ALLOW_PRIVATE_EGRESS` | `false` | Let allow-listed hosts resolve to private/loopback addresses (needed for on-prem APIs and compose service names). |

## Docker Compose only

| Variable | Default | |
|---|---|---|
| `OMNIFLOW_BIND` | `127.0.0.1` | Host address the port is published on. Keep loopback behind a proxy. |
| `OMNIFLOW_DOMAIN` | `localhost` | Hostname Caddy gets a certificate for (`--profile tls`). |
| `OMNIFLOW_IMAGE` | `omniflow:latest` | Image name to build/run. |
| `OMNIFLOW_ENV_FILE` | `.env` | Which env file to load. |

## Command-line client

| Variable | |
|---|---|
| `OMNIFLOW_URL` | Server to talk to (default `http://127.0.0.1:8080`). |
| `OMNIFLOW_API_KEY` | API key to authenticate with. |
| `OMNIFLOW_SECRET_VALUE` | Value for `omniflow secrets set NAME` when not piped on stdin. |
| `OMNIFLOW_NEW_PASSWORD` | Password for `omniflow admin create-user` (otherwise a temporary one is generated). |
| `NO_COLOR` | Disable coloured output. |

`omniflow admin …` commands run against a data directory directly and read `OMNIFLOW_DATA_DIR`,
`OMNIFLOW_MASTER_KEY` and `OMNIFLOW_PREVIOUS_MASTER_KEYS` like the server does.

## Outbound run webhooks (optional)

| Variable | Default | |
|---|---|---|
| `OMNIFLOW_RUN_WEBHOOKS` | | JSON array of receivers for run lifecycle events: `[{"url":"https://…","secret":"16+ characters","events":["run.failed"],"tenant":"default"}]`. `url` must be https (plain http only for localhost outside production) and carry no credentials. `events` defaults to `run.succeeded`, `run.failed`, `run.cancelled`, `run.rolled-back`, `run.compensation-failed`; `run.started` is also allowed. `tenant` defaults to `default`. Private addresses are refused unless `OMNIFLOW_ALLOW_PRIVATE_EGRESS` is on. See [Outbound webhooks](api.md#outbound-webhooks). |

## NEXORA integration (optional)

Off unless `OMNIFLOW_MODE=nexora`. In that mode organisations signing in through NEXORA get their own tenant, runs are
metered against their plan, and usage is reported to NEXORA. **This is a first milestone: only a fake, unsigned NEXORA Core
exists**, so it is for development and staging, and the server refuses to start with it in production.

| Variable | Default | |
|---|---|---|
| `OMNIFLOW_MODE` | `standalone` | `standalone` (OmniFlow as shipped) or `nexora`. |
| `OMNIFLOW_NEXORA_CORE` | | Required in `nexora` mode. Only `fake` is accepted; it is refused when `OMNIFLOW_ENV=production`. |
| `OMNIFLOW_NEXORA_SESSION_TTL_MINUTES` | `5` | Lifetime of a session created by NEXORA sign-in (1-60). Short on purpose: it bounds how long a removed member keeps access. |
| `OMNIFLOW_NEXORA_ASSERTION_COOKIE` | `__session` | Name of the cookie that carries the NEXORA identity assertion read by `GET /app`. |

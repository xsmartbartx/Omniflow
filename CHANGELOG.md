# Changelog

All notable changes to OmniFlow are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). Upgrading? Read [Operations → Upgrades](docs/operations.md#upgrades).

## [Unreleased]

### Added

- **Outbound run webhooks** (`OMNIFLOW_RUN_WEBHOOKS`): signed, durable, retried POSTs when runs finish, plus
  `GET /v1/webhooks/deliveries`. See [API → Outbound webhooks](docs/api.md#outbound-webhooks).
- **Continue with NEXORA** (`OMNIFLOW_NEXORA_SSO_SECRET`): sign in with a NEXORA account and work in the organisation's own
  workspace, on the plan it bought. A sign-in completes only in the browser that started it, so NEXORA's account app must
  pass `state` through. See [Plans and billing](docs/billing.md).
- **Accepting the terms**: someone who signs in with NEXORA accepts the current Terms of Service and confirms having read the
  Privacy Policy before using the workspace. Until then the API answers `403 TERMS_NOT_ACCEPTED`. API keys and password accounts are
  not asked. See [Security](docs/security.md).
- `omniflow admin delete-workspace`: erase a customer's workspace on request. It shows what it would erase until `--confirm`
  repeats the workspace id. See [Operations](docs/operations.md#deleting-a-workspace).
- `X-RateLimit-Limit`, `-Remaining` and `-Reset` headers on authenticated API responses.
- Wildcard (`*`) workflow search and a last-run filter in the console.

### Changed

- The product site has its Terms of Service and Privacy Policy in place of the drafts, and no longer offers running OmniFlow
  yourself: that needs written permission.
- `omniflow admin verify-audit`, `doctor` and `restore` also check the audit chains of deleted workspaces.
- The product site shows the public beta: the Free, Pro and Team plans with their prices, and "Start free" through a NEXORA
  account.
- `file-*` steps keep each workspace's files in a directory of its own, under `OMNIFLOW_WORKSPACE_STORAGE_DIR` (default
  `<data dir>/workspace-files`). The `default` workspace keeps using `OMNIFLOW_STORAGE_DIR`. If your other workspaces already have
  files there, stop the server, back up and [copy them over](docs/operations.md#files-of-each-workspace); keep an original that the
  `default` workspace or another one still uses. The server does not start if one of the two directories is
  inside the other, or if either path goes through a link to nothing. Deleting an account or a workspace also erases its files; a
  step still running when someone deletes their own account can write one just afterwards, which `omniflow admin delete-workspace`
  removes.
- `omniflow admin backup`, `restore` and `deploy/backup.sh` include the files that `file-*` steps wrote, in `<file>.files`. If you copy
  backups elsewhere with a script of your own, add that directory. Older backups still restore. A backup is refused if the data
  directory is inside a directory of `file-*` files. See [Operations](docs/operations.md#backups).

### Removed (breaking)

- **OmniFlow's own Stripe billing**: `/v1/billing/checkout`, `/portal` and `/webhook`, and every `OMNIFLOW_STRIPE_*` variable
  (now ignored with a warning). Plans come from NEXORA Core, signed with `NEXORA_SYNC_SECRET`.

### Changed (breaking)

- **The product is now called OmniFlow** (formerly OmniFlow). Nothing was published under the old name, so there is no
  migration path; a fresh install is the only supported route. What changed:
  - the CLI is `omniflow` (was `omniflow`); the npm package is `omniflow`;
  - every environment variable starts with `OMNIFLOW_` (was `OMNIFLOW_`);
  - API keys start with `omf_` (was `omf_`) and the session cookie is `omf_session`;
  - workflow manifests use `apiVersion: omniflow.dev/v1` (was `omniflow.dev/v1`);
  - the database file is `omniflow.db`, metrics start with `omniflow_`, webhook headers are `X-OmniFlow-*`;
  - plan hashes, the audit chain and stored secrets from an install under the old name do not carry over.

## [1.0.0] - 2026-09-19

First release.

### Engine
- Declarative workflow manifests (YAML) validated with source-mapped diagnostics and compiled to immutable,
  content-addressed plans. Triggers: manual, cron (with timezone and catch-up), signed webhooks, events,
  workflow completion.
- Step types: capability, branch, parallel, map (bounded fan-out), approval, wait (timer or event),
  subworkflow (version-pinned), terminate.
- A small, total expression language (no loops, no assignment, whitelisted functions) with static reference
  checking against capability output schemas.
- Deterministic orchestration: pure decision functions, seeded jitter and ids, crash recovery that resumes
  interrupted runs with the same attempt and idempotency key.
- Exactly-once effects through an idempotency ledger; retries with backoff and error classification;
  reverse-order compensation with a distinct `compensation-failed` outcome; dry runs.
- Circuit breakers, cost ceilings, concurrency and dedup policy, canary rollout with automatic rollback,
  kill switches at workflow and capability level.
- Append-only, hash-chained event log; immutable registry; multi-tenancy in every table.

### Capabilities
- HTTP (SSRF-safe, default-deny egress), files (confined), SQL (SQLite and Postgres, idempotent commands),
  shell (allow-listed argv, sandbox by container), webhook / chat channel / email notifications,
  LLM inference with schema-validated output, and pure helpers.
- A capability contract and registry, with a documented, tested path for adding your own.

### Security and governance
- RBAC (admin, author, operator, approver, viewer), four-eyes approval, tenant isolation, policy-as-code,
  cumulative-scope analysis, pentest-style risk review (blocking findings), autonomy tiers T0–T3.
- Secret broker (AES-256-GCM, step-scoped leases, master-key rotation), webhook HMAC with replay protection,
  scrypt passwords with lockout, hashed API keys, CSRF protection, strict CSP.

### AI features (optional)
- Planner: intent → validated draft manifest with a repair loop; legacy script importer.
- Crontab importer (deterministic "Lift" drafts); plain-language explainer for plans and runs;
  generated docs with Mermaid diagrams.
- Analysis Agent: eleven rules over run history, filing proposals only; proposal → draft revision loop.
- All agent output is drafts and proposals: no path to production except validation, review and policy.

### Interfaces
- REST API with OpenAPI 3.1, server-sent event run streams, Prometheus metrics, alerting to chat channels.
- Web console: dashboard, workflow graph, live runs, approvals inbox, change-request review with diffs,
  editor with live validation and AI assistant, insights, capabilities, triggers, secrets, audit, admin.
- CLI: `validate`, `compile`, `dev` (no server); workflows, runs, approvals, changes, secrets, audit,
  insights, drafts, import, explain, docs; `admin` break-glass operations (`create-api-key`, `doctor`,
  `backup`, `restore`, `rotate-master-key`, …).

### Deployment
- Multi-stage, non-root, read-only-root container image; Docker Compose with optional Caddy TLS;
  Kubernetes manifests (single replica, egress policy, backup CronJob); systemd unit; nginx config.
- CI (verify, coverage floor, container smoke test, image scan) and a release workflow with provenance/SBOM.

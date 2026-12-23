# antigravity-agent-platform

English | [繁體中文](README.zh-TW.md)

`antigravity-agent-platform` is an official standard plugin for the Google Antigravity ecosystem, providing comprehensive support for the Antigravity Command-Line Interface (`agy`), the Antigravity Integrated Development Environment, and the Antigravity 2.0 Desktop Application.

This plugin offers cross-platform (Windows & macOS) automated pre-check and installation guidance for the Google Cloud SDK (`gcloud`), streamlined configuration for Agent Platform cloud authentication, a **billing-account-centric three-stage interactive workflow** for linking/unlinking projects and managing a **user-selectable three-layer cloud cost guard** (Google Cloud native `Spend Cap Budgets`, 1–3 minute `Cloud Monitoring` pulse kill switch, and multi-project shared 90% credit budget kill switch), REST-based project label tracking, Vertex AI quota & Cost Anomaly Detection guidance, and local pre-execution gates to help prevent unexpected credit card charges.

> [!WARNING]
> **Disclaimer & Billing Risk Warning**
> Even when using this plugin's multi-layer cloud safeguards, you remain solely responsible for monitoring your Google Cloud promotional credits, eligible service scopes, expiration dates, and actual billing usage in the Google Cloud Console (`Billing > Credits` and `Billing > Cost management > Anomalies`). Because `Spend Cap Budgets` do not halt in-flight requests and still have brief usage-reporting delays, and standard billing budgets have multi-hour telemetry latency, this plugin is provided "AS IS" as an assistive safeguard and **assumes no liability or responsibility for any unexpected charges, credit card deductions, or additional cloud expenses**.

## How to Install

Run the following command in your terminal to install the plugin:

```bash
agy plugin install https://github.com/AndyAWD/antigravity-agent-platform
```

## Key Highlights

- **Cross-Platform Intelligent Pre-Check & Installation**: Automatically identifies Windows and macOS environments, guides automated installation through native package managers (`winget`, Homebrew) or official installers, and distinguishes sandbox/permission restrictions or network blocks from missing tools.
- **`agy` CLI `/logout` GCP Project Switching & Keyless Auth**: Built for users switching `agy` CLI from consumer subscription login to a Google Cloud project via `/logout` (for example, using GCP promotional credits for Agent Platform models). Aligns `gcloud` and Application Default Credentials (ADC) without manual API key generation.
- **Billing-Account Three-Stage Project Linking & Unlinking (`billing-projects.mjs`)**: Discovers all open Cloud Billing Accounts (`openBillingAccounts`) alongside linked and unlinked accessible projects (`unlinkedProjects`), supporting batch linking (`--link`) and unlinking (`--unlink`). Optional `--cleanup-guards` safely deletes `Spend Cap` budgets, `Cloud Monitoring` pulse alerts, and 90% budget filters/IAM bindings while quota projects remain active, then unlinks the control project last.
- **One-Click Agent Platform API Enablement**: Enables `aiplatform.googleapis.com`, `cloudaicompanion.googleapis.com`, `generativelanguage.googleapis.com`, `agentregistry.googleapis.com`, and `geminicloudassist.googleapis.com` across your selected GCP project(s).
- **Three-Layer Selectable Cloud Billing Guard & Project Label Tracking**:
  - **Fast Guard 2 — Google Cloud Native `Spend Cap Budgets` (`spend-cap.mjs`)**: Calls the Cloud Billing Budgets REST API v1 directly to configure monthly gross-spend caps per `(project × eligible service)` across Vertex AI / Agent Platform, Gemini API, Cloud Run, and Cloud Run functions. Pauses new requests within minutes at 100% estimated gross cost without deleting resources and auto-resets monthly (note: does not halt in-flight requests and has brief reporting latency—leave a safety buffer). Supports `--list`, `--lift` (`ENFORCED` → `AWAITING_NEXT_PERIOD`), and `--delete`.
  - **Fast Guard 1 — 1–3 Minute `Cloud Monitoring` Pulse Kill Switch (`monitoring-guard.mjs`)**: Calls the Cloud Monitoring API v3 directly (no `gcloud beta` required) to monitor 5-minute `REDUCE_SUM` Vertex AI token bursts and HTTP `429` storms. On `incident.state === "open"`, triggers `billing-kill-switch-fn` to surgically unlink only the runaway allowlisted project (never fires on `closed` recovery notifications; includes `--list`, `--disable`, `--enable`, and `--delete`).
  - **Cross-Day All-Service Backstop — 90% Credit Cloud Kill Switch (`setup-killswitch.mjs`, supports `--deploy-function-only`)**:
    - Automatically discovers projects linked to the same Cloud Billing Account and detects `currencyCode`. Prompts via `ask_question` to choose target project(s), pick desired cloud guard layers, and confirm custom amounts (never hardcoding preset amounts) and windows (`custom` / `--start-date` or `month`).
    - Deploys the shared Cloud Billing Budget (`exclude-all-credits` + `--filter-projects`), Cloud Pub/Sub, and `billing-kill-switch-fn` (Node.js 22 ES Modules handling Billing Budget alerts and Cloud Monitoring Schema 1.2 incidents, while recognizing Cost Anomaly Detection notifications as log-only without unlinking), automatically binds required IAM roles (`roles/billing.projectManager`, `roles/browser`, `roles/billing.viewer`), and verifies via `--dry-run-test`.
  - **Real-Time Hard Brake — Vertex AI Quota Cap (`quota-guard.mjs`)**: Calls the Cloud Quotas REST API v1 directly (no `gcloud beta` required, without `X-Goog-User-Project`) to lower `aiplatform.googleapis.com` RPM/TPM caps immediately (`balanced` / `strict` presets, `--validate-only`, `--list`, `--list-infos`, and safe `--reset` restoring only plugin-managed preferences). Note: Dynamic Shared Quota (DSQ) models have no static per-project cap, so combine with cloud spend guards.
  - **Orthogonal Project Label Sync (`project-labels.mjs`)**: Calls the Cloud Resource Manager REST API v3 directly (no `gcloud alpha` required) to read existing labels and `etag`, merge `agy_managed`, `agy_spend_cap`, `agy_pulse_guard`, `agy_budget_guard`, and `agy_quota_guard` without overwriting user-defined labels, and supports standalone CLI backfill (`quota_guard` alone does not mark a project as billing-protected).
- **Four-Layer Unified Cost Defense (Portable Across Machines, Closing Billing Latency Gaps)**:
  - **Single Policy Source (`scripts/cost-guard-policy.mjs`)**: Centralizes payload thresholds, always-on cloud resource patterns, high-cost AI APIs, and quota console URL builders across pre-check, hooks, and project auditing.
  - **Unprotected Project Detection, Quota & Cost Anomaly Links (`check-env.mjs`)**: Computes billing-enabled projects under the same Billing Account without any active cloud guard layer (`Spend Cap` / Pulse / 90% Budget) (`unprotectedBillingProjects`), emits direct Vertex AI Quota Console URLs (`quotaConsoleUrls`), and outputs the Cloud Billing Cost Anomaly Detection dashboard URL (`anomalyConsoleUrl`).
  - **Local Four-Gate Pre-Execution Hook (`hooks.json` + `scripts/cost-guard-hook.mjs`)**: Runs on `PreToolUse` without disturbing ordinary local workflows (`git`, `grep`, `pytest`, `node --test`, read-only `gcloud`):
    - **Gate A (Always-On & Unbounded Deploys)**: Prompts with `force_ask` on Cloud Run deploys missing `--max-instances` or setting `--min-instances >= 1`, hourly infrastructure (`gcloud sql/container/ai/compute create`, `terraform apply`), and `bq query` without `--maximum_bytes_billed`.
    - **Gate B (Global HTTP 429 Circuit Breaker)**: Hard-blocks (`deny`) retrying cloud/AI scripts or CLI commands once `>= 3` recent `HTTP 429` / `RESOURCE_EXHAUSTED` signals appear in command outputs.
    - **Gate C (Eval Payload, Retry & Concurrency Caps)**: Hard-blocks (`deny`) `agents-cli eval` traces exceeding `100 KB` or `24,000` chars per tool response; enforces `force_ask` on Vertex AI managed judges, excessive `--qps`/`--concurrency`/`--max-retries`, Context Caching, and Veo/Batch APIs.
    - **Gate D (High-Risk Config & Code Writes)**: Enforces `force_ask` when writing managed judges or excessive retry/QPS/concurrency settings into `eval_config.yaml`, `minInstances >= 1` into Cloud Run/App Hosting configs, hourly Terraform resources, unbounded pretty-printed tool JSON dumps, unbounded retry loops (`@retry` without `stop`, `while True` around LLM calls), retries on non-retriable limits (`400`/`401`/`403`/`InvalidArgument`/`PermissionDenied`/`BILLING_DISABLED`), high-cost AI APIs (`Veo` / `Context Caching` / `Batch` / `EvaluateInstances`), or unmocked live LLM SDK calls in unit tests. `AGY_COST_GUARD_BYPASS=1` only downgrades `deny` to `force_ask`.
  - **Automatic Silent `SessionStart` Cost Audit (`hooks.json` + `scripts/cost-audit.mjs`)**: Runs a zero-token local static scan automatically at session startup with a strict time budget (silent `{}` when clean; injects a concise risk notice only when existing files contain oversized traces, managed eval configs, excessive retry/QPS/concurrency, unbounded retry loops or retries on non-retriable limits, unbounded tool JSON dumps, always-on deploy flags, high-cost AI APIs, or unmocked live LLM tests). Can also be run manually via `node scripts/cost-audit.mjs [TARGET_DIR]`.
- **Official Standard Plugin Architecture**: Complies with the Antigravity `plugin.json` and root `hooks.json` specifications, verified via `agy plugin validate` so your rules and hooks travel seamlessly to any new machine.

## How to Manage and Switch Plugins

• List installed plugins:

  ```bash
  agy plugin list
  ```

• Enable plugin:

  ```bash
  agy plugin enable antigravity-agent-platform
  ```

• Disable plugin:

  ```bash
  agy plugin disable antigravity-agent-platform
  ```

• Uninstall plugin:

  ```bash
  agy plugin uninstall antigravity-agent-platform
  ```

## Project Directory Tree

```text
antigravity-agent-platform/
├── plugin.json
├── package.json
├── hooks.json
├── LICENSE
├── scripts/
│   ├── cost-audit.mjs
│   ├── cost-guard-hook.mjs
│   └── cost-guard-policy.mjs
├── rules/
│   └── AGENTS.md
├── skills/
│   └── setup-guard/
│       ├── SKILL.md
│       ├── references/
│       │   ├── agent-platform-setup.md
│       │   ├── billing-guard.md
│       │   └── install-gcloud.md
│       └── scripts/
│           ├── billing-projects.mjs
│           ├── check-env.mjs
│           ├── gcloud-utils.mjs
│           ├── install-gcloud.mjs
│           ├── monitoring-guard.mjs
│           ├── project-labels.mjs
│           ├── quota-guard.mjs
│           ├── setup-killswitch.mjs
│           └── spend-cap.mjs
├── cloud-function/
│   ├── deploy.ps1
│   ├── deploy.sh
│   ├── index.js
│   └── package.json
├── test/
│   ├── billing-projects.test.mjs
│   ├── check-env.test.mjs
│   ├── cost-audit.test.mjs
│   ├── cost-guard-hook.test.mjs
│   ├── kill-switch.test.mjs
│   ├── monitoring-guard.test.mjs
│   ├── project-labels.test.mjs
│   ├── quota-guard.test.mjs
│   └── spend-cap.test.mjs
├── README.md
└── README.zh-TW.md
```

## Command & Skill Reference

Once installed, trigger capabilities using natural language prompts or slash commands (qualified form `/antigravity-agent-platform:setup-guard` is also supported for disambiguation):

### `/setup-guard`

```text
/setup-guard
```

- **When to Use**:
  - Switching `agy` CLI via `/logout` to a GCP project to use Agent Platform models and deploying single- or multi-project cloud billing safeguards (`Spend Cap`, `Cloud Monitoring` pulse kill switch, and 90% credit budget kill switch).
  - Linking or unlinking GCP projects under a specific Cloud Billing Account, optionally cleaning up existing cost guards (`--cleanup-guards`).
  - Setting up Antigravity on a new machine requiring Google Cloud SDK (`gcloud`) installation, ADC alignment, and API enablement.

- **How It Works**:
  1. **Cross-Platform Pre-Check**: Inspects operating system, `gcloud` path, active login session, ADC status, all open Cloud Billing Accounts (`openBillingAccounts`), linked vs. unlinked accessible projects, and three-layer project guard labels.
  2. **Intelligent Setup Guidance**: Automates `gcloud` installation if missing; launches browser authentication for account and credential binding if not logged in.
  3. **Three-Stage Billing Account Interactive Flow (`ask_question`)**:
     - **Stage 1 (Single-Select)**: Choose the target Cloud Billing Account.
     - **Stage 2 (Multi-Select)**: Choose one or more actions for that Billing Account: (1) Full setup with this skill, (2) Link projects to this Billing Account, (3) Unlink projects from this Billing Account (if 0 projects are linked and only Action 1 is chosen, automatically guides linking projects first).
     - **Stage 3 (Adaptive Multi-Select)**: Dynamically prompts for projects to unlink (including an option to clean up existing cost guards via `--cleanup-guards`), projects to link (with billing-risk confirmation), and/or projects & guard layers for full setup (never hardcoding preset amount options).
  4. **Safe Ordered Execution & API Enablement**: Executes in safe order—unlink (`billing-projects.mjs --unlink`) → link (`billing-projects.mjs --link`) → full setup (API enablement, `spend-cap.mjs`, `monitoring-guard.mjs`, `quota-guard.mjs`, `setup-killswitch.mjs`, `project-labels.mjs` REST label sync, or guard removal).
  5. **Dry-Run Verification, Quotas/Anomalies & Connection Check**: Supports `--dry-run-test`, lifting enforced Spend Caps (`--lift`), pausing Monitoring pulse alerts (`--disable`), validating/resetting Vertex AI quota caps (`quota-guard.mjs --validate-only` / `--reset`), and billing resume (`--resume-billing`), while providing direct Vertex AI Quota and Cost Anomaly Detection Console links.

- **Arguments**:
  - No required arguments. Launch `/setup-guard` (or `/antigravity-agent-platform:setup-guard`) directly to start the interactive wizard.

## License

This project is licensed under the [MIT License](LICENSE).

# antigravity-agent-platform

English | [繁體中文](README.zh-TW.md)

`antigravity-agent-platform` is an official standard plugin for the Google Antigravity ecosystem, providing comprehensive support for the Antigravity Command-Line Interface (`agy`), the Antigravity Integrated Development Environment, and the Antigravity 2.0 Desktop Application.

This plugin offers cross-platform (Windows & macOS) automated pre-check and installation guidance for the Google Cloud SDK (`gcloud`), streamlined configuration for Agent Platform cloud authentication, and a **user-selectable three-layer cloud cost guard** (Google Cloud native `Spend Cap Budgets`, 1–3 minute `Cloud Monitoring` pulse kill switch, and multi-project shared 90% credit budget kill switch) paired with local pre-execution gates to help prevent unexpected credit card charges.

> [!WARNING]
> **Disclaimer & Billing Risk Warning**
> Even when using this plugin's 90% automated cloud kill switch, you remain solely responsible for monitoring your Google Cloud promotional credits, eligible service scopes, expiration dates, and actual billing usage in the Google Cloud Console (`Billing > Credits`). Due to inherent Google Cloud billing telemetry latency, credit scope restrictions, or configuration variances, this plugin is provided "AS IS" as an assistive safeguard and **assumes no liability or responsibility for any unexpected charges, credit card deductions, or additional cloud expenses**.

## How to Install

Run the following command in your terminal to install the plugin:

```bash
agy plugin install https://github.com/AndyAWD/antigravity-agent-platform
```

## Key Highlights

- **Cross-Platform Intelligent Pre-Check & Installation**: Automatically identifies Windows and macOS environments, guiding automated installation through native package managers (`winget`, Homebrew) or official installers.
- **`agy` CLI `/logout` GCP Project Switching & Keyless Auth**: Built for users switching `agy` CLI from consumer subscription login to a Google Cloud project via `/logout` (for example, using GCP promotional credits for Agent Platform models). Aligns `gcloud` and Application Default Credentials (ADC) without manual API key generation.
- **One-Click Agent Platform API Enablement**: Enables `aiplatform.googleapis.com`, `cloudaicompanion.googleapis.com`, `generativelanguage.googleapis.com`, `agentregistry.googleapis.com`, and `geminicloudassist.googleapis.com` across your selected GCP project(s).
- **Three-Layer Selectable Cloud Billing Guard (Mix-and-Match via Multi-Select)**:
  - **Fast Guard 2 — Google Cloud Native `Spend Cap Budgets` (`spend-cap.mjs`)**: Calls the Cloud Billing Budgets REST API v1 directly to configure monthly gross-spend caps per `(project × eligible service)` across Vertex AI / Agent Platform, Gemini API, Cloud Run, and Cloud Run functions. Pauses new requests within minutes without deleting resources, auto-resets monthly, and supports `--list`, `--lift` (`ENFORCED` → `AWAITING_NEXT_PERIOD`), and `--delete`.
  - **Fast Guard 1 — 1–3 Minute `Cloud Monitoring` Pulse Kill Switch (`monitoring-guard.mjs`)**: Calls the Cloud Monitoring API v3 directly (no `gcloud beta` required) to monitor 5-minute `REDUCE_SUM` Vertex AI token bursts and HTTP `429` storms. On `incident.state === "open"`, triggers `billing-kill-switch-fn` to surgically unlink only the runaway allowlisted project (never fires on `closed` recovery notifications; includes `--list`, `--disable`, `--enable`, and `--delete`).
  - **Cross-Day All-Service Backstop — 90% Credit Cloud Kill Switch (`setup-killswitch.mjs`, supports `--deploy-function-only`)**:
    - Automatically discovers projects linked to the same Cloud Billing Account and detects `currencyCode`. Prompts via multi-select `ask_question` to choose target project(s), pick desired cloud guard layers, and confirm custom amounts (never hardcoding preset amounts) and windows (`custom` / `--start-date` or `month`).
    - Deploys the shared Cloud Billing Budget (`exclude-all-credits` + `--filter-projects`), Cloud Pub/Sub, and the dual-mode `billing-kill-switch-fn` (Node.js 22 ES Modules handling both Billing Budget alerts and Cloud Monitoring Schema 1.2 incidents), automatically binds required IAM roles (`roles/billing.projectManager`, `roles/browser`, `roles/billing.viewer`), and verifies via `--dry-run-test`.
- **Four-Layer Unified Cost Defense (Portable Across Machines, Closing Billing Latency Gaps)**:
  - **Single Policy Source (`scripts/cost-guard-policy.mjs`)**: Centralizes payload thresholds, always-on cloud resource patterns, high-cost AI APIs, and quota console URL builders across pre-check, hooks, and project auditing.
  - **Unprotected Project Detection & Quota Links (`check-env.mjs`)**: Computes billing-enabled projects under the same Billing Account that are missing from your 90% kill switch (`unprotectedBillingProjects`) and emits direct Vertex AI Quota Console URLs (`quotaConsoleUrls`).
  - **Local Four-Gate Pre-Execution Hook (`hooks.json` + `scripts/cost-guard-hook.mjs`)**: Runs on `PreToolUse` without disturbing ordinary local workflows (`git`, `grep`, `pytest`, `node --test`, read-only `gcloud`):
    - **Gate A (Always-On & Unbounded Deploys)**: Prompts with `force_ask` on Cloud Run deploys missing `--max-instances` or setting `--min-instances >= 1`, hourly infrastructure (`gcloud sql/container/ai/compute create`, `terraform apply`), and `bq query` without `--maximum_bytes_billed`.
    - **Gate B (Global HTTP 429 Circuit Breaker)**: Hard-blocks (`deny`) retrying cloud/AI scripts or CLI commands once `>= 3` recent `HTTP 429` / `RESOURCE_EXHAUSTED` signals appear in command outputs.
    - **Gate C (Eval & High-Cost AI APIs)**: Hard-blocks (`deny`) `agents-cli eval` traces exceeding `100 KB` or `24,000` chars per tool response; enforces `force_ask` on Vertex AI managed judges, Context Caching, and Veo/Batch APIs.
    - **Gate D (High-Risk Config Writes)**: Enforces `force_ask` when writing managed judges into `eval_config.yaml`, `minInstances >= 1` into Cloud Run/App Hosting configs, or hourly Terraform resources. `AGY_COST_GUARD_BYPASS=1` only downgrades `deny` to `force_ask`.
  - **Pre-Deploy 0-LLM Static Audit Skill (`/antigravity-agent-platform:cost-audit`)**: Scans any project directory for oversized traces, managed eval configs, unbounded tool JSON dumps, always-on deploy flags, high-cost AI APIs, and unmocked live LLM tests.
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
├── scripts/
│   ├── cost-guard-policy.mjs
│   └── cost-guard-hook.mjs
├── rules/
│   └── AGENTS.md
├── skills/
│   ├── agy-agent-platform/
│   │   ├── SKILL.md
│   │   ├── references/
│   │   │   ├── install-gcloud.md
│   │   │   ├── agent-platform-setup.md
│   │   │   └── billing-guard.md
│   │   └── scripts/
│   │       ├── check-env.mjs
│   │       ├── gcloud-utils.mjs
│   │       ├── install-gcloud.mjs
│   │       ├── monitoring-guard.mjs
│   │       ├── setup-killswitch.mjs
│   │       └── spend-cap.mjs
│   └── cost-audit/
│       ├── SKILL.md
│       └── scripts/
│           └── audit-project.mjs
├── cloud-function/
│   ├── package.json
│   ├── index.js
│   ├── deploy.ps1
│   └── deploy.sh
├── test/
│   ├── check-env.test.mjs
│   ├── cost-audit.test.mjs
│   ├── cost-guard-hook.test.mjs
│   ├── kill-switch.test.mjs
│   ├── monitoring-guard.test.mjs
│   └── spend-cap.test.mjs
├── README.md
└── README.zh-TW.md
```

## Command & Skill Reference

### `/antigravity-agent-platform:agy-agent-platform`

```text
/antigravity-agent-platform:agy-agent-platform
```

- **When to Use**:
  - Switching `agy` CLI via `/logout` to a GCP project to use Agent Platform models and deploying single- or multi-project shared 90% credit cloud kill switch protection.
  - Setting up Antigravity on a new machine requiring Google Cloud SDK (`gcloud`) installation and API enablement.

- **How It Works**:
  1. **Cross-Platform Pre-Check**: Inspects operating system, `gcloud` installation path, active login session, ADC status, linked Billing Account, billing currency (`currencyCode`), billing-linked projects, and kill switch protection status.
  2. **Intelligent Setup Guidance**: Automates `gcloud` installation if missing; launches browser authentication for account and credential binding if not logged in.
  3. **Cloud API Enablement**: Enables Agent Platform, Vertex AI, and Cloud Billing Budgets APIs for all selected target projects.
  4. **Multi-Select Target Projects & Three-Layer Cloud Guard Composition**: Uses multi-select `ask_question` (`is_multi_select: true`) for both target GCP project(s) and cloud guard layers (without misleading preset amount options) to configure any combination of native `Spend Cap Budgets` (`spend-cap.mjs`), 1–3 minute `Cloud Monitoring` pulse kill switch (`monitoring-guard.mjs`), and the shared 90% credit budget kill switch (`setup-killswitch.mjs`).
  5. **Dry-Run Verification, Recovery Controls & Connection Check**: Supports `--dry-run-test`, lifting enforced Spend Caps (`--lift`), pausing Monitoring pulse alerts (`--disable`), and multi-select billing resume (`--resume-billing`), while verifying project readiness across `agy` CLI, Antigravity 2.0 Desktop, and IDE.

- **Arguments**:
  - No required arguments. Launch the command directly to start the interactive wizard.

### `/antigravity-agent-platform:cost-audit`

```text
/antigravity-agent-platform:cost-audit
```

- **When to Use**:
  - Before deploying any AI or Google Cloud project, adding evaluation pipelines, or wiring up webhooks, to run a zero-token local static audit across all 8 major cloud cost-spike vectors.
- **How It Works**:
  1. Runs `node skills/cost-audit/scripts/audit-project.mjs <TARGET_DIR>` to flag oversized traces, managed eval configs, unbounded tool JSON dumps, always-on Cloud Run/Terraform definitions, high-cost AI APIs, and unmocked live LLM tests.
  2. Pairs with `check-env.mjs` to expose `unprotectedBillingProjects` under the same Billing Account and provide direct Vertex AI Quota Console URLs.

## License

This project is licensed under the [MIT License](LICENSE).

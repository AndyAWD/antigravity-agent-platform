# antigravity-agent-platform

English | [繁體中文](README.zh-TW.md)

`antigravity-agent-platform` is an official standard plugin for the Google Antigravity ecosystem, providing comprehensive support for the Antigravity Command-Line Interface (`agy`), the Antigravity Integrated Development Environment, and the Antigravity 2.0 Desktop Application.

This plugin offers cross-platform (Windows & macOS) automated pre-check and installation guidance for the Google Cloud SDK (`gcloud`), streamlined configuration for Agent Platform cloud authentication, and a multi-project shared 90% Credit Cloud Kill Switch (Plan A) to help prevent unexpected credit card charges.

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
- **90% Credit Automated Cloud Kill Switch (Multi-Project Shared Protection)**:
  - Automatically discovers projects linked to the same Cloud Billing Account and detects the billing currency (`currencyCode`). Prompts you via multi-select `ask_question` to choose target project(s) and confirm your remaining credit amount and calculation window (`custom` / `--start-date` starting from today by default to exclude previously consumed historical credits, or `month` for monthly resets).
  - Deploys a shared Cloud Billing Budget (`exclude-all-credits` to track gross spend before promotional credits are deducted, scoped with `--filter-projects`), Cloud Pub/Sub, and the Cloud Run Function (`billing-kill-switch-fn` on Node.js 22 ES Modules), while **automatically binding the required IAM roles** (`roles/billing.projectManager`, `roles/browser`, and `roles/billing.viewer`) across every protected project.
  - Batch-unlinks billing for all protected projects when spend reaches 90% (unlinking the control project last if included). Includes a `--dry-run-test` mode to safely verify Pub/Sub delivery and Cloud Billing API permissions across all protected projects without unlinking billing.
- **Official Standard Plugin Architecture**: Complies with the Antigravity `plugin.json` manifest specification, verified via `agy plugin validate` for reliable multi-machine distribution.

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
├── rules/
│   └── AGENTS.md
├── skills/
│   └── agy-agent-platform/
│       ├── SKILL.md
│       ├── references/
│       │   ├── install-gcloud.md
│       │   ├── agent-platform-setup.md
│       │   └── billing-guard.md
│       └── scripts/
│           ├── check-env.mjs
│           ├── gcloud-utils.mjs
│           ├── install-gcloud.mjs
│           └── setup-killswitch.mjs
├── cloud-function/
│   ├── package.json
│   ├── index.js
│   ├── deploy.ps1
│   └── deploy.sh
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
  4. **Multi-Select Target Projects & Cloud Kill Switch Deployment**: Uses multi-select `ask_question` (`is_multi_select: true`) to pick target GCP project(s) and prompts (without misleading preset amount options) for your remaining credit amount and window (`custom` with `--start-date` from today or `month`), deploys `billing-kill-switch-fn`, binds IAM roles (`roles/billing.projectManager`, `roles/browser`, and `roles/billing.viewer`) across all selected projects, and links a shared 90% gross-spend budget alert (`exclude-all-credits` + `--filter-projects`) to the Pub/Sub topic.
  5. **Dry-Run Verification & Model Connection Check**: Supports `--dry-run-test` to validate the pipeline safely and verifies project readiness across `agy` CLI, Antigravity 2.0 Desktop, and IDE.

- **Arguments**:
  - No required arguments. Launch the command directly to start the interactive wizard.

## License

This project is licensed under the [MIT License](LICENSE).

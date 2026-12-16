# antigravity-agent-platform

[English](README.md) | 繁體中文

`antigravity-agent-platform` 是專為 Google Antigravity 生態系設計的官方標準外掛程式（Plugin），完整支援 Antigravity 命令列介面（Command-Line Interface）（`agy`）、Antigravity 整合開發環境（Integrated Development Environment）以及 Antigravity 2.0 桌面應用程式（Desktop Application）。

本外掛提供跨平台（Windows 與 macOS）Google Cloud SDK（`gcloud`）自動預檢與安裝指引、快速設定 Agent Platform 雲端認證，並整合**可自由多選組合的三層雲端防刷卡防護**（Google 官方原生消費上限 `Spend Cap`、`Cloud Monitoring` 1–3 分鐘脈搏斷電、多專案共用 90% 抵免額雲端自動熔斷）與本機四道安檢門，協助降低超額消費與意外信用卡扣款風險。

> [!WARNING]
> **免責聲明與費用風險警告（Disclaimer & Billing Risk Warning）**
> 使用本外掛程式（Plugin）時，您仍須自行至 Google Cloud 控制台（帳單 > 抵免額）確認各筆抵免額（Credits）之適用服務範圍、有效期限與即時消耗狀況。由於 Google Cloud 帳單遙測具有數小時之固有延遲，且不同抵免額可能有特定產品限制或設定差異，本外掛程式僅作為輔助防護工具，**對任何雲端超額費用、信用卡扣款或額外支出概不負責**。

## 如何安裝

請在終端機執行以下指令進行安裝：

```bash
agy plugin install https://github.com/AndyAWD/antigravity-agent-platform
```

## 特色亮點

- **跨平台智慧預檢與安裝引導**：自動辨識 Windows 與 macOS 作業系統，引導透過系統套件管理工具（`winget`、Homebrew）或官方安裝包設定 `gcloud` 命令列工具。
- **支援 `agy` CLI `/logout` 切換雲端專案與免金鑰認證**：針對透過 `/logout` 將 `agy` CLI 切換為 Google Cloud 專案隨用即付模式（如運用 GCP 抵免額呼叫 Agent Platform 雲端推理模型）的使用者，自動對齊本機 `gcloud` 與應用程式預設憑證（Application Default Credentials）（ADC），無須手動產生 API 金鑰。
- **Agent Platform 雲端服務一鍵開通**：為選取的雲端專案一鍵啟用 `aiplatform.googleapis.com`、`cloudaicompanion.googleapis.com`、`generativelanguage.googleapis.com`、`agentregistry.googleapis.com` 與 `geminicloudassist.googleapis.com`。
- **三層可自由多選組合之雲端防刷卡機制（依反應速度與覆蓋面互補）**：
  - **快警報 2 — Google 官方原生消費上限（`Spend Cap`，`spend-cap.mjs`）**：直接透過 Cloud Billing Budgets REST API v1 為指定「專案 × 服務」（支援 Vertex AI / Agent Platform、Gemini API、Cloud Run、Cloud Run functions）設定自訂每月消費上限；超額數分鐘內自動暫停該服務新請求、不刪除資料且每月自動重置，並提供 `--list`、`--lift`（處理 `ENFORCED` 鎖定改為 `AWAITING_NEXT_PERIOD`）與 `--delete` 一鍵管理。
  - **快警報 1 — `Cloud Monitoring` 1–3 分鐘脈搏斷電（`monitoring-guard.mjs`）**：直接呼叫 Cloud Monitoring API v3（免裝 `gcloud beta` 元件），以 `REDUCE_SUM` 單序列監控每 5 分鐘 Vertex AI 詞元暴衝與 HTTP `429` 風暴；觸發 `open` 事件時 1–3 分鐘內透過 Pub/Sub 通知 `billing-kill-switch-fn` 精準解除該失控專案帳單（忽略 `closed` 事件且嚴守白名單，支援 `--list`、`--disable`、`--enable`、`--delete`）。
  - **慢警報總兜底 — 90% 抵免額雲端自動熔斷（`setup-killswitch.mjs`，支援多專案共用與 `--deploy-function-only`）**：
    - 自動偵測同帳單帳戶下之專案清單與帳單帳戶綁定幣別（`currencyCode`），設定前強制透過多選 `ask_question` 選擇目標保護專案與欲啟用的雲端防護層，並互動詢問自訂金額（嚴禁硬編碼預設金額）與計算區間（預設 `custom` 自動套用 `--start-date` 排除歷史已用抵免額，亦支援 `month` 月度重置）。
    - 一鍵完成 Cloud Billing 共用預算快訊（強制啟用 `exclude-all-credits` 與 `--filter-projects`）、Cloud Pub/Sub 主題、Cloud Run 函式（`billing-kill-switch-fn`，Node.js 22 ES Modules，同時相容 Budget 警報與 Monitoring Schema 1.2）部署，並**自動綁定身分與存取權管理（Identity and Access Management）（IAM）權限**（`roles/billing.projectManager`、`roles/browser`、`roles/billing.viewer`）與 `--dry-run-test` 安全演練。
- **四層全方位費用防呆聯防（跨電腦自動生效，補齊雲端預算延遲盲區）**：
  - **共用政策核心（`scripts/cost-guard-policy.mjs`）**：統一維護體積門檻、高單價 API 與常駐基礎設施規則，串連預檢、即時掛鉤與專案掃描。
  - **同帳單裸奔專案偵測與配額指引（`check-env.mjs`）**：自動比對同帳單帳戶下已啟用帳單但未納入 90% 熔斷名單之專案（`unprotectedBillingProjects`），並輸出各專案 Vertex AI 配額頁面直達連結（`quotaConsoleUrls`）。
  - **本機四大類即時費用安檢門（`hooks.json` ＋ `scripts/cost-guard-hook.mjs`）**：於 `PreToolUse` 階段自動把關（一般 `git`、`grep`、`pytest`、`node --test`、`gcloud` 唯讀指令直接放行）：
    - **閘門 A（常駐與無上限部署）**：攔截缺 `--max-instances` 或開 `--min-instances >= 1` 的 Cloud Run 部署、按小時計費基礎設施（Cloud SQL / GKE / GPU VM / Vertex Endpoint / NAT / `terraform apply`）及未設 `--maximum_bytes_billed` 的 `bq query`（`force_ask`）。
    - **閘門 B（全域 429 斷路器）**：近期命令輸出連續出現 `>= 3` 次 `HTTP 429` / `RESOURCE_EXHAUSTED` 時，阻斷（`deny`）重跑任何雲端或 AI 執行指令。
    - **閘門 C（評估與高單價 AI API）**：`agents-cli eval` 追蹤檔超過 `100 KB` 或單工具超過 `24,000` 字元直接硬阻斷（`deny`）；託管裁判、Context Caching、Veo／Batch API 強制人工確認（`force_ask`）。
    - **閘門 D（危險設定檔寫入）**：於 `eval_config.yaml`、`apphosting.yaml`、`deploy*.sh`、`*.tf` 寫入託管裁判或常駐資源時強制確認（`force_ask`）；加上 `AGY_COST_GUARD_BYPASS=1` 僅將 `deny` 降級為 `force_ask`。
  - **上雲前 0-LLM 靜態成本掃描技能（`/antigravity-agent-platform:cost-audit`）**：自動掃描任何專案之工具回傳膨脹、評估設定、超肥追蹤檔、部署上限、高單價 API 與未 mock 的真實雲端測試。
- **官方標準外掛架構**：遵循 Antigravity 官方 `plugin.json` 與根目錄 `hooks.json` 規範，通過 `agy plugin validate` 驗證，換電腦一鍵安裝即可帶走完整規則與掛鉤。

## 如何管理與切換外掛程式

• 列出已安裝外掛：

  ```bash
  agy plugin list
  ```

• 啟用外掛：

  ```bash
  agy plugin enable antigravity-agent-platform
  ```

• 停用外掛：

  ```bash
  agy plugin disable antigravity-agent-platform
  ```

• 移除外掛：

  ```bash
  agy plugin uninstall antigravity-agent-platform
  ```

## 專案資料夾目錄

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

## 指令功能說明

### `/antigravity-agent-platform:agy-agent-platform`

```text
/antigravity-agent-platform:agy-agent-platform
```

- **使用情境**：
  - 在 `agy` CLI 透過 `/logout` 切換為 GCP 雲端專案模式以透過 Agent Platform 使用雲端推理模型，需要設定單一或多專案共用 90% 抵免額自動熔斷防刷卡保護時。
  - 在新電腦上初次設定 Google Cloud SDK（`gcloud`）與專案 API 時。

- **運作流程**：
  1. **跨平台環境預檢**：自動偵測作業系統、`gcloud` 安裝路徑、身分登入狀態、應用程式預設憑證（ADC）、帳單帳戶預設幣別（`currencyCode`）、同帳單帳戶專案清單以及自動熔斷函式保護狀態。
  2. **智慧安裝與綁定引導**：若缺少 `gcloud`，依作業系統引導自動安裝；若未登入，開啟瀏覽器完成帳號與憑證綁定。
  3. **雲端 API 啟用**：為所有勾選的目標專案啟用 Agent Platform、Vertex AI 與 Cloud Billing Budgets 相關 API。
  4. **互動多選目標專案與三層雲端防護自由組合**：透過 `ask_question`（目標專案與防護層皆採多選 `is_multi_select: true`，金額選項絕不列出預設金額）自由組合 Google 官方原生 `Spend Cap`（`spend-cap.mjs`）、`Cloud Monitoring` 1–3 分鐘脈搏斷電（`monitoring-guard.mjs`）與 90% 共用抵免額熔斷（`setup-killswitch.mjs`），並自動完成函式部署、IAM 授權與通知通道串接。
  5. **安全演練、解除鎖定與連線驗證**：支援 `--dry-run-test` 演練、一鍵解除 `Spend Cap` 鎖定（`--lift`）、暫停脈搏斷電（`--disable`）與多選重啟帳單（`--resume-billing`），並確認專案可於 `agy` CLI、Antigravity 2.0 桌面版與 IDE 正常連線。

- **參數說明**：
  - 無需強制參數，直接輸入指令即可啟動互動式引導流程。

### `/antigravity-agent-platform:cost-audit`

```text
/antigravity-agent-platform:cost-audit
```

- **使用情境**：
  - 在任何新 AI 或 Google Cloud 專案開工、新增評估集或上雲部署前，希望以 0 詞元本機靜態掃描全面排查 8 大爆帳地雷時。
- **運作流程**：
  1. 執行 `node skills/cost-audit/scripts/audit-project.mjs <TARGET_DIR>` 靜態掃描追蹤檔體積、評估設定、工具回傳上限、Cloud Run / Terraform 常駐資源、高單價 AI API 與未 mock 的雲端測試。
  2. 搭配 `check-env.mjs` 檢查同帳單未受保護之裸奔專案（`unprotectedBillingProjects`）與 Vertex AI 配額上限連結，產出分級修補清單。

## 授權條款

本專案採用 [MIT License](LICENSE) 授權條款。

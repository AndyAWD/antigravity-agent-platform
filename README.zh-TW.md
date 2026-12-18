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
  - **快警報 2 — Google 官方原生消費上限（`Spend Cap`，`spend-cap.mjs`）**：直接透過 Cloud Billing Budgets REST API v1 為指定「專案 × 服務」（支援 Vertex AI / Agent Platform、Gemini API、Cloud Run、Cloud Run functions）設定自訂每月消費上限；達預估毛額 100% 時數分鐘內自動暫停該服務新請求、不刪除資料且每月自動重置（不中斷進行中請求且有短暫回報延遲，建議預留安全緩衝），並提供 `--list`、`--lift`（處理 `ENFORCED` 鎖定改為 `AWAITING_NEXT_PERIOD`）與 `--delete` 一鍵管理。
  - **快警報 1 — `Cloud Monitoring` 1–3 分鐘脈搏斷電（`monitoring-guard.mjs`）**：直接呼叫 Cloud Monitoring API v3（免裝 `gcloud beta` 元件），以 `REDUCE_SUM` 單序列監控每 5 分鐘 Vertex AI 詞元暴衝與 HTTP `429` 風暴；觸發 `open` 事件時 1–3 分鐘內透過 Pub/Sub 通知 `billing-kill-switch-fn` 精準解除該失控專案帳單（忽略 `closed` 事件且嚴守白名單，支援 `--list`、`--disable`、`--enable`、`--delete`）。
  - **慢警報總兜底 — 90% 抵免額雲端自動熔斷（`setup-killswitch.mjs`，支援多專案共用與 `--deploy-function-only`）**：
    - 自動偵測同帳單帳戶下之專案清單與帳單帳戶綁定幣別（`currencyCode`），設定前強制透過多選 `ask_question` 選擇目標保護專案與欲啟用的雲端防護層，並互動詢問自訂金額（嚴禁硬編碼預設金額）與計算區間（預設 `custom` 自動套用 `--start-date` 排除歷史已用抵免額，亦支援 `month` 月度重置）。
    - 一鍵完成 Cloud Billing 共用預算快訊（強制啟用 `exclude-all-credits` 與 `--filter-projects`）、Cloud Pub/Sub 主題、Cloud Run 函式（`billing-kill-switch-fn`，Node.js 22 ES Modules，同時相容 Budget 警報與 Monitoring Schema 1.2）部署，並**自動綁定身分與存取權管理（Identity and Access Management）（IAM）權限**（`roles/billing.projectManager`、`roles/browser`、`roles/billing.viewer`）與 `--dry-run-test` 安全演練。
- **四層全方位費用防呆聯防（跨電腦自動生效，補齊雲端預算延遲盲區）**：
  - **共用政策核心（`scripts/cost-guard-policy.mjs`）**：統一維護體積門檻、高單價 API 與常駐基礎設施規則，串連預檢、即時掛鉤與專案掃描。
  - **同帳單裸奔專案偵測、配額與費用異常偵測指引（`check-env.mjs`）**：自動比對同帳單帳戶下已啟用帳單但未啟用任何雲端防護層（Spend Cap／脈搏斷電／90% 預算）之專案（`unprotectedBillingProjects`），並輸出各專案 Vertex AI 配額頁面直達連結（`quotaConsoleUrls`）與 Cloud Billing 費用異常偵測（Cost Anomaly Detection）儀表板連結（`anomalyConsoleUrl`）。
  - **本機四大類即時費用安檢門（`hooks.json` ＋ `scripts/cost-guard-hook.mjs`）**：於 `PreToolUse` 階段自動把關（一般 `git`、`grep`、`pytest`、`node --test`、`gcloud` 唯讀指令直接放行）：
    - **閘門 A（常駐與無上限部署）**：攔截缺 `--max-instances` 或開 `--min-instances >= 1` 的 Cloud Run 部署、按小時計費基礎設施（Cloud SQL / GKE / GPU VM / Vertex Endpoint / NAT / `terraform apply`）及未設 `--maximum_bytes_billed` 的 `bq query`（`force_ask`）。
    - **閘門 B（全域 429 斷路器）**：近期命令輸出連續出現 `>= 3` 次 `HTTP 429` / `RESOURCE_EXHAUSTED` 時，阻斷（`deny`）重跑任何雲端或 AI 執行指令。
    - **閘門 C（評估、酬載與重試／併發上限）**：`agents-cli eval` 追蹤檔超過 `100 KB` 或單工具超過 `24,000` 字元直接硬阻斷（`deny`）；託管裁判、過高 `--qps`/`--concurrency`/`--max-retries`、Context Caching、Veo／Batch API 強制人工確認（`force_ask`）。
    - **閘門 D（危險設定與高成本程式碼寫入）**：於 `eval_config.yaml`、`apphosting.yaml`、`deploy*.sh`、`*.tf` 寫入託管裁判、過高重試／QPS／併發或常駐資源，或於程式碼寫入無上限工具縮排 JSON、無上限重試迴圈（`@retry` 缺 `stop`、`while True` 呼叫 LLM）、對不可重試狀態碼／例外（`400`/`401`/`403`/`InvalidArgument`/`PermissionDenied`/`BILLING_DISABLED`）重試、高單價 AI API（Veo / Context Caching / Batch / `EvaluateInstances`）與未 mock 的真實模型單元測試時強制確認（`force_ask`）；加上 `AGY_COST_GUARD_BYPASS=1` 僅將 `deny` 降級為 `force_ask`。
  - **開工自動靜默成本掃描（`hooks.json` `SessionStart` ＋ `scripts/cost-audit.mjs`）**：開啟新對話時自動於本機執行 0-LLM 靜態掃描（具時間預算上限）；0 風險時完全靜默（回傳 `{}`），僅於既有專案存在超肥追蹤檔、託管評估、過高重試／併發、無上限重試迴圈或不可重試錯誤重試、工具回傳膨脹、常駐部署、高單價 API 或未 mock 真實測試時自動注入風險摘要（亦可手動執行 `node scripts/cost-audit.mjs [TARGET_DIR]` 輸出完整 JSON 報告）。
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
│   ├── cost-audit.mjs
│   ├── cost-guard-policy.mjs
│   └── cost-guard-hook.mjs
├── rules/
│   └── AGENTS.md
├── skills/
│   └── setup-guard/
│       ├── SKILL.md
│       ├── references/
│       │   ├── install-gcloud.md
│       │   ├── agent-platform-setup.md
│       │   └── billing-guard.md
│       └── scripts/
│           ├── billing-projects.mjs
│           ├── check-env.mjs
│           ├── gcloud-utils.mjs
│           ├── install-gcloud.mjs
│           ├── monitoring-guard.mjs
│           ├── project-labels.mjs
│           ├── setup-killswitch.mjs
│           └── spend-cap.mjs
├── cloud-function/
│   ├── package.json
│   ├── index.js
│   ├── deploy.ps1
│   └── deploy.sh
├── test/
│   ├── billing-projects.test.mjs
│   ├── check-env.test.mjs
│   ├── cost-audit.test.mjs
│   ├── cost-guard-hook.test.mjs
│   ├── kill-switch.test.mjs
│   ├── monitoring-guard.test.mjs
│   ├── project-labels.test.mjs
│   └── spend-cap.test.mjs
├── README.md
└── README.zh-TW.md
```

## 指令功能說明

### `/antigravity-agent-platform:setup-guard`

```text
/antigravity-agent-platform:setup-guard
```

- **使用情境**：
  - 在 `agy` CLI 透過 `/logout` 切換為 GCP 雲端專案模式以透過 Agent Platform 使用雲端推理模型，需要設定單一或多專案共用 90% 抵免額自動熔斷防刷卡保護時。
  - 在新電腦上初次設定 Google Cloud SDK（`gcloud`）與專案 API 時。

- **運作流程**：
  1. **跨平台環境預檢**：自動偵測作業系統、`gcloud` 安裝路徑、身分登入狀態、應用程式預設憑證（ADC）、所有開放帳單帳戶（`openBillingAccounts`）、各帳單已連線／未連線專案清單與現有防護狀態。
  2. **智慧安裝與綁定引導**：若缺少 `gcloud`，依作業系統引導自動安裝；若未登入，開啟瀏覽器完成帳號與憑證綁定。
  3. **帳單帳戶三段式互動流程（`ask_question`）**：
     - **第一次對話（單選）**：選擇本次要設定或管理的 Google Cloud 帳單帳戶。
     - **第二次對話（可複選）**：針對選定帳單帳戶複選欲執行的項目：（1）使用本技能進行全面設定、（2）此帳單帳戶要連線的專案、（3）此帳單帳戶要斷開的專案（若帳單帳戶為 0 個已連線專案卻單選項目 1，會自動引導先連線專案）。
     - **第三次對話（依選擇調整）**：依第二次勾選動態多選要斷開（含「是否同步清理既有防刷卡保護設定 `--cleanup-guards`」選項）、要連線（含計費風險確認）或要全面設定的目標專案與防護層，並在金額輸入階段嚴禁列出硬編碼預設金額。
  4. **依安全順序套用與雲端 API 啟用**：依「先斷開（`billing-projects.mjs --unlink`）→ 再連線（`billing-projects.mjs --link`）→ 最後全面設定（啟用 API、`spend-cap.mjs`、`monitoring-guard.mjs`、`setup-killswitch.mjs` 或解除既有防護）」順序執行。
  5. **安全演練、配額／異常偵測與連線驗證**：支援 `--dry-run-test` 演練、一鍵解除 `Spend Cap` 鎖定（`--lift`）、暫停脈搏斷電（`--disable`）與重啟帳單（`--resume-billing`），並提供 Vertex AI 配額頁與費用異常偵測儀表板直達連結。

- **參數說明**：
  - 無需強制參數，直接輸入指令即可啟動互動式引導流程。

## 授權條款

本專案採用 [MIT License](LICENSE) 授權條款。

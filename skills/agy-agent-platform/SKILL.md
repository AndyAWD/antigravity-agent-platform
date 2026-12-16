---
name: antigravity-agent-platform:agy-agent-platform
description: 智慧偵測並協助安裝/綁定 gcloud CLI (支援 Windows 與 macOS)，設定 Agent Platform 認證模式，提供三層可自由多選組合之雲端防刷卡保護（Google 官方原生 Spend Cap 消費上限、Cloud Monitoring 1–3 分鐘詞元／429 脈搏斷電、多專案共用 90% 抵免額雲端自動熔斷），並支援解除 Spend Cap 鎖定、暫停脈搏斷電與多選重啟帳單（自費繼續執行）。當使用者輸入 /antigravity-agent-platform:agy-agent-platform 或要求設定 Agent Platform、檢查 gcloud 環境、設定 Spend Cap / 脈搏斷電 / 90% 熔斷防刷卡、解除消費上限或重啟專案帳單時觸發。
---

# Agent Platform Setup with Multi-Layer Cloud Billing Guard

本技能引導使用者在跨平台環境（Windows / macOS / Linux）下，全自動完成 Google Cloud SDK（`gcloud`）檢查與安裝、帳號登入與 ADC 綁定、設定 Agent Platform 雲端專案認證，並依需求自由多選組合**三層雲端防刷卡機制**：
1. **快警報 2 — Google 官方原生消費上限（`Spend Cap`）**：免部署函式，數分鐘內自動暫停超額服務（Vertex AI / Agent Platform、Gemini API、Cloud Run、Cloud Run functions）新請求，不刪資料、每月自動重置。
2. **快警報 1 — `Cloud Monitoring` 1–3 分鐘脈搏斷電**：監控 5 分鐘 Vertex AI 詞元暴衝與 HTTP `429` 風暴，1–3 分鐘內透過 Pub/Sub 觸發 `billing-kill-switch-fn` 精準拔除失控專案帳單。
3. **慢警報總兜底 — 90% 抵免額雲端預算自動熔斷**：追蹤多專案共用抵免額池與全部 GCP 服務累計用量，達 90% 時批次解除所有受保護專案帳單。

## ⚠️ References 參照指引

本技能在執行過程中，會按需載入下列參考文件：
- [`references/install-gcloud.md`](references/install-gcloud.md) — 跨平台 (Windows & macOS) 安裝與認證詳細指令
- [`references/agent-platform-setup.md`](references/agent-platform-setup.md) — Agent Platform 認證與雲端專案設定
- [`references/billing-guard.md`](references/billing-guard.md) — 三層雲端防刷卡聯防架構（Spend Cap ＋ 脈搏斷電 ＋ 90% 預算熔斷）與復原指南

---

## 🔄 核心作業流程

### 步驟 0：免責宣告與安全確認
向使用者說明：
> ⚠️ **免責與風險警告**：本設定將協助您配置 Agent Platform 與多層雲端防刷卡保護（官方原生 `Spend Cap`、`Cloud Monitoring` 1–3 分鐘脈搏斷電、90% 預算自動熔斷）。由於 Google Cloud API 未開放自動讀取「促銷抵免額（Promotional Credits）」剩餘額度，且官方消費上限與計費遙測均非零毫秒即時切斷，使用者仍須自行至 Google Cloud 控制台（帳單 > 抵免額）確認各筆抵免額之適用產品範圍、有效期限與實際消耗狀況。本外掛程式僅提供輔助防護，**對任何雲端超額費用、信用卡扣款或額外支出概不負責**。

---

### 步驟 1：跨平台環境預檢
執行預檢腳本，偵測作業系統、gcloud 安裝路徑、沙盒／權限與網路狀態、帳號登入、ADC 狀態、目標專案綁定之帳單帳戶與預設幣別（`billingCurrency`，如 `TWD` 或 `USD`）、同帳單帳戶關聯專案清單（`billingAccountProjects` / `accessibleProjects`）、現有熔斷函式所保護的專案清單（`killSwitchProtectedProjects`），以及**同帳單下尚未納入熔斷保護之裸奔專案（`unprotectedBillingProjects`）與各專案 Vertex AI 配額設定連結（`quotaConsoleUrls`）**：
> 💡 若當前工作目錄非本外掛根目錄，請將下方指令中的 `skills/agy-agent-platform/scripts/...`（以及步驟 5 的 `cloud-function/...`）替換為實際外掛安裝路徑 `<PLUGIN_DIR>/...`。
```bash
node skills/agy-agent-platform/scripts/check-env.mjs
```

根據檢查結果（`status` 與相關布林旗標）分流：
* **狀態 S：沙盒／權限／網路受限（`status` 為 `sandbox_or_permission_blocked` 或 `network_blocked`，或 `configAccessBlocked: true` / `networkBlocked: true`）**
  - **嚴禁誤判為「未安裝 `gcloud`」或「未綁定帳單」**。
  - 向使用者說明已偵測到的 `gcloudPath`、`gcloudVersion` 與受限原因（例如沙盒禁止存取 `gcloudConfigDir` 或沙盒無網路連線），並以非沙盒模式（請求使用者授權 `BypassSandbox: true`）重新執行預檢，或引導使用者於本機終端機執行。
* **狀態 E：已安裝但無法執行（`status` 為 `gcloud_broken`）**
  - 顯示 `gcloudPath` 與 `gcloudError`，協助排查 Python 環境（`CLOUDSDK_PYTHON`）或 SDK 安裝完整性；**不可誤導使用者重新安裝外掛已找到的系統工具**。
* **狀態 A：未安裝 gcloud CLI（`status` 為 `missing_gcloud`，`gcloudInstalled: false`）** → 進入 **步驟 2（安裝協助）**
* **狀態 B：已安裝但尚未登入帳號（`status` 為 `not_authenticated`）** → 進入 **步驟 3（帳號登入與綁定）**
* **狀態 C：已安裝且已登入（`status` 為 `no_project`、`billing_disabled`、`adc_missing`、`adc_mismatch` 或 `ready`）**
  - 若使用者已明確要求「重啟帳單／取消熔斷／解除 Spend Cap／暫停脈搏斷電／自費繼續執行」，直接進入 **進階模式：解除防護或重啟專案帳單**。
  - 若偵測到 `killSwitchFunctionDeployed: true`（或 `status` 為 `billing_disabled`），**必須先呼叫 `ask_question`** 讓使用者選擇本次操作模式：
    ```json
    {
      "questions": [
        {
          "question": "偵測到環境已設定雲端熔斷或帳單停用，請選擇本次要執行的操作模式：",
          "is_multi_select": false,
          "options": [
            "(Recommended) 新增或更新雲端防刷卡保護（自由勾選 Spend Cap／1–3 分鐘脈搏斷電／90% 預算熔斷）",
            "解除 Spend Cap 鎖定、暫停脈搏斷電，或重啟專案帳單並取消熔斷（自費繼續執行）"
          ]
        }
      ]
    }
    ```
    - 選擇前者 → 進入 **步驟 4（多選目標專案與雲端防護層）**。
    - 選擇後者 → 進入 **進階模式：解除防護或重啟專案帳單**。
  - 其餘情況直接進入 **步驟 4（多選目標專案與雲端防護層）**。

---

### 步驟 2：跨平台 gcloud 安裝協助（Windows & macOS）

向使用者說明偵測到的作業系統，並提供最佳安裝路徑：

#### 若為 Windows 平台：
1. **優先使用 winget 自動安裝**：
   ```powershell
   winget install -e --id Google.CloudSDK --accept-source-agreements --accept-package-agreements
   ```
2. **若無 winget**：引導下載官方安裝包 `https://dl.google.com/dl/cloudsdk/channels/rapid/GoogleCloudSDKInstaller.exe` 並完成安裝。
3. 安裝完成後驗證：`gcloud --version`（必要時以絕對路徑呼叫）。

#### 若為 macOS 平台：
1. **優先使用 Homebrew 安裝**：
   ```bash
   brew install --cask gcloud-cli
   ```
2. **若無 Homebrew**：使用官方 curl 腳本：
   ```bash
   curl https://sdk.cloud.google.com | bash
   exec -l $SHELL
   ```
3. 安裝完成後驗證：`gcloud --version`。

---

### 步驟 3：gcloud 帳號登入與 ADC 憑證綁定

向使用者說明即將開啟瀏覽器進行 Google 帳號授權：
1. **登入 Google 帳號**：
   ```bash
   gcloud auth login
   ```
2. **設定應用程式預設憑證 (ADC)**：
   ```bash
   gcloud auth application-default login --project=<PROJECT_ID>
   ```
3. 確認憑證檔案已正確生成於使用者目錄。

---

### 步驟 4：多選確認目標專案、自由勾選雲端防護層與參數

#### 4.1【強制第一批詢問】多選目標專案 ＋ 多選雲端防護層
- **目標專案必須多選且不得寫死模型版本**：
  - 問題 1 必須設定 `"is_multi_select": true`。
  - 問題 1 的 `question` 題幹必須固定寫為：`請選擇要設定 Agent Platform 90% 自動熔斷保護的目標 Google Cloud 專案`。
  - 題幹與選項中**嚴禁寫死特定模型版本**。
  - 依 `check-env.mjs` 偵測結果（`billingAccountProjects` 優先，若無則用 `accessibleProjects` 或 `currentProject`）動態填入各專案 ID 作為多選選項；若偵測到的專案少於 2 個，請補上 `"改於下方自訂輸入欄手動輸入其他專案 ID（多個專案以逗號分隔）"`。
- **雲端三層防護自由勾選（多選）**：
  - 問題 2 必須設定 `"is_multi_select": true`，讓使用者自由勾選任意 1–3 層（若需先簡要說明三層差異：Spend Cap 防指定服務數分鐘超支、Monitoring 脈搏斷電防 1–3 分鐘詞元／429 失控暴衝、90% 預算熔斷防跨日全服務總花費）。
  ```json
  {
    "questions": [
      {
        "question": "請選擇要設定 Agent Platform 90% 自動熔斷保護的目標 Google Cloud 專案",
        "is_multi_select": true,
        "options": [
          "<PROJECT_ID_1>",
          "<PROJECT_ID_2>"
        ]
      },
      {
        "question": "請選擇要為所選專案啟用的雲端防刷卡保護層（可複選任意組合）：",
        "is_multi_select": true,
        "options": [
          "(Recommended) Google 官方原生消費上限（Spend Cap）— 數分鐘內自動暫停超額服務新請求（Vertex AI / Gemini API / Cloud Run），免部署函式、自訂每月上限",
          "Cloud Monitoring 1–3 分鐘脈搏斷電 — 詞元暴衝或 HTTP 429 風暴時 1–3 分鐘自動拔除該專案帳單（需部署熔斷函式；正常重度批次可能誤觸）",
          "90% 抵免額雲端預算熔斷 — 追蹤多專案共用抵免額池與全部 GCP 服務跨日總兜底（需部署熔斷函式；具數小時遙測延遲）"
        ]
      }
    ]
  }
  ```

#### 4.2【強制第二批詢問】依勾選的防護層收集自訂金額與門檻（嚴禁猜測或硬編碼金額）
- ⚠️ **工具限制與防誤導規範**：`ask_question` 每個問題的 `options` 陣列**至少需 2 個非金額的功能性選項**（嚴禁傳入 `[]`，亦嚴禁列出硬編碼預設金額如 `500 TWD`、`1500 TWD`），請引導使用者於自訂輸入欄（Other / Write-in）直接輸入符合帳單幣別（`billingCurrency`）的純數字。
- 僅將**使用者已勾選之防護層**對應的問題放進本次 `ask_question` 陣列：
  - **若勾選「Google 官方原生消費上限（Spend Cap）」**，加入下列 2 題：
    ```json
    {
      "question": "請選擇要套用 Google 官方原生消費上限（Spend Cap）的目標服務（GCP 規範每筆上限限定單一專案 × 單一服務，腳本會自動逐一建立）：",
      "is_multi_select": true,
      "options": [
        "(Recommended) Vertex AI / Agent Platform (vertex-ai)",
        "Gemini API (gemini-api)",
        "Cloud Run (cloud-run)",
        "Cloud Run functions (cloud-run-functions)"
      ]
    },
    {
      "question": "請於下方自訂輸入欄（Other / Write-in）直接輸入每項服務每月的官方消費上限（Spend Cap）金額（純數字，與帳單幣別 <billingCurrency> 相符；觸及上限後數分鐘內會自動暫停該服務新請求，每月 1 號自動重置）：",
      "is_multi_select": false,
      "options": [
        "我還不確定每月上限金額，請先說明 Spend Cap 運作與估價方式",
        "略過本次 Spend Cap 設定"
      ]
    }
    ```
  - **若勾選「Cloud Monitoring 1–3 分鐘脈搏斷電」**，加入下列 1 題（同時提醒：重度合法批次可能觸發拔帳單，且 GCP 預告 Alerting Policy 最快自 2027/09/01 起微額計費）：
    ```json
    {
      "question": "請選擇 Cloud Monitoring 1–3 分鐘脈搏斷電的觸發門檻（以 5 分鐘累計計算；如需自訂可於自訂輸入欄輸入，例如「詞元 1000000、429 30次」）：",
      "is_multi_select": false,
      "options": [
        "(Recommended) 使用預設安全門檻 — 每 5 分鐘 Vertex AI 超過 2,000,000 詞元 或 HTTP 429 超過 50 次即拔除該專案帳單",
        "使用較嚴格門檻 — 每 5 分鐘 Vertex AI 超過 500,000 詞元 或 HTTP 429 超過 20 次即拔除該專案帳單"
      ]
    }
    ```
  - **若勾選「90% 抵免額雲端預算熔斷」**，加入下列 2 題（並說明 `custom` 從設定當日起算可排除歷史已用抵免額、`exclude-all-credits` 追蹤抵免前原始花費、同帳單多筆抵免額會自動無縫切換）：
    ```json
    {
      "question": "請於下方自訂輸入欄（Other / Write-in）直接輸入您在 Google Cloud「帳單 > 抵免額 (Credits)」中目前剩餘可用抵免額加總後的總金額（請直接輸入與帳單幣別相符的純數字，例如 10 或 1300；系統將於後續消耗達 90% 時自動斷電解綁）：",
      "is_multi_select": false,
      "options": [
        "我還不清楚抵免額總額，請先指引我至 Google Cloud 控制台查詢",
        "暫不設定或略過 90% 雲端自動熔斷預算"
      ]
    },
    {
      "question": "請選擇 90% 抵免額預算的計算起點與週期：",
      "is_multi_select": false,
      "options": [
        "(Recommended) 從今日起算 (custom / --start-date) — 僅追蹤今日起之新增消耗，排除過去已用完之歷史抵免額",
        "每月重置 (month) — 每月 1 號歸零重算，適合每月固定發放且當月尚無歷史消耗之抵免額"
      ]
    }
    ```

#### 4.3 為所選目標專案啟用 Agent Platform 必要 API 與對齊本機設定
- 若本機尚未設定預設專案或需對齊主要目標／控制專案：
  ```bash
  gcloud config set project <PROJECT_ID>
  ```
- 為勾選的每一個目標專案啟用 Agent Platform 必要之雲端 API：
  ```bash
  gcloud services enable aiplatform.googleapis.com cloudaicompanion.googleapis.com generativelanguage.googleapis.com agentregistry.googleapis.com geminicloudassist.googleapis.com --project=<TARGET_PROJECT_ID>
  ```
- 若 `check-env.mjs` 顯示 `adc_missing` 或 `adc_mismatch`，請引導使用者於本機執行：
  ```bash
  gcloud auth application-default login --project=<PROJECT_ID>
  ```

---

### 步驟 5：依勾選組合部署雲端防護（支援全部 7 種排列組合）

僅執行使用者在步驟 4 勾選的對應子步驟：

#### 5A. 部署 Google 官方原生消費上限（`Spend Cap`）
若使用者勾選了 **Spend Cap** 且已確認上限金額與目標服務（可為單一或多專案 × 單一或多服務）：
```bash
node skills/agy-agent-platform/scripts/spend-cap.mjs --target-projects=<TARGET_PROJECT_1>,<TARGET_PROJECT_2> --services=<vertex-ai,gemini-api,...> --amount=<USER_CONFIRMED_MONTHLY_CAP>
```
- 腳本會直接呼叫 Cloud Billing Budgets REST API v1（自動對齊帳單幣別、固定 `MONTH` 與 `EXCLUDE_ALL_CREDITS`、設定官方規範的 `50% / 80% / 100%` 門檻與 `enableProjectLevelRecipients: true`），對每個「專案 × 服務」冪等建立或更新 Spend Cap。
- 若需檢視目前設定與狀態（`CONFIGURED` / `ENFORCED` / `AWAITING_NEXT_PERIOD`）：
  ```bash
  node skills/agy-agent-platform/scripts/spend-cap.mjs --list --target-projects=<TARGET_PROJECT_1>,<TARGET_PROJECT_2>
  ```

#### 5B. 部署 Cloud Run 熔斷函式（`billing-kill-switch-fn`）與 90% 共用預算
只要使用者勾選了 **「Cloud Monitoring 1–3 分鐘脈搏斷電」** 或 **「90% 抵免額雲端預算熔斷」** 任一項，皆需部署支援雙警報格式（Budget ＋ Monitoring Schema 1.2）的 `billing-kill-switch-fn` 與 IAM 解綁權限：
- **情境 1：勾選了「90% 抵免額雲端預算熔斷」（不論是否同時勾選脈搏斷電）**：
  執行完整 `setup-killswitch.mjs`（會自動建立 Pub/Sub、部署／更新最新 `billing-kill-switch-fn`、綁定全專案 IAM 權限，並建立或更新共用 90% 預算）：
  ```bash
  node skills/agy-agent-platform/scripts/setup-killswitch.mjs --target-projects=<TARGET_PROJECT_1>,<TARGET_PROJECT_2> --control-project=<CONTROL_PROJECT_ID> --amount=<USER_CONFIRMED_AMOUNT> --period=<custom|month>
  ```
  （亦可使用平台腳本 `bash cloud-function/deploy.sh` 或 `powershell -File "cloud-function/deploy.ps1"` 單獨部署函式；若需覆寫完全不相交之舊預算目標清單，依提示加上 `--sync-targets`。）
- **情境 2：僅勾選「Cloud Monitoring 1–3 分鐘脈搏斷電」，未勾選「90% 預算熔斷」**：
  使用 `--deploy-function-only` 僅部署 Pub/Sub 主題、`billing-kill-switch-fn` 與 IAM 權限（不建立 90% 預算、不需 `--amount`）：
  ```bash
  node skills/agy-agent-platform/scripts/setup-killswitch.mjs --deploy-function-only --target-projects=<TARGET_PROJECT_1>,<TARGET_PROJECT_2> --control-project=<CONTROL_PROJECT_ID>
  ```
- **執行安全演練測試（Dry-Run Verification）**：
  發送 `{"dryRun": true}` 至 Pub/Sub，驗證函式版本（`SOURCE_HASH`）與全部受保護專案之 Cloud Billing API 權限（不會實際拔除帳單）：
  ```bash
  node skills/agy-agent-platform/scripts/setup-killswitch.mjs --control-project=<CONTROL_PROJECT_ID> --target-projects=<TARGET_PROJECT_1>,<TARGET_PROJECT_2> --dry-run-test
  ```

#### 5C. 部署 `Cloud Monitoring` 1–3 分鐘脈搏斷電
若使用者勾選了 **Cloud Monitoring 1–3 分鐘脈搏斷電**，在完成 5B 函式部署後執行：
```bash
node skills/agy-agent-platform/scripts/monitoring-guard.mjs --target-projects=<TARGET_PROJECT_1>,<TARGET_PROJECT_2> --control-project=<CONTROL_PROJECT_ID> --token-threshold=<2000000> --rate-limit-threshold=<50>
```
- 腳本直接呼叫 Cloud Monitoring API v3（免裝 `gcloud beta` 元件），依安全順序對各目標專案啟用 `monitoring.googleapis.com` → 建立／重用 Pub/Sub 通知通道（自動佈建 `gcp-sa-monitoring-notification` 服務代理）→ 授予該服務代理主題 `roles/pubsub.publisher` → 冪等建立採 `REDUCE_SUM` 的詞元暴衝與 HTTP 429 風暴警報。
- 當某個目標專案觸發 `open` 事件時，`billing-kill-switch-fn` 預設僅精準解除**該失控專案**的帳單（白名單保護、不誤殺其他正常專案），且絕不會在事件 `closed` 復原時二度拔電。

---

### 步驟 6：補齊即時防爆配額（Quota）上限、切換 Antigravity 專案與完成提醒

1. **【強烈建議】補齊即時防爆配額（Quota）上限、清理裸奔專案與執行上雲前健檢**：
   - 向使用者整理完整的防線分工：**上雲前 `cost-audit` 靜態掃描** ＋ **本機 `PreToolUse` 四大類安檢門** ＋ **GCP `Vertex AI API` 配額（Quota）硬煞車** ＋ **雲端三層可選防護（官方 `Spend Cap` ／ `Cloud Monitoring` 1–3 分鐘脈搏斷電 ／ 90% 預算總兜底）**。
   - 直接從 `check-env.mjs` 的 `quotaConsoleUrls` 列出各專案之配額直達網址（`https://console.cloud.google.com/iam-admin/quotas?project=<TARGET_PROJECT_ID>`），引導於 `Vertex AI API`（`aiplatform.googleapis.com`）調降每分鐘請求數或詞元數上限。
   - 若 `check-env.mjs` 回報 `unprotectedBillingProjects` 非空，主動提醒使用者將使用中專案納入保護，或將閒置專案執行 `gcloud billing projects unlink <IDLE_PROJECT_ID>` 解除綁定。
   - 告知使用者：本外掛同時已啟用本機 **`cost-guard` `PreToolUse` 四大類通用費用掛鉤**，且未來於任何專案開發或上雲前皆可執行 `/antigravity-agent-platform:cost-audit` 進行 0-LLM 靜態成本掃描。
2. **在 Antigravity 切換至 GCP 專案（隨用即付模式）**：
   - 若在 **Antigravity CLI（`agy`）** 中原先使用個人訂閱登入，可先輸入 `/logout` 登出，再重新登入並切換至上述已受保護的 GCP 專案（或執行 `agy --project <PROJECT_ID>`）。
   - 在 **Antigravity 2.0 桌面版與 IDE** 中，直接於專案選擇器選取受保護的 `<PROJECT_ID>` 即可，無須手動產生 API 金鑰。
3. **安全復原提醒**：
   - 若日後觸發 **Spend Cap 鎖定**：服務新請求會暫停但資料不刪除，下個月 1 號自動恢復；如需當月立刻恢復可透過 `spend-cap.mjs --lift` 解除。
   - 若日後觸發 **脈搏斷電或 90% 熔斷**（`403 Billing disabled`）：確認原因已排除且確認額度／自費意願後，可透過下方「進階模式」恢復帳單並管理警報。

---

### 進階模式：解除防護或重啟專案帳單（自費繼續執行）

當使用者明確要求解除官方 `Spend Cap` 鎖定、暫停／刪除 `Cloud Monitoring` 脈搏斷電、或重啟專案帳單並取消 90% 熔斷（改為自費執行）時，依以下步驟執行：

1. **執行預檢取得受保護與可用專案清單**：
   執行 `node skills/agy-agent-platform/scripts/check-env.mjs`（若受沙盒阻擋則以非沙盒模式重檢），取得 `killSwitchProtectedProjects`、`billingAccountProjects`、`accessibleProjects`、`billingAccountId`、`openBillingAccounts` 與 `currentProject`。合併專案清單作為多選候選（優先列出 `killSwitchProtectedProjects`）。

2. **【強制詢問】確認解除類型、多選目標專案與自費風險**：
   - 呼叫 `ask_question` 讓使用者多選目標專案（`"is_multi_select": true`）、選擇欲執行的解除項目（可複選），並**強制附上自費風險確認單選題**：
   ```json
   {
     "questions": [
       {
         "question": "請選擇要解除保護或重啟帳單的 Google Cloud 專案",
         "is_multi_select": true,
         "options": [
           "<PROJECT_ID_1>",
           "<PROJECT_ID_2>"
         ]
       },
       {
         "question": "請選擇要執行的解除或復原動作（可複選）：",
         "is_multi_select": true,
         "options": [
           "(Recommended) 重啟專案帳單並取消 90% 雲端熔斷保護（自費繼續執行）",
           "解除 Google 官方原生 Spend Cap 當月鎖定（將 inputState 設為 AWAITING_NEXT_PERIOD）",
           "暫停或刪除 Cloud Monitoring 1–3 分鐘脈搏斷電警報（避免合法重度批次誤拔帳單）"
         ]
       },
       {
         "question": "請確認您已知悉：解除保護或重新連結帳單後，所選專案若超過剩餘抵免額將直接由綁定帳單帳戶自費扣款，是否繼續執行？",
         "is_multi_select": false,
         "options": [
           "(Recommended) 確認已知悉自費風險，立即執行上述解除／復原動作",
           "取消操作，維持現有雲端防刷卡保護"
         ]
       }
     ]
   }
   ```
   （若 `billingAccountId` 為空且 `openBillingAccounts` 有超過 1 個開放帳單帳戶，請於同一批加入帳單帳戶單選題。）

3. **依確認結果執行對應復原腳本**：
   - 若使用者選擇取消操作，立即停止並維持現有保護。
   - **解除官方 `Spend Cap` 鎖定**（當月恢復服務，通常約 1 小時內生效，下個曆月自動重啟上限）：
     ```bash
     node skills/agy-agent-platform/scripts/spend-cap.mjs --lift --target-projects=<PROJECT_1>,<PROJECT_2> --billing-account=<BILLING_ACCOUNT_ID>
     ```
     （若要徹底移除而非僅當月解除，改用 `--delete --force-lift-first`。）
   - **暫停或刪除 `Cloud Monitoring` 脈搏斷電警報**（暫停用 `--disable`，刪除用 `--delete`）：
     ```bash
     node skills/agy-agent-platform/scripts/monitoring-guard.mjs --disable --target-projects=<PROJECT_1>,<PROJECT_2>
     ```
   - **重啟指定專案帳單並取消 90% 熔斷**（先撤銷拔電 IAM 再重連帳單，並精準更新／刪除預算與熔斷函式）：
     ```bash
     node skills/agy-agent-platform/scripts/setup-killswitch.mjs --resume-billing --target-projects=<PROJECT_1>,<PROJECT_2> --control-project=<CONTROL_PROJECT_ID> --billing-account=<BILLING_ACCOUNT_ID>
     ```
     （若 `billingAccountId` 為空且本機僅有一個開放中的帳單帳戶，請省略 `--billing-account` 旗標由腳本自動偵測，切勿傳入空的 `--billing-account=`。）

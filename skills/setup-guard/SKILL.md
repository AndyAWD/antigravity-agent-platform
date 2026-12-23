---
name: setup-guard
description: 智慧偵測並協助安裝/綁定 gcloud CLI (支援 Windows 與 macOS)，以帳單帳戶為核心提供三段式互動設定流程（選擇帳單帳戶 → 複選全面設定／連線專案／斷開專案 → 依選擇調整與選配防護清理），涵蓋 Agent Platform 認證、Vertex AI 配額硬煞車（Cloud Quotas REST API v1）、三層雲端防刷卡（Spend Cap、Cloud Monitoring 1–3 分鐘脈搏斷電、90% 抵免額熔斷）與費用異常偵測。當使用者輸入 /antigravity-agent-platform:setup-guard 或要求設定 Agent Platform、管理帳單帳戶連線／斷開專案、設定或解除防刷卡保護與配額上限時觸發。
---

# Agent Platform Setup & Billing Account Guard

本技能在跨平台環境（Windows / macOS / Linux）下完成 `gcloud` 檢查與認證，並以**帳單帳戶（Billing Account）三段式互動流程**管理專案連線／斷開與**三層可自由組合的雲端防刷卡機制**：
1. **快警報 2 — 官方原生消費上限（`Spend Cap`）**：免部署函式，達預估毛額 100% 時數分鐘內暫停超額服務（Vertex AI / Gemini API / Cloud Run / Cloud Run functions）新請求，不刪資料、每月重置。
2. **快警報 1 — `Cloud Monitoring` 1–3 分鐘脈搏斷電**：監控 5 分鐘 Vertex AI 詞元暴衝與 HTTP `429` 風暴，1–3 分鐘內透過 Pub/Sub 精準拔除失控專案帳單。
3. **慢警報總兜底 — 90% 抵免額雲端自動熔斷**：追蹤多專案共用抵免額池與全部 GCP 服務累計用量，達 90% 批次解除受保護專案帳單。
4. **即時硬煞車 — Vertex AI 配額上限（`quota-guard.mjs`）**：透過 Cloud Quotas REST API v1（免裝 `gcloud beta`）下調 `aiplatform.googleapis.com` 每分鐘請求與詞元上限，超限當下回傳 `HTTP 429` 拒收。

## ⚠️ References 參照指引
- [`references/install-gcloud.md`](references/install-gcloud.md) — 跨平台安裝與認證詳細指令
- [`references/agent-platform-setup.md`](references/agent-platform-setup.md) — Agent Platform 認證與專案切換
- [`references/billing-guard.md`](references/billing-guard.md) — 多層雲端防刷卡、配額上限、費用異常偵測與復原指南

---

## 🔄 核心作業流程

### 步驟 0：免責宣告
向使用者說明：
> ⚠️ **免責與風險警告**：本流程將協助管理帳單帳戶專案連結與多層雲端防刷卡保護（`Spend Cap`、`Cloud Monitoring` 脈搏斷電、90% 預算熔斷），並引導補齊 Vertex AI 配額上限與費用異常偵測（Cost Anomaly Detection）。因 GCP API 未開放讀取促銷抵免額餘額，且 `Spend Cap` **不會中斷進行中請求（in-flight requests）**並具短暫回報延遲，標準預算亦有數小時遙測延遲，請務必預留緩衝金額並定期至 Console（帳單 > 抵免額 / 異常狀況）檢視。本外掛僅供輔助防護，**對任何超額費用或信用卡扣款概不負責**。

### 步驟 1：跨平台環境預檢
> 💡 非外掛根目錄時請將腳本與 `cloud-function/` 路徑替換為 `<PLUGIN_DIR>/...`。
```bash
node skills/setup-guard/scripts/check-env.mjs
```
依 `status` 與旗標分流：
* **狀態 S（`sandbox_or_permission_blocked` / `network_blocked` 或 `configAccessBlocked` / `networkBlocked`）**：**嚴禁誤判為未安裝或未綁帳單**；說明 `gcloudPath`、`gcloudVersion` 與受限原因後，改以非沙盒（`BypassSandbox: true`）或本機終端機重檢。
* **狀態 E（`gcloud_broken`）**：顯示 `gcloudPath` 與 `gcloudError`，協助排查 `CLOUDSDK_PYTHON` 或 SDK 完整性，不可誤導重裝。
* **狀態 A（`missing_gcloud`）** → **步驟 2**；**狀態 B（`not_authenticated`）** → **步驟 3**。
* **狀態 C（已安裝且已登入）** → 進入 **步驟 4（三段式帳單帳戶互動流程）**。

### 步驟 2：跨平台 gcloud 安裝（詳見 [`references/install-gcloud.md`](references/install-gcloud.md)）
- **Windows**：優先 `winget install -e --id Google.CloudSDK --accept-source-agreements --accept-package-agreements`；無 winget 則下載 `GoogleCloudSDKInstaller.exe`。
- **macOS**：優先 `brew install --cask gcloud-cli`；無 Homebrew 則執行 `curl https://sdk.cloud.google.com | bash && exec -l $SHELL`。
- 安裝後以 `gcloud --version` 驗證。

### 步驟 3：gcloud 帳號登入與 ADC 綁定
```bash
gcloud auth login
gcloud auth application-default login --project=<PROJECT_ID>
```

---

### 步驟 4：三段式帳單帳戶 `ask_question` 互動流程

#### 4.1【第一次對話】選擇要設定的帳單帳戶（單選）
- 依 `check-env.mjs` 取得的 `openBillingAccounts` 動態產生選項（格式 `<ACCOUNT_ID> — <DISPLAY_NAME> (<CURRENCY>)`，將目前預設專案綁定的帳單帳戶置於首位加 `(Recommended)`）。
- 若僅偵測到 0 或 1 個開放帳單帳戶，務必補上輔助選項確保 `options` 至少 2 項（嚴禁傳入空陣列）。
```json
{
  "questions": [
    {
      "question": "請選擇本次要設定或管理的 Google Cloud 帳單帳戶：",
      "is_multi_select": false,
      "options": [
        "(Recommended) <BILLING_ACCOUNT_1> — <DISPLAY_NAME_1> (<CURRENCY_1>)",
        "<BILLING_ACCOUNT_2> — <DISPLAY_NAME_2> (<CURRENCY_2>)"
      ]
    }
  ]
}
```
- 取得使用者選定的 `<BILLING_ACCOUNT_ID>` 後，若與初次預檢的 `selectedBillingAccountId` 不同，立刻執行以下指令同步該帳單帳戶的 `billingAccountProjects`（已連線專案）、`unlinkedProjects`（未連線專案）、`billingCurrency` 與 `anomalyConsoleUrl`：
  ```bash
  node skills/setup-guard/scripts/check-env.mjs --billing-account=<BILLING_ACCOUNT_ID>
  ```

#### 4.2【第二次對話】選擇針對此帳單帳戶要執行的操作（可複選）
- 先簡要列出該帳單帳戶目前的「已連線專案（含現有防護標籤摘要）」與「尚未連線到此帳單帳戶的專案數」，再呼叫 `ask_question`（**必須設定 `"is_multi_select": true`**）：
```json
{
  "questions": [
    {
      "question": "請選擇要針對帳單帳戶 <BILLING_ACCOUNT_ID> 執行的項目（可複選，可單選一項或同時組合）：",
      "is_multi_select": true,
      "options": [
        "(Recommended) 1. 使用這個 skills 進行全面設定（設定／更新三層雲端防刷卡、開通 API、配額與費用異常偵測；或解除既有防護）",
        "2. 這個帳單帳戶要連線的專案（將指定 GCP 專案連結到此帳單帳戶）",
        "3. 這個帳單帳戶要斷開的專案（解除指定 GCP 專案與此帳單帳戶的連結）"
      ]
    }
  ]
}
```
- **空帳單帳戶防呆規則**：`Spend Cap`、`Cloud Monitoring` 脈搏斷電與 90% 熔斷函式皆須依附已連線專案，無法對 0 個已連線專案的空白帳單帳戶單獨設定。若該帳單帳戶目前為 0 個已連線專案且使用者只勾選「選項 1」，須明確說明此技術限制，並在 4.3【第三次對話】自動補上「選項 2（選擇要連線到此帳單帳戶的專案）」題組，完成連線後再接續全面設定。

#### 4.3【第三次對話】依第二次對話勾選項目動態組合調整選項
僅將本次勾選項目對應的問題放進同一批 `ask_question`（候選專案若少於 2 個，補上 `"改於下方自訂輸入欄手動輸入專案 ID（多個以逗號分隔）"`；題幹與選項嚴禁寫死特定模型版本）：

- **A. 若勾選「3. 要斷開的專案」**（需該帳單下已有已連線專案；若無則說明無可斷開專案）：
  ```json
  {
    "question": "請選擇要與帳單帳戶 <BILLING_ACCOUNT_ID> 斷開連結的 Google Cloud 專案：",
    "is_multi_select": true,
    "options": ["<LINKED_PROJECT_1>", "<LINKED_PROJECT_2>"]
  },
  {
    "question": "斷開上述專案與帳單帳戶的連結時，是否要同時清理這些專案於此帳單下的防刷卡保護設定（Spend Cap、Cloud Monitoring 脈搏斷電、90% 預算過濾與專案標籤）？",
    "is_multi_select": false,
    "options": [
      "(Recommended) 是，斷開帳單並同步清理既有防刷卡保護設定（--cleanup-guards）",
      "否，僅斷開帳單連結（gcloud billing projects unlink），保留既有設定不動"
    ]
  }
  ```

- **B. 若勾選「2. 要連線的專案」**（或空帳單選了選項 1）：
  ```json
  {
    "question": "請選擇要連線至帳單帳戶 <BILLING_ACCOUNT_ID> 的 Google Cloud 專案：",
    "is_multi_select": true,
    "options": ["<UNLINKED_PROJECT_1>", "<UNLINKED_PROJECT_2>"]
  },
  {
    "question": "請確認您已知悉：將所選專案連線至帳單帳戶 <BILLING_ACCOUNT_ID> 後，該專案產生的雲端用量將計入此帳單帳戶（超出抵免額將自費扣款），是否繼續連線？",
    "is_multi_select": false,
    "options": [
      "(Recommended) 確認已知悉計費風險，將所選專案連線至此帳單帳戶",
      "取消連線專案操作"
    ]
  }
  ```

- **C. 若勾選「1. 使用這個 skills 進行全面設定」**：
  - 候選專案清單為該帳單帳戶已連線專案（若同時勾選選項 2，可於提示中註明「本次新連線專案將一併納管」；若同時勾選選項 3，不應納入本次要斷開的專案）。
  ```json
  {
    "question": "請選擇要進行全面設定與防刷卡保護的目標 Google Cloud 專案：",
    "is_multi_select": true,
    "options": ["<TARGET_PROJECT_1>", "<TARGET_PROJECT_2>"]
  },
  {
    "question": "請選擇要為所選專案執行的全面設定項目（可複選）：",
    "is_multi_select": true,
    "options": [
      "(Recommended) Google 官方原生消費上限（Spend Cap）— 數分鐘內自動暫停超額服務新請求（免部署函式）",
      "Cloud Monitoring 1–3 分鐘脈搏斷電 — 詞元暴衝或 HTTP 429 風暴時拔除該專案帳單（需部署熔斷函式）",
      "90% 抵免額雲端預算熔斷 — 追蹤多專案共用抵免額池與全部 GCP 服務跨日兜底（需部署熔斷函式）",
      "Vertex AI 配額硬煞車（Quota Cap）— 下調 aiplatform.googleapis.com 每分鐘請求／詞元上限，超限當下回傳 429 拒收（免裝 beta 元件）",
      "解除既有防護 — 解除 Spend Cap 鎖定、暫停／刪除脈搏斷電、重設 Vertex AI 配額硬煞車，或取消 90% 熔斷自費繼續執行"
    ]
  }
  ```

#### 4.4【補充參數詢問】僅於勾選「選項 1」需自訂金額／門檻／解除確認時觸發
⚠️ **防誤導硬性規範**：嚴禁猜測或硬編碼任何預設金額選項（如 `500 TWD`），每個金額題的 `options` 必須提供至少 2 個**非金額功能性選項**，引導使用者於自訂輸入欄（Other / Write-in）輸入符合帳單幣別 `<billingCurrency>` 的純數字。僅放進已勾選項目對應之問題：
- **勾選 Spend Cap**：
  1. 目標服務（`is_multi_select: true`）：`"(Recommended) Vertex AI / Agent Platform (vertex-ai)"`、`"Gemini API (gemini-api)"`、`"Cloud Run (cloud-run)"`、`"Cloud Run functions (cloud-run-functions)"`。
  2. 每月上限金額（`is_multi_select: false`）：題幹引導於自訂輸入欄輸入純數字（幣別 `<billingCurrency>`），並提醒達 100% 預估毛額暫停新請求但**不中斷進行中請求且有短暫回報延遲，建議預留安全緩衝**；選項：`["我還不確定每月上限金額，請先說明 Spend Cap 運作與估價方式", "略過本次 Spend Cap 設定"]`。
- **勾選 Cloud Monitoring 脈搏斷電**：
  - 門檻（`is_multi_select: false`，提醒重度批次可能誤觸且 2027/09/01 起微額計費）：選項：`["(Recommended) 使用預設門檻 — 每 5 分鐘 Vertex AI > 2,000,000 詞元或 HTTP 429 > 50 次", "使用較嚴格門檻 — 每 5 分鐘 Vertex AI > 500,000 詞元或 HTTP 429 > 20 次"]`（自訂可由 Write-in 輸入）。
- **勾選 90% 抵免額預算熔斷**：
  1. 剩餘可用抵免額總金額（`is_multi_select: false`）：題幹引導於自訂輸入欄輸入純數字；選項：`["我還不清楚抵免額總額，請先指引我至 Google Cloud 控制台查詢", "略過 90% 雲端自動熔斷預算"]`。
  2. 計算週期（`is_multi_select: false`）：選項：`["(Recommended) 從今日起算 (custom / --start-date) — 排除過去已用完之歷史抵免額", "每月重置 (month) — 每月 1 號歸零重算"]`。
- **勾選 Vertex AI 配額硬煞車（Quota Cap）**：
  - 門檻組合（`is_multi_select: false`，註明不寫死模型版本、全區域生效、自訂值或 `--region` 可於自訂輸入欄填寫，且提醒採用 Dynamic Shared Quota（DSQ）之模型不套用靜態上限）：選項：`["(Recommended) 預設安全模式 (balanced) — eval 60 / online-pred 120 / gen 60 RPM、input 500k TPM", "個人嚴格防爆 (strict) — eval 30 / online-pred 60 / gen 30 RPM、input 250k TPM"]`。
- **勾選解除既有防護**：
  1. 解除動作（`is_multi_select: true`）：`["(Recommended) 重啟專案帳單並取消 90% 雲端熔斷（自費繼續）", "解除 Spend Cap 當月鎖定（AWAITING_NEXT_PERIOD）", "暫停或刪除 Cloud Monitoring 脈搏斷電警報", "重設 Vertex AI 配額硬煞車回預設值（quota-guard.mjs --reset）"]`。
  2. **自費風險確認（強制單選）**：`question: "請確認您已知悉：解除保護或重新連結帳單後，所選專案若超過剩餘抵免額將直接由綁定帳單帳戶自費扣款，是否繼續執行？"`；選項：`["(Recommended) 確認已知悉自費風險，立即執行", "取消操作，維持現有保護"]`。

---

### 步驟 5：依安全順序執行已確認的操作

必須嚴格依照 **「先斷開 → 再連線 → 最後全面設定／解除防護」** 順序執行，確保配額專案與受保護目標清單一致：

#### 5A. 執行「3. 斷開專案」（若勾選）
- 若選擇**同步清理既有防護**（先清 Spend Cap、脈搏警報與 90% 預算過濾／IAM，最後壓軸斷開控制專案帳單）：
  ```bash
  node skills/setup-guard/scripts/billing-projects.mjs --unlink --billing-account=<BILLING_ACCOUNT_ID> --target-projects=<UNLINK_P1>,<UNLINK_P2> --cleanup-guards --control-project=<CONTROL_PROJECT_ID>
  ```
- 若選擇**僅斷開帳單連結**（保留既有設定不動）：
  ```bash
  node skills/setup-guard/scripts/billing-projects.mjs --unlink --billing-account=<BILLING_ACCOUNT_ID> --target-projects=<UNLINK_P1>,<UNLINK_P2>
  ```

#### 5B. 執行「2. 連線專案」（若勾選且確認風險）
```bash
node skills/setup-guard/scripts/billing-projects.mjs --link --billing-account=<BILLING_ACCOUNT_ID> --target-projects=<LINK_P1>,<LINK_P2>
```

#### 5C. 執行「1. 使用這個 skills 進行全面設定」（若勾選）
1. **啟用 Agent Platform 必要 API 與對齊本機設定**（對每個目標專案執行）：
   ```bash
   gcloud config set project <PRIMARY_PROJECT_ID>
   gcloud services enable aiplatform.googleapis.com cloudaicompanion.googleapis.com generativelanguage.googleapis.com agentregistry.googleapis.com geminicloudassist.googleapis.com --project=<TARGET_PROJECT_ID>
   ```
   （若 `adc_missing` 或 `adc_mismatch`，引導執行 `gcloud auth application-default login --project=<PRIMARY_PROJECT_ID>`。）
2. **部署官方原生 `Spend Cap`**（若勾選）：
   ```bash
   node skills/setup-guard/scripts/spend-cap.mjs --billing-account=<BILLING_ACCOUNT_ID> --target-projects=<P1>,<P2> --services=<vertex-ai,...> --amount=<USER_AMOUNT>
   ```
   （檢視狀態用 `--list`；解除當月鎖定用 `--lift`；徹底移除用 `--delete --force-lift-first`。）
3. **部署熔斷函式（`billing-kill-switch-fn`）與 90% 共用預算**（勾選 90% 熔斷或脈搏斷電任一項即須部署）：
   - 有勾選 90% 預算熔斷：
     ```bash
     node skills/setup-guard/scripts/setup-killswitch.mjs --billing-account=<BILLING_ACCOUNT_ID> --target-projects=<P1>,<P2> --control-project=<CONTROL_PROJECT_ID> --amount=<USER_AMOUNT> --period=<custom|month>
     ```
   - 僅勾選脈搏斷電、未勾選 90% 預算：
     ```bash
     node skills/setup-guard/scripts/setup-killswitch.mjs --deploy-function-only --billing-account=<BILLING_ACCOUNT_ID> --target-projects=<P1>,<P2> --control-project=<CONTROL_PROJECT_ID>
     ```
   - 安全演練驗證（不拔除帳單）：
     ```bash
     node skills/setup-guard/scripts/setup-killswitch.mjs --control-project=<CONTROL_PROJECT_ID> --target-projects=<P1>,<P2> --dry-run-test
     ```
4. **部署 `Cloud Monitoring` 1–3 分鐘脈搏斷電**（若勾選，完成函式部署後執行）：
   ```bash
   node skills/setup-guard/scripts/monitoring-guard.mjs --target-projects=<P1>,<P2> --control-project=<CONTROL_PROJECT_ID> --token-threshold=<2000000> --rate-limit-threshold=<50>
   ```
   （暫停用 `--disable`、重啟用 `--enable`、刪除用 `--delete`。）
5. **設定 Vertex AI 配額硬煞車（Quota Cap）**（若勾選；先 `--validate-only` 預檢再正式套用）：
   ```bash
   node skills/setup-guard/scripts/quota-guard.mjs --target-projects=<P1>,<P2> --preset=<balanced|strict> --validate-only
   node skills/setup-guard/scripts/quota-guard.mjs --target-projects=<P1>,<P2> --preset=<balanced|strict>
   ```
   （檢視受管配額用 `--list`、查可調定義用 `--list-infos`、還原預設用 `--reset`；可加 `--region=<REGION>` 或單項覆寫如 `--eval-rpm=60`。）
6. **執行解除既有防護**（僅於使用者確認自費風險後執行）：
   - 解除 Spend Cap：`spend-cap.mjs --lift --billing-account=<BILLING_ACCOUNT_ID> --target-projects=<P1>,<P2>`
   - 暫停／刪除脈搏斷電：`monitoring-guard.mjs --disable --target-projects=<P1>,<P2>`（或 `--delete`）
   - 重設 Vertex AI 配額硬煞車：`quota-guard.mjs --reset --target-projects=<P1>,<P2>`
   - 重啟帳單並取消 90% 熔斷：`setup-killswitch.mjs --resume-billing --billing-account=<BILLING_ACCOUNT_ID> --target-projects=<P1>,<P2> --control-project=<CONTROL_PROJECT_ID>`

---

### 步驟 6：補齊配額上限、費用異常偵測、切換專案與完成提醒
1. **Vertex AI 配額硬煞車（RPM / TPM）**：可透過 `skills/setup-guard/scripts/quota-guard.mjs`（Cloud Quotas REST API v1，免裝 `beta` 元件）自動設定與還原；同時列出 `check-env.mjs` 的 `quotaConsoleUrls`，供於網頁檢視或調整 DSQ／單模型細節（詳見 [`references/billing-guard.md`](references/billing-guard.md)）。
2. **費用異常偵測（Cost Anomaly Detection）**：列出 `anomalyConsoleUrl`（`https://console.cloud.google.com/billing/<BILLING_ACCOUNT_ID>/anomalies`），引導檢查「各服務（早期信號）」之 Vertex AI / Gemini API 異常（20–40 分鐘）並於 `Manage anomalies` 確認通知開啟。
3. **應用程式層級護欄**：提醒於評估／批次腳本落實最大酬載檢查（追蹤檔 `<= 100 KB`、單工具 `<= 24,000` 字元）、嚴格重試上限（`<= 3` 次＋有上限指數退避），並禁止重試 `400`/`401`/`403`/`BILLING_DISABLED`/硬配額等不可重試限制。
4. **裸奔專案與 Antigravity 切換**：若 `unprotectedBillingProjects` 非空，提醒納管或於本流程選擇「3. 斷開專案」；`agy` CLI 可用 `/logout` 或 `agy --project <PROJECT_ID>` 切換，Antigravity 2.0 桌面版／IDE 直接於專案選擇器選取受保護專案即可。

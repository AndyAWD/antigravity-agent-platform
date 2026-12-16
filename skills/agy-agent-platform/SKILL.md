---
name: antigravity-agent-platform:agy-agent-platform
description: 智慧偵測並協助安裝/綁定 gcloud CLI (支援 Windows 與 macOS)，設定 Agent Platform 認證模式，一鍵部署支援多專案共用保護的 90% 抵免額雲端自動熔斷防刷卡機制，並支援多選指定專案重啟帳單與取消熔斷（自費繼續執行）。當使用者輸入 /antigravity-agent-platform:agy-agent-platform 或要求設定 Agent Platform、檢查 gcloud 環境、設定抵免額 90% 熔斷防刷卡、或重啟專案帳單／取消熔斷／自費繼續執行時觸發。
---

# Agent Platform Setup with 90% Billing Guard

本技能引導使用者在跨平台環境（Windows / macOS / Linux）下，全自動完成 Google Cloud SDK (gcloud) 檢查與安裝、帳號登入與 ADC 綁定、設定 Agent Platform 雲端專案認證，並部署支援多專案共用保護的 90% 抵免額雲端自動熔斷防刷卡安全機制。

## ⚠️ References 參照指引

本技能在執行過程中，會按需載入下列參考文件：
- [`references/install-gcloud.md`](references/install-gcloud.md) — 跨平台 (Windows & macOS) 安裝與認證詳細指令
- [`references/agent-platform-setup.md`](references/agent-platform-setup.md) — Agent Platform 認證與雲端專案設定
- [`references/billing-guard.md`](references/billing-guard.md) — 90% 抵免額自動熔斷與防刷卡架構

---

## 🔄 核心作業流程

### 步驟 0：免責宣告與安全確認
向使用者說明：
> ⚠️ **免責與風險警告**：本設定將協助您配置 Agent Platform 與雲端 90% 抵免額自動熔斷機制。由於 Google Cloud API 未開放自動讀取「促銷抵免額（Promotional Credits）」剩餘額度，且雲端計費遙測具有固有延遲，使用者仍須自行至 Google Cloud 控制台（帳單 > 抵免額）確認各筆抵免額之適用產品範圍、有效期限與實際消耗狀況。本外掛程式僅提供輔助防護，**對任何雲端超額費用、信用卡扣款或額外支出概不負責**。

---

### 步驟 1：跨平台環境預檢
執行預檢腳本，偵測作業系統、gcloud 安裝路徑、沙盒／權限與網路狀態、帳號登入、ADC 狀態、目標專案綁定之帳單帳戶與預設幣別（`billingCurrency`，如 `TWD` 或 `USD`）、同帳單帳戶關聯專案清單（`billingAccountProjects` / `accessibleProjects`）、現有熔斷函式所保護的專案清單（`killSwitchProtectedProjects`），以及**同帳單下尚未納入熔斷保護之裸奔專案（`unprotectedBillingProjects`）與各專案 Vertex AI 配額設定連結（`quotaConsoleUrls`）**：
> 💡 若當前工作目錄非本外掛根目錄，請將下方指令中的 `skills/agy-agent-platform/scripts/...`（以及步驟 5 的 `cloud-function/...`、`setup-killswitch.mjs`）替換為實際外掛安裝路徑 `<PLUGIN_DIR>/...`。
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
  - 若使用者已明確要求「重啟帳單／取消熔斷／自費繼續執行」，直接進入 **進階模式：重啟指定專案帳單並取消熔斷**。
  - 若偵測到 `killSwitchFunctionDeployed: true`（或 `status` 為 `billing_disabled`），**必須先呼叫 `ask_question`** 讓使用者選擇本次操作模式：
    ```json
    {
      "questions": [
        {
          "question": "偵測到環境已設定雲端熔斷或帳單停用，請選擇本次要執行的操作模式：",
          "is_multi_select": false,
          "options": [
            "(Recommended) 設定或更新 90% 抵免額雲端自動熔斷保護（新增／調整保護專案與金額）",
            "重啟指定專案帳單並取消 90% 熔斷保護（改為自費繼續執行）"
          ]
        }
      ]
    }
    ```
    - 選擇前者 → 進入 **步驟 4（專案與熔斷設定）**。
    - 選擇後者 → 進入 **進階模式：重啟指定專案帳單並取消熔斷**。
  - 其餘情況直接進入 **步驟 4（專案與熔斷設定）**。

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

### 步驟 4：多選確認目標專案、抵免額條件與啟用雲端 API

1. **【強制前置步驟】使用 `ask_question` 多選目標專案，並詢問抵免額總額與計算週期（嚴禁自行猜測或硬編碼金額）**：
   - **目標專案必須多選且不得寫死模型版本**：
     - 問題 1 必須設定 `"is_multi_select": true`。
     - 問題 1 的 `question` 題幹必須固定寫為：`請選擇要設定 Agent Platform 90% 自動熔斷保護的目標 Google Cloud 專案`。
     - 題幹與選項中**嚴禁寫死特定模型版本**（例如不可寫入特定模型世代名稱）。
     - 依 `check-env.mjs` 偵測結果（`billingAccountProjects` 優先，若無則用 `accessibleProjects` 或 `currentProject`）動態填入各專案 ID 作為多選選項；若偵測到的專案少於 2 個，請補上 `"改於下方自訂輸入欄手動輸入其他專案 ID（多個專案以逗號分隔）"` 以符合 `ask_question` 至少 2 個選項之規範。
   - **為什麼不能只靠 `gcloud` 自動加總？** Google Cloud Billing API 目前僅開放查詢帳單帳戶狀態與預設幣別（`currencyCode`），**並未開放查詢「促銷抵免額（Promotional Credits）」剩餘餘額與明細的 API 端點**。因此，代理**絕對不可**自行假設預設金額（如 `10000TWD` 或 `10USD`）。
   - **向使用者說明多筆抵免額、計算週期與幣別規則**：
     - **從設定當日起算（`custom` / `--start-date`，預設推薦）vs 每月固定重置（`month`）**：由於開啟 `--credit-types-treatment=exclude-all-credits` 後，若選用 `year` 或 `month` 會回溯計算該年度（1/1 起）或當月（1 號起）所有已消耗掉的歷史抵免額，導致新設定時若歷史總消耗已超過剩餘抵免額的 90% 就會瞬間誤觸警告。因此預設推薦使用 `--period=custom`（底層自動套用 `--start-date=<今日日期>`），僅計算**從設定當日起算的新增消耗**，讓使用者直接輸入「目前剩餘的可用抵免額總額」即可精準在用滿 90% 時收到唯一一封警告信並熔斷。
     - **多筆抵免額自動切換**：若同一帳單帳戶下擁有不只一筆抵免額（例如 5 筆 $10 美元抵免額，已用完 1 筆剩 4 筆），只要皆在有效期限內且適用範圍（Scope）涵蓋 Vertex AI / Gemini API，Google Cloud 會在單筆抵免額用盡時**自動無縫切換**扣抵下一筆。請使用者將**目前剩餘可用**之抵免額加總後輸入總金額。
     - **帳單幣別自動對齊**：Google Cloud 規定預算金額幣別必須與帳單帳戶綁定幣別（`billingCurrency`，由 `check-env.mjs` 自動偵測，如 `TWD` 或 `USD`）一致，腳本會自動套用該幣別（若您的帳單帳戶為 `TWD`，請將剩餘美元抵免額換算或查看控制台顯示之對應幣別金額後輸入）。
   - **呼叫 `ask_question` 工具（JSON 格式）**：
     - ⚠️ **Cortex 工具限制與防誤導規範**：`ask_question` 工具底層強制要求 `options` 陣列**至少包含 2 個選項**（傳入空陣列 `[]` 會觸發 `invalid_args: each question requires at least 2 options, got 0` 錯誤）；但同時**嚴禁在 `options` 中列出硬編碼預設金額**（如 `1500 TWD`、`3000 TWD`），以免誤導使用者以為只能從預設數字中挑選。
     - 請依照以下結構呼叫 `ask_question`（問題 1 選項依預檢偵測到的專案清單動態產生）：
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
           "question": "請於下方自訂輸入欄（Other / Write-in）直接輸入您在 Google Cloud「帳單 > 抵免額 (Credits)」中目前剩餘可用抵免額加總後的總金額（請直接輸入與帳單幣別相符的純數字，例如 10 或 1300；系統將於後續消耗達 90% 時自動斷電解綁）：",
           "is_multi_select": false,
           "options": [
             "我還不清楚抵免額總額，請先指引我至 Google Cloud 控制台查詢",
             "暫不設定或略過 90% 雲端自動熔斷預算"
           ]
         },
         {
           "question": "請選擇此筆抵免額預算的計算起點與週期：",
           "is_multi_select": false,
           "options": [
             "(Recommended) 從今日起算 (custom / --start-date) — 僅追蹤今日起之新增消耗，排除過去已用完之歷史抵免額",
             "每月重置 (month) — 每月 1 號歸零重算，適合每月固定發放且當月尚無歷史消耗之抵免額"
           ]
         }
       ]
     }
     ```
     - 若使用者點選「我還不清楚抵免額總額，請先指引我至 Google Cloud 控制台查詢」，請引導其前往 `https://console.cloud.google.com/billing` 查看「抵免額（Credits）」頁面加總可用餘額後，再次詢問確認。

2. **為所選目標專案啟用 Agent Platform 必要 API 與對齊本機設定**：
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

### 步驟 5：部署方案 A（雲端 90% 抵免額自動熔斷機制，支援單一與多專案共用保護）

若使用者在步驟 4 選擇略過熔斷預算設定，請跳過本步驟；否則依序完成雲端即時熔斷部署與測試：

1. **部署 Cloud Run 熔斷函式並自動綁定 IAM 解綁權限**：
   - 當使用者多選 2 個以上位於**同一帳單帳戶**的專案時，預設採用**多專案共用保護模式**：在控制專案（預設為已部署熔斷函式的專案或所選第一個專案，可用第二參數或 `--control-project` 指定）部署 `billing-kill-switch-fn`，寫入 `TARGET_PROJECT_IDS=<P1>+<P2>+...`，並為**每一個受保護專案**自動綁定 `roles/billing.projectManager` 與 `roles/browser`，以及帳單帳戶 `roles/billing.viewer` 權限；若控制專案也在受保護清單內，觸發熔斷時會最後解綁控制專案。
   - 若所選專案分屬不同帳單帳戶，請依帳單帳戶分組，並使用不同的 `--control-project` 分別執行。
   - 若在沒有外掛目錄的工作區執行，請以實際外掛路徑 `<PLUGIN_DIR>/cloud-function/...` 呼叫。
   - Windows：
     ```powershell
     powershell -File "cloud-function/deploy.ps1" -TargetProjectId "<TARGET_PROJECT_ID_1>,<TARGET_PROJECT_ID_2>" -ControlProjectId "<CONTROL_PROJECT_ID>"
     ```
   - macOS / Linux：
     ```bash
     bash cloud-function/deploy.sh "<TARGET_PROJECT_ID_1>,<TARGET_PROJECT_ID_2>" "<CONTROL_PROJECT_ID>"
     ```

2. **建立或更新共用 90% 預算警示與 Pub/Sub 主題串接**：
   將使用者於 `ask_question` 多選確認的專案清單（`--target-projects=<P1>,<P2>,...`）、抵免額總額與計算區間（預設 `--period=custom` 自動套用今日 `--start-date`，或 `--period=month`）傳入執行。腳本會將所有勾選專案納入同一筆預算的 `--filter-projects`，強制套用 `--credit-types-treatment=exclude-all-credits` 追蹤扣除抵免額前的合併原始消耗量，並自動對齊帳單帳戶幣別（若工作目錄非外掛根目錄，請使用 `<PLUGIN_DIR>/skills/agy-agent-platform/scripts/setup-killswitch.mjs`）：
   ```bash
   node skills/agy-agent-platform/scripts/setup-killswitch.mjs --target-projects=<TARGET_PROJECT_1>,<TARGET_PROJECT_2> --control-project=<CONTROL_PROJECT_ID> --amount=<USER_CONFIRMED_AMOUNT> --period=<custom|month>
   ```
   （若為更換控制專案既有預算所保護的完全不同專案清單，可依提示加上 `--sync-targets`。）

3. **執行安全演練測試（Dry-Run Verification）**：
   發送一筆帶有 `{"dryRun": true}` 的測試訊息至 Pub/Sub，驗證 Cloud Run 函式對全部受保護專案之 Cloud Billing API 權限是否正常運作（不會實際拔除帳單）。腳本會先比對雲端函式的 `SOURCE_HASH` 與本地程式碼；不一致時會拒絕演練，請先加上 `--redeploy-function` 重新部署：
   ```bash
   node skills/agy-agent-platform/scripts/setup-killswitch.mjs --control-project=<CONTROL_PROJECT_ID> --target-projects=<TARGET_PROJECT_1>,<TARGET_PROJECT_2> --dry-run-test
   ```

---

### 步驟 6：補齊即時防爆配額（Quota）上限、切換 Antigravity 專案與完成提醒

1. **【強烈建議】補齊即時防爆配額（Quota）上限、清理裸奔專案與執行上雲前健檢**：
   - 明確向使用者說明三道防線分工：**本機 `PreToolUse` 掛鉤**（指令送出前即時攔截）＋ **雲端 API 配額（Quota）上限**（防數分鐘瞬時暴衝，超限當場拒收不計費）＋ **90% 預算自動熔斷**（防跨日累計超支）。
   - 直接從 `check-env.mjs` 的 `quotaConsoleUrls` 列出各專案之配額直達網址（`https://console.cloud.google.com/iam-admin/quotas?project=<TARGET_PROJECT_ID>`），引導於 `Vertex AI API`（`aiplatform.googleapis.com`）調降每分鐘請求數或詞元數上限。
   - 若 `check-env.mjs` 回報 `unprotectedBillingProjects` 非空，主動提醒使用者將使用中專案一併納入保護，或將閒置專案執行 `gcloud billing projects unlink <IDLE_PROJECT_ID>` 解除綁定。
   - 告知使用者：本外掛同時已啟用本機 **`cost-guard` `PreToolUse` 四大類通用費用掛鉤**（涵蓋常駐與無上限部署、全域 `>= 3` 次 `HTTP 429` 斷路器、超肥追蹤檔與高單價 AI API、危險設定檔寫入），且未來於任何專案開發或上雲前皆可執行 `/antigravity-agent-platform:cost-audit` 進行 0-LLM 靜態成本掃描。
2. **在 Antigravity 切換至 GCP 專案（隨用即付模式）**：
   - 告知使用者：
     - 若在 **Antigravity CLI（`agy`）** 中原先使用個人訂閱登入，可先輸入 `/logout` 登出，再重新登入並切換至上述已設定防刷卡保護的 GCP 雲端專案（或執行 `agy --project <PROJECT_ID>`），即可透過 Agent Platform 隨用即付模式安全使用雲端推理模型。
     - 在 **Antigravity 2.0 桌面版與 IDE** 中，直接於專案選擇器選取受保護的 `<PROJECT_ID>` 即可，無須手動產生任何 API 金鑰。
3. **安全復原提醒**：
   - 說明日後若觸發 90% 自動熔斷（收到 `403 Billing disabled`），**所有受保護專案皆會解除帳單關聯**；在確認抵免額補充或下個月額度生效後，可針對需要恢復的各專案執行 `gcloud billing projects link <PROJECT_ID> --billing-account=<BILLING_ACCOUNT_ID>` 重新連結帳單恢復使用，或直接要求代理執行「重啟指定專案帳單並取消熔斷」。

---

### 進階模式：重啟指定專案帳單並取消熔斷（自費繼續執行）

當使用者明確表示**願意自費執行**、需要讓特定專案恢復可用狀態並取消 90% 雲端自動熔斷保護時，依以下步驟執行：

1. **執行預檢取得受保護與可用專案清單**：
   執行 `node skills/agy-agent-platform/scripts/check-env.mjs`（若受沙盒阻擋則以非沙盒模式重檢；若當前工作目錄非外掛根目錄，請使用 `<PLUGIN_DIR>/skills/agy-agent-platform/scripts/check-env.mjs`），取得 `killSwitchProtectedProjects`、`billingAccountProjects`、`accessibleProjects`、`billingAccountId`、`openBillingAccounts` 與 `currentProject`。合併專案清單作為多選候選（優先列出 `killSwitchProtectedProjects`）。

2. **【強制多選】呼叫 `ask_question` 多選要重啟帳單並取消熔斷的專案**：
   - **必須設定 `"is_multi_select": true`**，動態填入候選專案 ID（優先列出 `killSwitchProtectedProjects` 與已偵測專案；若候選少於 2 個，補上 `"改於下方自訂輸入欄手動輸入其他專案 ID（多個專案以逗號分隔）"`）。
   - 同時加入風險確認單選題，明確提醒使用者：**取消熔斷並重啟帳單後，該專案若超過抵免額度將直接由綁定之帳單帳戶／信用卡自費扣款**。
   - 若 `billingAccountId` 為空且 `openBillingAccounts` 有超過 1 個開放帳單帳戶，請於同一批 `ask_question` 加入帳單帳戶單選題讓使用者選擇要重新連結的目標帳單帳戶。
   ```json
   {
     "questions": [
       {
         "question": "請選擇要重啟帳單並取消 90% 自動熔斷保護的 Google Cloud 專案（改為自費執行）",
         "is_multi_select": true,
         "options": [
           "<PROJECT_ID_1>",
           "<PROJECT_ID_2>"
         ]
       },
       {
         "question": "請確認您已知悉：取消熔斷並重新連結帳單後，所選專案若超過剩餘抵免額將直接由綁定帳單帳戶自費扣款，是否繼續執行？",
         "is_multi_select": false,
         "options": [
           "(Recommended) 確認已知悉自費風險，立即為所選專案重啟帳單並取消熔斷",
           "取消操作，維持現有 90% 自動熔斷保護"
         ]
       }
     ]
   }
   ```

3. **執行重啟帳單與取消熔斷腳本**：
   - 若使用者選擇取消操作，立即停止並維持現有熔斷保護。
   - 若使用者確認繼續，執行以下指令（腳本採安全順序：**先撤銷所選專案之熔斷拔電 IAM 權限，再重新連結帳單帳戶**，防止舊警示重送造成競態誤拔；接著依預算實際過濾清單縮減保護範圍並保留原 `exclude-all-credits` 與計算區間設定，或於全部專案解除時刪除預算與熔斷函式；若工作目錄非外掛根目錄，請改用 `<PLUGIN_DIR>/skills/agy-agent-platform/scripts/setup-killswitch.mjs`）：
   ```bash
   node skills/agy-agent-platform/scripts/setup-killswitch.mjs --resume-billing --target-projects=<PROJECT_1>,<PROJECT_2> --control-project=<CONTROL_PROJECT_ID> --billing-account=<BILLING_ACCOUNT_ID>
   ```
   （若 `billingAccountId` 為空且本機僅有一個開放中的帳單帳戶，請省略 `--billing-account` 旗標由腳本自動偵測，切勿傳入空的 `--billing-account=`。）

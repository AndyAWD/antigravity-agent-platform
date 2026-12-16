# 90% 抵免額自動熔斷與防刷卡架構指南

本文件提供 Google Cloud 雲端即時熔斷機制（方案 A）的架構細節、IAM 權限綁定、運作邏輯與緊急處置程序。

---

## 1. 為什麼需要 90% 熔斷與物理限制說明？

* **計費延遲（Billing Telemetry Latency）**：Google Cloud 帳單與計費遙測通常有數十分鐘至數小時（官方文件標示最長可達 24 小時）的匯總延遲。若設定 100% 熔斷，收到通知時往往已經超額而被信用卡扣款。
* **10% 安全緩衝**：將熔斷觸發點設定在抵免額的 90%，預留的 10% 緩衝區能在一般日常開發速度下吸收計費延遲期間的權杖（Token）用量，大幅降低超額扣款風險。
* ⚠️ **高併發穿倉風險提醒**：若在極短時間（例如 1 小時內）啟動大量平行子代理（Subagents）或未瘦身的雲端評估裁判（Vertex AI Evaluation），費用會先落於未結算的即時費用（Live Costs），在 GCP 標準帳單系統完成結算並發送 Pub/Sub 訊息前即可能突破 100% 抵免額。

### 1.1 四層聯防架構（從本機寫碼到雲端總斷電，覆蓋 8 大爆帳風險）

為補齊雲端計費遙測延遲的物理盲區，本外掛以單一政策模組（`scripts/cost-guard-policy.mjs`）串聯四道互補防線，覆蓋「巨量輸入評估、未 mock 測試迴圈、多代理／工具無窮迴圈、公開無上限部署、常駐跳表資源、高單價影片／批次／快取 API、BigQuery 全表掃描、同帳單裸奔專案」等 8 大風險：

| 防線層級 | 元件 | 防範風險 | 反應時機 |
| :--- | :--- | :--- | :--- |
| **1. 上雲前靜態體檢** | `skills/cost-audit/` ＋ `audit-project.mjs` | 工具無字數上限、評估預設開託管裁判、超肥追蹤檔、常駐部署設定、未 mock 雲端測試 | 寫碼與發版前 0-LLM 靜態掃描 |
| **2. 本機事前硬擋** | 根目錄 `hooks.json` ＋ `scripts/cost-guard-hook.mjs`（`PreToolUse`） | 常駐基礎設施／無上限 Cloud Run 部署、無上限 `bq query`、超肥追蹤檔（`> 100 KB` 或單工具 `> 24,000` 字元）、高單價 AI API、危險設定寫入、全域 `>= 3` 次 `429` 斷路器 | 任何指令或設定寫入前即時攔截 |
| **3. 雲端事前硬煞車** | `check-env.mjs`（`unprotectedBillingProjects` ＋ `quotaConsoleUrls`）＋ GCP `Vertex AI API` 配額上限 | 同帳單裸奔未受保護專案、任何程式迴圈在數分鐘內瞬時暴衝 | 超限當場拒收（不計費） |
| **4. 雲端事後總斷電** | 90% 預算警報（`exclude-all-credits`）→ Pub/Sub → `billing-kill-switch-fn` | 跨日、跨週緩慢消耗抵免額至接近歸零 | 依 GCP 計費遙測延遲（數十分鐘至數小時） |

---

## 2. 雲端熔斷架構（方案 A）

```text
[扣除抵免額前之原始用量達 90% (支援單一或多專案共用累計)] 
    ↓ 
[Cloud Billing 預算快訊 (exclude-all-credits, --filter-projects=projects/N1,projects/N2,...)] 
    ↓ 透過 billing-budget-alert@system.gserviceaccount.com 發布事件
[Cloud Pub/Sub 主題 (billing-kill-switch)] 
    ↓ Eventarc / Pub/Sub 觸發執行
[Cloud Run Function (billing-kill-switch-fn, Node.js 22 ES Module)] 
    ↓ 以具備 roles/billing.projectManager 之服務帳戶批次呼叫 Cloud Billing API
[所有受保護專案解除帳單關聯 (updateProjectBillingInfo -> billingAccountName: "")]
```

### 單一專案模式（預設）vs 多專案共用保護與獨立控制專案模式
* **單一專案模式（預設）**：`deploy.sh`、`deploy.ps1` 與 `setup-killswitch.mjs` 預設將 Pub/Sub 與 Cloud Run Function 部署在您當前的目標專案中。當用量達到 90% 時，Cloud Run 函式會在 1 秒內執行完畢並將該專案帳單拔除（自殺式斷電），無須額外建立第二個 GCP 專案。
* **多專案共用保護模式（多選目標專案）**：當使用者於 `ask_question` 勾選多個位於**同一帳單帳戶**下的專案（`--target-projects=<P1>,<P2>,...`）時，系統會建立 1 筆涵蓋全部勾選專案的共用 90% 預算（`--filter-projects=projects/N1,projects/N2,...`），並將環境變數 `TARGET_PROJECT_IDS`（以 `+` 串接，例如 `proj-a+proj-b`）寫入控制專案的 `billing-kill-switch-fn`。當合併用量達 90% 門檻時，函式會依序解除全部受保護專案的帳單關聯；若 `CONTROL_PROJECT_ID` 也在保護清單內，會安排在最後一個解綁，確保其餘同夥專案先行斷電。
* **獨立控制專案模式（進階選用）**：可傳入 `--control-project=<CONTROL_PROJECT_ID>`（或腳本第二個參數），將 Pub/Sub 與 Cloud Run Function 集中部署於控制專案中，保護一組或多組目標專案。

### 自動化 IAM 權限綁定（確保真能拔掉帳單）
為避免常見的「收到通知卻因 `PERMISSION_DENIED` 拔不掉帳單」問題，本外掛部署腳本會自動完成以下授權。依 Cloud Billing 文件，解除帳單必須**同時**具備專案端與帳單帳戶端權限，因此**任一項授權失敗都會中止部署並顯示 gcloud 錯誤**，不會靜默略過：
1. 授予預算通知服務代理 `billing-budget-alert@system.gserviceaccount.com` 對 `billing-kill-switch` 主題的 `roles/pubsub.publisher` 權限（失敗時預算通知送不到主題，熔斷不會觸發）。
2. 授予執行 Cloud Run 函式的服務帳戶（預設為 `<CONTROL_PROJECT_NUMBER>-compute@developer.gserviceaccount.com`）對**每一個受保護目標專案**的 `roles/billing.projectManager`（專案帳單管理員）與 `roles/browser`（專案瀏覽者）權限。
3. 授予該服務帳戶在帳單帳戶上的 `roles/billing.viewer`（帳單帳戶檢視者）權限。

執行者本身需具備所有受保護目標專案 Owner（或 Project IAM Admin）及帳單帳戶 Billing Account Administrator 權限，才能完成上述授權。

### 預算範圍與函式版本
* **預算涵蓋所選全部受保護專案**：`setup-killswitch.mjs` 建立或更新預算時會驗證全部目標專案皆歸屬**同一個帳單帳戶**，並以 `--filter-projects=projects/<N1>,projects/<N2>,...` 明確限定範圍，確保觸發熔斷的花費與被拔除帳單的專案集合一致，不會因帳單帳戶下其他未勾選專案的花費而誤拔。未設專案過濾的舊版熔斷預算會被沿用並補上過濾條件。
* **每個控制專案對應一組預算保護範圍**：主題與函式名稱固定，函式只認環境變數 `TARGET_PROJECT_IDS` / `TARGET_PROJECT_ID`。`setup-killswitch.mjs` 會在部署函式前先預檢預算：若同一主題上已存在與本次勾選完全不相交的既有預算，預設會中止以避免覆蓋（可加上 `--sync-targets` 強制更新範圍，或改用不同的 `--control-project` 隔離多組保護）。
* **原始碼雜湊（`SOURCE_HASH`）**：部署時會將 `cloud-function/index.js` 與 `package.json` 的 SHA-256 前 12 碼寫入函式環境變數 `SOURCE_HASH`。`setup-killswitch.mjs` 偵測到雲端雜湊與本地不一致（或受保護專案清單變更）時會自動重新部署；`--dry-run-test` 在雜湊不一致時會拒絕執行，避免舊版函式把演練訊息當成真實警示而實際拔除帳單。
* **解綁對象固定**：函式只會解除環境變數 `TARGET_PROJECT_IDS`（或向下相容 `TARGET_PROJECT_ID`）指定之專案帳單，Pub/Sub 訊息內容中的 `targetProjectId` / `targetProjectIds` 會被忽略。
* **安全演練（Dry-Run）涵蓋全部目標專案**：觸發 `{"dryRun": true}` 時，函式會逐一檢查 `TARGET_PROJECT_IDS` 內每個受保護專案的 Cloud Billing API 讀取權限；任一專案失敗即回報錯誤。

---

## 3. 抵免額查詢限制、多筆抵免額切換與幣別／週期規則

### 3.1 為什麼必須以 `ask_question` 詢問抵免額總額？
* Google Cloud Billing API 與 `gcloud billing` 目前**並未開放**查詢「促銷抵免額（Promotional Credits / Free Trial Credits）剩餘餘額」的 API 端點（僅能在 Google Cloud 網頁控制台「帳單 > 抵免額」查看）。
* 因此，設定預算前必須透過 `ask_question` 讓使用者確認並輸入抵免額總額，嚴禁硬編碼預設金額。

### 3.2 預算計算起點與週期選擇：從設定當日起算（`custom` / `--start-date`）vs 每月重置（`month`）
* **`--period=custom`（預設推薦，自動套用 `--start-date=<YYYY-MM-DD>`）**：當啟用 `--credit-types-treatment=exclude-all-credits` 時，若使用 `year` 或 `month` 週期，Google Cloud 會回溯計算該年度（1/1 起）或當月（1 號起）所有已消耗掉的歷史抵免額；若歷史消耗早已超過目前剩餘抵免額的 90%，會導致預算建立當下立即誤發 90% 警告信。使用 `--start-date` 從設定當日起算，僅追蹤**設定日起之新增消耗**，讓使用者直接輸入「目前剩餘的可用抵免額總額」，在真正消耗達 90% 時才寄發唯一一封警告信並執行熔斷。
* **`--period=month`（適合當月尚無歷史消耗之每月固定配額）**：Google One AI Pro 每月發放 10 美元（USD 10）GCP 抵免額，選用 `month` 可在每月初自動歸零重新計算當月 90% 門檻。

### 3.3 多筆抵免額（Multiple Credits）會自動切換嗎？
* **會自動切換**，前提是滿足以下三項條件：
  1. **歸屬同一帳單帳戶（Billing Account）**：所有抵免額皆掛在目標專案所綁定的同一個帳單帳戶下。當第一筆抵免額扣完歸零時，Google Cloud Billing 會自動無縫接續扣抵下一筆（系統預設優先扣除最快到期或適用範圍較窄之抵免額）。
  2. **適用產品範圍（Scope）相符**：每筆抵免額的適用範圍皆須涵蓋您使用的服務（如 Vertex AI / Gemini API）。
  3. **處於有效期限內（Active）**：抵免額尚未過期。

### 3.4 幣別自動對齊與 `--credit-types-treatment=exclude-all-credits`
* **幣別對齊（Currency Code）**：Google Cloud 要求預算幣別必須與帳單帳戶綁定幣別一致。`check-env.mjs` 與 `setup-killswitch.mjs` 會透過 `gcloud billing accounts describe` 自動偵測 `currencyCode`（如 `TWD` 或 `USD`）並自動套用。
* **排除抵免額折抵計算（`exclude-all-credits`）**：GCP 預算預設為 `include-all-credits`（淨成本 = 原始費用 - 抵免額），這會導致在抵免額扣光前預算消耗永遠顯示為 `0`。本外掛強制設定 `--credit-types-treatment=exclude-all-credits`，直接追蹤**扣除抵免額前的原始累計用量**，確保在抵免額本身消耗達 90% 時即刻觸發熔斷。

---

## 4. 安全演練測試、緊急處置與手動復原

### 安全演練測試（Dry-Run Verification）
部署完成後，可隨時執行以下指令發送測試訊息，驗證 Cloud Run 函式能否正常讀取所有受保護專案的帳單狀態（不會實際拔除帳單）：
```bash
node skills/agy-agent-platform/scripts/setup-killswitch.mjs --control-project=<CONTROL_PROJECT_ID> --target-projects=<TARGET_PROJECT_1>,<TARGET_PROJECT_2> --dry-run-test
```

### 緊急手動熔斷（立刻止血）
若發現異常消耗，可直接在終端機針對個別或全部專案執行解除帳單關聯：
```bash
gcloud billing projects unlink <TARGET_PROJECT_ID>
```

### 手動復原（重新啟用專案）或一鍵重啟帳單並取消熔斷（自費繼續執行）
* **僅重新連結帳單（保留原 90% 熔斷保護）**：當下個月新的抵免額發放或補充抵免額後，依序為需要恢復的每個受保護專案重新連結帳單：
  ```bash
  gcloud billing projects link <TARGET_PROJECT_ID> --billing-account=<BILLING_ACCOUNT_ID>
  ```
* **重啟指定專案帳單並取消熔斷（改為自費執行，支援多專案部分解除或全部解除）**：
  ```bash
  node skills/agy-agent-platform/scripts/setup-killswitch.mjs --resume-billing --target-projects=<PROJECT_1>,<PROJECT_2> --control-project=<CONTROL_PROJECT_ID> --billing-account=<BILLING_ACCOUNT_ID>
  ```
  腳本會依序執行：
  1. 先撤銷所選專案對熔斷函式服務帳戶的 `roles/billing.projectManager`（與非控制專案之 `roles/browser`），防止重啟當下因舊警示重送瞬間再次斷電。
  2. 為所選專案重新連結帳單帳戶；若控制專案帳單仍處於停用狀態，會自動切換至剛啟用帳單的目標專案作為預算 API 配額專案（`--billing-project`）。
  3. 依每筆既有預算的實際 `budgetFilter.projects` 範圍精準移除已取消熔斷的專案，並顯式保留原本的 `--credit-types-treatment`（如 `exclude-all-credits`）與計算區間（`--start-date`／`--calendar-period`）；若某筆預算已無任何剩餘專案，則自動刪除。
  4. 若仍有剩餘受保護專案且控制專案帳單啟用，自動重新部署 `billing-kill-switch-fn` 縮減 `TARGET_PROJECT_IDS`；若全部受保護專案皆已取消熔斷，則一併刪除 `billing-kill-switch-fn` 與帳單帳戶 `roles/billing.viewer`。

重新連結後，專案的 API 呼叫會在數分鐘內自動恢復正常。

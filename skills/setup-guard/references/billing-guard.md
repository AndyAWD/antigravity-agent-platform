# 多層雲端防刷卡與自動熔斷架構指南

本文件提供 `antigravity-agent-platform` 完整防爆帳架構的技術細節、反應時間比較、IAM 權限綁定、官方原生消費上限（Spend Cap）、1–3 分鐘監控脈搏斷電（Cloud Monitoring）與 90% 抵免額總兜底熔斷之運作邏輯與緊急復原程序。

---

## 1. 為什麼單靠 90% 預算熔斷不夠？多層聯防全景圖

* **計費遙測延遲（Billing Telemetry Latency）**：Google Cloud 標準帳單與預算彙總通常有數十分鐘至數小時（官方文件標示最長可達 24 小時）的延遲。當程式迴圈或超大輸入評估在 15–20 分鐘內連續消耗數千萬詞元（Token）時，費用會先累積於即時費用（Live Costs），等到 90% 預算推播送達時往往已經超額。
* **本外掛的完整解決方案**：以本機事前攔截（0 秒）＋ 雲端配額硬煞車（當場拒收）＋ **三層可自由多選組合的雲端防護**，依速度與覆蓋面互補：

| 防線層級 | 元件 | 反應時間 | 覆蓋範圍 | 觸發後動作 | 主要限制與注意事項 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **本機 1：開工自動靜默掃描** | `hooks.json` (`SessionStart`) ＋ `scripts/cost-audit.mjs` | **對話啟動時自動執行** | 既有專案內 6 大類成本地雷（超肥追蹤檔、託管評估、無上限工具傾倒、常駐部署、高單價 API、未 mock 測試） | 0 風險完全靜默；有風險時注入精簡清單提醒 | 純靜態啟發式比對，含時間預算上限防止大型儲存庫卡頓 |
| **本機 2：事前安檢門** | `hooks.json` (`PreToolUse`) ＋ `scripts/cost-guard-hook.mjs` | **0 秒（送出／寫檔前）** | 常駐部署、無上限 `bq`、超肥追蹤檔、高單價 AI API、`>=3` 次 429 斷路、危險設定與程式碼寫入 | `deny` 或 `force_ask` | 僅攔截經由 Antigravity 執行之工具呼叫 |
| **雲端 0：配額硬煞車** | `check-env.mjs`（`quotaConsoleUrls`）＋ GCP Quota | **0 毫秒（超限拒收）** | `Vertex AI API` 每分鐘請求／詞元數 | 回傳 `429` 不計費 | 需至 GCP Console 依需求手動下調每分鐘上限 |
| **雲端 A（快警報 2）：官方原生消費上限** | `spend-cap.mjs`（Cloud Billing Budgets REST API v1） | **數分鐘內**（快速毛額估算，非零毫秒） | 單專案 × 單服務（Vertex AI / Agent Platform、Gemini API、Cloud Run、Cloud Run functions） | 自動暫停該服務新請求，**不刪資料、不影響其他服務**，每月自動重置 | 僅支援 4 服務、僅月週期、僅 Google 直營標準帳單帳戶（不含經銷商帳戶）；觸發後 `ENFORCED` 狀態鎖定不可直接改金額 |
| **雲端 B（快警報 1）：1–3 分鐘脈搏斷電** | `monitoring-guard.mjs` ＋ `billing-kill-switch-fn` | **1–3 分鐘** | 目標專案之 Vertex AI 詞元暴衝 ＋ HTTP `429` 風暴 | 發布 Monitoring v1.2 `open` 事件至 Pub/Sub，精準拔除**該失控專案**帳單 | 正常重度合法批次可能觸發誤拔（可隨時 `--disable`）；Alerting Policy 官方預告最快 2027/09/01 起微額計費 |
| **雲端 C（慢警報兜底）：90% 抵免額熔斷** | `setup-killswitch.mjs` ＋ `billing-kill-switch-fn` | 數十分鐘至數小時 | **多專案共用抵免額池 ＋ 全部 GCP 服務**（支援 `custom` 起算日或 `month`） | 批次解除全部受保護專案帳單關聯（控制專案壓軸解綁） | 具計費遙測延遲，不防短時間瞬爆 |

> ⚠️ **重要澄清：切勿依賴預付卡、虛擬卡或故意讓信用卡扣款失敗作為費用上限**
> Google Cloud 自助帳單採事後扣款（Postpay），官方不支援預付卡與虛擬卡。即使帳單因扣款失敗遭暫停，已產生的超額費用仍屬於待清償欠款，且可能導致雲端資源於約 30 天後遭刪除並影響 Google 付款設定檔。請務必使用本外掛提供的官方 `Spend Cap`、配額上限、`Cloud Monitoring` 脈搏斷電與 90% 預算熔斷。

---

## 2. 雲端 A：Google 官方原生消費上限（`Spend Cap`）

透過 `skills/setup-guard/scripts/spend-cap.mjs` 直接呼叫 Cloud Billing Budgets REST API v1（`https://billingbudgets.googleapis.com/v1`），無須部署任何 Cloud Function。

### 2.1 官方支援之 4 項服務與 Cloud Billing Catalog Service ID

| 腳本別名 | 服務名稱 | Cloud Billing Service ID | 對應 API |
| :--- | :--- | :--- | :--- |
| `vertex-ai` | Vertex AI / Agent Platform | `services/C7E2-9256-1C43` | `aiplatform.googleapis.com` |
| `gemini-api` | Gemini API | `services/AEFD-7695-64FA` | `generativelanguage.googleapis.com` |
| `cloud-run` | Cloud Run | `services/152E-C115-5142` | `run.googleapis.com` |
| `cloud-run-functions` | Cloud Run functions | `services/29E7-DA93-CA13` | `cloudfunctions.googleapis.com` |

### 2.2 API 結構與官方硬性限制
* **單專案 × 單服務 × 月週期**：每筆 Spend Cap 預算只能指定 1 個專案（`projects/<PROJECT_NUMBER>`）、1 個符合資格服務、`calendarPeriod: "MONTH"`、`creditTypesTreatment: "EXCLUDE_ALL_CREDITS"`（扣除抵免額前之毛額估算），以及精確 3 條 `CURRENT_SPEND` 門檻（`0.5`、`0.8`、`1.0`），並啟用 `enableProjectLevelRecipients: true`（不可附帶 `pubsubTopic`）。
* **多專案或多服務自動展開**：執行 `spend-cap.mjs --target-projects=p1,p2 --services=vertex-ai,gemini-api --amount=500` 時，腳本會自動為每個 `(專案, 服務)` 組合冪等建立或更新對應的獨立 Spend Cap。
* **`ENFORCED` 鎖定與解除規則**：
  * 當上限觸發且 `spendCap.outputState === "ENFORCED"` 時，API 禁止直接修改金額或刪除（會回傳 `FAILED_PRECONDITION`）。
  * 必須先發送 `PATCH ...?updateMask=spendCap.inputState` 將 `spendCap.inputState` 設為 `"AWAITING_NEXT_PERIOD"`（可執行 `spend-cap.mjs --lift` 一鍵完成；若要同時調高金額可加 `--force-lift-first`）。
  * 解除後當月剩餘期間恢復服務（依官方文件通常約 1 小時內完全生效），下個曆月自動恢復上限監控。

---

## 3. 雲端 B：`Cloud Monitoring` 1–3 分鐘脈搏斷電

透過 `skills/setup-guard/scripts/monitoring-guard.mjs` 直接呼叫 Cloud Monitoring API v3（無須安裝 `gcloud beta` 元件），將分鐘級異常訊號串接至既有的 `billing-kill-switch` Pub/Sub 主題與 `billing-kill-switch-fn`。

```text
[目標專案 5 分鐘滾動總計 (REDUCE_SUM)]
  ├─ 條件 1: aiplatform.googleapis.com/publisher/online_serving/token_count > 2,000,000
  └─ 條件 2: serviceruntime.googleapis.com/api/request_count (aiplatform, HTTP 429) > 50
     ↓ 透過 service-<TARGET_NUM>@gcp-sa-monitoring-notification.iam.gserviceaccount.com
[Cloud Pub/Sub 主題 (billing-kill-switch)]
     ↓ Eventarc 觸發 (Cloud Monitoring Schema v1.2, incident.state === "open")
[Cloud Run Function (billing-kill-switch-fn)]
     ↓ 核對 TARGET_PROJECT_IDS 白名單，僅精準拔除失控專案（closed 事件絕不觸發）
[失控目標專案解除帳單關聯 (updateProjectBillingInfo -> billingAccountName: "")]
```

### 3.1 安全與成本防呆設計
1. **建立通道先於綁定 IAM**：Google Cloud 會在目標專案首次建立 Pub/Sub Notification Channel 時自動佈建 `service-<TARGET_PROJECT_NUMBER>@gcp-sa-monitoring-notification.iam.gserviceaccount.com`。腳本會先建立／重用通道，再立刻授予該服務代理對控制專案主題的 `roles/pubsub.publisher` 權限。
2. **只認 `state === "open"`，忽略 `closed`**：`cloud-function/index.js` 嚴格檢查 `payload.incident.state === 'open'`；當事件自動關閉（`autoClose: 1800s`）或恢復正常送出 `closed` 通知時，絕不會誤觸二度拔電。
3. **白名單精準隔離**：函式預設（`MONITORING_UNLINK_SCOPE=incident_project`）僅解除 `incident.scoping_project_id` 對應且位於 `TARGET_PROJECT_IDS` 白名單內的單一失控專案，不波及同帳單下其他正常專案，並徹底忽略未列於白名單的偽造專案事件。
4. **低基數 `REDUCE_SUM` 與費用透明**：兩項條件皆使用空 `groupByFields` 的 `REDUCE_SUM` 彙整為單一時間序列；GCP 平台系統指標目前免費擷取，Alerting Policy 計費依官方公告最快自 2027 年 9 月 1 日起開始計收（每條規則引用指標約 $0.35/月 ＋ 查詢 $0.50/百萬點）。
5. **獨立使用（免 90% 預算）**：若只想啟用脈搏斷電而不建立 90% 預算，可先執行 `setup-killswitch.mjs --deploy-function-only` 部署 `billing-kill-switch-fn` 與 IAM，再執行 `monitoring-guard.mjs`。

---

## 4. 雲端 C：90% 抵免額自動熔斷架構（跨日全服務總兜底）

```text
[扣除抵免額前之原始用量達 90% (支援單一或多專案共用累計)]
    ↓
[Cloud Billing 預算快訊 (exclude-all-credits, --filter-projects=projects/N1,projects/N2,...)]
    ↓ 透過 billing-budget-alert@system.gserviceaccount.com 發布事件
[Cloud Pub/Sub 主題 (billing-kill-switch)]
    ↓ Eventarc / Pub/Sub 觸發執行
[Cloud Run Function (billing-kill-switch-fn, Node.js 22 ES Module)]
    ↓ 以具備 roles/billing.projectManager 之服務帳戶批次呼叫 Cloud Billing API
[所有受保護專案解除帳單關聯 (控制專案壓軸解綁)]
```

### 4.1 自動化 IAM 權限綁定（確保真能拔掉帳單）
任一項授權失敗都會立即中止部署並顯示錯誤：
1. 預算通知服務代理 `billing-budget-alert@system.gserviceaccount.com` 取得控制專案 `billing-kill-switch` 主題的 `roles/pubsub.publisher`。
2. 函式執行服務帳戶（預設 `<CONTROL_PROJECT_NUMBER>-compute@developer.gserviceaccount.com`）取得**每一個受保護目標專案**的 `roles/billing.projectManager` 與 `roles/browser`。
3. 該服務帳戶取得帳單帳戶的 `roles/billing.viewer`。

### 4.2 抵免額查詢限制、計算區間與 `SOURCE_HASH`
* **必須透過 `ask_question` 詢問抵免額總額**：Google Cloud Billing API 未開放查詢促銷抵免額（Promotional Credits）餘額，嚴禁硬編碼預設金額。
* **`--period=custom`（預設推薦）vs `--period=month`**：因強制開啟 `exclude-all-credits`，使用 `custom`（自動帶入今日 `--start-date`）可排除歷史已用完的抵免額；若當月尚無歷史消耗（如每月固定配額）可選 `month`。
* **原始碼雜湊（`SOURCE_HASH`）**：每次部署將 `cloud-function/index.js` 與 `package.json` 的 SHA-256 前 12 碼寫入 `SOURCE_HASH`；`monitoring-guard.mjs` 與 `--dry-run-test` 都會先檢查雲端雜湊是否與本地一致，防止舊版函式無法辨識 `dryRun` 或 Monitoring Schema 1.2。

---

## 5. 安全演練、緊急止血與復原指令速查

### 安全演練測試（Dry-Run Verification）
```bash
node skills/setup-guard/scripts/setup-killswitch.mjs --control-project=<CONTROL_PROJECT_ID> --target-projects=<TARGET_PROJECT_1>,<TARGET_PROJECT_2> --dry-run-test
```

### 緊急手動熔斷（立刻止血）
```bash
gcloud billing projects unlink <TARGET_PROJECT_ID>
```

### 復原與解除防護指令
* **解除官方原生 `Spend Cap` 當月鎖定**（設為 `AWAITING_NEXT_PERIOD`，下月自動重啟）：
  ```bash
  node skills/setup-guard/scripts/spend-cap.mjs --lift --target-projects=<PROJECT_1>,<PROJECT_2> --billing-account=<BILLING_ACCOUNT_ID>
  ```
* **暫停／重新啟用／刪除 `Cloud Monitoring` 1–3 分鐘脈搏斷電警報**：
  ```bash
  node skills/setup-guard/scripts/monitoring-guard.mjs --disable --target-projects=<PROJECT_1>,<PROJECT_2>
  node skills/setup-guard/scripts/monitoring-guard.mjs --enable --target-projects=<PROJECT_1>,<PROJECT_2>
  node skills/setup-guard/scripts/monitoring-guard.mjs --delete --target-projects=<PROJECT_1>,<PROJECT_2>
  ```
* **僅重新連結帳單（保留原 90% 熔斷保護）**：
  ```bash
  gcloud billing projects link <TARGET_PROJECT_ID> --billing-account=<BILLING_ACCOUNT_ID>
  ```
* **重啟指定專案帳單並取消 90% 熔斷（改為自費執行，支援部分或全部解除）**：
  ```bash
  node skills/setup-guard/scripts/setup-killswitch.mjs --resume-billing --target-projects=<PROJECT_1>,<PROJECT_2> --control-project=<CONTROL_PROJECT_ID> --billing-account=<BILLING_ACCOUNT_ID>
  ```
  腳本依安全順序執行：撤銷目標專案拔電 IAM → 重新連結帳單 → 精準縮減／刪除預算（保留 `exclude-all-credits` 與原區間）→ 更新或刪除 `billing-kill-switch-fn`。重新連結後 API 呼叫通常在數分鐘內恢復正常。

# Agent Platform & 防刷卡安全代理守則

當啟用本外掛或執行 Agent Platform 相關操作時，人工智慧（AI）代理必須嚴格遵守以下準則：

## 1. 抵免額優先、三段式帳單流程與零刷卡保障
* **強制遵守帳單帳戶三段式 `ask_question` 流程**：引導使用者進行雲端專案與帳單防護設定時，必須先執行 `check-env.mjs` 預檢，再依序進行：
  1. **第一次對話（單選）**：詢問本次要設定或管理的目標 Google Cloud 帳單帳戶（`"is_multi_select": false`）。
  2. **第二次對話（可複選）**：針對選定帳單帳戶，以 `"is_multi_select": true` 讓使用者複選要執行的項目：（1）使用本技能進行全面設定（雲端防刷卡、API、配額與費用異常偵測，或解除既有防護）、（2）此帳單帳戶要連線的專案、（3）此帳單帳戶要斷開的專案。若該帳單帳戶為 0 個已連線專案卻單選了項目 1，須說明 `Spend Cap`、`Cloud Monitoring` 脈搏斷電與 90% 熔斷函式皆須依附已連線專案，並自動引導先連線專案再接續全面設定。
  3. **第三次對話（依第二次選擇動態調整）**：所有目標專案選擇皆須使用多選（`"is_multi_select": true`），且**不得**在題幹與選項中寫死特定模型版本或世代名稱；選擇斷開專案時必須提供「是否同步清理原有防刷卡保護設定（`--cleanup-guards`）」選項；選擇連線專案或解除防護／重啟帳單時，必須附上自費計費風險單選確認題。
* **嚴禁猜測或硬編碼金額（適用 90% 預算與 Spend Cap）**：由於 Google Cloud API 未開放查詢促銷抵免額（Promotional Credits）餘額，代理在建立或更新 90% 預算警報或官方原生 `Spend Cap` 月上限前，**必須強制呼叫 `ask_question` 工具（JSON 格式）** 詢問使用者金額（`options` 至少需提供 2 個非金額之功能性輔助選項，**嚴禁傳入空陣列 `[]` 以免觸發工具參數驗證錯誤，亦嚴禁列出預設金額選項以免誤導使用者**，應引導使用者於自訂輸入欄直接輸入數字），同時自動偵測帳單帳戶綁定幣別（`currencyCode`）與啟用 `exclude-all-credits` / `EXCLUDE_ALL_CREDITS`。設定 `Spend Cap` 時並須提醒：上限**不會中斷進行中請求（in-flight requests）**且具短暫用量回報延遲，建議設於可承受最高金額以下預留安全緩衝。
* 若發生 `BILLING_DISABLED`、`Billing not enabled` 或 `403 Quota exceeded` 等錯誤，代表已觸發雲端自動熔斷（90% 預算或 1–3 分鐘脈搏斷電）或官方 `Spend Cap` 鎖定，代理應主動向使用者說明，**嚴禁**私自嘗試重新綁定帳單、解除 `Spend Cap` 或重試耗費大量 Token 的高成本操作。
* **連線專案、斷開專案與解除防護必先確認風險**：僅當使用者明確要求並於 `ask_question` 確認自費計費風險後，代理始可執行專案帳單連線（`billing-projects.mjs --link`）、重啟帳單並取消熔斷（`setup-killswitch.mjs --resume-billing`）或解除 `Spend Cap` 鎖定（`spend-cap.mjs --lift`）；斷開專案時依使用者選擇執行純斷開（`billing-projects.mjs --unlink`）或先清理防護再斷開（`--cleanup-guards`）。
* **嚴禁建議以預付卡、虛擬卡或扣款失敗作為費用上限**：Google Cloud 自助帳單採事後扣款（Postpay），不支援預付卡與虛擬卡；即便扣款失敗遭暫停帳單帳戶，已產生的超額費用仍屬於待清償欠款且可能影響資源保留與付款設定檔，代理不得提出此類錯誤建議。

## 2. 跨平台環境相容性（Windows & macOS）
* 進行環境偵測與 gcloud 安裝指引時，必須主動識別作業系統（Windows / macOS / Linux），並提供該平台專屬的黃金路徑（如 Windows 的 winget 或官方安裝包、macOS 的 Homebrew 或 curl 腳本）。
* 在 Windows 平台上執行指令時，嚴禁硬編碼含空格之路徑，需以 `powershell -Command "& '<path>' ..."` 安全呼叫；在 macOS/Linux 上需自動繼承 PATH。
* **區分環境受限與工具缺失**：若預檢腳本回報 `gcloudInstalled: true` 且 `configAccessBlocked: true` 或 `networkBlocked: true`（例如終端機沙盒阻擋 `~/.config/gcloud` 存取或切斷網路），**嚴禁**誤判為未安裝 `gcloud` 或未綁定帳單，必須向使用者說明已偵測到的 `gcloud` 路徑與實際限制原因，並先改以非沙盒模式（請求授權）或於本機終端機重檢。

## 3. 全方位費用防呆守則（補齊預算遙測延遲與 8 大爆帳風險）
由於 Google Cloud 預算推播存在數小時延遲，90% 雲端預算熔斷僅能防跨日緩慢消耗，無法阻止數分鐘內的瞬時暴衝或未納入清單之專案扣款。代理於任何專案開發、測試、評估或部署雲端服務時，必須嚴格遵守以下五項通用準則：
* **工具輸出、最大酬載檢查與重試上限（應用程式層級防爆）**：撰寫供模型讀取外部資料的工具函式（API、JSON、網頁）或評估管線（evaluation pipeline）時，必須強制加入最大酬載大小檢查（篩選目標欄位、去重與移除無關語系、停用 `indent=2` 縮排美化，建議單工具 `<= 24,000` 字元、單筆追蹤檔 `<= 100 KB`）；所有模型呼叫與評估重試必須設定嚴格次數上限（建議 `<= 3` 次）與有上限指數退避（bounded exponential backoff），並**嚴禁對不可重試的限制進行重試（如 `HTTP 400`/`401`/`403`、`InvalidArgument`、`PermissionDenied`、`BILLING_DISABLED`、`Spend Cap` 鎖定與硬配額上限）**；設計上線 Agent 時須設最大輪數上限，且在 GCP 隨用即付模式下未獲使用者同意不得啟動高併發多代理扇出（如大規模 `/swarm` 或 `run_workflow`）。
* **評估、高單價 API 與測試隔離**：建立評估設定（`eval_config.yaml`）預設僅啟用本機 0 詞元規則與輕量指定裁判，嚴禁未經同意啟用 Vertex AI 託管黑盒裁判（`hallucination`、`final_response_quality`、`tool_use_quality`）；日常單元測試呼叫模型 SDK 必須 mock 或加環境變數開關；呼叫 Veo 影片、Batch API、Context Caching（須設短 TTL）或任何批次腳本前，首次必須先測 `1` 筆並確認規模。
* **常駐資源與無上限部署把關**：部署 Cloud Run 預設必須設定 `--min-instances=0` 與明確 `--max-instances` 上限，公開端點（`--allow-unauthenticated`）須有簽章驗證或限流；未經使用者明確確認嚴禁建立按小時計費之常駐資源（Cloud SQL、GKE、GPU VM、Vertex AI 專屬端點、Cloud NAT / VPC Connector）；執行 `bq query` 須附 `--maximum_bytes_billed`。
* **全域 `HTTP 429` 斷路停損**：任何終端機命令輸出連續出現 `HTTP 429` / `RESOURCE_EXHAUSTED` 時，**嚴禁**自動反覆重跑或改參數連試（夾雜於 429 之間的成功呼叫仍照常計費），必須立即中止並檢查單次輸入大小、重試迴圈與配額狀態。
* **裸奔專案盤點、配額上限、費用異常偵測與不可私自繞過掛鉤**：執行環境預檢若發現 `unprotectedBillingProjects`（同帳單下已綁卡卻未啟用任一層雲端防護的專案），須主動提醒使用者納入防護或解除閒置專案帳單；完成防護後須引導優先使用 `skills/setup-guard/scripts/quota-guard.mjs`（Cloud Quotas REST API v1，免裝 `gcloud beta`）或透過 `quotaConsoleUrls` 設定 Vertex AI API 每分鐘請求／詞元配額（Quota）硬上限，並透過 `anomalyConsoleUrl` 檢視 Cloud Billing 費用異常偵測（Cost Anomaly Detection / Anomalies dashboard）確認異常警報通知已啟用。若 `SessionStart` 自動靜態掃描回報專案成本風險，須在修改相關檔案、執行評估或上雲部署前主動提醒使用者修補（修補後可視需要執行 `scripts/cost-audit.mjs` 複檢）。若本外掛 `cost-guard` 掛鉤回傳 `deny`，代理**嚴禁**未獲使用者明確同意即私自加上 `AGY_COST_GUARD_BYPASS=1`。

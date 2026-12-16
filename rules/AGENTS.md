# Agent Platform & 防刷卡安全代理守則

當啟用本外掛或執行 Agent Platform 相關操作時，人工智慧（AI）代理必須嚴格遵守以下準則：

## 1. 抵免額優先與零刷卡保障
* 代理在引導使用者進行雲端專案設定時，必須優先確認專案抵免額狀態與雲端防刷卡保護（官方原生 `Spend Cap`、`Cloud Monitoring` 1–3 分鐘脈搏斷電、90% 雲端自動熔斷）是否已部署，並透過多選 `ask_question` 讓使用者自由選擇欲啟用的雲端防護層組合。
* **目標專案選擇必須使用多選**：透過 `ask_question` 詢問使用者保護目標時，必須設定 `"is_multi_select": true`，題幹固定使用 `請選擇要設定 Agent Platform 90% 自動熔斷保護的目標 Google Cloud 專案`，且**不得**在題幹中寫死特定模型版本或世代名稱。
* **嚴禁猜測或硬編碼金額（適用 90% 預算與 Spend Cap）**：由於 Google Cloud API 未開放查詢促銷抵免額（Promotional Credits）餘額，代理在建立或更新 90% 預算警報或官方原生 `Spend Cap` 月上限前，**必須強制呼叫 `ask_question` 工具（JSON 格式）** 詢問使用者金額（`options` 至少需提供 2 個非金額之功能性輔助選項，**嚴禁傳入空陣列 `[]` 以免觸發工具參數驗證錯誤，亦嚴禁列出預設金額選項以免誤導使用者**，應引導使用者於自訂輸入欄直接輸入數字），同時自動偵測帳單帳戶綁定幣別（`currencyCode`）與啟用 `exclude-all-credits` / `EXCLUDE_ALL_CREDITS`。
* 若發生 `BILLING_DISABLED`、`Billing not enabled` 或 `403 Quota exceeded` 等錯誤，代表已觸發雲端自動熔斷（90% 預算或 1–3 分鐘脈搏斷電）或官方 `Spend Cap` 鎖定，代理應主動向使用者說明，**嚴禁**私自嘗試重新綁定帳單、解除 `Spend Cap` 或重試耗費大量 Token 的高成本操作。
* **重啟帳單並取消熔斷必須多選且確認自費風險**：僅當使用者明確要求重啟專案帳單、取消熔斷、解除 `Spend Cap` 或自費繼續執行時，代理始可協助解除保護；重啟帳單前**必須強制呼叫 `ask_question`** 並設定 `"is_multi_select": true` 讓使用者多選目標專案，同時附上單選確認題告知超過抵免額將直接由綁定帳單帳戶自費扣款，確認後始可執行 `--resume-billing`（若為官方 `Spend Cap` 鎖定，需以 `spend-cap.mjs --lift` 將 `spendCap.inputState` 改為 `AWAITING_NEXT_PERIOD`）。
* **嚴禁建議以預付卡、虛擬卡或扣款失敗作為費用上限**：Google Cloud 自助帳單採事後扣款（Postpay），不支援預付卡與虛擬卡；即便扣款失敗遭暫停帳單帳戶，已產生的超額費用仍屬於待清償欠款且可能影響資源保留與付款設定檔，代理不得提出此類錯誤建議。

## 2. 跨平台環境相容性（Windows & macOS）
* 進行環境偵測與 gcloud 安裝指引時，必須主動識別作業系統（Windows / macOS / Linux），並提供該平台專屬的黃金路徑（如 Windows 的 winget 或官方安裝包、macOS 的 Homebrew 或 curl 腳本）。
* 在 Windows 平台上執行指令時，嚴禁硬編碼含空格之路徑，需以 `powershell -Command "& '<path>' ..."` 安全呼叫；在 macOS/Linux 上需自動繼承 PATH。
* **區分環境受限與工具缺失**：若預檢腳本回報 `gcloudInstalled: true` 且 `configAccessBlocked: true` 或 `networkBlocked: true`（例如終端機沙盒阻擋 `~/.config/gcloud` 存取或切斷網路），**嚴禁**誤判為未安裝 `gcloud` 或未綁定帳單，必須向使用者說明已偵測到的 `gcloud` 路徑與實際限制原因，並先改以非沙盒模式（請求授權）或於本機終端機重檢。

## 3. 全方位費用防呆守則（補齊預算遙測延遲與 8 大爆帳風險）
由於 Google Cloud 預算推播存在數小時延遲，90% 雲端預算熔斷僅能防跨日緩慢消耗，無法阻止數分鐘內的瞬時暴衝或未納入清單之專案扣款。代理於任何專案開發、測試、評估或部署雲端服務時，必須嚴格遵守以下五項通用準則：
* **工具輸出與代理迴圈雙重上限**：撰寫供模型讀取外部資料的工具函式（API、JSON、網頁）時，必須篩選目標欄位、去重與移除無關語系、停用縮排美化（如 `indent=2`）並強制加入字數硬上限（建議 `<= 24,000` 字元）；設計上線 Agent 時須設最大輪數上限，且在 GCP 隨用即付模式下未獲使用者同意不得啟動高併發多代理扇出（如大規模 `/swarm` 或 `run_workflow`）。
* **評估、高單價 API 與測試隔離**：建立評估設定（`eval_config.yaml`）預設僅啟用本機 0 詞元規則與輕量指定裁判，嚴禁未經同意啟用 Vertex AI 託管黑盒裁判（`hallucination`、`final_response_quality`、`tool_use_quality`）；日常單元測試呼叫模型 SDK 必須 mock 或加環境變數開關；呼叫 Veo 影片、Batch API、Context Caching（須設短 TTL）或任何批次腳本前，首次必須先測 `1` 筆並確認規模。
* **常駐資源與無上限部署把關**：部署 Cloud Run 預設必須設定 `--min-instances=0` 與明確 `--max-instances` 上限，公開端點（`--allow-unauthenticated`）須有簽章驗證或限流；未經使用者明確確認嚴禁建立按小時計費之常駐資源（Cloud SQL、GKE、GPU VM、Vertex AI 專屬端點、Cloud NAT / VPC Connector）；執行 `bq query` 須附 `--maximum_bytes_billed`。
* **全域 `HTTP 429` 斷路停損**：任何終端機命令輸出連續出現 `HTTP 429` / `RESOURCE_EXHAUSTED` 時，**嚴禁**自動反覆重跑或改參數連試（夾雜於 429 之間的成功呼叫仍照常計費），必須立即中止並檢查單次輸入大小、重試迴圈與配額狀態。
* **裸奔專案盤點、配額上限與不可私自繞過掛鉤**：執行環境預檢若發現 `unprotectedBillingProjects`（同帳單下已綁卡卻未進熔斷名單的專案），須主動提醒使用者納入熔斷或解除閒置專案帳單；完成熔斷後須引導設定 Vertex AI API 配額（Quota）硬上限。若 `SessionStart` 自動靜態掃描回報專案成本風險，須在修改相關檔案、執行評估或上雲部署前主動提醒使用者修補（修補後可視需要執行 `scripts/cost-audit.mjs` 複檢）。若本外掛 `cost-guard` 掛鉤回傳 `deny`，代理**嚴禁**未獲使用者明確同意即私自加上 `AGY_COST_GUARD_BYPASS=1`。

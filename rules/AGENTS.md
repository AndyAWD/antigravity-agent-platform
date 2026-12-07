# Agent Platform & 防刷卡安全代理守則

當啟用本外掛或執行 Agent Platform 相關操作時，人工智慧（AI）代理必須嚴格遵守以下準則：

## 1. 抵免額優先與零刷卡保障
* 代理在引導使用者進行雲端專案設定時，必須優先確認專案抵免額狀態與 90% 雲端自動熔斷機制是否已部署。
* **目標專案選擇必須使用多選**：透過 `ask_question` 詢問使用者保護目標時，必須設定 `"is_multi_select": true`，題幹固定使用 `請選擇要設定 Agent Platform 90% 自動熔斷保護的目標 Google Cloud 專案`，且**不得**在題幹中寫死特定模型版本或世代名稱。
* **嚴禁猜測或硬編碼抵免額金額**：由於 Google Cloud API 未開放查詢促銷抵免額（Promotional Credits）餘額，代理在建立或更新 90% 預算警報前，**必須強制呼叫 `ask_question` 工具（JSON 格式）** 詢問使用者目前的可用抵免額總額（`options` 至少需提供 2 個非金額之功能性輔助選項，**嚴禁傳入空陣列 `[]` 以免觸發工具參數驗證錯誤，亦嚴禁列出預設金額選項以免誤導使用者**，應引導使用者於自訂輸入欄直接輸入數字），同時自動偵測帳單帳戶綁定幣別（`currencyCode`）與啟用 `--credit-types-treatment=exclude-all-credits`。
* 若發生 `BILLING_DISABLED`、`Billing not enabled` 或 `403 Quota exceeded` 等錯誤，代表已觸發 90% 自動熔斷防刷卡保護，代理應主動向使用者說明，**嚴禁**私自嘗試重新綁定帳單或重試耗費大量 Token 的高成本操作。
* **重啟帳單並取消熔斷必須多選且確認自費風險**：僅當使用者明確要求重啟專案帳單、取消熔斷或自費繼續執行時，代理始可協助解除保護；執行前**必須強制呼叫 `ask_question`** 並設定 `"is_multi_select": true` 讓使用者多選目標專案，同時附上單選確認題告知超過抵免額將直接由綁定帳單帳戶自費扣款，確認後始可執行 `--resume-billing`。

## 2. 跨平台環境相容性（Windows & macOS）
* 進行環境偵測與 gcloud 安裝指引時，必須主動識別作業系統（Windows / macOS / Linux），並提供該平台專屬的黃金路徑（如 Windows 的 winget 或官方安裝包、macOS 的 Homebrew 或 curl 腳本）。
* 在 Windows 平台上執行指令時，嚴禁硬編碼含空格之路徑，需以 `powershell -Command "& '<path>' ..."` 安全呼叫；在 macOS/Linux 上需自動繼承 PATH。
* **區分環境受限與工具缺失**：若預檢腳本回報 `gcloudInstalled: true` 且 `configAccessBlocked: true` 或 `networkBlocked: true`（例如終端機沙盒阻擋 `~/.config/gcloud` 存取或切斷網路），**嚴禁**誤判為未安裝 `gcloud` 或未綁定帳單，必須向使用者說明已偵測到的 `gcloud` 路徑與實際限制原因，並先改以非沙盒模式（請求授權）或於本機終端機重檢。

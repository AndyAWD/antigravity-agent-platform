---
name: cost-audit
description: 在任何 AI 或 Google Cloud 專案開工、新增評估或準備上雲部署前，執行 0-LLM 本機靜態掃描與 8 大爆帳風險健檢（檢查工具回傳字數上限、預設雲端託管評估、超肥追蹤檔、Cloud Run 常駐與無上限部署、高單價影片／快取／批次 API、未 mock 的真實雲端測試，以及同帳單未受保護裸奔專案與 Vertex AI 配額上限）。當使用者輸入 /antigravity-agent-platform:cost-audit 或要求「成本健檢」、「防爆帳檢查」、「上雲前費用審查」時觸發。
---

# Cloud & AI Cost Audit（上雲前與開工防爆帳健檢）

本技能提供**全程本機、零雲端計費**的靜態專案健檢流程，補齊 90% 預算熔斷對「數分鐘瞬時暴衝」與「漏保護專案」的防禦盲區，系統化排查 8 大常見 GCP / AI 帳單暴增根因。

---

## 🔄 標準健檢流程

### 步驟 1：執行專案靜態成本掃描（0-LLM、零雲端呼叫）

對使用者當前工作區（或指定目錄 `<TARGET_DIR>`）執行掃描腳本（若當前目錄非外掛根目錄，請改用實際外掛安裝路徑 `<PLUGIN_DIR>/skills/cost-audit/scripts/audit-project.mjs`）：

```bash
node skills/cost-audit/scripts/audit-project.mjs <TARGET_DIR>
```

腳本將檢查並回傳結構化 JSON 報告（`summary` 與 `findings`）：
1. **評估設定與追蹤檔風險**：`eval_config.yaml` 是否預設啟用 Vertex AI 託管裁判（`hallucination`、`final_response_quality`、`tool_use_quality`）；既有追蹤檔是否超過 `100 KB` 或單一工具回傳超過 `24,000` 字元。
2. **工具回傳膨脹風險**：`agents/`、`tools/` 等檔案是否以美化縮排傾倒整包 JSON 且缺少字數截斷上限常數。
3. **雲端常駐與無上限部署風險**：`apphosting.yaml`、`service.yaml`、`deploy*.sh`、`deploy*.ps1`、`*.tf` 是否開啟 `min-instances >= 1`、開放 `--allow-unauthenticated` 卻缺少 `--max-instances`，或宣告常駐按小時計費之 Cloud SQL / GKE / Vertex Endpoint / Cloud NAT。
4. **高單價與持續計費 AI API**：程式碼是否呼叫 Veo 影片生成、Batch Prediction、Context Caching（須設短 TTL 並主動清除）或直接呼叫 `EvaluateInstances`。
5. **測試誤打真實雲端**：`tests/` 內是否直接呼叫真實模型 SDK 卻缺少 mock 或環境變數閘門。

---

### 步驟 2：核對雲端專案保護與裸奔專案（選用，僅於使用者同意查雲端時）

若需一併核對 Google Cloud 帳單保護涵蓋度，請執行環境預檢：

```bash
node skills/agy-agent-platform/scripts/check-env.mjs
```

重點檢視回傳 JSON 中的三個防爆欄位：
- **`unprotectedBillingProjects`**：同一帳單帳戶下**已啟用帳單但尚未納入 90% 熔斷名單**的裸奔專案；逐一決定納入熔斷保護或執行 `gcloud billing projects unlink <IDLE_PROJECT_ID>` 斷開帳單。
- **`quotaConsoleUrls`**：各專案的 Google Cloud 配額頁面直達連結，確認已於 `Vertex AI API` 調降每分鐘請求數／詞元數上限（即時拒收、不計費之硬煞車）。
- **`killSwitchFunctionDeployed`**：確認 90% 預算熔斷函式處於 `ACTIVE` 狀態。

---

### 步驟 3：輸出分級修補清單與關鍵防呆提醒

依風險等級（`high` → `medium` → `info`）條列具體檔案、行號與修補動作，並提醒兩項原則：
1. **代理迴圈與多代理併發**：確認上線的 Agent 設定最大步驟／工具呼叫輪數上限，且在 GCP 隨用即付模式下不隨意啟動大規模平行子代理扇出。
2. **切勿依賴預付卡／虛擬卡或扣款失敗止損**：Google Cloud 自助帳單採先用後付（Postpay）且不支援預付卡與虛擬卡；即便扣款失敗導致帳單帳號停權，已產生之費用仍屬未清償欠款，真正的止損防線必須建立在「程式碼上限 ＋ 配額上限 ＋ 預算／支出上限保護」。

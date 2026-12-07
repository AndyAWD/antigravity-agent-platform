#!/usr/bin/env bash
# 一鍵部署 90% 抵免額自動熔斷 Cloud Run Function (macOS / Linux)
set -e

if ! command -v gcloud >/dev/null 2>&1; then
  for _dir in \
    "/opt/homebrew/bin" \
    "/opt/homebrew/share/google-cloud-sdk/bin" \
    "/usr/local/bin" \
    "/usr/local/share/google-cloud-sdk/bin" \
    "${HOME}/google-cloud-sdk/bin" \
    "${HOME}/.local/google-cloud-sdk/bin"; do
    if [ -x "${_dir}/gcloud" ]; then
      export PATH="${_dir}:${PATH}"
      break
    fi
  done
fi

if ! command -v gcloud >/dev/null 2>&1; then
  echo "❌ 錯誤：未偵測到 gcloud CLI，請先安裝 Google Cloud SDK 後再執行。" >&2
  exit 1
fi

RAW_TARGET_INPUT="${1:-}"
if [ -z "$RAW_TARGET_INPUT" ]; then
  _proj_err_file="$(mktemp)"
  if _proj_out="$(gcloud config get-value project 2>"$_proj_err_file")"; then
    RAW_TARGET_INPUT="$(printf '%s' "$_proj_out" | tr -d '\r')"
  else
    _proj_err="$(cat "$_proj_err_file")"
    rm -f "$_proj_err_file"
    if printf '%s' "$_proj_err" | grep -Eqi 'Operation not permitted|PermissionError|NamedConfigFileAccessError|EPERM|EACCES'; then
      echo "❌ 錯誤：無法讀取 gcloud 設定目錄（可能受限於沙盒或目錄權限不足），請以非沙盒模式或於本機終端機執行。" >&2
      printf '%s\n' "$_proj_err" | tail -n 5 >&2
      exit 1
    fi
  fi
  rm -f "$_proj_err_file"
fi
if [ "$RAW_TARGET_INPUT" = "(unset)" ]; then
  RAW_TARGET_INPUT=""
fi

TARGET_PROJECT_IDS_ARR=()
_normalized_targets="$(printf '%s' "$RAW_TARGET_INPUT" | tr ',;+' '   ')"
set -f
for _pid in $_normalized_targets; do
  [ -z "$_pid" ] && continue
  _dup=0
  for _existing in "${TARGET_PROJECT_IDS_ARR[@]}"; do
    if [ "$_existing" = "$_pid" ]; then
      _dup=1
      break
    fi
  done
  if [ "$_dup" -eq 0 ]; then
    TARGET_PROJECT_IDS_ARR+=("$_pid")
  fi
done
set +f

if [ "${#TARGET_PROJECT_IDS_ARR[@]}" -eq 0 ]; then
  echo "❌ 錯誤：未指定目標專案 ID，且 gcloud 尚未設定預設專案。"
  echo "💡 請先執行 gcloud config set project <PROJECT_ID> 或執行：bash cloud-function/deploy.sh \"<TARGET_PROJECT_ID_1>,<TARGET_PROJECT_ID_2>\""
  exit 1
fi

PRIMARY_TARGET_PROJECT_ID="${TARGET_PROJECT_IDS_ARR[0]}"
CONTROL_PROJECT_ID="${2:-$PRIMARY_TARGET_PROJECT_ID}"
REGION="${3:-us-central1}"
TOPIC_NAME="billing-kill-switch"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 使用 + 串接，避免與 gcloud --set-env-vars 的逗號分隔符衝突
TARGET_PROJECT_IDS_ENV="$(IFS=+; echo "${TARGET_PROJECT_IDS_ARR[*]}")"
TARGET_PROJECT_IDS_DISPLAY="$(IFS=,; echo "${TARGET_PROJECT_IDS_ARR[*]}")"

echo "🔧 [1/4] 正在為專案 (${CONTROL_PROJECT_ID}) 啟用自動熔斷必要之雲端 API..."
gcloud services enable \
  cloudresourcemanager.googleapis.com \
  cloudbilling.googleapis.com \
  billingbudgets.googleapis.com \
  pubsub.googleapis.com \
  cloudfunctions.googleapis.com \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  eventarc.googleapis.com \
  --project="${CONTROL_PROJECT_ID}" \
  --quiet

for _pid in "${TARGET_PROJECT_IDS_ARR[@]}"; do
  if [ "$_pid" != "${CONTROL_PROJECT_ID}" ]; then
    gcloud services enable cloudresourcemanager.googleapis.com cloudbilling.googleapis.com --project="${_pid}" --quiet
  fi
done

echo "🔎 [1.5/4] 正在驗證目標專案帳單狀態與單一帳單帳戶一致性..."
BILLING_ACCOUNTS_ARR=()
for _pid in "${TARGET_PROJECT_IDS_ARR[@]}"; do
  _ba_err_file="$(mktemp)"
  if ! _ba_raw="$(gcloud billing projects describe "${_pid}" --format="value(billingEnabled,billingAccountName)" 2>"$_ba_err_file")"; then
    _ba_err="$(cat "$_ba_err_file")"
    rm -f "$_ba_err_file"
    echo "❌ 查詢目標專案 (${_pid}) 帳單狀態失敗。" >&2
    if [ -n "$_ba_err" ]; then
      printf '%s\n' "$_ba_err" | tail -n 5 >&2
    fi
    exit 1
  fi
  rm -f "$_ba_err_file"
  _ba_enabled="$(printf '%s' "$_ba_raw" | cut -f1 | tr -d '\r' | tr '[:upper:]' '[:lower:]')"
  _ba_name="$(printf '%s' "$_ba_raw" | cut -f2 | tr -d '\r')"
  if [ "$_ba_enabled" != "true" ] || [ -z "$_ba_name" ]; then
    echo "❌ 目標專案 (${_pid}) 尚未綁定或未啟用有效帳單帳戶，無法加入共用 90% 熔斷保護。" >&2
    exit 1
  fi
  _ba_id="${_ba_name#billingAccounts/}"
  _ba_seen=0
  for _existing_ba in "${BILLING_ACCOUNTS_ARR[@]}"; do
    if [ "$_existing_ba" = "$_ba_id" ]; then
      _ba_seen=1
      break
    fi
  done
  if [ "$_ba_seen" -eq 0 ]; then
    BILLING_ACCOUNTS_ARR+=("$_ba_id")
  fi
done

if [ "${#BILLING_ACCOUNTS_ARR[@]}" -gt 1 ]; then
  echo "❌ 所選目標專案分屬多個帳單帳戶 (${BILLING_ACCOUNTS_ARR[*]})；單一共用 90% 熔斷僅能涵蓋同一帳單帳戶下之專案，請分組並使用不同的控制專案部署。" >&2
  exit 1
fi

echo "📨 [2/4] 正在確認 Cloud Pub/Sub 主題 (${TOPIC_NAME})..."
if ! gcloud pubsub topics describe "${TOPIC_NAME}" --project="${CONTROL_PROJECT_ID}" >/dev/null 2>&1; then
  gcloud pubsub topics create "${TOPIC_NAME}" --project="${CONTROL_PROJECT_ID}" --quiet
  echo "✅ 已建立 Pub/Sub 主題: projects/${CONTROL_PROJECT_ID}/topics/${TOPIC_NAME}"
else
  echo "✅ Pub/Sub 主題已存在: projects/${CONTROL_PROJECT_ID}/topics/${TOPIC_NAME}"
fi
# 預算通知服務代理必須能發布至主題，否則預算觸發時熔斷函式永遠不會執行
if ! gcloud pubsub topics add-iam-policy-binding "${TOPIC_NAME}" \
  --project="${CONTROL_PROJECT_ID}" \
  --member="serviceAccount:billing-budget-alert@system.gserviceaccount.com" \
  --role="roles/pubsub.publisher" \
  --quiet >/dev/null; then
  echo "❌ 無法授予 billing-budget-alert@system.gserviceaccount.com 主題發布權限，預算通知將無法觸發熔斷。" >&2
  echo "💡 請確認您具備控制專案 Owner (或 Pub/Sub Admin) 權限後重新執行。" >&2
  exit 1
fi
echo "✅ 已授予預算通知服務代理主題 (${TOPIC_NAME}) roles/pubsub.publisher"

# 原始碼雜湊 (SHA-256 前 12 碼，檔案順序須與 setup-killswitch.mjs 的 SOURCE_HASH_FILES 一致)
if command -v shasum >/dev/null 2>&1; then
  SOURCE_HASH="$(cat "${DIR}/index.js" "${DIR}/package.json" | shasum -a 256 | cut -c1-12)"
else
  SOURCE_HASH="$(cat "${DIR}/index.js" "${DIR}/package.json" | sha256sum | cut -c1-12)"
fi

echo "🚀 [3/4] 正在部署自動熔斷 Cloud Run Function 至專案: ${CONTROL_PROJECT_ID} (保護目標: ${TARGET_PROJECT_IDS_DISPLAY}, SOURCE_HASH=${SOURCE_HASH})..."
gcloud functions deploy billing-kill-switch-fn \
  --gen2 \
  --runtime=nodejs22 \
  --region="${REGION}" \
  --source="${DIR}" \
  --entry-point=stopBilling \
  --trigger-topic="${TOPIC_NAME}" \
  --project="${CONTROL_PROJECT_ID}" \
  --set-env-vars="TARGET_PROJECT_IDS=${TARGET_PROJECT_IDS_ENV},TARGET_PROJECT_ID=${PRIMARY_TARGET_PROJECT_ID},CONTROL_PROJECT_ID=${CONTROL_PROJECT_ID},KILL_SWITCH_THRESHOLD=0.9,SOURCE_HASH=${SOURCE_HASH}" \
  --quiet

echo "🔐 [4/4] 正在為 Cloud Run 函式執行身分設定解除帳單關聯 (IAM) 權限..."
RUNTIME_SA="$(gcloud functions describe billing-kill-switch-fn --gen2 --region="${REGION}" --project="${CONTROL_PROJECT_ID}" --format="value(serviceConfig.serviceAccountEmail)" 2>/dev/null | tr -d '\r')"
if [ -z "$RUNTIME_SA" ]; then
  PROJECT_NUMBER="$(gcloud projects describe "${CONTROL_PROJECT_ID}" --format="value(projectNumber)" | tr -d '\r')"
  RUNTIME_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
fi

# 依 Cloud Billing 文件，解除帳單需同時具備：
#   目標專案：Project Billing Manager + Project Browser
#   帳單帳戶：Billing Account Viewer (或 Administrator)
# 任一項失敗即中止並顯示 gcloud 錯誤，不得靜默忽略
IAM_FAILED=0
bind_or_fail() {
  local desc="$1"; shift
  if "$@" --quiet >/dev/null; then
    echo "  ✅ ${desc}"
  else
    echo "  ❌ 失敗：${desc}" >&2
    IAM_FAILED=1
  fi
}

for _pid in "${TARGET_PROJECT_IDS_ARR[@]}"; do
  bind_or_fail "目標專案 (${_pid}) roles/billing.projectManager" \
    gcloud projects add-iam-policy-binding "${_pid}" \
    --member="serviceAccount:${RUNTIME_SA}" --role="roles/billing.projectManager" --condition=None

  bind_or_fail "目標專案 (${_pid}) roles/browser" \
    gcloud projects add-iam-policy-binding "${_pid}" \
    --member="serviceAccount:${RUNTIME_SA}" --role="roles/browser" --condition=None
done

for _ba_id in "${BILLING_ACCOUNTS_ARR[@]}"; do
  bind_or_fail "帳單帳戶 (${_ba_id}) roles/billing.viewer" \
    gcloud billing accounts add-iam-policy-binding "${_ba_id}" \
    --billing-project="${CONTROL_PROJECT_ID}" \
    --member="serviceAccount:${RUNTIME_SA}" --role="roles/billing.viewer"
done

if [ "$IAM_FAILED" -ne 0 ]; then
  echo "❌ 服務帳戶 (${RUNTIME_SA}) 權限設定未完成，熔斷函式將無法拔除帳單 (PERMISSION_DENIED)。" >&2
  echo "💡 請確認您具備目標專案 Owner (或 Project IAM Admin) 及帳單帳戶 Billing Account Administrator 權限後重新執行。" >&2
  exit 1
fi
echo "✅ Cloud Run Function (billing-kill-switch-fn) 部署完成，並已授權服務帳戶 (${RUNTIME_SA}) 保護目標專案 [${TARGET_PROJECT_IDS_DISPLAY}]！"

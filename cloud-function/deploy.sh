#!/usr/bin/env bash
# 一鍵部署 90% 抵免額自動熔斷 Cloud Run Function (macOS / Linux)
set -e

DEFAULT_PROJ="$(gcloud config get-value project 2>/dev/null | tr -d '\r')"
if [ "$DEFAULT_PROJ" = "(unset)" ]; then
  DEFAULT_PROJ=""
fi

TARGET_PROJECT_ID="${1:-$DEFAULT_PROJ}"
CONTROL_PROJECT_ID="${2:-$TARGET_PROJECT_ID}"
REGION="${3:-us-central1}"
TOPIC_NAME="billing-kill-switch"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ -z "$TARGET_PROJECT_ID" ]; then
  echo "❌ 錯誤：未指定目標專案 ID，且 gcloud 尚未設定預設專案。"
  echo "💡 請先執行 gcloud config set project <PROJECT_ID> 或執行：bash cloud-function/deploy.sh <TARGET_PROJECT_ID>"
  exit 1
fi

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

if [ "${TARGET_PROJECT_ID}" != "${CONTROL_PROJECT_ID}" ]; then
  gcloud services enable cloudresourcemanager.googleapis.com cloudbilling.googleapis.com --project="${TARGET_PROJECT_ID}" --quiet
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

echo "🚀 [3/4] 正在部署自動熔斷 Cloud Run Function 至專案: ${CONTROL_PROJECT_ID} (保護目標: ${TARGET_PROJECT_ID}, SOURCE_HASH=${SOURCE_HASH})..."
gcloud functions deploy billing-kill-switch-fn \
  --gen2 \
  --runtime=nodejs22 \
  --region="${REGION}" \
  --source="${DIR}" \
  --entry-point=stopBilling \
  --trigger-topic="${TOPIC_NAME}" \
  --project="${CONTROL_PROJECT_ID}" \
  --set-env-vars="TARGET_PROJECT_ID=${TARGET_PROJECT_ID},KILL_SWITCH_THRESHOLD=0.9,SOURCE_HASH=${SOURCE_HASH}" \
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

bind_or_fail "目標專案 (${TARGET_PROJECT_ID}) roles/billing.projectManager" \
  gcloud projects add-iam-policy-binding "${TARGET_PROJECT_ID}" \
  --member="serviceAccount:${RUNTIME_SA}" --role="roles/billing.projectManager" --condition=None

bind_or_fail "目標專案 (${TARGET_PROJECT_ID}) roles/browser" \
  gcloud projects add-iam-policy-binding "${TARGET_PROJECT_ID}" \
  --member="serviceAccount:${RUNTIME_SA}" --role="roles/browser" --condition=None

BILLING_ACCOUNT_NAME="$(gcloud billing projects describe "${TARGET_PROJECT_ID}" --format="value(billingAccountName)" 2>/dev/null | tr -d '\r')"
if [ -z "$BILLING_ACCOUNT_NAME" ]; then
  echo "  ❌ 無法取得目標專案 (${TARGET_PROJECT_ID}) 綁定之帳單帳戶，無法授予帳單帳戶權限。" >&2
  IAM_FAILED=1
else
  BILLING_ACCOUNT_ID="${BILLING_ACCOUNT_NAME#billingAccounts/}"
  bind_or_fail "帳單帳戶 (${BILLING_ACCOUNT_ID}) roles/billing.viewer" \
    gcloud billing accounts add-iam-policy-binding "${BILLING_ACCOUNT_ID}" \
    --billing-project="${CONTROL_PROJECT_ID}" \
    --member="serviceAccount:${RUNTIME_SA}" --role="roles/billing.viewer"
fi

if [ "$IAM_FAILED" -ne 0 ]; then
  echo "❌ 服務帳戶 (${RUNTIME_SA}) 權限設定未完成，熔斷函式將無法拔除帳單 (PERMISSION_DENIED)。" >&2
  echo "💡 請確認您具備目標專案 Owner (或 Project IAM Admin) 及帳單帳戶 Billing Account Administrator 權限後重新執行。" >&2
  exit 1
fi
echo "✅ Cloud Run Function (billing-kill-switch-fn) 部署完成，並已授權服務帳戶 (${RUNTIME_SA}) 執行專案帳單解綁！"

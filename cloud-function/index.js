let cachedDefaultBillingClient = null;

async function getDefaultBillingClient() {
  if (!cachedDefaultBillingClient) {
    const { CloudBillingClient } = await import('@google-cloud/billing');
    cachedDefaultBillingClient = new CloudBillingClient();
  }
  return cachedDefaultBillingClient;
}

/**
 * 將輸入轉換為有限數值；非數值或 NaN/Infinity 時回傳預設值
 */
function toFiniteNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 解析環境變數中的保護目標專案清單（支援 TARGET_PROJECT_IDS 以空白、逗號、分號或加號分隔，並向下相容 TARGET_PROJECT_ID）
 */
export function parseTargetProjectIds(env = process.env) {
  const raw =
    [env.TARGET_PROJECT_IDS, env.TARGET_PROJECT_ID, env.GOOGLE_CLOUD_PROJECT, env.GCLOUD_PROJECT].find(
      (v) => typeof v === 'string' && v.trim().length > 0
    ) || '';
  const seen = new Set();
  const ids = [];
  for (const part of String(raw).split(/[\s,;+]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ids.push(trimmed);
  }
  return ids;
}

/**
 * 安排解除帳單順序：若控制專案本身也在保護清單內，將其移至最後解除，確保其餘同夥專案先行斷電
 */
export function orderTargetProjectsForUnlink(projectIds, controlProjectId = '') {
  const control = String(controlProjectId || '').trim();
  if (!control) return [...projectIds];
  const others = [];
  let hasControl = false;
  for (const pid of projectIds) {
    if (pid === control) {
      hasControl = true;
    } else {
      others.push(pid);
    }
  }
  return hasControl ? [...others, control] : others;
}

/**
 * 解析 Cloud Functions Gen1 (Legacy Event) 與 Gen2 (Eventarc / CloudEvent) 的 Pub/Sub 訊息內容
 */
export function parsePubSubPayload(event) {
  if (!event) return {};

  // 取得可能的 base64 字串來源 (相容 Gen1 event.data 與 Gen2 event.data.message.data / event.message.data)
  const rawBase64 =
    typeof event.data === 'string'
      ? event.data
      : typeof event.data?.message?.data === 'string'
      ? event.data.message.data
      : typeof event.message?.data === 'string'
      ? event.message.data
      : null;

  if (rawBase64) {
    try {
      const decoded = Buffer.from(rawBase64, 'base64').toString('utf8');
      return JSON.parse(decoded);
    } catch (err) {
      console.warn('Failed to parse base64 Pub/Sub payload as JSON:', err.message);
      return {};
    }
  }

  if (typeof event.data === 'object' && event.data !== null && !event.data.message) {
    return event.data;
  }

  return {};
}

/**
 * 建立接收 Cloud Billing 預算警示的處理函式（支援單一與多專案共用保護）
 */
export function createStopBillingHandler({ billingClient = null, env = process.env } = {}) {
  return async (event, context) => {
    console.log('Received billing alert notification via Pub/Sub');

    const budgetData = parsePubSubPayload(event);
    console.log('Budget Alert Data:', JSON.stringify(budgetData));

    // 解綁對象只採用部署時設定之環境變數，不接受訊息內容覆寫或擴增，
    // 避免任何能發布至主題者指定其他專案拔除帳單
    const targetProjectIds = parseTargetProjectIds(env);
    if (targetProjectIds.length === 0) {
      console.error('[ERROR] TARGET_PROJECT_IDS / TARGET_PROJECT_ID is not configured in environment variables.');
      return;
    }

    const allowedSet = new Set(targetProjectIds);
    const payloadTargets = [];
    if (typeof budgetData.targetProjectId === 'string' && budgetData.targetProjectId.trim()) {
      payloadTargets.push(budgetData.targetProjectId.trim());
    }
    if (Array.isArray(budgetData.targetProjectIds)) {
      for (const item of budgetData.targetProjectIds) {
        if (typeof item === 'string' && item.trim()) {
          payloadTargets.push(item.trim());
        }
      }
    }
    const unauthorizedTargets = payloadTargets.filter((id) => !allowedSet.has(id));
    if (unauthorizedTargets.length > 0) {
      console.warn(
        `[WARN] Ignoring payload target project(s) (${unauthorizedTargets.join(', ')}); this function only protects [${targetProjectIds.join(', ')}].`
      );
    }

    const controlProjectId =
      env.CONTROL_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT || '';
    const rawThreshold = Number(env.KILL_SWITCH_THRESHOLD);
    const threshold = Number.isFinite(rawThreshold) && rawThreshold > 0 && rawThreshold <= 1 ? rawThreshold : 0.9;
    const client = billingClient || (await getDefaultBillingClient());

    // 支援安全演練模式 (Dry-Run)：驗證全部受保護專案之 Cloud Billing API 讀取權限，但不實際拔除帳單
    if (budgetData.dryRun) {
      const dryRunFailed = [];
      for (const pid of targetProjectIds) {
        try {
          const [billingInfo] = await client.getProjectBillingInfo({
            name: `projects/${pid}`,
          });
          console.log(
            `[DRY RUN] Permission check passed for ${pid}. Current billingEnabled=${billingInfo.billingEnabled}, billingAccountName=${billingInfo.billingAccountName}`
          );
        } catch (error) {
          console.error(`[DRY RUN ERROR] Failed permission check for project ${pid}:`, error);
          dryRunFailed.push(pid);
        }
      }
      if (dryRunFailed.length > 0) {
        throw new Error(`Dry-run permission check failed for project(s): ${dryRunFailed.join(', ')}`);
      }
      return;
    }

    const costAmount = toFiniteNumber(budgetData.costAmount, 0);
    const budgetAmount = toFiniteNumber(budgetData.budgetAmount, 0);
    const alertThresholdExceeded = toFiniteNumber(budgetData.alertThresholdExceeded, 0);
    const forceKill = Boolean(budgetData.forceKill);

    // Cloud Billing Pub/Sub 每天會發送多次例行進度通知，必須確認用量已達 90% 門檻才執行解綁
    if (
      !forceKill &&
      budgetAmount > 0 &&
      costAmount < budgetAmount * threshold &&
      alertThresholdExceeded < threshold
    ) {
      console.log(
        `[SAFE] Current spend (${costAmount} ${budgetData.currencyCode || ''}) is below ${
          threshold * 100
        }% of budget (${budgetAmount} ${budgetData.currencyCode || ''}). No action needed.`
      );
      return;
    }

    if (!forceKill && budgetAmount <= 0 && alertThresholdExceeded < threshold) {
      console.log('[SAFE] No valid threshold or budget amount exceeded in payload. Skipping unlink.');
      return;
    }

    const orderedTargets = orderTargetProjectsForUnlink(targetProjectIds, controlProjectId);
    console.log(
      `Threshold reached! Checking current billing info for ${orderedTargets.length} project(s): ${orderedTargets.join(', ')}...`
    );

    const unlinked = [];
    const alreadyDisabled = [];
    const failed = [];

    for (const pid of orderedTargets) {
      const projectResourceName = `projects/${pid}`;
      try {
        const [billingInfo] = await client.getProjectBillingInfo({
          name: projectResourceName,
        });

        if (billingInfo.billingEnabled) {
          console.log(`[KILL SWITCH] Disabling billing for project ${pid} to prevent credit card charges...`);
          // 將 billingAccountName 設為空字串即為解除帳單關聯 (Unlink)
          await client.updateProjectBillingInfo({
            name: projectResourceName,
            projectBillingInfo: { billingAccountName: '' },
          });
          console.log(`[KILL SWITCH] Successfully unlinked billing for project ${pid}! All billable API calls stopped.`);
          unlinked.push(pid);
        } else {
          console.log(`Billing is already disabled/unlinked for project: ${pid}. No action needed.`);
          alreadyDisabled.push(pid);
        }
      } catch (error) {
        console.error(`[ERROR] Failed to disable billing for project ${pid}:`, error);
        failed.push(pid);
      }
    }

    console.log(
      `[KILL SWITCH SUMMARY] unlinked=[${unlinked.join(', ')}], alreadyDisabled=[${alreadyDisabled.join(', ')}], failed=[${failed.join(', ')}]`
    );

    if (failed.length > 0) {
      throw new Error(`Failed to disable billing for project(s): ${failed.join(', ')}`);
    }
  };
}

/**
 * 接收 Cloud Billing 預算警示的 Cloud Pub/Sub 觸發事件
 * 當支出達 90% 時自動將所有受保護專案解除帳單關聯 (Unlink)，達成硬性斷電熔斷
 */
export const stopBilling = createStopBillingHandler();

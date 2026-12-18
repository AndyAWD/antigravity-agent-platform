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
 * 從 Cloud Monitoring Schema 1.2 incident 物件安全擷取對應專案 ID
 */
export function extractIncidentProjectId(incident) {
  if (!incident || typeof incident !== 'object') return '';
  const candidates = [
    incident.scoping_project_id,
    incident.resource?.labels?.project_id,
    incident.resource?.labels?.project
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return '';
}

/**
 * 依據 Pub/Sub 訊息類型（Cloud Monitoring Schema 1.2 或 Cloud Billing Budget）決定是否執行斷電與目標清單
 * 安全原則：任何情況下只會解除部署時 TARGET_PROJECT_IDS 白名單內的專案，絕不信任訊息注入未授權專案
 */
export function evaluateKillSwitchTrigger(
  payload,
  {
    targetProjectIds = [],
    controlProjectId = '',
    threshold = 0.9,
    monitoringUnlinkScope = 'incident_project'
  } = {}
) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const allowedSet = new Set(targetProjectIds);

  // 1. Cloud Monitoring Alerting Policy Webhook / Pub/Sub Payload (Schema v1.2)
  if (data.incident && typeof data.incident === 'object') {
    const incident = data.incident;
    const state = String(incident.state || '').trim().toLowerCase();
    const policyName = incident.policy_name || 'unknown-policy';
    const conditionName = incident.condition_name || 'unknown-condition';

    // 僅在事件開啟 (open) 時斷電；closed（復原通知）或其他狀態絕不觸發二度斷電
    if (state !== 'open') {
      return {
        shouldUnlink: false,
        source: 'monitoring',
        reason: `incident_state_${state || 'empty'}`,
        targets: [],
        detail: `Monitoring incident "${policyName}" (${conditionName}) state="${state || 'empty'}" is not open.`
      };
    }

    const incidentProjectId = extractIncidentProjectId(incident);
    const scope = String(monitoringUnlinkScope || 'incident_project').trim().toLowerCase();

    if (incidentProjectId) {
      if (!allowedSet.has(incidentProjectId)) {
        return {
          shouldUnlink: false,
          source: 'monitoring',
          reason: 'unauthorized_incident_project',
          targets: [],
          detail: `Monitoring incident project "${incidentProjectId}" is not in allowed TARGET_PROJECT_IDS [${targetProjectIds.join(', ')}].`
        };
      }
      const targets =
        scope === 'all'
          ? orderTargetProjectsForUnlink(targetProjectIds, controlProjectId)
          : [incidentProjectId];
      return {
        shouldUnlink: true,
        source: 'monitoring',
        reason: 'monitoring_incident_open',
        targets,
        detail: `Monitoring pulse alert "${policyName}" (${conditionName}) opened for project "${incidentProjectId}".`
      };
    }

    // 若 incident 未帶專案欄位：單專案直接保護該唯一目標；多專案除非顯式設為 all，否則拒絕避免誤殺
    if (targetProjectIds.length === 1 || scope === 'all') {
      return {
        shouldUnlink: true,
        source: 'monitoring',
        reason: 'monitoring_incident_open_no_project_field',
        targets: orderTargetProjectsForUnlink(targetProjectIds, controlProjectId),
        detail: `Monitoring pulse alert "${policyName}" (${conditionName}) opened.`
      };
    }

    return {
      shouldUnlink: false,
      source: 'monitoring',
      reason: 'missing_incident_project_multi_target',
      targets: [],
      detail: `Monitoring incident "${policyName}" lacks scoping_project_id while protecting multiple projects.`
    };
  }

  // 2. Cloud Billing Cost Anomaly Detection Pub/Sub 通知（早期費用異常預警，預設僅記錄不誤拔帳單）
  if (typeof data.anomalyName === 'string' && data.anomalyName.trim().length > 0) {
    const resourceName = data.resourceDisplayName || data.resourceName || 'unknown-resource';
    const parts = [];
    if (data.actualSpendAmount !== undefined && data.actualSpendAmount !== null) {
      parts.push(`actual=${data.actualSpendAmount}`);
    }
    if (data.deviationAmount !== undefined && data.deviationAmount !== null) {
      parts.push(`deviation=${data.deviationAmount}`);
    }
    if (data.deviationPercentage !== undefined && data.deviationPercentage !== null) {
      parts.push(`deviationPct=${data.deviationPercentage}%`);
    }
    const summary = parts.length > 0 ? ` (${parts.join(', ')})` : '';
    return {
      shouldUnlink: false,
      source: 'billing_anomaly',
      reason: 'anomaly_notification_info_only',
      targets: [],
      detail: `Cost Anomaly notification "${data.anomalyName}" for ${resourceName}${summary} received; logged without unlinking billing.`
    };
  }

  // 3. Cloud Billing Budget Pub/Sub 警示（支援多專案共用抵免額池）
  const costAmount = toFiniteNumber(data.costAmount, 0);
  const budgetAmount = toFiniteNumber(data.budgetAmount, 0);
  const alertThresholdExceeded = toFiniteNumber(data.alertThresholdExceeded, 0);
  const forceKill = Boolean(data.forceKill);

  // Cloud Billing Pub/Sub 每天會發送多次例行進度通知，必須確認用量已達門檻才執行解綁
  if (
    !forceKill &&
    budgetAmount > 0 &&
    costAmount < budgetAmount * threshold &&
    alertThresholdExceeded < threshold
  ) {
    return {
      shouldUnlink: false,
      source: 'billing_budget',
      reason: 'below_threshold',
      targets: [],
      detail: `Current spend (${costAmount} ${data.currencyCode || ''}) is below ${threshold * 100}% of budget (${budgetAmount} ${data.currencyCode || ''}).`
    };
  }

  if (!forceKill && budgetAmount <= 0 && alertThresholdExceeded < threshold) {
    return {
      shouldUnlink: false,
      source: 'billing_budget',
      reason: 'no_valid_threshold',
      targets: [],
      detail: 'No valid threshold or budget amount exceeded in payload.'
    };
  }

  return {
    shouldUnlink: true,
    source: 'billing_budget',
    reason: forceKill ? 'force_kill' : 'budget_threshold_reached',
    targets: orderTargetProjectsForUnlink(targetProjectIds, controlProjectId),
    detail: forceKill
      ? 'Force kill signal received.'
      : `Budget threshold (${threshold * 100}%) reached (${costAmount}/${budgetAmount} ${data.currencyCode || ''}).`
  };
}

/**
 * 建立接收 Cloud Billing 預算警示與 Cloud Monitoring 脈搏警報的處理函式（支援單一與多專案保護）
 */
export function createStopBillingHandler({ billingClient = null, env = process.env } = {}) {
  return async (event, context) => {
    console.log('Received billing/monitoring alert notification via Pub/Sub');

    const payload = parsePubSubPayload(event);
    console.log('Alert Payload:', JSON.stringify(payload));

    // 解綁對象只採用部署時設定之環境變數，不接受訊息內容覆寫或擴增，
    // 避免任何能發布至主題者指定其他專案拔除帳單
    const targetProjectIds = parseTargetProjectIds(env);
    if (targetProjectIds.length === 0) {
      console.error('[ERROR] TARGET_PROJECT_IDS / TARGET_PROJECT_ID is not configured in environment variables.');
      return;
    }

    const allowedSet = new Set(targetProjectIds);
    const payloadTargets = [];
    if (typeof payload.targetProjectId === 'string' && payload.targetProjectId.trim()) {
      payloadTargets.push(payload.targetProjectId.trim());
    }
    if (Array.isArray(payload.targetProjectIds)) {
      for (const item of payload.targetProjectIds) {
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
    const monitoringUnlinkScope = env.MONITORING_UNLINK_SCOPE || 'incident_project';
    const client = billingClient || (await getDefaultBillingClient());

    // 支援安全演練模式 (Dry-Run)：驗證全部受保護專案之 Cloud Billing API 讀取權限，但不實際拔除帳單
    if (payload.dryRun) {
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

    const decision = evaluateKillSwitchTrigger(payload, {
      targetProjectIds,
      controlProjectId,
      threshold,
      monitoringUnlinkScope
    });

    if (!decision.shouldUnlink) {
      const logPrefix = decision.reason === 'unauthorized_incident_project' ? '[WARN]' : '[SAFE]';
      console.log(`${logPrefix} [${decision.source}] ${decision.detail} No action needed.`);
      return;
    }

    const orderedTargets = decision.targets;
    console.log(
      `[TRIGGER:${decision.source}] ${decision.detail} Checking current billing info for ${orderedTargets.length} project(s): ${orderedTargets.join(', ')}...`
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
      `[KILL SWITCH SUMMARY] source=${decision.source}, unlinked=[${unlinked.join(', ')}], alreadyDisabled=[${alreadyDisabled.join(', ')}], failed=[${failed.join(', ')}]`
    );

    if (failed.length > 0) {
      throw new Error(`Failed to disable billing for project(s): ${failed.join(', ')}`);
    }
  };
}

/**
 * 接收 Cloud Billing 預算警示與 Cloud Monitoring 脈搏警報的 Cloud Pub/Sub 觸發事件
 * 達 90% 預算門檻或收到 Monitoring open 警報時自動解除受保護專案帳單關聯 (Unlink)
 */
export const stopBilling = createStopBillingHandler();

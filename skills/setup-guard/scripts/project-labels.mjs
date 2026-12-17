import { execSync } from 'child_process';
import { extractExecErrorOutput, summarizeGcloudError } from './gcloud-utils.mjs';

/**
 * Google Cloud Project Labels 鍵名定義（無須組織權限，個人帳號與企業專案皆適用）
 * 以正交分層設計取代舊式單一熔斷概念：各防護層由對應腳本獨立更新，互不覆蓋。
 */
export const PROJECT_LABEL_KEYS = Object.freeze({
  managed: 'agy_managed',
  spendCap: 'agy_spend_cap',
  pulseGuard: 'agy_pulse_guard',
  budgetGuard: 'agy_budget_guard'
});

/**
 * 各防護層標籤允許值（明確區分底層行為）：
 * - spendCap: active（生效中）/ lifted（當月解除鎖定，下月自動恢復）/ off（已刪除或停用）
 * - pulseGuard: active（生效中）/ paused（手動暫停，須手動重啟）/ off（已刪除或停用）
 * - budgetGuard: active（生效中）/ off（已解除或停用）
 */
export const PROJECT_LABEL_VALUES = Object.freeze({
  managed: Object.freeze(['true']),
  spendCap: Object.freeze(['active', 'lifted', 'off']),
  pulseGuard: Object.freeze(['active', 'paused', 'off']),
  budgetGuard: Object.freeze(['active', 'off'])
});

const GCP_LABEL_KEY_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const GCP_LABEL_VALUE_RE = /^[a-z0-9_-]{0,63}$/;
const GCP_PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/i;

const KEY_ALLOWED_VALUES = Object.freeze({
  [PROJECT_LABEL_KEYS.managed]: new Set(PROJECT_LABEL_VALUES.managed),
  [PROJECT_LABEL_KEYS.spendCap]: new Set(PROJECT_LABEL_VALUES.spendCap),
  [PROJECT_LABEL_KEYS.pulseGuard]: new Set(PROJECT_LABEL_VALUES.pulseGuard),
  [PROJECT_LABEL_KEYS.budgetGuard]: new Set(PROJECT_LABEL_VALUES.budgetGuard)
});

/**
 * 依傳入的防護層狀態建構合法之 GCP Project Labels 更新物件
 */
export function buildGuardLabelUpdates({
  managed = true,
  spendCap = '',
  pulseGuard = '',
  budgetGuard = ''
} = {}) {
  const updates = {};

  if (managed) {
    updates[PROJECT_LABEL_KEYS.managed] = 'true';
  }
  if (spendCap !== undefined && spendCap !== null && String(spendCap).trim() !== '') {
    updates[PROJECT_LABEL_KEYS.spendCap] = String(spendCap).trim().toLowerCase();
  }
  if (pulseGuard !== undefined && pulseGuard !== null && String(pulseGuard).trim() !== '') {
    updates[PROJECT_LABEL_KEYS.pulseGuard] = String(pulseGuard).trim().toLowerCase();
  }
  if (budgetGuard !== undefined && budgetGuard !== null && String(budgetGuard).trim() !== '') {
    updates[PROJECT_LABEL_KEYS.budgetGuard] = String(budgetGuard).trim().toLowerCase();
  }

  return validateProjectLabelUpdates(updates);
}

/**
 * 驗證標籤鍵值是否符合 GCP Project Label 規則與本外掛定義之狀態值
 */
export function validateProjectLabelUpdates(rawUpdates = {}) {
  if (!rawUpdates || typeof rawUpdates !== 'object' || Array.isArray(rawUpdates)) {
    throw new Error('Project label updates must be a plain object.');
  }

  const normalized = {};
  for (const [rawKey, rawVal] of Object.entries(rawUpdates)) {
    const key = String(rawKey || '').trim().toLowerCase();
    const val = String(rawVal ?? '').trim().toLowerCase();

    if (!GCP_LABEL_KEY_RE.test(key)) {
      throw new Error(`Invalid GCP project label key: "${rawKey}"`);
    }
    if (!GCP_LABEL_VALUE_RE.test(val)) {
      throw new Error(`Invalid GCP project label value for "${key}": "${rawVal}"`);
    }
    const allowedSet = KEY_ALLOWED_VALUES[key];
    if (allowedSet && !allowedSet.has(val)) {
      throw new Error(
        `Unsupported value "${val}" for label "${key}". Allowed values: ${[...allowedSet].join(', ')}`
      );
    }
    normalized[key] = val;
  }

  return normalized;
}

/**
 * 將標籤物件序列化為確定性排序之 gcloud --update-labels 參數值（key1=val1,key2=val2）
 */
export function formatUpdateLabelsArg(labels = {}) {
  const validated = validateProjectLabelUpdates(labels);
  const keys = Object.keys(validated).sort();
  if (keys.length === 0) {
    throw new Error('At least one project label is required.');
  }
  return keys.map((k) => `${k}=${validated[k]}`).join(',');
}

/**
 * 透過 gcloud projects update 同步目標專案的 GCP Project Labels（非阻斷降級：失敗不推翻已建立之雲端防護）
 */
export function syncProjectGuardLabels({
  gcloud = 'gcloud',
  projectId,
  labels,
  execSyncImpl = execSync,
  quiet = false
} = {}) {
  const pid = String(projectId || '').trim();
  if (!pid || !GCP_PROJECT_ID_RE.test(pid)) {
    const error = `無效的專案 ID："${projectId}"，無法更新專案標籤。`;
    if (!quiet) console.warn(`⚠️ ${error}`);
    return { ok: false, projectId: pid, labels: {}, error };
  }

  let validated;
  let labelArg;
  try {
    validated = validateProjectLabelUpdates(labels);
    labelArg = formatUpdateLabelsArg(validated);
  } catch (err) {
    const error = err?.message || String(err);
    if (!quiet) console.warn(`⚠️ 專案 (${pid}) 標籤驗證失敗：${error}`);
    return { ok: false, projectId: pid, labels: {}, error };
  }

  const command = `${gcloud} projects update ${pid} --update-labels=${labelArg} --quiet`;
  try {
    execSyncImpl(command, {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    });
    if (!quiet) {
      console.log(`🏷️ 已同步專案 (${pid}) 標籤：${labelArg}`);
    }
    return { ok: true, projectId: pid, labels: validated, labelArg, command };
  } catch (err) {
    const summary = summarizeGcloudError(extractExecErrorOutput(err)) || err?.message || '未知錯誤';
    if (!quiet) {
      console.warn(`⚠️ 無法更新專案 (${pid}) 標籤 (${labelArg})（不影響已設定之雲端防護）：${summary}`);
    }
    return { ok: false, projectId: pid, labels: validated, labelArg, command, error: summary };
  }
}

function normalizeKnownLabelValue(rawValue, allowedValues) {
  if (typeof rawValue !== 'string') return '';
  const cleaned = rawValue.trim().toLowerCase();
  return allowedValues.includes(cleaned) ? cleaned : '';
}

/**
 * 解析單一 GCP 專案之 labels 物件，推算各防護層狀態與是否具備生效中防護
 */
export function parseProjectGuardLabels(rawLabels = {}) {
  const labels = rawLabels && typeof rawLabels === 'object' && !Array.isArray(rawLabels) ? rawLabels : {};
  const managed = String(labels[PROJECT_LABEL_KEYS.managed] || '').trim().toLowerCase() === 'true';
  const spendCap = normalizeKnownLabelValue(labels[PROJECT_LABEL_KEYS.spendCap], PROJECT_LABEL_VALUES.spendCap);
  const pulseGuard = normalizeKnownLabelValue(labels[PROJECT_LABEL_KEYS.pulseGuard], PROJECT_LABEL_VALUES.pulseGuard);
  const budgetGuard = normalizeKnownLabelValue(labels[PROJECT_LABEL_KEYS.budgetGuard], PROJECT_LABEL_VALUES.budgetGuard);

  const activeLayers = [];
  if (spendCap === 'active') activeLayers.push('spend_cap');
  if (pulseGuard === 'active') activeLayers.push('pulse_guard');
  if (budgetGuard === 'active') activeLayers.push('budget_guard');

  return {
    managed,
    spendCap,
    pulseGuard,
    budgetGuard,
    activeLayers,
    isProtectedByLabels: activeLayers.length > 0,
    hasAnyGuardLabel: Boolean(managed || spendCap || pulseGuard || budgetGuard)
  };
}

/**
 * 依據單一專案在操作後的所有官方 Spend Cap 預算清單，推算 agy_spend_cap 應寫入之精確狀態：
 * - 至少 1 筆生效中（CONFIGURED 或 ENFORCED）-> 'active'
 * - 尚有 Spend Cap 但全數處於當月解除（AWAITING_NEXT_PERIOD 且非 ENFORCED）-> 'lifted'
 * - 該專案已無任何 Spend Cap -> 'off'
 */
export function deriveSpendCapLabelState(budgets = [], projectNumber) {
  const targetFilter = `projects/${String(projectNumber || '').trim()}`;
  const projectCaps = (Array.isArray(budgets) ? budgets : []).filter((b) => {
    if (!b || !b.spendCap) return false;
    const projects = b?.budgetFilter?.projects || [];
    return projects.includes(targetFilter);
  });

  if (projectCaps.length === 0) {
    return 'off';
  }

  const hasActive = projectCaps.some((b) => {
    const inputState = String(b?.spendCap?.inputState || '').toUpperCase();
    const outputState = String(b?.spendCap?.outputState || '').toUpperCase();
    if (outputState === 'ENFORCED') return true;
    return inputState !== 'AWAITING_NEXT_PERIOD';
  });

  return hasActive ? 'active' : 'lifted';
}

import { execFileSync, execSync } from 'child_process';
import fs from 'fs';
import { fileURLToPath } from 'url';
import {
  detectGcloud,
  extractExecErrorOutput,
  formatGoogleApiError,
  formatShellCmd,
  getGcloudAccessToken,
  summarizeGcloudError
} from './gcloud-utils.mjs';

const __filename = fileURLToPath(import.meta.url);

export const RESOURCE_MANAGER_API_BASE = 'https://cloudresourcemanager.googleapis.com/v3';

/**
 * Google Cloud Project Labels 鍵名定義（無須組織權限，個人帳號與企業專案皆適用）
 * 以正交分層設計取代舊式單一熔斷概念：各防護層由對應腳本獨立更新，互不覆蓋。
 */
export const PROJECT_LABEL_KEYS = Object.freeze({
  managed: 'agy_managed',
  spendCap: 'agy_spend_cap',
  pulseGuard: 'agy_pulse_guard',
  budgetGuard: 'agy_budget_guard',
  quotaGuard: 'agy_quota_guard'
});

/**
 * 各防護層標籤允許值（明確區分底層行為）：
 * - spendCap: active（生效中）/ lifted（當月解除鎖定，下月自動恢復）/ off（已刪除或停用）
 * - pulseGuard: active（生效中）/ paused（手動暫停，須手動重啟）/ off（已刪除或停用）
 * - budgetGuard: active（生效中）/ off（已解除或停用）
 * - quotaGuard: active（生效中）/ off（已還原或停用；單獨啟用不計入費用熔斷完整保護）
 */
export const PROJECT_LABEL_VALUES = Object.freeze({
  managed: Object.freeze(['true']),
  spendCap: Object.freeze(['active', 'lifted', 'off']),
  pulseGuard: Object.freeze(['active', 'paused', 'off']),
  budgetGuard: Object.freeze(['active', 'off']),
  quotaGuard: Object.freeze(['active', 'off'])
});

const GCP_LABEL_KEY_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const GCP_LABEL_VALUE_RE = /^[a-z0-9_-]{0,63}$/;
const GCP_PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/i;

const KEY_ALLOWED_VALUES = Object.freeze({
  [PROJECT_LABEL_KEYS.managed]: new Set(PROJECT_LABEL_VALUES.managed),
  [PROJECT_LABEL_KEYS.spendCap]: new Set(PROJECT_LABEL_VALUES.spendCap),
  [PROJECT_LABEL_KEYS.pulseGuard]: new Set(PROJECT_LABEL_VALUES.pulseGuard),
  [PROJECT_LABEL_KEYS.budgetGuard]: new Set(PROJECT_LABEL_VALUES.budgetGuard),
  [PROJECT_LABEL_KEYS.quotaGuard]: new Set(PROJECT_LABEL_VALUES.quotaGuard)
});

/**
 * 依傳入的防護層狀態建構合法之 GCP Project Labels 更新物件
 */
export function buildGuardLabelUpdates({
  managed = true,
  spendCap = '',
  pulseGuard = '',
  budgetGuard = '',
  quotaGuard = ''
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
  if (quotaGuard !== undefined && quotaGuard !== null && String(quotaGuard).trim() !== '') {
    updates[PROJECT_LABEL_KEYS.quotaGuard] = String(quotaGuard).trim().toLowerCase();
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
 * 將標籤物件序列化為確定性排序之字串（key1=val1,key2=val2，用於日誌摘要與比對）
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
 * 呼叫 Cloud Resource Manager REST API v3
 */
async function callResourceManagerApi({
  url,
  method = 'GET',
  accessToken,
  quotaProjectId = '',
  body = null,
  fetchImpl = fetch
}) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json'
  };
  if (quotaProjectId) {
    headers['X-Goog-User-Project'] = quotaProjectId;
  }
  const init = { method, headers };
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const resp = await fetchImpl(url, init);
  const rawText = await resp.text();
  if (!resp.ok) {
    const err = new Error(formatGoogleApiError(resp.status, rawText));
    err.status = resp.status;
    err.rawBody = rawText;
    throw err;
  }
  if (!rawText) return {};
  try {
    return JSON.parse(rawText);
  } catch {
    return {};
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 透過 Cloud Resource Manager REST API v3 安全合併更新目標專案的 GCP Project Labels（非阻斷降級）
 * - 免安裝 gcloud alpha 元件，跨 Windows / macOS / Linux 通用
 * - 先 GET 讀取既有專案 labels 與 etag，完整保留使用者原有自訂標籤（如中文鍵名或其他專案標籤），再合併 PATCH ?updateMask=labels
 */
export async function syncProjectGuardLabelsAsync({
  gcloud = 'gcloud',
  projectId,
  labels,
  accessToken = '',
  quotaProjectId = '',
  execSyncImpl = execSync,
  fetchImpl = fetch,
  pollIntervalMs = 300,
  maxPollAttempts = 6,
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

  let token = String(accessToken || '').trim();
  if (!token) {
    const tokenRes = getGcloudAccessToken(gcloud, execSyncImpl);
    if (!tokenRes.ok) {
      const error = tokenRes.error || '無法取得 gcloud OAuth 存取權杖';
      if (!quiet) {
        console.warn(`⚠️ 無法更新專案 (${pid}) 標籤 (${labelArg})（不影響已設定之雲端防護）：${error}`);
      }
      return { ok: false, projectId: pid, labels: validated, labelArg, error };
    }
    token = tokenRes.token;
  }

  const effectiveQuotaProject = String(quotaProjectId || pid).trim();
  const projectUrl = `${RESOURCE_MANAGER_API_BASE}/projects/${encodeURIComponent(pid)}`;

  try {
    // 1. 先讀取既有 labels 與 etag，確保不會覆蓋清除使用者原本的自訂標籤
    const existing = await callResourceManagerApi({
      url: projectUrl,
      method: 'GET',
      accessToken: token,
      quotaProjectId: effectiveQuotaProject,
      fetchImpl
    });

    const existingLabels =
      existing?.labels && typeof existing.labels === 'object' && !Array.isArray(existing.labels)
        ? existing.labels
        : {};
    const mergedLabels = { ...existingLabels, ...validated };
    const patchBody = { labels: mergedLabels };
    if (existing?.etag) {
      patchBody.etag = existing.etag;
    }

    // 2. 透過 PATCH ?updateMask=labels 合併寫回
    let op = await callResourceManagerApi({
      url: `${projectUrl}?updateMask=labels`,
      method: 'PATCH',
      accessToken: token,
      quotaProjectId: effectiveQuotaProject,
      body: patchBody,
      fetchImpl
    });

    // 3. 若回傳未完成的 Long-Running Operation，短暫輪詢確認完成且無錯誤
    let attempts = 0;
    while (op && op.done === false && op.name && attempts < maxPollAttempts) {
      attempts += 1;
      if (pollIntervalMs > 0) {
        await delay(pollIntervalMs);
      }
      op = await callResourceManagerApi({
        url: `${RESOURCE_MANAGER_API_BASE}/${op.name}`,
        method: 'GET',
        accessToken: token,
        quotaProjectId: effectiveQuotaProject,
        fetchImpl
      });
    }

    if (op?.error) {
      const opErrMsg = op.error.message || JSON.stringify(op.error);
      throw new Error(opErrMsg);
    }

    if (!quiet) {
      console.log(`🏷️ 已同步專案 (${pid}) 標籤：${labelArg}`);
    }
    return {
      ok: true,
      projectId: pid,
      labels: validated,
      mergedLabels,
      labelArg,
      operationName: op?.name || ''
    };
  } catch (err) {
    const summary = err?.message || summarizeGcloudError(extractExecErrorOutput(err)) || '未知錯誤';
    if (!quiet) {
      console.warn(`⚠️ 無法更新專案 (${pid}) 標籤 (${labelArg})（不影響已設定之雲端防護）：${summary}`);
    }
    return { ok: false, projectId: pid, labels: validated, labelArg, error: summary };
  }
}

/**
 * 同步版 GCP Project Labels 更新介面（供 setup-killswitch.mjs 等同步函式使用）
 * 內部透過 Node 子行程經 stdin 傳遞短期權杖呼叫 Cloud Resource Manager REST API v3（權杖不進命令列參數、不寫磁碟）
 */
export function syncProjectGuardLabels({
  gcloud = 'gcloud',
  projectId,
  labels,
  accessToken = '',
  quotaProjectId = '',
  execSyncImpl = execSync,
  execFileSyncImpl = execFileSync,
  syncRestImpl = null,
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

  if (typeof syncRestImpl === 'function') {
    try {
      const customRes = syncRestImpl({
        projectId: pid,
        labels: validated,
        labelArg,
        quotaProjectId: String(quotaProjectId || pid).trim()
      });
      const ok = Boolean(customRes?.ok ?? true);
      if (ok) {
        if (!quiet) console.log(`🏷️ 已同步專案 (${pid}) 標籤：${labelArg}`);
        return { ok: true, projectId: pid, labels: validated, labelArg, ...(customRes || {}) };
      }
      const errMsg = customRes?.error || '未知錯誤';
      if (!quiet) {
        console.warn(`⚠️ 無法更新專案 (${pid}) 標籤 (${labelArg})（不影響已設定之雲端防護）：${errMsg}`);
      }
      return { ok: false, projectId: pid, labels: validated, labelArg, error: errMsg };
    } catch (err) {
      const errMsg = err?.message || String(err);
      if (!quiet) {
        console.warn(`⚠️ 無法更新專案 (${pid}) 標籤 (${labelArg})（不影響已設定之雲端防護）：${errMsg}`);
      }
      return { ok: false, projectId: pid, labels: validated, labelArg, error: errMsg };
    }
  }

  let token = String(accessToken || '').trim();
  if (!token) {
    const tokenRes = getGcloudAccessToken(gcloud, execSyncImpl);
    if (!tokenRes.ok) {
      const error = tokenRes.error || '無法取得 gcloud OAuth 存取權杖';
      if (!quiet) {
        console.warn(`⚠️ 無法更新專案 (${pid}) 標籤 (${labelArg})（不影響已設定之雲端防護）：${error}`);
      }
      return { ok: false, projectId: pid, labels: validated, labelArg, error };
    }
    token = tokenRes.token;
  }

  try {
    const rawOut = execFileSyncImpl(process.execPath, [__filename, '--sync-stdin'], {
      input: JSON.stringify({
        projectId: pid,
        labels: validated,
        accessToken: token,
        quotaProjectId: String(quotaProjectId || pid).trim()
      }),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    const parsed = JSON.parse(String(rawOut || '{}').trim() || '{}');
    if (parsed.ok) {
      if (!quiet) console.log(`🏷️ 已同步專案 (${pid}) 標籤：${labelArg}`);
      return { ...parsed, projectId: pid, labels: validated, labelArg };
    }
    const errMsg = parsed.error || '未知錯誤';
    if (!quiet) {
      console.warn(`⚠️ 無法更新專案 (${pid}) 標籤 (${labelArg})（不影響已設定之雲端防護）：${errMsg}`);
    }
    return { ok: false, projectId: pid, labels: validated, labelArg, error: errMsg };
  } catch (err) {
    const summary = summarizeGcloudError(extractExecErrorOutput(err)) || err?.message || '未知錯誤';
    if (!quiet) {
      console.warn(`⚠️ 無法更新專案 (${pid}) 標籤 (${labelArg})（不影響已設定之雲端防護）：${summary}`);
    }
    return { ok: false, projectId: pid, labels: validated, labelArg, error: summary };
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
  const quotaGuard = normalizeKnownLabelValue(labels[PROJECT_LABEL_KEYS.quotaGuard], PROJECT_LABEL_VALUES.quotaGuard);

  const activeLayers = [];
  if (spendCap === 'active') activeLayers.push('spend_cap');
  if (pulseGuard === 'active') activeLayers.push('pulse_guard');
  if (budgetGuard === 'active') activeLayers.push('budget_guard');
  if (quotaGuard === 'active') activeLayers.push('quota_guard');

  // 完整防刷卡保護僅計算費用防護層（Spend Cap / 脈搏斷電 / 90% 預算）；單獨設定配額上限不等同具備帳單停損
  const isProtectedByLabels = spendCap === 'active' || pulseGuard === 'active' || budgetGuard === 'active';

  return {
    managed,
    spendCap,
    pulseGuard,
    budgetGuard,
    quotaGuard,
    activeLayers,
    isProtectedByLabels,
    hasAnyGuardLabel: Boolean(managed || spendCap || pulseGuard || budgetGuard || quotaGuard)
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

/**
 * 命令列入口：
 * 1) 內部同步呼叫：--sync-stdin（從 stdin 讀取 JSON 並呼叫 syncProjectGuardLabelsAsync）
 * 2) 手動補標：--target-projects=p1,p2 [--spend-cap=active|lifted|off] [--pulse-guard=active|paused|off] [--budget-guard=active|off]
 */
export async function runProjectLabelsCli(argv = process.argv.slice(2), deps = {}) {
  if (argv.includes('--sync-stdin')) {
    let raw = '';
    try {
      raw = fs.readFileSync(0, 'utf8');
    } catch {
      raw = '';
    }
    try {
      const payload = JSON.parse(raw || '{}');
      const res = await syncProjectGuardLabelsAsync({
        projectId: payload.projectId,
        labels: payload.labels,
        accessToken: payload.accessToken,
        quotaProjectId: payload.quotaProjectId,
        fetchImpl: deps.fetchImpl ?? fetch,
        quiet: true
      });
      process.stdout.write(JSON.stringify(res));
      return Boolean(res.ok);
    } catch (err) {
      process.stdout.write(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      return false;
    }
  }

  const targets = [];
  let spendCap = '';
  let pulseGuard = '';
  let budgetGuard = '';
  let quotaGuard = '';
  let quotaProjectId = '';
  let jsonOutput = false;

  for (const arg of argv) {
    if (arg.startsWith('--target-projects=')) {
      for (const p of arg.slice('--target-projects='.length).split(/[\s,;+]+/)) {
        if (p.trim()) targets.push(p.trim());
      }
    } else if (arg.startsWith('--project=') || arg.startsWith('--target-project=')) {
      const val = arg.slice(arg.indexOf('=') + 1).trim();
      if (val) targets.push(val);
    } else if (arg.startsWith('--spend-cap=')) {
      spendCap = arg.slice('--spend-cap='.length).trim();
    } else if (arg.startsWith('--pulse-guard=')) {
      pulseGuard = arg.slice('--pulse-guard='.length).trim();
    } else if (arg.startsWith('--budget-guard=')) {
      budgetGuard = arg.slice('--budget-guard='.length).trim();
    } else if (arg.startsWith('--quota-guard=')) {
      quotaGuard = arg.slice('--quota-guard='.length).trim();
    } else if (arg.startsWith('--quota-project=')) {
      quotaProjectId = arg.slice('--quota-project='.length).trim();
    } else if (arg === '--json') {
      jsonOutput = true;
    }
  }

  const uniqueTargets = [...new Set(targets)];
  if (uniqueTargets.length === 0) {
    console.error('❌ 請傳入 --target-projects=<P1>,<P2> 與至少一項狀態旗標（--spend-cap / --pulse-guard / --budget-guard / --quota-guard）。');
    return false;
  }

  const g = (deps.detectGcloudImpl ?? detectGcloud)();
  if (!g.installed || !g.runnable) {
    console.error(`❌ gcloud 無法執行：${g.error || '請確認已安裝並登入 gcloud CLI'}`);
    return false;
  }

  const gcloud = formatShellCmd(g.path);
  const execSyncImpl = deps.execSyncImpl ?? execSync;
  const tokenRes = getGcloudAccessToken(gcloud, execSyncImpl);
  if (!tokenRes.ok) {
    console.error(`❌ ${tokenRes.error}`);
    return false;
  }

  let labels;
  try {
    labels = buildGuardLabelUpdates({ managed: true, spendCap, pulseGuard, budgetGuard, quotaGuard });
  } catch (err) {
    console.error(`❌ 標籤參數無效：${err.message}`);
    return false;
  }

  const results = [];
  for (const pid of uniqueTargets) {
    const res = await syncProjectGuardLabelsAsync({
      gcloud,
      projectId: pid,
      labels,
      accessToken: tokenRes.token,
      quotaProjectId: quotaProjectId || pid,
      execSyncImpl,
      fetchImpl: deps.fetchImpl ?? fetch,
      quiet: jsonOutput
    });
    results.push(res);
  }

  const ok = results.every((r) => r.ok);
  if (jsonOutput) {
    console.log(JSON.stringify({ ok, results }, null, 2));
  }
  return ok;
}

if (process.argv[1] && process.argv[1].endsWith('project-labels.mjs')) {
  runProjectLabelsCli().then((ok) => {
    if (!ok) process.exitCode = 1;
  });
}

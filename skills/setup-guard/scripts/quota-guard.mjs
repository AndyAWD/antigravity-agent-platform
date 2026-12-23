import { createHash } from 'crypto';
import { execSync } from 'child_process';
import {
  detectGcloud,
  formatGoogleApiError,
  formatShellCmd,
  getGcloudAccessToken
} from './gcloud-utils.mjs';
import { parseProjectIdList } from './setup-killswitch.mjs';
import { buildGuardLabelUpdates, syncProjectGuardLabelsAsync } from './project-labels.mjs';

export const CLOUD_QUOTAS_API_BASE = 'https://cloudquotas.googleapis.com/v1';
export const SERVICE_USAGE_API_BASE = 'https://serviceusage.googleapis.com/v1beta1';
export const DEFAULT_QUOTA_SERVICE = 'aiplatform.googleapis.com';

export const MANAGED_QUOTA_ANNOTATIONS = Object.freeze({
  managed_by: 'antigravity-agent-platform',
  guard_type: 'vertex-quota-cap'
});

export const QUOTA_DSQ_NOTICE =
  '提醒：Vertex AI 採用 Dynamic Shared Quota（DSQ）之模型無靜態專案上限；配額硬煞車主要對具靜態上限之計量端點即時回傳 HTTP 429 阻擋，請務必搭配 Spend Cap、Cloud Monitoring 脈搏斷電與 90% 預算聯防。';

const DEFAULT_QUOTA_INFO_FILTER_RE =
  /GenerateContent|OnlinePrediction|EvaluationRequests|EmbedContent|LongRunningPredict/i;

/**
 * 預設支援且經 Cloud Quotas API v1 驗證之 6 項可調 Vertex AI 配額目錄（不寫死特定模型版本）
 */
export const VERTEX_QUOTA_CATALOG = Object.freeze({
  'eval-rpm': Object.freeze({
    key: 'eval-rpm',
    quotaId: 'EvaluationRequestsPerMinutePerProjectPerRegion',
    service: DEFAULT_QUOTA_SERVICE,
    displayName: 'Vertex AI 評估請求上限（每分鐘 / 區域）',
    unit: 'req/min',
    dimensions: Object.freeze(['region']),
    fallbackDefault: 10000
  }),
  'online-pred-rpm': Object.freeze({
    key: 'online-pred-rpm',
    quotaId: 'OnlinePredictionRequestsPerMinutePerProjectPerRegion',
    service: DEFAULT_QUOTA_SERVICE,
    displayName: 'Vertex AI 線上預測請求上限（每分鐘 / 區域）',
    unit: 'req/min',
    dimensions: Object.freeze(['region']),
    fallbackDefault: 30000
  }),
  'gen-rpm': Object.freeze({
    key: 'gen-rpm',
    quotaId: 'GenerateContentRequestsPerMinutePerProjectPerRegionPerBaseModel',
    service: DEFAULT_QUOTA_SERVICE,
    displayName: 'GenerateContent 請求上限（每分鐘 / 區域 / 模型）',
    unit: 'req/min',
    dimensions: Object.freeze(['base_model', 'region']),
    fallbackDefault: null
  }),
  'gen-input-tpm': Object.freeze({
    key: 'gen-input-tpm',
    quotaId: 'GenerateContentInputTokensPerMinutePerRegionPerBaseModel',
    service: DEFAULT_QUOTA_SERVICE,
    displayName: 'GenerateContent 輸入詞元上限（每分鐘 / 區域 / 模型）',
    unit: 'tokens/min',
    dimensions: Object.freeze(['base_model', 'region']),
    fallbackDefault: -1
  }),
  'global-gen-rpm': Object.freeze({
    key: 'global-gen-rpm',
    quotaId: 'GlobalGenerateContentRequestsPerMinutePerProjectPerBaseModel',
    service: DEFAULT_QUOTA_SERVICE,
    displayName: '全球端點 GenerateContent 請求上限（每分鐘 / 模型）',
    unit: 'req/min',
    dimensions: Object.freeze(['base_model']),
    fallbackDefault: null
  }),
  'global-gen-input-tpm': Object.freeze({
    key: 'global-gen-input-tpm',
    quotaId: 'GlobalGenerateContentInputTokensPerMinutePerBaseModel',
    service: DEFAULT_QUOTA_SERVICE,
    displayName: '全球端點 GenerateContent 輸入詞元上限（每分鐘 / 模型）',
    unit: 'tokens/min',
    dimensions: Object.freeze(['base_model']),
    fallbackDefault: -1
  })
});

const QUOTA_FLAG_KEY_MAP = Object.freeze({
  '--eval-rpm=': 'eval-rpm',
  '--online-pred-rpm=': 'online-pred-rpm',
  '--gen-rpm=': 'gen-rpm',
  '--gen-input-tpm=': 'gen-input-tpm',
  '--global-gen-rpm=': 'global-gen-rpm',
  '--global-gen-input-tpm=': 'global-gen-input-tpm'
});

const CATALOG_BY_QUOTA_ID = Object.freeze(
  Object.fromEntries(Object.values(VERTEX_QUOTA_CATALOG).map((entry) => [entry.quotaId, entry]))
);

/**
 * 預設防護門檻組合
 */
export const VERTEX_QUOTA_PRESETS = Object.freeze({
  balanced: Object.freeze({
    'eval-rpm': 60,
    'online-pred-rpm': 120,
    'gen-rpm': 60,
    'gen-input-tpm': 500000,
    'global-gen-rpm': 60,
    'global-gen-input-tpm': 500000
  }),
  strict: Object.freeze({
    'eval-rpm': 30,
    'online-pred-rpm': 60,
    'gen-rpm': 30,
    'gen-input-tpm': 250000,
    'global-gen-rpm': 30,
    'global-gen-input-tpm': 250000
  })
});

/**
 * 解析 --dimensions=k1=v1,k2=v2 字串為規範化物件
 */
export function parseDimensionsArg(raw) {
  const result = {};
  if (!raw || typeof raw !== 'string') return result;
  for (const part of raw.split(/[,;]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key && val) {
      result[key] = val;
    }
  }
  return normalizeDimensions(result);
}

/**
 * 規範化維度物件（鍵名排序、移除空值）
 */
export function normalizeDimensions(dims) {
  if (!dims || typeof dims !== 'object' || Array.isArray(dims)) return {};
  const entries = Object.entries(dims)
    .map(([k, v]) => [String(k || '').trim(), String(v ?? '').trim()])
    .filter(([k, v]) => k && v)
    .sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

/**
 * 嚴格比對兩個維度物件是否完全相等
 */
export function areSameDimensions(a, b) {
  const na = normalizeDimensions(a);
  const nb = normalizeDimensions(b);
  const ka = Object.keys(na);
  const kb = Object.keys(nb);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => na[k] === nb[k]);
}

function slugifyIdPart(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * 產生符合 Cloud Quotas quotaPreferenceId 規範 (^[a-z][a-z0-9-]{0,62}$) 的確定性 ID
 * 若超長或含特殊維度值，截斷並附加 SHA-256 前 8 碼避免碰撞
 */
export function buildPreferenceId({ quotaKey = '', quotaId = '', dimensions = {} } = {}) {
  const normDims = normalizeDimensions(dimensions);
  const dimKeys = Object.keys(normDims);
  const baseSlug = slugifyIdPart(quotaKey || quotaId || 'quota') || 'quota';
  const dimParts = dimKeys.map((k) => slugifyIdPart(normDims[k])).filter(Boolean);
  const rawSuffix = dimParts.length > 0 ? `-${dimParts.join('-')}` : '';
  const candidate = `agy-cap-${baseSlug}${rawSuffix}`;

  const needsHash =
    candidate.length > 63 ||
    dimKeys.length > 1 ||
    (dimKeys.length === 1 && dimKeys[0] !== 'region') ||
    dimParts.some((p, i) => p !== normDims[dimKeys[i]].toLowerCase());

  if (!needsHash && /^[a-z][a-z0-9-]{0,62}$/.test(candidate)) {
    return candidate;
  }

  const hash = createHash('sha256')
    .update(`${quotaKey}|${quotaId}|${JSON.stringify(normDims)}`)
    .digest('hex')
    .slice(0, 8);
  const maxPrefixLen = 63 - 1 - hash.length;
  const trimmedPrefix = candidate.slice(0, maxPrefixLen).replace(/-+$/g, '');
  const finalId = `${trimmedPrefix || 'agy-cap'}-${hash}`;
  return /^[a-z]/.test(finalId) ? finalId.slice(0, 63) : `a${finalId.slice(0, 62)}`;
}

/**
 * 判斷 QuotaPreference 是否由本外掛建立管理
 */
export function isManagedQuotaPreference(pref) {
  const annotations = pref?.quotaConfig?.annotations || {};
  return (
    annotations.managed_by === MANAGED_QUOTA_ANNOTATIONS.managed_by &&
    annotations.guard_type === MANAGED_QUOTA_ANNOTATIONS.guard_type
  );
}

/**
 * 判斷受管 QuotaPreference 是否處於啟用狀態（排除已透過 --reset 還原之偏好）
 */
export function isActiveManagedQuotaPreference(pref) {
  if (!isManagedQuotaPreference(pref)) return false;
  const state = String(pref?.quotaConfig?.annotations?.guard_state || '').trim().toLowerCase();
  return state !== 'reset';
}

/**
 * 依受管偏好清單推算 agy_quota_guard 標籤應寫入之狀態
 */
export function deriveQuotaGuardLabelState(preferences = []) {
  return Array.isArray(preferences) && preferences.some((p) => isActiveManagedQuotaPreference(p))
    ? 'active'
    : 'off';
}

/**
 * 從 QuotaInfo.dimensionsInfos 中依精確維度比對（次選空維度 catch-all）抽出目前生效上限數字
 * 支援 -1（無上限）與 int64 字串格式
 */
export function extractCurrentQuotaValue(quotaInfo, dimensions = {}) {
  const infos = Array.isArray(quotaInfo?.dimensionsInfos) ? quotaInfo.dimensionsInfos : [];
  if (infos.length === 0) return null;

  const targetDims = normalizeDimensions(dimensions);
  const hasTargetDims = Object.keys(targetDims).length > 0;

  // 1. 精確比對完整維度
  const exactMatch = infos.find((info) => areSameDimensions(info?.dimensions, targetDims));
  if (exactMatch?.details?.value !== undefined && exactMatch?.details?.value !== null) {
    const n = Number(exactMatch.details.value);
    return Number.isFinite(n) ? n : null;
  }

  // 2. 若目標僅指定 region，嘗試比對 applicableLocations 包含該 region 的項目
  if (hasTargetDims && targetDims.region && Object.keys(targetDims).length === 1) {
    const regionMatch = infos.find(
      (info) =>
        Object.keys(normalizeDimensions(info?.dimensions)).length === 0 &&
        Array.isArray(info?.applicableLocations) &&
        info.applicableLocations.includes(targetDims.region)
    );
    if (regionMatch?.details?.value !== undefined && regionMatch?.details?.value !== null) {
      const n = Number(regionMatch.details.value);
      return Number.isFinite(n) ? n : null;
    }
  }

  // 3. 回退使用空維度 catch-all 項目
  const catchAll = infos.find((info) => Object.keys(normalizeDimensions(info?.dimensions)).length === 0);
  if (catchAll?.details?.value !== undefined && catchAll?.details?.value !== null) {
    const n = Number(catchAll.details.value);
    return Number.isFinite(n) ? n : null;
  }

  return null;
}

/**
 * 建構符合 Cloud Quotas REST API v1 之 QuotaPreference PATCH 請求主體
 * 注意：空 dimensions 必須省略該鍵（不可傳 {}）
 */
export function buildQuotaPreferencePatchPayload({
  service = DEFAULT_QUOTA_SERVICE,
  quotaId,
  preferredValue,
  dimensions = {},
  originalValue = null,
  guardState = 'active',
  justification = '',
  contactEmail = '',
  etag = ''
}) {
  if (!quotaId) {
    throw new Error('buildQuotaPreferencePatchPayload requires quotaId');
  }

  const annotations = {
    ...MANAGED_QUOTA_ANNOTATIONS,
    guard_state: guardState
  };
  if (originalValue !== null && originalValue !== undefined && String(originalValue).trim() !== '') {
    annotations.original_value = String(originalValue).trim();
  }

  const body = {
    service: service || DEFAULT_QUOTA_SERVICE,
    quotaId,
    quotaConfig: {
      preferredValue: String(preferredValue),
      annotations
    },
    justification:
      justification ||
      `Managed by antigravity-agent-platform: Vertex AI quota cap (${guardState})`
  };

  const normDims = normalizeDimensions(dimensions);
  if (Object.keys(normDims).length > 0) {
    body.dimensions = normDims;
  }
  if (contactEmail) {
    body.contactEmail = String(contactEmail).trim();
  }
  if (etag) {
    body.etag = String(etag);
  }
  return body;
}

/**
 * 解析命令列參數
 */
export function parseQuotaGuardCliArgs(argv) {
  const parsed = {
    overrides: {}
  };
  const targets = [];

  for (const arg of argv) {
    if (arg === '--list') {
      parsed.mode = 'list';
    } else if (arg === '--list-infos') {
      parsed.mode = 'list-infos';
    } else if (arg === '--reset') {
      parsed.mode = 'reset';
    } else if (arg.startsWith('--target-projects=')) {
      targets.push(...parseProjectIdList(arg.slice('--target-projects='.length)));
    } else if (arg.startsWith('--target-project=')) {
      targets.push(...parseProjectIdList(arg.slice('--target-project='.length)));
    } else if (arg.startsWith('--preset=')) {
      parsed.preset = arg.slice('--preset='.length).trim().toLowerCase();
    } else if (arg.startsWith('--service=')) {
      parsed.service = arg.slice('--service='.length).trim();
    } else if (arg.startsWith('--quota-id=')) {
      parsed.quotaId = arg.slice('--quota-id='.length).trim();
    } else if (arg.startsWith('--preferred-value=')) {
      parsed.preferredValue = arg.slice('--preferred-value='.length).trim();
    } else if (arg.startsWith('--dimensions=')) {
      parsed.dimensions = parseDimensionsArg(arg.slice('--dimensions='.length));
    } else if (arg.startsWith('--region=')) {
      parsed.region = arg.slice('--region='.length).trim();
    } else if (arg.startsWith('--filter=')) {
      parsed.filter = arg.slice('--filter='.length).trim();
    } else if (arg.startsWith('--limit=')) {
      parsed.limit = arg.slice('--limit='.length).trim();
    } else if (arg === '--all') {
      parsed.includeAll = true;
    } else if (arg === '--validate-only') {
      parsed.validateOnly = true;
    } else if (arg === '--allow-increase') {
      parsed.allowIncrease = true;
    } else if (arg === '--json') {
      parsed.jsonOutput = true;
    } else {
      for (const [prefix, key] of Object.entries(QUOTA_FLAG_KEY_MAP)) {
        if (arg.startsWith(prefix)) {
          parsed.overrides[key] = arg.slice(prefix.length).trim();
          break;
        }
      }
    }
  }

  if (targets.length > 0) {
    parsed.targetProjectIds = parseProjectIdList(targets);
  }
  return parsed;
}

/**
 * 呼叫 Cloud Quotas REST API v1（嚴格不送 X-Goog-User-Project 標頭，對應 gcloud DisableUserProjectQuota）
 */
export async function callCloudQuotasApi({
  url,
  method = 'GET',
  accessToken,
  body = null,
  fetchImpl = fetch
}) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json'
  };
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

/**
 * 取得專案所有 QuotaPreference（自動分頁）
 */
export async function fetchAllQuotaPreferences({
  projectId,
  accessToken,
  fetchImpl = fetch
}) {
  const items = [];
  let pageToken = '';
  do {
    const query = pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : '';
    const data = await callCloudQuotasApi({
      url: `${CLOUD_QUOTAS_API_BASE}/projects/${encodeURIComponent(projectId)}/locations/global/quotaPreferences${query}`,
      method: 'GET',
      accessToken,
      fetchImpl
    });
    if (Array.isArray(data.quotaPreferences)) {
      items.push(...data.quotaPreferences);
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return items;
}

/**
 * 取得單筆 QuotaInfo
 */
export async function fetchQuotaInfo({
  projectId,
  service = DEFAULT_QUOTA_SERVICE,
  quotaId,
  accessToken,
  fetchImpl = fetch
}) {
  return callCloudQuotasApi({
    url: `${CLOUD_QUOTAS_API_BASE}/projects/${encodeURIComponent(projectId)}/locations/global/services/${encodeURIComponent(service)}/quotaInfos/${encodeURIComponent(quotaId)}`,
    method: 'GET',
    accessToken,
    fetchImpl
  });
}

/**
 * 列出服務所有 QuotaInfo（自動分頁，pageSize=200）
 */
export async function fetchAllQuotaInfos({
  projectId,
  service = DEFAULT_QUOTA_SERVICE,
  accessToken,
  fetchImpl = fetch
}) {
  const items = [];
  let pageToken = '';
  do {
    const params = new URLSearchParams({ pageSize: '200' });
    if (pageToken) params.set('pageToken', pageToken);
    const data = await callCloudQuotasApi({
      url: `${CLOUD_QUOTAS_API_BASE}/projects/${encodeURIComponent(projectId)}/locations/global/services/${encodeURIComponent(service)}/quotaInfos?${params.toString()}`,
      method: 'GET',
      accessToken,
      fetchImpl
    });
    if (Array.isArray(data.quotaInfos)) {
      items.push(...data.quotaInfos);
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return items;
}

/**
 * 回退查詢 Service Usage API v1beta1 取得配額預設上限（供 --reset 在缺乏 original_value 時使用）
 */
async function fetchServiceUsageDefaultLimit({
  projectId,
  service = DEFAULT_QUOTA_SERVICE,
  metric,
  quotaId,
  dimensions = {},
  accessToken,
  fetchImpl = fetch
}) {
  if (!metric && !quotaId) return null;
  try {
    const data = await callCloudQuotasApi({
      url: `${SERVICE_USAGE_API_BASE}/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(service)}/consumerQuotaMetrics?pageSize=200`,
      method: 'GET',
      accessToken,
      fetchImpl
    });
    const metrics = Array.isArray(data.metrics) ? data.metrics : [];
    const targetMetric = metrics.find(
      (m) =>
        (metric && m?.metric === metric) ||
        (m?.consumerQuotaLimits || []).some((l) => l?.metric === metric || String(l?.name || '').includes(quotaId))
    );
    if (!targetMetric) return null;

    const targetDims = normalizeDimensions(dimensions);
    for (const limit of targetMetric.consumerQuotaLimits || []) {
      const buckets = Array.isArray(limit?.quotaBuckets) ? limit.quotaBuckets : [];
      const exactBucket = buckets.find((b) => areSameDimensions(b?.dimensions, targetDims));
      if (exactBucket?.defaultLimit !== undefined && exactBucket?.defaultLimit !== null) {
        const n = Number(exactBucket.defaultLimit);
        if (Number.isFinite(n)) return n;
      }
      const catchAllBucket = buckets.find(
        (b) => Object.keys(normalizeDimensions(b?.dimensions)).length === 0
      );
      if (catchAllBucket?.defaultLimit !== undefined && catchAllBucket?.defaultLimit !== null) {
        const n = Number(catchAllBucket.defaultLimit);
        if (Number.isFinite(n)) return n;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function resolveQuotaContext({ targetProjectIds = [], deps = {} }) {
  const execSyncImpl = deps.execSyncImpl ?? execSync;
  const detectGcloudImpl = deps.detectGcloudImpl ?? detectGcloud;

  const g = detectGcloudImpl();
  if (!g.installed) {
    return { ok: false, error: '未偵測到 gcloud CLI，請先安裝 Google Cloud SDK 後再執行。' };
  }
  if (!g.runnable && g.configAccessBlocked) {
    return {
      ok: false,
      error: `已偵測到 gcloud (${g.path})，但無法存取設定目錄 (${g.configDir})，請改以非沙盒模式或於本機終端機執行。`
    };
  }
  if (!g.runnable) {
    return { ok: false, error: `已偵測到 gcloud (${g.path})，但執行失敗：${g.error || '未知錯誤'}` };
  }

  const gcloud = formatShellCmd(g.path);
  let resolvedTargets = parseProjectIdList(targetProjectIds);

  if (resolvedTargets.length === 0) {
    try {
      const defProj = execSyncImpl(`${gcloud} config get-value project`, {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      }).trim();
      if (defProj && defProj !== '(unset)') {
        resolvedTargets = [defProj];
      }
    } catch {}
  }

  if (resolvedTargets.length === 0) {
    return {
      ok: false,
      error: '未指定目標專案 ID，且 gcloud 尚未設定預設專案。請傳入 --target-projects=<PROJECT_1>,<PROJECT_2>。'
    };
  }

  let accountEmail = '';
  try {
    const acc = execSyncImpl(`${gcloud} config get-value account`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    }).trim();
    if (acc && acc !== '(unset)' && acc.includes('@')) {
      accountEmail = acc;
    }
  } catch {}

  const tokenRes = getGcloudAccessToken(gcloud, execSyncImpl);
  if (!tokenRes.ok) {
    return { ok: false, error: tokenRes.error };
  }

  return {
    ok: true,
    gcloud,
    targetProjectIds: resolvedTargets,
    accountEmail,
    accessToken: tokenRes.token,
    execSyncImpl
  };
}

function parseNonNegativeInt(raw) {
  const cleaned = String(raw ?? '').trim().replace(/,/g, '');
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function resolveRequestedRules({ preset = '', overrides = {}, service = '', quotaId = '', preferredValue = '' }) {
  const rules = [];
  const hasOverride = Object.keys(overrides || {}).length > 0;
  const hasCustom = Boolean(quotaId);

  const normalizedPreset = String(preset || '').trim().toLowerCase();
  if (normalizedPreset && !VERTEX_QUOTA_PRESETS[normalizedPreset]) {
    return {
      ok: false,
      error: `不支援的 --preset="${preset}"。可用選項：${Object.keys(VERTEX_QUOTA_PRESETS).join(', ')}。`
    };
  }

  const effectivePreset =
    normalizedPreset || (!hasOverride && !hasCustom ? 'balanced' : '');

  if (effectivePreset) {
    const baseValues = VERTEX_QUOTA_PRESETS[effectivePreset];
    for (const [key, defaultVal] of Object.entries(baseValues)) {
      const entry = VERTEX_QUOTA_CATALOG[key];
      const hasFlagOverride = Object.prototype.hasOwnProperty.call(overrides || {}, key);
      const rawVal = hasFlagOverride ? overrides[key] : defaultVal;
      const numVal = parseNonNegativeInt(rawVal);
      if (numVal === null) {
        return { ok: false, error: `配額參數 --${key} 必須為非負整數，收到 "${rawVal}"。` };
      }
      rules.push({
        key,
        service: entry.service,
        quotaId: entry.quotaId,
        displayName: entry.displayName,
        supportedDimensions: entry.dimensions,
        fallbackDefault: entry.fallbackDefault,
        preferredValue: numVal
      });
    }
  } else if (hasOverride) {
    for (const [key, rawVal] of Object.entries(overrides || {})) {
      const entry = VERTEX_QUOTA_CATALOG[key];
      if (!entry) continue;
      const numVal = parseNonNegativeInt(rawVal);
      if (numVal === null) {
        return { ok: false, error: `配額參數 --${key} 必須為非負整數，收到 "${rawVal}"。` };
      }
      rules.push({
        key,
        service: entry.service,
        quotaId: entry.quotaId,
        displayName: entry.displayName,
        supportedDimensions: entry.dimensions,
        fallbackDefault: entry.fallbackDefault,
        preferredValue: numVal
      });
    }
  }

  if (hasCustom) {
    if (preferredValue === undefined || preferredValue === null || String(preferredValue).trim() === '') {
      return { ok: false, error: '指定 --quota-id 時必須同時傳入 --preferred-value=<非負整數>。' };
    }
    const numVal = parseNonNegativeInt(preferredValue);
    if (numVal === null) {
      return { ok: false, error: `--preferred-value 必須為非負整數，收到 "${preferredValue}"。` };
    }
    const catalogMatch = CATALOG_BY_QUOTA_ID[quotaId];
    rules.push({
      key: catalogMatch?.key || '',
      service: service || catalogMatch?.service || DEFAULT_QUOTA_SERVICE,
      quotaId,
      displayName: catalogMatch?.displayName || quotaId,
      supportedDimensions: catalogMatch?.dimensions || null,
      fallbackDefault: catalogMatch?.fallbackDefault ?? null,
      preferredValue: numVal
    });
  }

  if (rules.length === 0) {
    return { ok: false, error: '未指定任何有效的配額設定規則。' };
  }

  return { ok: true, rules };
}

function buildEffectiveDimensionsForRule({ rule, quotaInfo, region = '', explicitDimensions = null }) {
  const infoDims = Array.isArray(quotaInfo?.dimensions) ? quotaInfo.dimensions : null;
  const supported = infoDims || rule.supportedDimensions || null;

  const dims = {};
  if (region && (!supported || supported.includes('region'))) {
    dims.region = region;
  }
  if (explicitDimensions && typeof explicitDimensions === 'object') {
    for (const [k, v] of Object.entries(explicitDimensions)) {
      if (!supported || supported.includes(k)) {
        dims[k] = v;
      }
    }
  }
  return normalizeDimensions(dims);
}

/**
 * 列出專案可調整之 Vertex AI（或其他服務）配額定義摘要（控制輸出筆數）
 */
export async function listVertexQuotaInfos({
  targetProjectIds = [],
  service = DEFAULT_QUOTA_SERVICE,
  filter = '',
  limit = 50,
  deps = {}
} = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const ctx = resolveQuotaContext({ targetProjectIds, deps });
  if (!ctx.ok) {
    console.error(`❌ ${ctx.error}`);
    return { ok: false, error: ctx.error, projects: {} };
  }

  const maxItems = Math.max(1, Math.min(200, Number(limit) || 50));
  const filterText = String(filter || '').trim().toLowerCase();
  const projects = {};
  let hadErrors = false;

  for (const pid of ctx.targetProjectIds) {
    try {
      const allInfos = await fetchAllQuotaInfos({
        projectId: pid,
        service: service || DEFAULT_QUOTA_SERVICE,
        accessToken: ctx.accessToken,
        fetchImpl
      });
      const matched = allInfos
        .filter((info) => info && !info.isFixed)
        .filter((info) => {
          const hay = `${info.quotaId || ''} ${info.metric || ''} ${info.metricDisplayName || ''}`;
          if (filterText) {
            return hay.toLowerCase().includes(filterText);
          }
          return DEFAULT_QUOTA_INFO_FILTER_RE.test(hay);
        })
        .slice(0, maxItems)
        .map((info) => ({
          quotaId: info.quotaId || '',
          metric: info.metric || '',
          refreshInterval: info.refreshInterval || '',
          dimensions: Array.isArray(info.dimensions) ? info.dimensions : [],
          currentValue: extractCurrentQuotaValue(info, {})
        }));
      projects[pid] = { ok: true, service: service || DEFAULT_QUOTA_SERVICE, quotaInfos: matched };
    } catch (err) {
      hadErrors = true;
      projects[pid] = { ok: false, error: err.message, quotaInfos: [] };
      console.error(`❌ 查詢專案 (${pid}) 配額定義失敗：${err.message}`);
    }
  }

  return { ok: !hadErrors, projects };
}

/**
 * 列出專案目前設定之 QuotaPreference（預設僅列本外掛受管項目）
 */
export async function listVertexQuotaCaps({
  targetProjectIds = [],
  includeAll = false,
  deps = {}
} = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const ctx = resolveQuotaContext({ targetProjectIds, deps });
  if (!ctx.ok) {
    console.error(`❌ ${ctx.error}`);
    return { ok: false, error: ctx.error, projects: {} };
  }

  const projects = {};
  let hadErrors = false;

  for (const pid of ctx.targetProjectIds) {
    try {
      const allPrefs = await fetchAllQuotaPreferences({
        projectId: pid,
        accessToken: ctx.accessToken,
        fetchImpl
      });
      const selected = includeAll ? allPrefs : allPrefs.filter((p) => isManagedQuotaPreference(p));
      projects[pid] = {
        ok: true,
        preferences: selected.map((p) => ({
          name: p.name || '',
          service: p.service || '',
          quotaId: p.quotaId || '',
          dimensions: normalizeDimensions(p.dimensions),
          preferredValue: p?.quotaConfig?.preferredValue ?? null,
          grantedValue: p?.quotaConfig?.grantedValue ?? null,
          managed: isManagedQuotaPreference(p),
          guardState: p?.quotaConfig?.annotations?.guard_state || '',
          originalValue: p?.quotaConfig?.annotations?.original_value ?? null,
          reconciling: Boolean(p.reconciling)
        }))
      };
    } catch (err) {
      hadErrors = true;
      projects[pid] = { ok: false, error: err.message, preferences: [] };
      console.error(`❌ 查詢專案 (${pid}) 配額偏好失敗：${err.message}`);
    }
  }

  return { ok: !hadErrors, projects };
}

/**
 * 為目標專案設定或預檢 Vertex AI 配額硬煞車（預設僅允許調降上限）
 */
export async function configureVertexQuotaCaps({
  targetProjectIds = [],
  preset = '',
  overrides = {},
  service = '',
  quotaId = '',
  preferredValue = '',
  region = '',
  dimensions = null,
  validateOnly = false,
  allowIncrease = false,
  deps = {}
} = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;

  const resolvedRules = resolveRequestedRules({
    preset,
    overrides,
    service,
    quotaId,
    preferredValue
  });
  if (!resolvedRules.ok) {
    console.error(`❌ ${resolvedRules.error}`);
    return { ok: false, error: resolvedRules.error, results: [], labelSyncs: [] };
  }

  const ctx = resolveQuotaContext({ targetProjectIds, deps });
  if (!ctx.ok) {
    console.error(`❌ ${ctx.error}`);
    return { ok: false, error: ctx.error, results: [], labelSyncs: [] };
  }

  const results = [];
  const labelSyncs = [];
  let hadErrors = false;

  for (const pid of ctx.targetProjectIds) {
    let existingPrefs = [];
    try {
      existingPrefs = await fetchAllQuotaPreferences({
        projectId: pid,
        accessToken: ctx.accessToken,
        fetchImpl
      });
    } catch (err) {
      hadErrors = true;
      console.error(`❌ 讀取專案 (${pid}) 既有配額偏好失敗：${err.message}`);
      results.push({ projectId: pid, action: 'failed', error: err.message });
      continue;
    }

    let projectMutated = false;

    for (const rule of resolvedRules.rules) {
      let quotaInfo = null;
      try {
        quotaInfo = await fetchQuotaInfo({
          projectId: pid,
          service: rule.service,
          quotaId: rule.quotaId,
          accessToken: ctx.accessToken,
          fetchImpl
        });
      } catch (err) {
        hadErrors = true;
        console.error(`❌ 查詢 ${pid} 配額定義 ${rule.quotaId} 失敗：${err.message}`);
        results.push({ projectId: pid, quotaId: rule.quotaId, action: 'failed', error: err.message });
        continue;
      }

      if (quotaInfo?.isFixed === true) {
        console.log(`ℹ️ 略過固定不可調配額：${pid} / ${rule.quotaId}`);
        results.push({ projectId: pid, quotaId: rule.quotaId, action: 'skipped_fixed' });
        continue;
      }

      const effectiveDims = buildEffectiveDimensionsForRule({
        rule,
        quotaInfo,
        region,
        explicitDimensions: dimensions
      });

      const currentValue = extractCurrentQuotaValue(quotaInfo, effectiveDims);
      if (
        currentValue !== null &&
        currentValue !== -1 &&
        rule.preferredValue > currentValue &&
        !allowIncrease
      ) {
        hadErrors = true;
        const msg = `拒絕調高配額：${pid} / ${rule.quotaId} 目前上限為 ${currentValue}，請求值為 ${rule.preferredValue}（如確認要調高請加上 --allow-increase）。`;
        console.error(`❌ ${msg}`);
        results.push({
          projectId: pid,
          quotaId: rule.quotaId,
          dimensions: effectiveDims,
          currentValue,
          preferredValue: rule.preferredValue,
          action: 'blocked_increase',
          error: msg
        });
        continue;
      }

      const existing = existingPrefs.find(
        (p) =>
          p &&
          p.service === rule.service &&
          p.quotaId === rule.quotaId &&
          areSameDimensions(p.dimensions, effectiveDims)
      );

      const preservedOriginal = existing?.quotaConfig?.annotations?.original_value;
      const originalValue =
        preservedOriginal !== undefined && preservedOriginal !== null && String(preservedOriginal).trim() !== ''
          ? String(preservedOriginal).trim()
          : currentValue !== null
            ? String(currentValue)
            : rule.fallbackDefault !== null && rule.fallbackDefault !== undefined
              ? String(rule.fallbackDefault)
              : null;

      const payload = buildQuotaPreferencePatchPayload({
        service: rule.service,
        quotaId: rule.quotaId,
        preferredValue: rule.preferredValue,
        dimensions: effectiveDims,
        originalValue,
        guardState: 'active',
        justification: `Managed by antigravity-agent-platform: cap ${rule.quotaId} to ${rule.preferredValue}`,
        etag: existing?.etag || ''
      });

      const params = new URLSearchParams();
      if (existing?.name) {
        params.set('updateMask', 'quotaConfig,justification');
      } else {
        params.set('allowMissing', 'true');
      }
      params.append('ignoreSafetyChecks', 'QUOTA_DECREASE_PERCENTAGE_TOO_HIGH');
      params.append('ignoreSafetyChecks', 'QUOTA_DECREASE_BELOW_USAGE');
      if (validateOnly) {
        params.set('validateOnly', 'true');
      }

      const targetName =
        existing?.name ||
        `projects/${pid}/locations/global/quotaPreferences/${buildPreferenceId({
          quotaKey: rule.key,
          quotaId: rule.quotaId,
          dimensions: effectiveDims
        })}`;

      try {
        await callCloudQuotasApi({
          url: `${CLOUD_QUOTAS_API_BASE}/${targetName}?${params.toString()}`,
          method: 'PATCH',
          accessToken: ctx.accessToken,
          body: payload,
          fetchImpl
        });

        const dimLabel = Object.keys(effectiveDims).length > 0 ? ` (${JSON.stringify(effectiveDims)})` : ' (全區域/全模型)';
        if (validateOnly) {
          console.log(`✅ [validateOnly] 預檢通過：${pid} / ${rule.quotaId}${dimLabel} -> ${rule.preferredValue}`);
          results.push({
            projectId: pid,
            quotaId: rule.quotaId,
            dimensions: effectiveDims,
            preferredValue: rule.preferredValue,
            currentValue,
            action: 'validated',
            name: targetName
          });
        } else {
          const action = existing ? 'updated' : 'created';
          console.log(
            `✅ 已${existing ? '更新' : '設定'} Vertex AI 配額上限：${pid} / ${rule.quotaId}${dimLabel} = ${rule.preferredValue}`
          );
          results.push({
            projectId: pid,
            quotaId: rule.quotaId,
            dimensions: effectiveDims,
            preferredValue: rule.preferredValue,
            currentValue,
            action,
            name: targetName
          });
          projectMutated = true;
        }
      } catch (err) {
        hadErrors = true;
        console.error(`❌ 設定 ${pid} / ${rule.quotaId} 配額上限失敗：${err.message}`);
        results.push({
          projectId: pid,
          quotaId: rule.quotaId,
          dimensions: effectiveDims,
          action: 'failed',
          error: err.message
        });
      }
    }

    if (!validateOnly && projectMutated) {
      labelSyncs.push(
        await syncProjectGuardLabelsAsync({
          gcloud: ctx.gcloud,
          projectId: pid,
          labels: buildGuardLabelUpdates({ quotaGuard: 'active' }),
          accessToken: ctx.accessToken,
          quotaProjectId: pid,
          execSyncImpl: ctx.execSyncImpl,
          fetchImpl
        })
      );
    }
  }

  return { ok: !hadErrors, results, labelSyncs };
}

/**
 * 將本外掛受管的 Vertex AI 配額硬煞車還原回原值（絕不更動使用者自建的 QuotaPreference）
 */
export async function resetVertexQuotaCaps({
  targetProjectIds = [],
  quotaIds = [],
  region = '',
  validateOnly = false,
  deps = {}
} = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const ctx = resolveQuotaContext({ targetProjectIds, deps });
  if (!ctx.ok) {
    console.error(`❌ ${ctx.error}`);
    return { ok: false, error: ctx.error, reset: [], skipped: [], labelSyncs: [] };
  }

  const quotaIdFilterSet =
    Array.isArray(quotaIds) && quotaIds.length > 0 ? new Set(quotaIds.map((q) => String(q).trim()).filter(Boolean)) : null;

  const reset = [];
  const skipped = [];
  const labelSyncs = [];
  let hadErrors = false;

  for (const pid of ctx.targetProjectIds) {
    let allPrefs = [];
    try {
      allPrefs = await fetchAllQuotaPreferences({
        projectId: pid,
        accessToken: ctx.accessToken,
        fetchImpl
      });
    } catch (err) {
      hadErrors = true;
      console.error(`❌ 讀取專案 (${pid}) 配額偏好失敗：${err.message}`);
      continue;
    }

    const simulatedPrefs = allPrefs.map((p) => ({
      ...p,
      quotaConfig: p?.quotaConfig
        ? {
            ...p.quotaConfig,
            annotations: { ...(p.quotaConfig.annotations || {}) }
          }
        : undefined
    }));

    const candidates = allPrefs.filter((p) => {
      if (!isActiveManagedQuotaPreference(p)) return false;
      if (quotaIdFilterSet && !quotaIdFilterSet.has(p.quotaId)) return false;
      if (region && p?.dimensions?.region && p.dimensions.region !== region) return false;
      return true;
    });

    if (candidates.length === 0) {
      console.log(`ℹ️ 專案 (${pid}) 目前沒有啟用中的受管 Vertex AI 配額硬煞車需要重設。`);
      continue;
    }

    let projectMutated = false;

    for (const pref of candidates) {
      const dims = normalizeDimensions(pref.dimensions);
      const rawOriginal = pref?.quotaConfig?.annotations?.original_value;
      let restoreValue = null;

      if (rawOriginal !== undefined && rawOriginal !== null && String(rawOriginal).trim() !== '') {
        const parsed = Number(rawOriginal);
        if (Number.isFinite(parsed)) restoreValue = parsed;
      }

      if (restoreValue === null) {
        let metric = '';
        try {
          const info = await fetchQuotaInfo({
            projectId: pid,
            service: pref.service || DEFAULT_QUOTA_SERVICE,
            quotaId: pref.quotaId,
            accessToken: ctx.accessToken,
            fetchImpl
          });
          metric = info?.metric || '';
        } catch {}

        restoreValue = await fetchServiceUsageDefaultLimit({
          projectId: pid,
          service: pref.service || DEFAULT_QUOTA_SERVICE,
          metric,
          quotaId: pref.quotaId,
          dimensions: dims,
          accessToken: ctx.accessToken,
          fetchImpl
        });
      }

      if (restoreValue === null) {
        const catalogEntry = CATALOG_BY_QUOTA_ID[pref.quotaId];
        if (catalogEntry && catalogEntry.fallbackDefault !== null && catalogEntry.fallbackDefault !== undefined) {
          restoreValue = catalogEntry.fallbackDefault;
        }
      }

      if (restoreValue === null) {
        console.warn(
          `⚠️ 無法判定專案 (${pid}) / ${pref.quotaId} 的原預設上限值，請至 Console (IAM & Admin > Quotas) 手動點選 Reset value。`
        );
        skipped.push({ projectId: pid, quotaId: pref.quotaId, name: pref.name, reason: 'unknown_default' });
        continue;
      }

      const payload = buildQuotaPreferencePatchPayload({
        service: pref.service || DEFAULT_QUOTA_SERVICE,
        quotaId: pref.quotaId,
        preferredValue: restoreValue,
        dimensions: dims,
        originalValue: restoreValue,
        guardState: 'reset',
        justification: `Managed by antigravity-agent-platform: reset ${pref.quotaId} back to default (${restoreValue})`,
        contactEmail: ctx.accountEmail || '',
        etag: pref.etag || ''
      });

      const params = new URLSearchParams({
        updateMask: 'quotaConfig,justification'
      });
      if (ctx.accountEmail) {
        params.set('updateMask', 'quotaConfig,justification,contactEmail');
      }
      params.append('ignoreSafetyChecks', 'QUOTA_DECREASE_PERCENTAGE_TOO_HIGH');
      params.append('ignoreSafetyChecks', 'QUOTA_DECREASE_BELOW_USAGE');
      if (validateOnly) {
        params.set('validateOnly', 'true');
      }

      try {
        await callCloudQuotasApi({
          url: `${CLOUD_QUOTAS_API_BASE}/${pref.name}?${params.toString()}`,
          method: 'PATCH',
          accessToken: ctx.accessToken,
          body: payload,
          fetchImpl
        });

        if (validateOnly) {
          console.log(`✅ [validateOnly] 還原預檢通過：${pid} / ${pref.quotaId} -> ${restoreValue}`);
        } else {
          console.log(`✅ 已還原 Vertex AI 配額上限：${pid} / ${pref.quotaId} -> ${restoreValue}`);
          projectMutated = true;
          const simTarget = simulatedPrefs.find((item) => item.name === pref.name);
          if (simTarget?.quotaConfig?.annotations) {
            simTarget.quotaConfig.annotations.guard_state = 'reset';
          }
        }
        reset.push({ projectId: pid, quotaId: pref.quotaId, name: pref.name, restoredValue: restoreValue });
      } catch (err) {
        hadErrors = true;
        console.error(`❌ 還原 ${pid} / ${pref.quotaId} 失敗：${err.message}`);
      }
    }

    if (!validateOnly && projectMutated) {
      const nextState = deriveQuotaGuardLabelState(simulatedPrefs);
      labelSyncs.push(
        await syncProjectGuardLabelsAsync({
          gcloud: ctx.gcloud,
          projectId: pid,
          labels: buildGuardLabelUpdates({ quotaGuard: nextState }),
          accessToken: ctx.accessToken,
          quotaProjectId: pid,
          execSyncImpl: ctx.execSyncImpl,
          fetchImpl
        })
      );
    }
  }

  return { ok: !hadErrors, reset, skipped, labelSyncs };
}

export async function runQuotaGuardCli(argv = process.argv.slice(2), deps = {}) {
  const opts = parseQuotaGuardCliArgs(argv);
  let res;

  if (opts.mode === 'list-infos') {
    res = await listVertexQuotaInfos({
      targetProjectIds: opts.targetProjectIds,
      service: opts.service,
      filter: opts.filter,
      limit: opts.limit,
      deps
    });
    if (opts.jsonOutput) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      for (const [pid, info] of Object.entries(res.projects)) {
        console.log(`📋 專案 (${pid}) 可調配額（${info.service}，共 ${info.quotaInfos.length} 筆）：`);
        for (const q of info.quotaInfos) {
          console.log(
            `  - ${q.quotaId} | 週期: ${q.refreshInterval || '-'} | 維度: [${q.dimensions.join(', ')}] | 目前: ${q.currentValue ?? '-'}`
          );
        }
      }
    }
  } else if (opts.mode === 'list') {
    res = await listVertexQuotaCaps({
      targetProjectIds: opts.targetProjectIds,
      includeAll: opts.includeAll,
      deps
    });
    if (opts.jsonOutput) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      for (const [pid, info] of Object.entries(res.projects)) {
        if (info.preferences.length === 0) {
          console.log(`ℹ️ 專案 (${pid}) 目前無${opts.includeAll ? '' : '受管'} QuotaPreference。`);
          continue;
        }
        console.log(`📋 專案 (${pid}) ${opts.includeAll ? '全部' : '受管'} QuotaPreference（共 ${info.preferences.length} 筆）：`);
        for (const p of info.preferences) {
          const dimText = Object.keys(p.dimensions).length > 0 ? JSON.stringify(p.dimensions) : 'all';
          console.log(
            `  - ${p.quotaId} | 維度: ${dimText} | preferred=${p.preferredValue ?? '-'} | granted=${p.grantedValue ?? '-'} | state=${p.guardState || (p.managed ? 'active' : 'external')}`
          );
        }
      }
    }
  } else if (opts.mode === 'reset') {
    res = await resetVertexQuotaCaps({
      targetProjectIds: opts.targetProjectIds,
      quotaIds: opts.quotaId ? [opts.quotaId] : [],
      region: opts.region,
      validateOnly: opts.validateOnly,
      deps
    });
    if (opts.jsonOutput) console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`ℹ️ ${QUOTA_DSQ_NOTICE}`);
    res = await configureVertexQuotaCaps({
      targetProjectIds: opts.targetProjectIds,
      preset: opts.preset,
      overrides: opts.overrides,
      service: opts.service,
      quotaId: opts.quotaId,
      preferredValue: opts.preferredValue,
      region: opts.region,
      dimensions: opts.dimensions,
      validateOnly: opts.validateOnly,
      allowIncrease: opts.allowIncrease,
      deps
    });
    if (opts.jsonOutput) console.log(JSON.stringify(res, null, 2));
  }

  return Boolean(res?.ok);
}

if (process.argv[1] && process.argv[1].endsWith('quota-guard.mjs')) {
  runQuotaGuardCli().then((ok) => {
    if (!ok) process.exitCode = 1;
  });
}

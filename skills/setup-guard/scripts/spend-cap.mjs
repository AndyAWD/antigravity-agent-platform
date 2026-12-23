import { execSync } from 'child_process';
import {
  detectGcloud,
  extractExecErrorOutput,
  formatGoogleApiError,
  formatShellCmd,
  getGcloudAccessToken,
  summarizeGcloudError
} from './gcloud-utils.mjs';
import { parseProjectIdList } from './setup-killswitch.mjs';
import {
  buildGuardLabelUpdates,
  deriveSpendCapLabelState,
  syncProjectGuardLabelsAsync
} from './project-labels.mjs';

const BILLING_BUDGETS_API_BASE = 'https://billingbudgets.googleapis.com/v1';

/**
 * Google Cloud Billing Spend Cap Budgets 官方支援的 4 項服務與對應 Cloud Billing Catalog Service ID
 * 官方規範：每筆 Spend Cap 預算嚴格限定「單一專案 × 單一符合資格服務 × 每月週期 (MONTH) × EXCLUDE_ALL_CREDITS」
 */
export const ELIGIBLE_SPEND_CAP_SERVICES = {
  'vertex-ai': {
    key: 'vertex-ai',
    serviceId: 'C7E2-9256-1C43',
    resourceName: 'services/C7E2-9256-1C43',
    apiName: 'aiplatform.googleapis.com',
    displayName: 'Vertex AI / Agent Platform',
    aliases: ['vertex', 'vertexai', 'vertex-ai', 'agent-platform', 'aiplatform', 'aiplatform.googleapis.com', 'C7E2-9256-1C43']
  },
  'gemini-api': {
    key: 'gemini-api',
    serviceId: 'AEFD-7695-64FA',
    resourceName: 'services/AEFD-7695-64FA',
    apiName: 'generativelanguage.googleapis.com',
    displayName: 'Gemini API',
    aliases: ['gemini', 'gemini-api', 'generativelanguage', 'generativelanguage.googleapis.com', 'AEFD-7695-64FA']
  },
  'cloud-run': {
    key: 'cloud-run',
    serviceId: '152E-C115-5142',
    resourceName: 'services/152E-C115-5142',
    apiName: 'run.googleapis.com',
    displayName: 'Cloud Run',
    aliases: ['cloudrun', 'cloud-run', 'run', 'run.googleapis.com', '152E-C115-5142']
  },
  'cloud-run-functions': {
    key: 'cloud-run-functions',
    serviceId: '29E7-DA93-CA13',
    resourceName: 'services/29E7-DA93-CA13',
    apiName: 'cloudfunctions.googleapis.com',
    displayName: 'Cloud Run functions',
    aliases: ['functions', 'cloud-functions', 'cloud-run-functions', 'cloudfunctions', 'cloudfunctions.googleapis.com', '29E7-DA93-CA13']
  }
};

/**
 * 解析服務別名、API 名稱或 Cloud Billing Catalog Service ID（支援自訂 services/XXXX-XXXX-XXXX）
 */
export function resolveEligibleService(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return null;
  const withoutPrefix = raw.replace(/^services\//i, '');
  const lower = withoutPrefix.toLowerCase();

  for (const svc of Object.values(ELIGIBLE_SPEND_CAP_SERVICES)) {
    if (
      svc.key === lower ||
      svc.serviceId.toLowerCase() === lower ||
      svc.aliases.some((alias) => alias.toLowerCase() === lower)
    ) {
      return svc;
    }
  }

  if (/^[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}$/.test(withoutPrefix)) {
    const upper = withoutPrefix.toUpperCase();
    return {
      key: upper.toLowerCase(),
      serviceId: upper,
      resourceName: `services/${upper}`,
      apiName: '',
      displayName: `Service ${upper}`,
      aliases: []
    };
  }

  return null;
}

/**
 * 解析服務清單（以逗號、空白或分號分隔），去重並驗證皆為有效服務
 */
export function parseServiceList(input) {
  const rawItems = Array.isArray(input) ? input : [input];
  const resolved = [];
  const invalid = [];
  const seen = new Set();

  for (const item of rawItems) {
    if (item === null || item === undefined) continue;
    for (const part of String(item).split(/[\s,;+]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const svc = resolveEligibleService(trimmed);
      if (!svc) {
        invalid.push(trimmed);
        continue;
      }
      if (!seen.has(svc.resourceName)) {
        seen.add(svc.resourceName);
        resolved.push(svc);
      }
    }
  }
  return { services: resolved, invalid };
}

/**
 * 將使用者輸入金額正規化為 Google Cloud Billing API 的 Money 結構（僅接受非負數）
 */
export function parseAmountToMoney(rawAmount, defaultCurrency = 'USD') {
  const cleaned = String(rawAmount ?? '').trim().replace(/,/g, '').replace(/^\$/, '');
  const match = cleaned.match(/^(\d+(?:\.\d{1,9})?)\s*([A-Za-z]{3})?$/);
  if (!match) {
    return null;
  }

  const numericStr = match[1];
  const inputCurrency = match[2] ? match[2].toUpperCase() : '';
  const currencyCode = (defaultCurrency || inputCurrency || 'USD').toUpperCase();
  const [wholePart, fracPart = ''] = numericStr.split('.');
  const units = String(Number(wholePart));
  const paddedFrac = fracPart.padEnd(9, '0').slice(0, 9);
  const nanos = Number(paddedFrac);

  const money = { currencyCode, units };
  if (nanos > 0) {
    money.nanos = nanos;
  }

  return {
    money,
    numericStr,
    inputCurrency,
    currencyCode
  };
}

/**
 * 產生不超過 Cloud Billing Budget 60 字元限制的 Spend Cap 顯示名稱
 */
export function formatSpendCapDisplayName({ serviceDisplayName, numericAmount, currencyCode, projectId }) {
  const full = `Spend Cap: ${serviceDisplayName} (${numericAmount} ${currencyCode}/mo, ${projectId})`;
  if (full.length <= 60) return full;
  const withoutProj = `Spend Cap: ${serviceDisplayName} (${numericAmount} ${currencyCode}/mo)`;
  if (withoutProj.length <= 60) return withoutProj;
  return withoutProj.slice(0, 60);
}

/**
 * 建構符合 Google Cloud Billing Budgets v1 官方 Spend Cap 規範的完整請求主體
 * 嚴格規定：
 * - budgetFilter.projects 僅 1 個專案、budgetFilter.services 僅 1 個服務
 * - calendarPeriod 固定 MONTH、creditTypesTreatment 固定 EXCLUDE_ALL_CREDITS
 * - thresholdRules 必須精確包含 0.5、0.8、1.0 三條 CURRENT_SPEND 規則
 * - notificationsRule 必須設 enableProjectLevelRecipients=true，且不可設定 pubsubTopic / monitoringNotificationChannels
 */
export function buildSpendCapBudgetPayload({
  projectNumber,
  projectId = '',
  service,
  money,
  numericAmount,
  displayName = ''
}) {
  if (!projectNumber) {
    throw new Error('buildSpendCapBudgetPayload requires projectNumber');
  }
  if (!service?.resourceName) {
    throw new Error('buildSpendCapBudgetPayload requires service.resourceName');
  }
  if (!money?.currencyCode || money?.units === undefined) {
    throw new Error('buildSpendCapBudgetPayload requires valid money object');
  }

  const finalDisplayName =
    displayName ||
    formatSpendCapDisplayName({
      serviceDisplayName: service.displayName || service.serviceId,
      numericAmount: numericAmount ?? money.units,
      currencyCode: money.currencyCode,
      projectId: projectId || projectNumber
    });

  return {
    displayName: finalDisplayName.slice(0, 60),
    budgetFilter: {
      projects: [`projects/${projectNumber}`],
      services: [service.resourceName],
      calendarPeriod: 'MONTH',
      creditTypesTreatment: 'EXCLUDE_ALL_CREDITS'
    },
    amount: {
      specifiedAmount: money
    },
    thresholdRules: [
      { thresholdPercent: 0.5, spendBasis: 'CURRENT_SPEND' },
      { thresholdPercent: 0.8, spendBasis: 'CURRENT_SPEND' },
      { thresholdPercent: 1.0, spendBasis: 'CURRENT_SPEND' }
    ],
    notificationsRule: {
      enableProjectLevelRecipients: true,
      disableDefaultIamRecipients: false
    },
    ownershipScope: 'ALL_USERS',
    spendCap: {
      inputState: 'CONFIGURED'
    }
  };
}

/**
 * 在既有的預算陣列中找出與特定 (projectNumber, serviceResourceName) 對應的既有 Spend Cap 預算
 */
export function findExistingSpendCap(budgets = [], { projectNumber, serviceResourceName }) {
  const targetProjectFilter = `projects/${projectNumber}`;
  return (
    budgets.find((b) => {
      if (!b || !b.spendCap) return false;
      const projects = b?.budgetFilter?.projects || [];
      const services = b?.budgetFilter?.services || [];
      return (
        projects.length === 1 &&
        projects[0] === targetProjectFilter &&
        services.length === 1 &&
        services[0] === serviceResourceName
      );
    }) || null
  );
}

/**
 * 解析 CLI 參數
 */
export function parseSpendCapCliArgs(argv) {
  const parsed = {};
  const targets = [];
  const services = [];
  for (const arg of argv) {
    if (arg.startsWith('--target-projects=')) {
      targets.push(...parseProjectIdList(arg.slice('--target-projects='.length)));
    } else if (arg.startsWith('--target-project=')) {
      targets.push(...parseProjectIdList(arg.slice('--target-project='.length)));
    } else if (arg.startsWith('--services=')) {
      services.push(arg.slice('--services='.length));
    } else if (arg.startsWith('--service=')) {
      services.push(arg.slice('--service='.length));
    } else if (arg.startsWith('--amount=')) {
      parsed.amount = arg.slice('--amount='.length);
    } else if (arg.startsWith('--currency=')) {
      parsed.currency = arg.slice('--currency='.length);
    } else if (arg.startsWith('--billing-account=')) {
      parsed.billingAccountId = arg.slice('--billing-account='.length);
    } else if (arg.startsWith('--quota-project=')) {
      parsed.quotaProjectId = arg.slice('--quota-project='.length);
    } else if (arg === '--list') {
      parsed.mode = 'list';
    } else if (arg === '--lift') {
      parsed.mode = 'lift';
    } else if (arg === '--delete') {
      parsed.mode = 'delete';
    } else if (arg === '--force-lift-first') {
      parsed.forceLiftFirst = true;
    } else if (arg === '--json') {
      parsed.jsonOutput = true;
    }
  }
  if (targets.length > 0) {
    parsed.targetProjectIds = parseProjectIdList(targets);
  }
  if (services.length > 0) {
    parsed.services = services.join(',');
  }
  return parsed;
}

/**
 * 共用 REST API 請求包裝
 */
async function callBillingBudgetsApi({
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

/**
 * 列出帳單帳戶底下所有預算（自動處理分頁）
 */
export async function fetchAllBudgets({
  billingAccountId,
  quotaProjectId = '',
  accessToken,
  fetchImpl = fetch
}) {
  const all = [];
  let pageToken = '';
  do {
    const query = pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : '';
    const data = await callBillingBudgetsApi({
      url: `${BILLING_BUDGETS_API_BASE}/billingAccounts/${encodeURIComponent(billingAccountId)}/budgets${query}`,
      method: 'GET',
      accessToken,
      quotaProjectId,
      fetchImpl
    });
    if (Array.isArray(data.budgets)) {
      all.push(...data.budgets);
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return all;
}

/**
 * 透過 gcloud 解析目標專案、帳單帳戶、預設幣別、專案編號與 OAuth 權杖
 */
function resolveGcloudContext({
  targetProjectIds = [],
  billingAccountId = '',
  quotaProjectId = '',
  requireTargets = true,
  deps = {}
}) {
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
    } catch (e) {}
  }

  if (requireTargets && resolvedTargets.length === 0) {
    return {
      ok: false,
      error: '未指定目標專案 ID，且 gcloud 尚未設定預設專案。請傳入 --target-projects=<PROJECT_1>,<PROJECT_2>。'
    };
  }

  const projectNumbers = new Map();
  const detectedBillingAccounts = new Map();

  for (const pid of resolvedTargets) {
    try {
      const billingInfo = JSON.parse(
        execSyncImpl(`${gcloud} billing projects describe ${pid} --format=json`, {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        })
      );
      if (billingInfo.billingAccountName) {
        detectedBillingAccounts.set(pid, billingInfo.billingAccountName.replace('billingAccounts/', ''));
      }
    } catch (err) {
      const summary = summarizeGcloudError(extractExecErrorOutput(err));
      return { ok: false, error: `查詢專案 (${pid}) 帳單狀態失敗：${summary || '未知錯誤'}` };
    }

    try {
      const pNum = execSyncImpl(`${gcloud} projects describe ${pid} --format="value(projectNumber)"`, {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      }).trim();
      if (!pNum) {
        return { ok: false, error: `無法取得專案 (${pid}) 的專案編號。` };
      }
      projectNumbers.set(pid, pNum);
    } catch (err) {
      const summary = summarizeGcloudError(extractExecErrorOutput(err));
      return { ok: false, error: `查詢專案 (${pid}) 專案編號失敗：${summary || '未知錯誤'}` };
    }
  }

  const uniqueAccounts = [...new Set(detectedBillingAccounts.values())];
  if (uniqueAccounts.length > 1) {
    return {
      ok: false,
      error: `所選專案歸屬多個帳單帳戶 (${uniqueAccounts.join(', ')})，請依帳單帳戶分組後分別設定 Spend Cap。`
    };
  }

  let resolvedBa = billingAccountId || uniqueAccounts[0] || '';
  if (billingAccountId && uniqueAccounts[0] && billingAccountId !== uniqueAccounts[0]) {
    return {
      ok: false,
      error: `指定的帳單帳戶 (${billingAccountId}) 與專案實際綁定之帳單帳戶 (${uniqueAccounts[0]}) 不一致。`
    };
  }

  if (!resolvedBa) {
    try {
      const accounts = JSON.parse(
        execSyncImpl(`${gcloud} billing accounts list --filter="open=true" --format=json`, {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true
        }) || '[]'
      );
      if (accounts.length === 1 && accounts[0]?.name) {
        resolvedBa = accounts[0].name.replace('billingAccounts/', '');
      }
    } catch (e) {}
  }

  if (!resolvedBa) {
    return {
      ok: false,
      error: '無法自動偵測帳單帳戶 ID，請確認專案已啟用帳單或傳入 --billing-account=<ACCOUNT_ID>。'
    };
  }

  let detectedCurrency = '';
  try {
    const accInfo = JSON.parse(
      execSyncImpl(`${gcloud} billing accounts describe ${resolvedBa} --format=json`, {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true
      })
    );
    if (accInfo.currencyCode) {
      detectedCurrency = accInfo.currencyCode.toUpperCase();
    }
  } catch (e) {}

  const resolvedQuotaProject = quotaProjectId || resolvedTargets[0] || '';
  if (resolvedQuotaProject) {
    try {
      execSyncImpl(
        `${gcloud} services enable billingbudgets.googleapis.com cloudbilling.googleapis.com --project=${resolvedQuotaProject} --quiet`,
        { stdio: 'ignore', windowsHide: true }
      );
    } catch (e) {}
  }

  const tokenRes = getGcloudAccessToken(gcloud, execSyncImpl);
  if (!tokenRes.ok) {
    return { ok: false, error: tokenRes.error };
  }

  return {
    ok: true,
    gcloud,
    targetProjectIds: resolvedTargets,
    projectNumbers,
    billingAccountId: resolvedBa,
    detectedCurrency,
    quotaProjectId: resolvedQuotaProject,
    accessToken: tokenRes.token,
    execSyncImpl
  };
}

/**
 * 列出指定帳單帳戶的官方原生 Spend Cap 預算
 */
export async function listSpendCaps({
  billingAccountId = '',
  targetProjectIds = [],
  quotaProjectId = '',
  deps = {}
} = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const ctx = resolveGcloudContext({
    targetProjectIds,
    billingAccountId,
    quotaProjectId,
    requireTargets: false,
    deps
  });
  if (!ctx.ok) {
    console.error(`❌ ${ctx.error}`);
    return { ok: false, error: ctx.error, spendCaps: [] };
  }

  try {
    const budgets = await fetchAllBudgets({
      billingAccountId: ctx.billingAccountId,
      quotaProjectId: ctx.quotaProjectId,
      accessToken: ctx.accessToken,
      fetchImpl
    });

    const projectFilterSet = new Set([...ctx.projectNumbers.values()].map((n) => `projects/${n}`));
    const spendCaps = budgets
      .filter((b) => b && b.spendCap)
      .filter((b) => {
        if (projectFilterSet.size === 0) return true;
        const projects = b?.budgetFilter?.projects || [];
        return projects.some((p) => projectFilterSet.has(p));
      })
      .map((b) => ({
        name: b.name,
        displayName: b.displayName || '',
        projects: b?.budgetFilter?.projects || [],
        services: b?.budgetFilter?.services || [],
        amount: b?.amount?.specifiedAmount || null,
        inputState: b?.spendCap?.inputState || '',
        outputState: b?.spendCap?.outputState || ''
      }));

    return { ok: true, billingAccountId: ctx.billingAccountId, spendCaps };
  } catch (err) {
    console.error(`❌ 查詢 Spend Cap 失敗：${err.message}`);
    return { ok: false, error: err.message, spendCaps: [] };
  }
}

/**
 * 為指定專案 × 服務清單建立或更新官方原生每月 Spend Cap 預算
 */
export async function configureSpendCaps({
  targetProjectIds = [],
  services = 'vertex-ai',
  amount = '',
  currency = '',
  billingAccountId = '',
  quotaProjectId = '',
  forceLiftFirst = false,
  deps = {}
} = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;

  if (!amount || String(amount).trim() === '') {
    const msg = '未指定每月消費上限金額 (--amount=<金額>)！請先透過 ask_question 確認使用者自訂的每月上限金額。';
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, results: [] };
  }

  const parsedServices = parseServiceList(services);
  if (parsedServices.invalid.length > 0) {
    const msg = `不支援的 Spend Cap 服務名稱：${parsedServices.invalid.join(', ')}。官方支援：vertex-ai、gemini-api、cloud-run、cloud-run-functions。`;
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, results: [] };
  }
  if (parsedServices.services.length === 0) {
    const msg = '請至少指定一項 Spend Cap 目標服務（vertex-ai、gemini-api、cloud-run、cloud-run-functions）。';
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, results: [] };
  }

  const ctx = resolveGcloudContext({
    targetProjectIds,
    billingAccountId,
    quotaProjectId,
    requireTargets: true,
    deps
  });
  if (!ctx.ok) {
    console.error(`❌ ${ctx.error}`);
    return { ok: false, error: ctx.error, results: [] };
  }

  const finalCurrency = (ctx.detectedCurrency || currency || '').toUpperCase();
  const parsedAmount = parseAmountToMoney(amount, finalCurrency || 'USD');
  if (!parsedAmount) {
    const msg = `金額格式無效："${amount}"。請輸入非負純數字（如 500 或 15）或含幣別格式（如 500TWD）。`;
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, results: [] };
  }
  if (parsedAmount.inputCurrency && ctx.detectedCurrency && parsedAmount.inputCurrency !== ctx.detectedCurrency) {
    console.warn(
      `⚠️ 輸入幣別 (${parsedAmount.inputCurrency}) 與帳單帳戶預設幣別 (${ctx.detectedCurrency}) 不同，已自動對齊為 ${ctx.detectedCurrency}。`
    );
  }

  let existingBudgets;
  try {
    existingBudgets = await fetchAllBudgets({
      billingAccountId: ctx.billingAccountId,
      quotaProjectId: ctx.quotaProjectId,
      accessToken: ctx.accessToken,
      fetchImpl
    });
  } catch (err) {
    console.error(`❌ 讀取既有預算清單失敗：${err.message}`);
    return { ok: false, error: err.message, results: [] };
  }

  const simulatedBudgets = existingBudgets.map((b) => ({
    ...b,
    budgetFilter: b?.budgetFilter ? { ...b.budgetFilter } : b?.budgetFilter,
    spendCap: b?.spendCap ? { ...b.spendCap } : b?.spendCap
  }));
  const results = [];
  const labelSyncs = [];
  let hadErrors = false;

  for (const pid of ctx.targetProjectIds) {
    const projectNumber = ctx.projectNumbers.get(pid);
    let projectMutated = false;
    for (const svc of parsedServices.services) {
      const payload = buildSpendCapBudgetPayload({
        projectNumber,
        projectId: pid,
        service: svc,
        money: parsedAmount.money,
        numericAmount: parsedAmount.numericStr
      });

      const existing = findExistingSpendCap(existingBudgets, {
        projectNumber,
        serviceResourceName: svc.resourceName
      });

      try {
        if (existing) {
          const isEnforced = existing?.spendCap?.outputState === 'ENFORCED';
          if (isEnforced && !forceLiftFirst) {
            const lockedMsg = `專案 ${pid} 的 ${svc.displayName} Spend Cap (${existing.name}) 目前處於 ENFORCED 鎖定狀態，GCP API 禁止直接修改金額（會回傳 FAILED_PRECONDITION）。請先執行 --lift 解除當月鎖定，或加上 --force-lift-first。`;
            console.error(`❌ ${lockedMsg}`);
            results.push({ projectId: pid, service: svc.key, action: 'blocked_enforced', name: existing.name, error: lockedMsg });
            hadErrors = true;
            continue;
          }

          if (isEnforced && forceLiftFirst) {
            await callBillingBudgetsApi({
              url: `${BILLING_BUDGETS_API_BASE}/${existing.name}?updateMask=spendCap.inputState`,
              method: 'PATCH',
              accessToken: ctx.accessToken,
              quotaProjectId: ctx.quotaProjectId,
              body: { spendCap: { inputState: 'AWAITING_NEXT_PERIOD' } },
              fetchImpl
            });
            console.log(`🔓 已先解除 ${pid} / ${svc.displayName} 的 ENFORCED 鎖定，準備套用新上限...`);
          }

          const updated = await callBillingBudgetsApi({
            url: `${BILLING_BUDGETS_API_BASE}/${existing.name}?updateMask=displayName,amount,thresholdRules,notificationsRule,spendCap`,
            method: 'PATCH',
            accessToken: ctx.accessToken,
            quotaProjectId: ctx.quotaProjectId,
            body: {
              name: existing.name,
              displayName: payload.displayName,
              budgetFilter: payload.budgetFilter,
              amount: payload.amount,
              thresholdRules: payload.thresholdRules,
              notificationsRule: payload.notificationsRule,
              spendCap: payload.spendCap
            },
            fetchImpl
          });
          console.log(
            `✅ 已更新官方 Spend Cap：專案 ${pid} × ${svc.displayName} = ${parsedAmount.numericStr} ${parsedAmount.currencyCode}/月 (${updated.name || existing.name})`
          );
          results.push({ projectId: pid, service: svc.key, action: 'updated', name: updated.name || existing.name });
          projectMutated = true;
          const simTarget = simulatedBudgets.find((b) => b.name === existing.name);
          if (simTarget) {
            simTarget.spendCap = { inputState: 'CONFIGURED', outputState: 'CONFIGURED' };
          }
        } else {
          const created = await callBillingBudgetsApi({
            url: `${BILLING_BUDGETS_API_BASE}/billingAccounts/${encodeURIComponent(ctx.billingAccountId)}/budgets`,
            method: 'POST',
            accessToken: ctx.accessToken,
            quotaProjectId: ctx.quotaProjectId,
            body: payload,
            fetchImpl
          });
          console.log(
            `✅ 已建立官方 Spend Cap：專案 ${pid} × ${svc.displayName} = ${parsedAmount.numericStr} ${parsedAmount.currencyCode}/月 (${created.name || 'created'})`
          );
          results.push({ projectId: pid, service: svc.key, action: 'created', name: created.name || '' });
          projectMutated = true;
          simulatedBudgets.push({
            name: created.name || '',
            budgetFilter: payload.budgetFilter,
            spendCap: { inputState: 'CONFIGURED', outputState: 'CONFIGURED' }
          });
        }
      } catch (err) {
        hadErrors = true;
        console.error(`❌ 設定 ${pid} × ${svc.displayName} Spend Cap 失敗：${err.message}`);
        results.push({ projectId: pid, service: svc.key, action: 'failed', error: err.message });
      }
    }

    if (projectMutated) {
      const nextSpendCapState = deriveSpendCapLabelState(simulatedBudgets, projectNumber);
      labelSyncs.push(
        await syncProjectGuardLabelsAsync({
          gcloud: ctx.gcloud,
          projectId: pid,
          labels: buildGuardLabelUpdates({ spendCap: nextSpendCapState }),
          accessToken: ctx.accessToken,
          quotaProjectId: ctx.quotaProjectId || pid,
          execSyncImpl: ctx.execSyncImpl,
          fetchImpl
        })
      );
    }
  }

  return { ok: !hadErrors, billingAccountId: ctx.billingAccountId, results, labelSyncs };
}

/**
 * 一鍵解除指定專案（與可選服務）目前生效中的 Spend Cap 鎖定（改為 AWAITING_NEXT_PERIOD）
 * 官方行為：當月剩餘期間恢復服務（通常約 1 小時內生效），下個曆月自動重新啟用上限
 */
export async function liftSpendCaps({
  targetProjectIds = [],
  services = '',
  billingAccountId = '',
  quotaProjectId = '',
  deps = {}
} = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;

  let serviceFilterSet = null;
  if (services && String(services).trim()) {
    const parsedServices = parseServiceList(services);
    if (parsedServices.invalid.length > 0) {
      const msg = `不支援的 Spend Cap 服務名稱：${parsedServices.invalid.join(', ')}`;
      console.error(`❌ ${msg}`);
      return { ok: false, error: msg, lifted: [] };
    }
    serviceFilterSet = new Set(parsedServices.services.map((s) => s.resourceName));
  }

  const ctx = resolveGcloudContext({
    targetProjectIds,
    billingAccountId,
    quotaProjectId,
    requireTargets: true,
    deps
  });
  if (!ctx.ok) {
    console.error(`❌ ${ctx.error}`);
    return { ok: false, error: ctx.error, lifted: [] };
  }

  let existingBudgets;
  try {
    existingBudgets = await fetchAllBudgets({
      billingAccountId: ctx.billingAccountId,
      quotaProjectId: ctx.quotaProjectId,
      accessToken: ctx.accessToken,
      fetchImpl
    });
  } catch (err) {
    console.error(`❌ 讀取既有 Spend Cap 清單失敗：${err.message}`);
    return { ok: false, error: err.message, lifted: [] };
  }

  const projectFilterSet = new Set([...ctx.projectNumbers.values()].map((n) => `projects/${n}`));
  const candidates = existingBudgets.filter((b) => {
    if (!b || !b.spendCap || !b.name) return false;
    const bProjects = b?.budgetFilter?.projects || [];
    const bServices = b?.budgetFilter?.services || [];
    const matchesProject = bProjects.some((p) => projectFilterSet.has(p));
    if (!matchesProject) return false;
    if (serviceFilterSet && !bServices.some((s) => serviceFilterSet.has(s))) return false;
    return true;
  });

  if (candidates.length === 0) {
    console.log(`ℹ️ 專案 (${ctx.targetProjectIds.join(', ')}) 目前沒有符合條件的官方 Spend Cap 預算。`);
    return { ok: true, lifted: [], skipped: [] };
  }

  const simulatedBudgets = existingBudgets.map((b) => ({
    ...b,
    budgetFilter: b?.budgetFilter ? { ...b.budgetFilter } : b?.budgetFilter,
    spendCap: b?.spendCap ? { ...b.spendCap } : b?.spendCap
  }));
  const filterToProjectId = new Map();
  for (const [pid, pNum] of ctx.projectNumbers.entries()) {
    filterToProjectId.set(`projects/${pNum}`, pid);
  }

  const lifted = [];
  const skipped = [];
  const labelSyncs = [];
  const touchedProjects = new Set();
  let hadErrors = false;

  for (const b of candidates) {
    const bProjects = b?.budgetFilter?.projects || [];
    if (
      (b?.spendCap?.inputState === 'AWAITING_NEXT_PERIOD' || b?.spendCap?.outputState === 'AWAITING_NEXT_PERIOD') &&
      b?.spendCap?.outputState !== 'ENFORCED'
    ) {
      console.log(`ℹ️ ${b.displayName || b.name} 已處於 AWAITING_NEXT_PERIOD 狀態，無需重複解除。`);
      skipped.push(b.name);
      for (const pFilter of bProjects) {
        const pid = filterToProjectId.get(pFilter);
        if (pid) touchedProjects.add(pid);
      }
      continue;
    }
    try {
      await callBillingBudgetsApi({
        url: `${BILLING_BUDGETS_API_BASE}/${b.name}?updateMask=spendCap.inputState`,
        method: 'PATCH',
        accessToken: ctx.accessToken,
        quotaProjectId: ctx.quotaProjectId,
        body: { spendCap: { inputState: 'AWAITING_NEXT_PERIOD' } },
        fetchImpl
      });
      console.log(
        `✅ 已解除 Spend Cap 鎖定：${b.displayName || b.name} -> AWAITING_NEXT_PERIOD（當月恢復服務，下個曆月自動重啟上限）。`
      );
      lifted.push(b.name);
      const simTarget = simulatedBudgets.find((item) => item.name === b.name);
      if (simTarget) {
        simTarget.spendCap = { inputState: 'AWAITING_NEXT_PERIOD', outputState: 'AWAITING_NEXT_PERIOD' };
      }
      for (const pFilter of bProjects) {
        const pid = filterToProjectId.get(pFilter);
        if (pid) touchedProjects.add(pid);
      }
    } catch (err) {
      hadErrors = true;
      console.error(`❌ 解除 Spend Cap (${b.name}) 失敗：${err.message}`);
    }
  }

  for (const pid of touchedProjects) {
    const projectNumber = ctx.projectNumbers.get(pid);
    const nextSpendCapState = deriveSpendCapLabelState(simulatedBudgets, projectNumber);
    labelSyncs.push(
      await syncProjectGuardLabelsAsync({
        gcloud: ctx.gcloud,
        projectId: pid,
        labels: buildGuardLabelUpdates({ spendCap: nextSpendCapState }),
        accessToken: ctx.accessToken,
        quotaProjectId: ctx.quotaProjectId || pid,
        execSyncImpl: ctx.execSyncImpl,
        fetchImpl
      })
    );
  }

  return { ok: !hadErrors, lifted, skipped, labelSyncs };
}

/**
 * 刪除指定專案（與可選服務）的 Spend Cap 預算（若為 ENFORCED 狀態會先攔截提醒）
 */
export async function deleteSpendCaps({
  targetProjectIds = [],
  services = '',
  billingAccountId = '',
  quotaProjectId = '',
  forceLiftFirst = false,
  deps = {}
} = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;

  let serviceFilterSet = null;
  if (services && String(services).trim()) {
    const parsedServices = parseServiceList(services);
    if (parsedServices.invalid.length > 0) {
      const msg = `不支援的 Spend Cap 服務名稱：${parsedServices.invalid.join(', ')}`;
      console.error(`❌ ${msg}`);
      return { ok: false, error: msg, deleted: [] };
    }
    serviceFilterSet = new Set(parsedServices.services.map((s) => s.resourceName));
  }

  const ctx = resolveGcloudContext({
    targetProjectIds,
    billingAccountId,
    quotaProjectId,
    requireTargets: true,
    deps
  });
  if (!ctx.ok) {
    console.error(`❌ ${ctx.error}`);
    return { ok: false, error: ctx.error, deleted: [] };
  }

  let existingBudgets;
  try {
    existingBudgets = await fetchAllBudgets({
      billingAccountId: ctx.billingAccountId,
      quotaProjectId: ctx.quotaProjectId,
      accessToken: ctx.accessToken,
      fetchImpl
    });
  } catch (err) {
    console.error(`❌ 讀取既有 Spend Cap 清單失敗：${err.message}`);
    return { ok: false, error: err.message, deleted: [] };
  }

  const projectFilterSet = new Set([...ctx.projectNumbers.values()].map((n) => `projects/${n}`));
  const candidates = existingBudgets.filter((b) => {
    if (!b || !b.spendCap || !b.name) return false;
    const bProjects = b?.budgetFilter?.projects || [];
    const bServices = b?.budgetFilter?.services || [];
    if (!bProjects.some((p) => projectFilterSet.has(p))) return false;
    if (serviceFilterSet && !bServices.some((s) => serviceFilterSet.has(s))) return false;
    return true;
  });

  if (candidates.length === 0) {
    console.log(`ℹ️ 專案 (${ctx.targetProjectIds.join(', ')}) 目前沒有符合條件的官方 Spend Cap 預算可刪除。`);
    return { ok: true, deleted: [] };
  }

  const remainingBudgets = existingBudgets.map((b) => ({
    ...b,
    budgetFilter: b?.budgetFilter ? { ...b.budgetFilter } : b?.budgetFilter,
    spendCap: b?.spendCap ? { ...b.spendCap } : b?.spendCap
  }));
  const filterToProjectId = new Map();
  for (const [pid, pNum] of ctx.projectNumbers.entries()) {
    filterToProjectId.set(`projects/${pNum}`, pid);
  }

  const deleted = [];
  const labelSyncs = [];
  const touchedProjects = new Set();
  let hadErrors = false;

  for (const b of candidates) {
    const isEnforced = b?.spendCap?.outputState === 'ENFORCED';
    if (isEnforced && !forceLiftFirst) {
      hadErrors = true;
      console.error(
        `❌ ${b.displayName || b.name} 目前處於 ENFORCED 鎖定狀態，無法直接刪除。請先執行 --lift 解除，或加上 --force-lift-first。`
      );
      continue;
    }

    try {
      if (isEnforced && forceLiftFirst) {
        await callBillingBudgetsApi({
          url: `${BILLING_BUDGETS_API_BASE}/${b.name}?updateMask=spendCap.inputState`,
          method: 'PATCH',
          accessToken: ctx.accessToken,
          quotaProjectId: ctx.quotaProjectId,
          body: { spendCap: { inputState: 'AWAITING_NEXT_PERIOD' } },
          fetchImpl
        });
      }
      await callBillingBudgetsApi({
        url: `${BILLING_BUDGETS_API_BASE}/${b.name}`,
        method: 'DELETE',
        accessToken: ctx.accessToken,
        quotaProjectId: ctx.quotaProjectId,
        fetchImpl
      });
      console.log(`✅ 已刪除 Spend Cap 預算：${b.displayName || b.name}`);
      deleted.push(b.name);
      const removeIdx = remainingBudgets.findIndex((item) => item.name === b.name);
      if (removeIdx >= 0) {
        remainingBudgets.splice(removeIdx, 1);
      }
      for (const pFilter of b?.budgetFilter?.projects || []) {
        const pid = filterToProjectId.get(pFilter);
        if (pid) touchedProjects.add(pid);
      }
    } catch (err) {
      hadErrors = true;
      console.error(`❌ 刪除 Spend Cap (${b.name}) 失敗：${err.message}`);
    }
  }

  for (const pid of touchedProjects) {
    const projectNumber = ctx.projectNumbers.get(pid);
    const nextSpendCapState = deriveSpendCapLabelState(remainingBudgets, projectNumber);
    labelSyncs.push(
      await syncProjectGuardLabelsAsync({
        gcloud: ctx.gcloud,
        projectId: pid,
        labels: buildGuardLabelUpdates({ spendCap: nextSpendCapState }),
        accessToken: ctx.accessToken,
        quotaProjectId: ctx.quotaProjectId || pid,
        execSyncImpl: ctx.execSyncImpl,
        fetchImpl
      })
    );
  }

  return { ok: !hadErrors, deleted, labelSyncs };
}

export async function runSpendCapCli(argv = process.argv.slice(2), deps = {}) {
  const opts = parseSpendCapCliArgs(argv);
  let res;
  if (opts.mode === 'list') {
    res = await listSpendCaps({ ...opts, deps });
    if (opts.jsonOutput) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      if (res.spendCaps.length === 0) {
        console.log(`ℹ️ 帳單帳戶 (${res.billingAccountId}) 目前未設定任何官方 Spend Cap 預算。`);
      } else {
        console.log(`📋 帳單帳戶 (${res.billingAccountId}) 現有 ${res.spendCaps.length} 筆官方 Spend Cap：`);
        for (const item of res.spendCaps) {
          const amt = item.amount ? `${item.amount.units} ${item.amount.currencyCode}` : 'unknown';
          console.log(
            `  - ${item.displayName || item.name} | 金額: ${amt}/月 | 專案: ${item.projects.join(',')} | 服務: ${item.services.join(',')} | 狀態: input=${item.inputState || '-'}, output=${item.outputState || '-'}`
          );
        }
      }
    }
  } else if (opts.mode === 'lift') {
    res = await liftSpendCaps({ ...opts, deps });
    if (opts.jsonOutput) console.log(JSON.stringify(res, null, 2));
  } else if (opts.mode === 'delete') {
    res = await deleteSpendCaps({ ...opts, deps });
    if (opts.jsonOutput) console.log(JSON.stringify(res, null, 2));
  } else {
    res = await configureSpendCaps({ ...opts, deps });
    if (opts.jsonOutput) console.log(JSON.stringify(res, null, 2));
  }

  return Boolean(res?.ok);
}

if (process.argv[1] && process.argv[1].endsWith('spend-cap.mjs')) {
  runSpendCapCli().then((ok) => {
    if (!ok) process.exitCode = 1;
  });
}

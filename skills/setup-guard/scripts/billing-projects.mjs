import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  detectGcloud,
  extractExecErrorOutput,
  formatShellCmd,
  summarizeGcloudError
} from './gcloud-utils.mjs';
import {
  buildBudgetFilterPreservationFlags,
  buildFunctionEnvVars,
  computeSourceHash,
  formatBudgetDisplayName,
  parseProjectIdList
} from './setup-killswitch.mjs';
import { deleteSpendCaps } from './spend-cap.mjs';
import { deleteMonitoringGuards } from './monitoring-guard.mjs';
import { resetVertexQuotaCaps } from './quota-guard.mjs';
import { buildGuardLabelUpdates, syncProjectGuardLabelsAsync } from './project-labels.mjs';
import { orderTargetProjectsForUnlink } from '../../../cloud-function/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLOUD_FUNCTION_DIR = path.resolve(__dirname, '../../../cloud-function');

/**
 * 解析 CLI 參數：
 * --list | --link | --unlink
 * --billing-account=<ACCOUNT_ID>
 * --target-projects=<P1,P2> | --target-project=<P1>
 * --control-project=<CTRL> --region=<REGION> --topic=<TOPIC>
 * --cleanup-guards --json
 */
export function parseBillingProjectsCliArgs(argv) {
  const parsed = {};
  const targets = [];

  for (const arg of argv) {
    if (arg === '--list') parsed.mode = 'list';
    else if (arg === '--link') parsed.mode = 'link';
    else if (arg === '--unlink') parsed.mode = 'unlink';
    else if (arg === '--cleanup-guards') parsed.cleanupGuards = true;
    else if (arg === '--json') parsed.jsonOutput = true;
    else if (arg.startsWith('--billing-account=')) {
      parsed.billingAccountId = arg.slice('--billing-account='.length).replace(/^billingAccounts\//, '');
    } else if (arg.startsWith('--target-projects=')) {
      targets.push(...parseProjectIdList(arg.slice('--target-projects='.length)));
    } else if (arg.startsWith('--target-project=')) {
      targets.push(...parseProjectIdList(arg.slice('--target-project='.length)));
    } else if (arg.startsWith('--control-project=')) {
      parsed.controlProjectId = arg.slice('--control-project='.length);
    } else if (arg.startsWith('--region=')) {
      parsed.region = arg.slice('--region='.length);
    } else if (arg.startsWith('--topic=')) {
      parsed.topicName = arg.slice('--topic='.length);
    }
  }

  if (targets.length > 0) {
    parsed.targetProjectIds = parseProjectIdList(targets);
  }
  return parsed;
}

function resolveGcloudBase(deps = {}) {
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

  return {
    ok: true,
    gcloud: formatShellCmd(g.path),
    execSyncImpl
  };
}

function describeProjectBilling(gcloud, projectId, execSyncImpl) {
  try {
    const raw = execSyncImpl(`${gcloud} billing projects describe ${projectId} --format=json`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    const parsed = JSON.parse(raw || '{}');
    return {
      ok: true,
      billingEnabled: Boolean(parsed.billingEnabled),
      billingAccountId: parsed.billingAccountName
        ? String(parsed.billingAccountName).replace('billingAccounts/', '')
        : ''
    };
  } catch (err) {
    const summary = summarizeGcloudError(extractExecErrorOutput(err));
    return {
      ok: false,
      billingEnabled: false,
      billingAccountId: '',
      error: summary || '查詢專案帳單狀態失敗'
    };
  }
}

function readDefaultProject(gcloud, execSyncImpl) {
  try {
    const out = execSyncImpl(`${gcloud} config get-value project`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true
    }).trim();
    return out && out !== '(unset)' ? out : '';
  } catch {
    return '';
  }
}

function describeDeployedKillSwitchFn(gcloud, functionName, region, controlProjectId, execSyncImpl) {
  if (!controlProjectId) return null;
  try {
    const raw = execSyncImpl(
      `${gcloud} functions describe ${functionName} --gen2 --region=${region} --project=${controlProjectId} --format=json`,
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }
    );
    const desc = JSON.parse(raw || '{}');
    return {
      state: desc?.state || '',
      env: desc?.serviceConfig?.environmentVariables || {},
      serviceAccount: desc?.serviceConfig?.serviceAccountEmail || ''
    };
  } catch {
    return null;
  }
}

function deriveBudgetLabelFields(budget) {
  const specified = budget?.amount?.specifiedAmount || {};
  const numericAmount = specified.units || '0';
  const finalCurrency = (specified.currencyCode || 'USD').toUpperCase();
  const customStart = budget?.budgetFilter?.customPeriod?.startDate;
  let periodLabel = (budget?.budgetFilter?.calendarPeriod || 'custom').toLowerCase();
  if (customStart?.year && customStart?.month && customStart?.day) {
    const mm = String(customStart.month).padStart(2, '0');
    const dd = String(customStart.day).padStart(2, '0');
    periodLabel = `from ${customStart.year}-${mm}-${dd}`;
  }
  return { numericAmount, finalCurrency, periodLabel };
}

function tryRemoveIamBinding(cmd, description, execSyncImpl) {
  try {
    execSyncImpl(cmd, { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    console.log(`✅ ${description}`);
    return true;
  } catch (err) {
    const summary = summarizeGcloudError(extractExecErrorOutput(err));
    console.warn(`⚠️ 略過移除 (${description})${summary ? `：${summary}` : ''}`);
    return false;
  }
}

/**
 * 列出指定帳單帳戶的已連線專案與帳號下尚未連線至此帳單帳戶的可存取專案
 */
export function listBillingAccountProjects({ billingAccountId = '', deps = {} } = {}) {
  const base = resolveGcloudBase(deps);
  if (!base.ok) {
    console.error(`❌ ${base.error}`);
    return { ok: false, error: base.error, linkedProjects: [], unlinkedProjects: [] };
  }

  const cleanBa = String(billingAccountId || '')
    .trim()
    .replace(/^billingAccounts\//, '');
  if (!cleanBa) {
    const msg = '請透過 --billing-account=<BILLING_ACCOUNT_ID> 指定要查詢的帳單帳戶 ID。';
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, linkedProjects: [], unlinkedProjects: [] };
  }

  let linkedProjects = [];
  try {
    const rawLinked = base.execSyncImpl(
      `${base.gcloud} billing projects list --billing-account=${cleanBa} --format=json`,
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    const parsed = JSON.parse(rawLinked || '[]');
    if (Array.isArray(parsed)) {
      linkedProjects = parsed
        .filter((item) => item && item.projectId && item.billingEnabled !== false)
        .map((item) => ({
          projectId: item.projectId,
          billingEnabled: Boolean(item.billingEnabled)
        }));
    }
  } catch (err) {
    const msg = `查詢帳單帳戶 (${cleanBa}) 關聯專案失敗：${summarizeGcloudError(extractExecErrorOutput(err)) || '未知錯誤'}`;
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, linkedProjects: [], unlinkedProjects: [] };
  }

  const linkedSet = new Set(linkedProjects.map((p) => p.projectId));
  let unlinkedProjects = [];
  try {
    const rawAll = base.execSyncImpl(
      `${base.gcloud} projects list --limit=200 --format="json(projectId,name,projectNumber)"`,
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    const parsedAll = JSON.parse(rawAll || '[]');
    if (Array.isArray(parsedAll)) {
      unlinkedProjects = parsedAll
        .filter((item) => item && item.projectId && !linkedSet.has(item.projectId))
        .map((item) => ({
          projectId: item.projectId,
          name: item.name || item.projectId,
          projectNumber: item.projectNumber ? String(item.projectNumber) : ''
        }));
    }
  } catch {
    unlinkedProjects = [];
  }

  return {
    ok: true,
    billingAccountId: cleanBa,
    linkedProjects,
    unlinkedProjects
  };
}

/**
 * 將指定的一個或多個 GCP 專案連線（link）至指定帳單帳戶
 */
export function linkProjectsToBillingAccount({
  billingAccountId = '',
  targetProjectIds = [],
  deps = {}
} = {}) {
  const base = resolveGcloudBase(deps);
  if (!base.ok) {
    console.error(`❌ ${base.error}`);
    return { ok: false, error: base.error, linked: [], alreadyLinked: [], failed: [] };
  }

  const cleanBa = String(billingAccountId || '')
    .trim()
    .replace(/^billingAccounts\//, '');
  if (!cleanBa) {
    const msg = '請透過 --billing-account=<BILLING_ACCOUNT_ID> 指定要連線的帳單帳戶 ID。';
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, linked: [], alreadyLinked: [], failed: [] };
  }

  const targets = parseProjectIdList(targetProjectIds);
  if (targets.length === 0) {
    const msg = '請透過 --target-projects=<PROJECT_1>,<PROJECT_2> 指定要連線至此帳單帳戶的專案 ID。';
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, linked: [], alreadyLinked: [], failed: [] };
  }

  const linked = [];
  const alreadyLinked = [];
  const failed = [];

  for (const pid of targets) {
    const current = describeProjectBilling(base.gcloud, pid, base.execSyncImpl);
    if (current.ok && current.billingEnabled && current.billingAccountId === cleanBa) {
      console.log(`✅ 專案 (${pid}) 已連線至帳單帳戶 (${cleanBa})，無須重複連結。`);
      alreadyLinked.push(pid);
      continue;
    }

    const previousBa = current.ok && current.billingEnabled ? current.billingAccountId : '';
    try {
      base.execSyncImpl(
        `${base.gcloud} billing projects link ${pid} --billing-account=${cleanBa} --quiet`,
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
      );
      if (previousBa && previousBa !== cleanBa) {
        console.log(`✅ 已將專案 (${pid}) 由舊帳單帳戶 (${previousBa}) 改連線至帳單帳戶 (${cleanBa})！`);
      } else {
        console.log(`✅ 已將專案 (${pid}) 連線至帳單帳戶 (${cleanBa})！`);
      }
      linked.push({ projectId: pid, previousBillingAccountId: previousBa });
    } catch (err) {
      const summary = summarizeGcloudError(extractExecErrorOutput(err)) || '未知錯誤';
      console.error(`❌ 連線專案 (${pid}) 至帳單帳戶 (${cleanBa}) 失敗：${summary}`);
      failed.push({ projectId: pid, error: summary });
    }
  }

  return {
    ok: failed.length === 0,
    billingAccountId: cleanBa,
    linked,
    alreadyLinked,
    failed
  };
}

/**
 * 在斷開專案帳單前，清理該專案於此帳單下由本外掛管理的 90% 預算過濾、IAM 權限與熔斷函式
 */
async function cleanupNinetyPercentGuardForProjects({
  gcloud,
  billingAccountId,
  quotaProjectId,
  controlProjectId,
  cleanupProjectIds,
  region,
  topicName,
  functionName,
  execSyncImpl,
  computeSourceHashImpl,
  fsImpl,
  fetchImpl,
  syncProjectLabelsAsyncImpl
}) {
  const summary = {
    ok: true,
    iamRemoved: [],
    budgetsUpdated: [],
    budgetsDeleted: [],
    functionAction: 'none',
    warnings: []
  };

  if (!cleanupProjectIds.length) return summary;

  const cleanupSet = new Set(cleanupProjectIds);
  const deployed = describeDeployedKillSwitchFn(gcloud, functionName, region, controlProjectId, execSyncImpl);
  const runtimeSa = deployed?.serviceAccount || '';
  const deployedTargets = parseProjectIdList(deployed?.env?.TARGET_PROJECT_IDS || deployed?.env?.TARGET_PROJECT_ID || '');
  const removedFromFn = deployedTargets.filter((p) => cleanupSet.has(p));
  const remainingFnTargets = deployedTargets.filter((p) => !cleanupSet.has(p));

  if (runtimeSa) {
    const member = `serviceAccount:${runtimeSa}`;
    for (const pid of cleanupProjectIds) {
      if (
        tryRemoveIamBinding(
          `${gcloud} projects remove-iam-policy-binding ${pid} --member="${member}" --role="roles/billing.projectManager" --all --quiet`,
          `移除 ${runtimeSa} 於專案 (${pid}) 之 roles/billing.projectManager`,
          execSyncImpl
        )
      ) {
        summary.iamRemoved.push(`${pid}:roles/billing.projectManager`);
      }
      if (pid !== controlProjectId || remainingFnTargets.length === 0) {
        if (
          tryRemoveIamBinding(
            `${gcloud} projects remove-iam-policy-binding ${pid} --member="${member}" --role="roles/browser" --all --quiet`,
            `移除 ${runtimeSa} 於專案 (${pid}) 之 roles/browser`,
            execSyncImpl
          )
        ) {
          summary.iamRemoved.push(`${pid}:roles/browser`);
        }
      }
    }
  }

  // 調整串接該主題之 90% 預算過濾範圍
  if (billingAccountId && quotaProjectId && controlProjectId) {
    const fullTopic = `projects/${controlProjectId}/topics/${topicName}`;
    let onTopicBudgets = [];
    try {
      const listOut = execSyncImpl(
        `${gcloud} billing budgets list --billing-account=${billingAccountId} --billing-project=${quotaProjectId} --format=json --quiet`,
        { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      );
      const allBudgets = JSON.parse(listOut || '[]');
      onTopicBudgets = allBudgets.filter((b) => {
        const rule = b?.notificationsRule || b?.allUpdatesRule;
        return rule && rule.pubsubTopic === fullTopic;
      });
    } catch (err) {
      const msg = summarizeGcloudError(extractExecErrorOutput(err)) || '讀取既有 90% 預算失敗';
      summary.warnings.push(`略過 90% 預算清理（${msg}）`);
    }

    if (onTopicBudgets.length > 0) {
      const removeFilters = new Set();
      let lookupFailed = false;
      for (const pid of cleanupProjectIds) {
        try {
          const pNum = execSyncImpl(`${gcloud} projects describe ${pid} --format="value(projectNumber)"`, {
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true
          }).trim();
          if (pNum) removeFilters.add(`projects/${pNum}`);
          else lookupFailed = true;
        } catch {
          lookupFailed = true;
        }
      }

      if (lookupFailed) {
        summary.warnings.push('無法取得部分斷開專案之專案編號，已略過 90% 預算範圍修改以避免誤改。');
      } else {
        for (const budget of onTopicBudgets) {
          const budgetId = (budget.name || '').split('/').pop();
          if (!budgetId) continue;
          const existingFilters = budget?.budgetFilter?.projects || [];
          if (existingFilters.length === 0) continue;

          const matched = existingFilters.filter((f) => removeFilters.has(f));
          if (matched.length === 0) continue;

          const nextFilters = existingFilters.filter((f) => !removeFilters.has(f));
          if (nextFilters.length > 0) {
            const { numericAmount, finalCurrency, periodLabel } = deriveBudgetLabelFields(budget);
            const updatedDisplayName = formatBudgetDisplayName({
              targetCount: nextFilters.length,
              numericAmount,
              finalCurrency,
              periodLabel
            });
            const preservationFlags = buildBudgetFilterPreservationFlags(budget);
            try {
              execSyncImpl(
                [
                  `${gcloud} billing budgets update ${budgetId}`,
                  `--billing-account=${billingAccountId}`,
                  `--billing-project=${quotaProjectId}`,
                  `--display-name="${updatedDisplayName}"`,
                  `--filter-projects=${nextFilters.join(',')}`,
                  ...preservationFlags,
                  '--quiet'
                ].join(' '),
                { stdio: 'inherit', windowsHide: true }
              );
              summary.budgetsUpdated.push(budgetId);
              console.log(`✅ 已從 90% 熔斷預算 (${budgetId}) 移除斷開專案（剩餘 ${nextFilters.length} 個受保護專案）。`);
            } catch (err) {
              const msg = summarizeGcloudError(extractExecErrorOutput(err)) || '更新失敗';
              summary.warnings.push(`更新 90% 預算 (${budgetId}) 失敗：${msg}`);
            }
          } else {
            try {
              execSyncImpl(
                `${gcloud} billing budgets delete ${budgetId} --billing-account=${billingAccountId} --billing-project=${quotaProjectId} --quiet`,
                { stdio: 'inherit', windowsHide: true }
              );
              summary.budgetsDeleted.push(budgetId);
              console.log(`✅ 已刪除 90% 熔斷預算 (${budgetId})`);
            } catch (err) {
              const msg = summarizeGcloudError(extractExecErrorOutput(err)) || '刪除失敗';
              summary.warnings.push(`刪除 90% 預算 (${budgetId}) 失敗：${msg}`);
            }
          }
        }
      }
    }
  }

  // 同步更新或刪除 Cloud Run 熔斷函式
  if (deployed && removedFromFn.length > 0) {
    if (remainingFnTargets.length > 0) {
      if (cleanupSet.has(controlProjectId)) {
        summary.functionAction = 'deferred_control_unlinked';
        summary.warnings.push(
          `控制專案 (${controlProjectId}) 也在本次斷開清單中，無法保留其上的熔斷函式保護剩餘專案 [${remainingFnTargets.join(', ')}]，建議改選其他已連線專案重新設定 90% 熔斷。`
        );
      } else if (fsImpl.existsSync(path.join(CLOUD_FUNCTION_DIR, 'index.js'))) {
        try {
          const localHash = computeSourceHashImpl();
          const sourceArg = CLOUD_FUNCTION_DIR.includes(' ') ? `"${CLOUD_FUNCTION_DIR}"` : CLOUD_FUNCTION_DIR;
          const envVarsValue = buildFunctionEnvVars({
            targetProjectIds: remainingFnTargets,
            controlProjectId,
            sourceHash: localHash
          });
          execSyncImpl(
            [
              `${gcloud} functions deploy ${functionName}`,
              '--gen2',
              '--runtime=nodejs22',
              `--region=${region}`,
              `--source=${sourceArg}`,
              '--entry-point=stopBilling',
              `--trigger-topic=${topicName}`,
              `--project=${controlProjectId}`,
              `--set-env-vars="${envVarsValue}"`,
              '--quiet'
            ].join(' '),
            { stdio: 'inherit', windowsHide: true }
          );
          summary.functionAction = 'updated';
        } catch (err) {
          const msg = summarizeGcloudError(extractExecErrorOutput(err)) || '重新部署失敗';
          summary.warnings.push(`更新熔斷函式 (${functionName}) 失敗：${msg}`);
        }
      }
    } else {
      try {
        execSyncImpl(
          `${gcloud} functions delete ${functionName} --gen2 --region=${region} --project=${controlProjectId} --quiet`,
          { stdio: 'inherit', windowsHide: true }
        );
        summary.functionAction = 'deleted';
        console.log(`✅ 已刪除 Cloud Run 熔斷函式 (${functionName})`);
      } catch (err) {
        const msg = summarizeGcloudError(extractExecErrorOutput(err)) || '刪除失敗';
        summary.warnings.push(`刪除熔斷函式 (${functionName}) 失敗：${msg}`);
      }
      if (runtimeSa && billingAccountId && quotaProjectId) {
        tryRemoveIamBinding(
          `${gcloud} billing accounts remove-iam-policy-binding ${billingAccountId} --billing-project=${quotaProjectId} --member="serviceAccount:${runtimeSa}" --role="roles/billing.viewer" --quiet`,
          `移除 ${runtimeSa} 於帳單帳戶 (${billingAccountId}) 之 roles/billing.viewer`,
          execSyncImpl
        );
      }
    }
  }

  const syncLabelsFn = syncProjectLabelsAsyncImpl ?? syncProjectGuardLabelsAsync;
  for (const pid of cleanupProjectIds) {
    await syncLabelsFn({
      gcloud,
      projectId: pid,
      labels: buildGuardLabelUpdates({ budgetGuard: 'off' }),
      quotaProjectId: quotaProjectId || pid,
      execSyncImpl,
      fetchImpl: fetchImpl ?? fetch
    });
  }

  return summary;
}

/**
 * 將指定的一個或多個 GCP 專案從指定帳單帳戶斷開（unlink），並可選擇是否先清理原有防刷卡保護設定（--cleanup-guards）
 */
export async function unlinkProjectsFromBillingAccount({
  billingAccountId = '',
  targetProjectIds = [],
  cleanupGuards = false,
  controlProjectId = '',
  region = 'us-central1',
  topicName = 'billing-kill-switch',
  functionName = 'billing-kill-switch-fn',
  deps = {}
} = {}) {
  const base = resolveGcloudBase(deps);
  if (!base.ok) {
    console.error(`❌ ${base.error}`);
    return { ok: false, error: base.error, unlinked: [], alreadyUnlinked: [], skippedMismatch: [], failed: [] };
  }

  const targets = parseProjectIdList(targetProjectIds);
  if (targets.length === 0) {
    const msg = '請透過 --target-projects=<PROJECT_1>,<PROJECT_2> 指定要斷開帳單連結的專案 ID。';
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, unlinked: [], alreadyUnlinked: [], skippedMismatch: [], failed: [] };
  }

  const cleanBa = String(billingAccountId || '')
    .trim()
    .replace(/^billingAccounts\//, '');
  const deleteSpendCapsImpl = deps.deleteSpendCapsImpl ?? deleteSpendCaps;
  const deleteMonitoringGuardsImpl = deps.deleteMonitoringGuardsImpl ?? deleteMonitoringGuards;
  const resetVertexQuotaCapsImpl = deps.resetVertexQuotaCapsImpl ?? resetVertexQuotaCaps;
  const computeSourceHashImpl = deps.computeSourceHashImpl ?? computeSourceHash;
  const fsImpl = deps.fsImpl ?? fs;

  // 1. 預檢每個目標專案之目前帳單狀態，避免誤斷歸屬於其他帳單帳戶的專案
  const toUnlink = [];
  const alreadyUnlinked = [];
  const skippedMismatch = [];
  const failed = [];
  const detectedBaSet = new Set();

  for (const pid of targets) {
    const status = describeProjectBilling(base.gcloud, pid, base.execSyncImpl);
    if (!status.ok) {
      console.error(`❌ 查詢專案 (${pid}) 帳單狀態失敗：${status.error}`);
      failed.push({ projectId: pid, error: status.error });
      continue;
    }

    if (!status.billingEnabled) {
      console.log(`ℹ️ 專案 (${pid}) 帳單已處於停用／未連結狀態。`);
      alreadyUnlinked.push(pid);
      continue;
    }

    if (cleanBa && status.billingAccountId && status.billingAccountId !== cleanBa) {
      const msg = `專案 (${pid}) 目前連線於其他帳單帳戶 (${status.billingAccountId})，非指定的 (${cleanBa})，已安全略過不誤斷。`;
      console.error(`❌ ${msg}`);
      skippedMismatch.push({
        projectId: pid,
        actualBillingAccountId: status.billingAccountId,
        expectedBillingAccountId: cleanBa
      });
      continue;
    }

    if (status.billingAccountId) {
      detectedBaSet.add(status.billingAccountId);
    }
    toUnlink.push(pid);
  }

  const resolvedBa = cleanBa || (detectedBaSet.size === 1 ? [...detectedBaSet][0] : '');
  const resolvedControl =
    String(controlProjectId || '').trim() || readDefaultProject(base.gcloud, base.execSyncImpl) || toUnlink[0] || targets[0];

  const cleanupReport = {
    requested: Boolean(cleanupGuards),
    spendCap: null,
    monitoring: null,
    quotaGuard: null,
    ninetyPercent: null
  };

  // 2. 若使用者選擇同時清理原防刷卡保護，必須於 unlink 前執行（保有有效配額專案）
  const cleanupTargets = [...toUnlink, ...alreadyUnlinked];
  if (cleanupGuards && cleanupTargets.length > 0) {
    const controlStatus = resolvedControl ? describeProjectBilling(base.gcloud, resolvedControl, base.execSyncImpl) : null;
    const quotaProjectId =
      controlStatus?.ok && controlStatus.billingEnabled
        ? resolvedControl
        : toUnlink[0] || resolvedControl || '';

    console.log(`🧹 正在為專案 [${cleanupTargets.join(', ')}] 同步清理既有防刷卡保護（Spend Cap、脈搏斷電與 90% 熔斷）...`);

    if (resolvedBa) {
      try {
        cleanupReport.spendCap = await deleteSpendCapsImpl({
          targetProjectIds: cleanupTargets,
          billingAccountId: resolvedBa,
          quotaProjectId,
          forceLiftFirst: true,
          deps
        });
      } catch (err) {
        cleanupReport.spendCap = { ok: false, error: err?.message || String(err) };
      }
    }

    try {
      cleanupReport.monitoring = await deleteMonitoringGuardsImpl({
        targetProjectIds: cleanupTargets,
        deps
      });
    } catch (err) {
      cleanupReport.monitoring = { ok: false, error: err?.message || String(err) };
    }

    try {
      cleanupReport.quotaGuard = await resetVertexQuotaCapsImpl({
        targetProjectIds: cleanupTargets,
        deps
      });
    } catch (err) {
      cleanupReport.quotaGuard = { ok: false, error: err?.message || String(err) };
    }

    cleanupReport.ninetyPercent = await cleanupNinetyPercentGuardForProjects({
      gcloud: base.gcloud,
      billingAccountId: resolvedBa,
      quotaProjectId,
      controlProjectId: resolvedControl,
      cleanupProjectIds: cleanupTargets,
      region,
      topicName,
      functionName,
      execSyncImpl: base.execSyncImpl,
      computeSourceHashImpl,
      fsImpl,
      fetchImpl: deps.fetchImpl,
      syncProjectLabelsAsyncImpl: deps.syncProjectLabelsAsyncImpl
    });
  }

  // 3. 最後依序斷開帳單連結（若控制專案在清單內，壓軸斷開）
  const orderedToUnlink = orderTargetProjectsForUnlink(toUnlink, resolvedControl);
  const unlinked = [];

  for (const pid of orderedToUnlink) {
    try {
      base.execSyncImpl(`${base.gcloud} billing projects unlink ${pid} --quiet`, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      console.log(`✅ 已斷開專案 (${pid}) 與帳單帳戶 (${resolvedBa || '原帳戶'}) 的連結！`);
      unlinked.push(pid);
    } catch (err) {
      const summary = summarizeGcloudError(extractExecErrorOutput(err)) || '未知錯誤';
      console.error(`❌ 斷開專案 (${pid}) 帳單連結失敗：${summary}`);
      failed.push({ projectId: pid, error: summary });
    }
  }

  return {
    ok: failed.length === 0 && skippedMismatch.length === 0,
    billingAccountId: resolvedBa,
    unlinked,
    alreadyUnlinked,
    skippedMismatch,
    failed,
    cleanup: cleanupReport
  };
}

export async function runBillingProjectsCli(argv = process.argv.slice(2), deps = {}) {
  const opts = parseBillingProjectsCliArgs(argv);
  let res;

  if (opts.mode === 'link') {
    res = linkProjectsToBillingAccount({ ...opts, deps });
  } else if (opts.mode === 'unlink') {
    res = await unlinkProjectsFromBillingAccount({ ...opts, deps });
  } else {
    res = listBillingAccountProjects({ ...opts, deps });
  }

  if (opts.jsonOutput) {
    console.log(JSON.stringify(res, null, 2));
  } else if (opts.mode === 'list' && res.ok) {
    console.log(`📋 帳單帳戶 (${res.billingAccountId}) 專案清單：`);
    console.log(
      `  已連線 (${res.linkedProjects.length}): ${res.linkedProjects.map((p) => p.projectId).join(', ') || '（無）'}`
    );
    console.log(
      `  尚未連線至此帳單帳戶 (${res.unlinkedProjects.length}): ${res.unlinkedProjects.map((p) => p.projectId).join(', ') || '（無）'}`
    );
  }

  return Boolean(res?.ok);
}

if (process.argv[1] && process.argv[1].endsWith('billing-projects.mjs')) {
  runBillingProjectsCli().then((ok) => {
    if (!ok) process.exitCode = 1;
  });
}

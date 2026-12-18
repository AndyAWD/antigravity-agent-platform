import { execSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  classifyGcloudError,
  detectGcloud,
  extractExecErrorOutput,
  formatShellCmd,
  summarizeGcloudError
} from './gcloud-utils.mjs';
import { buildGuardLabelUpdates, syncProjectGuardLabels } from './project-labels.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLOUD_FUNCTION_DIR = path.resolve(__dirname, '../../../cloud-function');

// 參與原始碼雜湊的檔案（順序須與 deploy.sh / deploy.ps1 一致）
const SOURCE_HASH_FILES = ['index.js', 'package.json'];

/**
 * 計算 Cloud Run 函式原始碼雜湊 (SHA-256 前 12 碼)，部署時寫入 SOURCE_HASH 環境變數，
 * 用以判斷雲端版本是否與本地程式碼一致
 */
export function computeSourceHash(dir = CLOUD_FUNCTION_DIR) {
  const hash = crypto.createHash('sha256');
  for (const file of SOURCE_HASH_FILES) {
    hash.update(fs.readFileSync(path.join(dir, file)));
  }
  return hash.digest('hex').slice(0, 12);
}

/**
 * 讀取已部署函式之狀態、環境變數與執行服務帳戶；函式不存在時回傳 null
 */
function describeDeployedFunction(gcloud, functionName, region, controlProjectId, execSyncImpl = execSync) {
  try {
    const raw = execSyncImpl(
      `${gcloud} functions describe ${functionName} --gen2 --region=${region} --project=${controlProjectId} --format=json`,
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }
    );
    const desc = JSON.parse(raw);
    return {
      state: desc?.state || '',
      env: desc?.serviceConfig?.environmentVariables || {},
      serviceAccount: desc?.serviceConfig?.serviceAccountEmail || ''
    };
  } catch (e) {
    return null;
  }
}

/**
 * 執行 IAM 綁定指令；失敗時輸出 gcloud 錯誤訊息並回傳 false（不得靜默忽略）
 */
function runIamBinding(cmd, description, execSyncImpl = execSync) {
  try {
    execSyncImpl(cmd, { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    console.log(`✅ ${description}`);
    return true;
  } catch (err) {
    const stderr = (err.stderr || '').toString().trim();
    console.error(`❌ 失敗：${description}`);
    if (stderr) console.error(stderr.split('\n').slice(-5).join('\n'));
    return false;
  }
}

// 注意：gcloud 偵測與錯誤分類已統一由 ./gcloud-utils.mjs 提供

/**
 * 取得本地當日日期字串 (YYYY-MM-DD)，作為 --start-date 預設起始日以排除歷史已用抵免額
 */
function getTodayDateString() {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * 解析專案 ID 清單（支援陣列或以空白、逗號、分號、加號分隔的字串），並依序去重
 */
export function parseProjectIdList(input) {
  const rawList = Array.isArray(input) ? input : [input];
  const seen = new Set();
  const result = [];
  for (const item of rawList) {
    if (item === null || item === undefined) continue;
    for (const part of String(item).split(/[\s,;+]+/)) {
      const trimmed = part.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

/**
 * 檢查兩個專案 ID 或過濾器陣列是否代表相同的集合（不計順序）
 */
function areSameProjectSets(listA, listB) {
  const setA = new Set(listA);
  const setB = new Set(listB);
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}

/**
 * 產生符合 Cloud Billing Budget 上限 60 字元的顯示名稱（優先保留完整數量、金額與起算日期）
 */
export function formatBudgetDisplayName({ targetCount = 1, numericAmount, finalCurrency, periodLabel }) {
  if (targetCount > 1) {
    const standard = `90% Kill-Switch (${targetCount} projects, ${numericAmount} ${finalCurrency}, ${periodLabel})`;
    if (standard.length <= 60) return standard;
    const compact = `90% Kill-Switch (${targetCount}p, ${numericAmount} ${finalCurrency}, ${periodLabel})`;
    if (compact.length <= 60) return compact;
    return compact.slice(0, 60);
  }
  const singleStandard = `90% Credit Kill-Switch (${numericAmount} ${finalCurrency}, ${periodLabel})`;
  if (singleStandard.length <= 60) return singleStandard;
  const singleCompact = `90% Kill-Switch (${numericAmount} ${finalCurrency}, ${periodLabel})`;
  return singleCompact.slice(0, 60);
}

/**
 * 產生 Cloud Run Function 部署時使用的環境變數字串
 * 注意：TARGET_PROJECT_IDS 必須使用 + 串接，避免與 gcloud --set-env-vars 逗號及 Windows cmd 分號衝突
 */
export function buildFunctionEnvVars({
  targetProjectIds,
  controlProjectId,
  sourceHash,
  threshold = '0.9',
  monitoringUnlinkScope = ''
}) {
  const normalizedIds = parseProjectIdList(targetProjectIds);
  const primary = normalizedIds[0] || '';
  const control = String(controlProjectId || primary).trim();
  const vars = [
    `TARGET_PROJECT_IDS=${normalizedIds.join('+')}`,
    `TARGET_PROJECT_ID=${primary}`,
    `CONTROL_PROJECT_ID=${control}`,
    `KILL_SWITCH_THRESHOLD=${threshold}`,
    `SOURCE_HASH=${sourceHash}`
  ];
  const normalizedScope = String(monitoringUnlinkScope || '').trim().toLowerCase();
  if (normalizedScope === 'all' || normalizedScope === 'incident_project') {
    vars.push(`MONITORING_UNLINK_SCOPE=${normalizedScope}`);
  }
  return vars.join(',');
}

/**
 * 判斷既有的 Pub/Sub 串接預算是否可更新或衝突（不依賴實際雲端呼叫，便於單元測試）
 */
export function resolveBudgetMatch({ budgets = [], fullTopic, targetFilters = [], syncTargets = false }) {
  const onTopic = budgets.filter((b) => {
    const rule = b?.notificationsRule || b?.allUpdatesRule;
    return rule && rule.pubsubTopic === fullTopic;
  });

  if (onTopic.length === 0) {
    return { action: 'create', warnings: [] };
  }

  const projectsOf = (b) => b?.budgetFilter?.projects || [];
  const exact = onTopic.find((b) => areSameProjectSets(projectsOf(b), targetFilters));

  if (exact) {
    const warnings = [];
    for (const extra of onTopic) {
      if (extra === exact) continue;
      if (projectsOf(extra).length === 0) {
        warnings.push(
          `主題上另有一筆未設專案過濾的舊版預算 (${extra.displayName || extra.name})，它會以整個帳單帳戶的花費觸發熔斷，請確認後手動刪除。`
        );
      } else {
        warnings.push(
          `主題上另有一筆預算 (${extra.displayName || extra.name}，過濾: ${projectsOf(extra).join(', ')})，請確認是否需要手動清理。`
        );
      }
    }
    return { action: 'update', budget: exact, reason: 'exact', warnings };
  }

  if (onTopic.length === 1) {
    const single = onTopic[0];
    const existingProjects = projectsOf(single);
    if (existingProjects.length === 0) {
      return { action: 'update', budget: single, reason: 'legacy_add_filter', warnings: [] };
    }
    const targetSet = new Set(targetFilters);
    const hasOverlap = existingProjects.some((p) => targetSet.has(p));
    if (hasOverlap || syncTargets) {
      return {
        action: 'update',
        budget: single,
        reason: 'update_targets',
        previousFilters: existingProjects,
        warnings: []
      };
    }
    return {
      action: 'conflict',
      conflicting: onTopic,
      reason: 'disjoint_targets',
      warnings: []
    };
  }

  return {
    action: 'conflict',
    conflicting: onTopic,
    reason: 'multiple_budgets',
    warnings: []
  };
}

/**
 * 解析命令列參數 (--resume-billing --deploy-function-only --target-projects=proj-a,proj-b --target-project=proj-a --control-project=... --amount=1300 --start-date=YYYY-MM-DD --period=custom|month|year --currency=TWD --billing-account=... --region=us-central1 --monitoring-scope=incident_project|all --sync-targets --skip-function-deploy --redeploy-function --dry-run-test)
 */
export function parseCliArgs(argv) {
  const parsed = {};
  const collectedTargets = [];
  for (const arg of argv) {
    if (arg.startsWith('--amount=')) parsed.budgetAmount = arg.split('=')[1];
    else if (arg.startsWith('--currency=')) parsed.currency = arg.split('=')[1];
    else if (arg.startsWith('--billing-account=')) parsed.billingAccountId = arg.split('=')[1];
    else if (arg.startsWith('--control-project=')) parsed.controlProjectId = arg.split('=')[1];
    else if (arg.startsWith('--target-projects=')) {
      collectedTargets.push(...parseProjectIdList(arg.slice('--target-projects='.length)));
    } else if (arg.startsWith('--target-project=')) {
      collectedTargets.push(...parseProjectIdList(arg.slice('--target-project='.length)));
    } else if (arg.startsWith('--period=')) parsed.calendarPeriod = arg.split('=')[1];
    else if (arg.startsWith('--start-date=')) parsed.startDate = arg.split('=')[1];
    else if (arg.startsWith('--region=')) parsed.region = arg.split('=')[1];
    else if (arg.startsWith('--monitoring-scope=')) parsed.monitoringUnlinkScope = arg.split('=')[1];
    else if (arg === '--sync-targets') parsed.syncTargets = true;
    else if (arg === '--skip-function-deploy') parsed.skipFunctionDeploy = true;
    else if (arg === '--redeploy-function') parsed.redeployFunction = true;
    else if (arg === '--deploy-function-only') parsed.deployFunctionOnly = true;
    else if (arg === '--dry-run-test') parsed.dryRunTest = true;
    else if (arg === '--resume-billing') parsed.resumeBilling = true;
  }
  if (collectedTargets.length > 0) {
    parsed.targetProjectIds = parseProjectIdList(collectedTargets);
  }
  return parsed;
}

/**
 * 讀取本機 gcloud 預設專案；發生權限受阻時回傳 blocked 狀態
 */
function readDefaultGcloudProject(gcloud, configDir, execSyncImpl) {
  try {
    const proj = execSyncImpl(`${gcloud} config get-value project`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    }).trim();
    if (proj && proj !== '(unset)') {
      return { project: proj, blocked: false };
    }
    return { project: '', blocked: false };
  } catch (e) {
    const rawErr = extractExecErrorOutput(e);
    const classified = classifyGcloudError(rawErr);
    const summary = summarizeGcloudError(rawErr);
    if (classified.isPermissionError) {
      console.error(`❌ 無法讀取 gcloud 預設專案：設定目錄 (${configDir}) 存取受阻（可能受限於沙盒或權限不足）。${summary ? `詳細：${summary}` : ''}`);
      return { project: '', blocked: true };
    }
    if (summary) {
      console.warn(`⚠️ 讀取 gcloud 預設專案時發生錯誤：${summary}`);
    }
    return { project: '', blocked: false };
  }
}

/**
 * 自動設定 90% 雲端熔斷防刷卡預算、Cloud Run 函式與 Pub/Sub 串接（支援單一與多專案共用保護）
 * 注意：禁止硬編碼預設金額，必須由使用者透過 ask_question 確認後傳入 budgetAmount
 */
export function setupKillSwitch({
  billingAccountId,
  targetProjectId = '',
  targetProjectIds = '',
  controlProjectId,
  budgetAmount,
  currency,
  calendarPeriod,
  startDate,
  region,
  topicName = 'billing-kill-switch',
  functionName = 'billing-kill-switch-fn',
  syncTargets = false,
  skipFunctionDeploy = false,
  redeployFunction = false,
  deployFunctionOnly = false,
  monitoringUnlinkScope = '',
  dryRunTest = false,
  resumeBilling = false,
  deps = {}
} = {}) {
  if (resumeBilling) {
    return resumeProjectsBilling({
      billingAccountId,
      targetProjectId,
      targetProjectIds,
      controlProjectId,
      region,
      topicName,
      functionName,
      skipFunctionDeploy,
      deps
    });
  }
  const env = deps.env ?? process.env;
  const execSyncImpl = deps.execSyncImpl ?? execSync;
  const detectGcloudImpl = deps.detectGcloudImpl ?? detectGcloud;
  const computeSourceHashImpl = deps.computeSourceHashImpl ?? computeSourceHash;
  const fsImpl = deps.fsImpl ?? fs;

  billingAccountId = billingAccountId ?? env.BILLING_ACCOUNT_ID ?? '';
  controlProjectId = controlProjectId ?? env.CONTROL_PROJECT_ID ?? '';
  budgetAmount = budgetAmount ?? env.BUDGET_AMOUNT ?? '';
  currency = currency ?? env.BILLING_CURRENCY ?? '';
  calendarPeriod = calendarPeriod ?? env.BUDGET_PERIOD ?? 'custom';
  startDate = startDate ?? env.BUDGET_START_DATE ?? '';
  region = region ?? env.FUNCTION_REGION ?? 'us-central1';

  const g = detectGcloudImpl();
  if (!g.installed) {
    console.error('❌ 錯誤：未偵測到 gcloud CLI，請先安裝 Google Cloud SDK 後再執行。');
    return false;
  }
  if (!g.runnable && g.configAccessBlocked) {
    console.error(`❌ 已偵測到 gcloud (${g.path})，但目前執行環境無法存取設定目錄 (${g.configDir})（可能受限於沙盒或目錄權限不足），請以非沙盒模式或於本機終端機執行。`);
    if (g.error) console.error(`   詳細原因：${g.error}`);
    return false;
  }
  if (!g.runnable) {
    console.error(`❌ 已偵測到 gcloud (${g.path})，但執行失敗：${g.error || '未知錯誤'}`);
    return false;
  }

  const gcloud = formatShellCmd(g.path);

  // 1. 解析保護目標專案清單（明示傳入優先，避免環境變數殘留 TARGET_PROJECT_ID 汙染清單）
  const explicitTargets = parseProjectIdList([
    ...(Array.isArray(targetProjectIds) ? targetProjectIds : [targetProjectIds]),
    targetProjectId
  ]);
  const envTargetIds = parseProjectIdList(env.TARGET_PROJECT_IDS || '');
  const envTargets = envTargetIds.length > 0 ? envTargetIds : parseProjectIdList(env.TARGET_PROJECT_ID || '');
  let resolvedTargetProjectIds = explicitTargets.length > 0 ? explicitTargets : envTargets;

  // 若為 --dry-run-test 模式，只需決定控制專案（若未傳目標專案亦可單獨指定 --control-project 執行）
  if (dryRunTest) {
    if (!controlProjectId) {
      if (resolvedTargetProjectIds.length > 0) {
        controlProjectId = resolvedTargetProjectIds[0];
      } else {
        const defProj = readDefaultGcloudProject(gcloud, g.configDir, execSyncImpl);
        if (defProj.blocked) return false;
        controlProjectId = defProj.project;
      }
    }

    if (!controlProjectId) {
      console.error('❌ 錯誤：無法決定控制專案 ID，請傳入 --control-project=<CONTROL_PROJECT_ID> 或設定 gcloud 預設專案。');
      return false;
    }

    // 舊版函式不認得 dryRun 欄位，會把測試訊息當成真實警示而直接拔除帳單；必須先確認雲端版本與本地一致
    const deployed = describeDeployedFunction(gcloud, functionName, region, controlProjectId, execSyncImpl);
    if (!deployed) {
      console.error(`❌ 找不到已部署之函式 ${functionName}（專案 ${controlProjectId}，區域 ${region}），請先完成部署。`);
      return false;
    }
    const localHash = computeSourceHashImpl();
    if (deployed.env.SOURCE_HASH !== localHash) {
      console.error(
        `❌ 已中止演練：雲端函式版本 (SOURCE_HASH=${deployed.env.SOURCE_HASH || '未設定'}) 與本地程式碼 (${localHash}) 不一致。`
      );
      console.error('   舊版函式可能不支援 dryRun，測試訊息會被當成真實警示而實際拔除帳單。');
      console.error('💡 請先以 --redeploy-function 重新部署後再執行演練。');
      return false;
    }

    const deployedTargets = parseProjectIdList(deployed.env.TARGET_PROJECT_IDS || deployed.env.TARGET_PROJECT_ID || '');
    if (explicitTargets.length > 0 && !areSameProjectSets(deployedTargets, explicitTargets)) {
      console.error(
        `❌ 已中止演練：雲端函式保護目標 (${deployedTargets.join(', ') || '未設定'}) 與指定的目標專案 (${explicitTargets.join(', ')}) 不一致。`
      );
      console.error('💡 請先以 --redeploy-function 重新部署或檢查 --target-projects 清單。');
      return false;
    }

    console.log(
      `🧪 正在發送安全演練 (Dry-Run) 測試訊息至 projects/${controlProjectId}/topics/${topicName}（檢查保護專案: ${deployedTargets.join(', ') || controlProjectId}）...`
    );
    try {
      const payload = JSON.stringify({ dryRun: true });
      const escapedPayload = JSON.stringify(payload);
      execSyncImpl(`${gcloud} pubsub topics publish ${topicName} --project=${controlProjectId} --message=${escapedPayload}`, {
        stdio: 'inherit',
        windowsHide: true
      });
      console.log('✅ 測試訊息已發送！Cloud Run 函式將驗證所有受保護專案之帳單 API 讀取權限（不會實際拔除帳單）。');
      return true;
    } catch (err) {
      console.error('❌ 發送測試訊息失敗，請確認 Pub/Sub 主題是否已建立。');
      return false;
    }
  }

  if (resolvedTargetProjectIds.length === 0) {
    const defProj = readDefaultGcloudProject(gcloud, g.configDir, execSyncImpl);
    if (defProj.blocked) return false;
    if (defProj.project) {
      resolvedTargetProjectIds = [defProj.project];
    }
  }

  if (resolvedTargetProjectIds.length === 0) {
    console.error('❌ 錯誤：未指定目標專案 ID，且 gcloud 尚未設定預設專案。');
    console.error('💡 請先執行 gcloud config set project <PROJECT_ID> 或傳入 --target-projects=<PROJECT_1>,<PROJECT_2>');
    return false;
  }

  const primaryTargetProjectId = resolvedTargetProjectIds[0];
  if (!controlProjectId) {
    controlProjectId = primaryTargetProjectId;
  }

  if (!deployFunctionOnly && (!budgetAmount || String(budgetAmount).trim() === '')) {
    console.error('❌ 錯誤：未指定抵免額預算金額 (budgetAmount)！');
    console.error('💡 Google Cloud API 未開放自動查詢促銷抵免額餘額，請先使用 ask_question 詢問使用者抵免額總額，再以 --amount=<金額> 執行：');
    console.error('   node skills/setup-guard/scripts/setup-killswitch.mjs --amount=10 --period=month');
    console.error('   （若僅需部署 Cloud Monitoring 脈搏斷電所需的熔斷函式而不建立 90% 預算，請加上 --deploy-function-only）');
    return false;
  }

  // 2. 驗證全部目標專案皆已啟用帳單且歸屬同一個帳單帳戶（單一預算只能綁定單一帳單帳戶）
  const detectedBillingAccounts = new Map();
  for (const pid of resolvedTargetProjectIds) {
    try {
      const projBilling = JSON.parse(
        execSyncImpl(`${gcloud} billing projects describe ${pid} --format=json`, {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        })
      );
      if (!projBilling.billingEnabled || !projBilling.billingAccountName) {
        console.error(`❌ 目標專案 (${pid}) 尚未綁定或未啟用有效帳單帳戶，無法加入共用 90% 熔斷預算。`);
        return false;
      }
      const baId = projBilling.billingAccountName.replace('billingAccounts/', '');
      detectedBillingAccounts.set(pid, baId);
    } catch (e) {
      const rawErr = extractExecErrorOutput(e);
      const classified = classifyGcloudError(rawErr);
      const summary = summarizeGcloudError(rawErr);
      if (classified.isNetworkError) {
        console.error(`❌ 無法連線至 Google Cloud Billing API 查詢專案 (${pid}) 帳單狀態（可能處於離線或沙盒無網路模式）。請於有網路的環境重新執行。`);
        if (summary) console.error(`   詳細原因：${summary}`);
        return false;
      }
      if (classified.isPermissionError) {
        console.error(`❌ 查詢專案 (${pid}) 帳單狀態時權限或設定目錄存取受阻：${summary || rawErr}`);
        return false;
      }
      console.error(`❌ 查詢專案 (${pid}) 帳單狀態失敗：${summary || '未知錯誤'}`);
      return false;
    }
  }

  const uniqueBillingAccounts = [...new Set(detectedBillingAccounts.values())];
  if (uniqueBillingAccounts.length > 1) {
    console.error('❌ 所選目標專案綁定至不同的帳單帳戶，單一共用 90% 預算僅能涵蓋同一帳單帳戶下之專案：');
    for (const [pid, baId] of detectedBillingAccounts.entries()) {
      console.error(`   - ${pid}: ${baId}`);
    }
    console.error('💡 請依帳單帳戶分組，並使用不同的 --control-project 分別執行設定。');
    return false;
  }

  const detectedBillingAccountId = uniqueBillingAccounts[0] || '';
  if (billingAccountId && detectedBillingAccountId && billingAccountId !== detectedBillingAccountId) {
    console.error(
      `❌ 指定之帳單帳戶 (${billingAccountId}) 與目標專案實際綁定之帳單帳戶 (${detectedBillingAccountId}) 不一致，已中止設定。`
    );
    return false;
  }
  if (!billingAccountId) {
    billingAccountId = detectedBillingAccountId;
  }

  if (!billingAccountId) {
    console.error(`❌ 無法從專案 (${resolvedTargetProjectIds.join(', ')}) 自動偵測帳單帳戶 ID，請確認專案已連結有效帳單帳戶，或使用 --billing-account=<ACCOUNT_ID> 指定。`);
    return false;
  }

  // 3. 確保自動熔斷與預算所需之雲端 API 已啟用
  try {
    console.log(`🔧 正在確認控制專案 (${controlProjectId}) 與目標專案已啟用自動熔斷與預算必要 API...`);
    execSyncImpl(
      `${gcloud} services enable cloudresourcemanager.googleapis.com cloudbilling.googleapis.com billingbudgets.googleapis.com pubsub.googleapis.com cloudfunctions.googleapis.com run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com eventarc.googleapis.com --project=${controlProjectId} --quiet`,
      { stdio: 'ignore', windowsHide: true }
    );
    for (const pid of resolvedTargetProjectIds) {
      if (pid === controlProjectId) continue;
      execSyncImpl(
        `${gcloud} services enable cloudresourcemanager.googleapis.com cloudbilling.googleapis.com --project=${pid} --quiet`,
        { stdio: 'ignore', windowsHide: true }
      );
    }
  } catch (e) {}

  // 4~6. 若非 --deploy-function-only，解析金額、幣別並預檢既有 90% 預算（避免衝突時先覆寫線上函式）
  let numericAmount = '';
  let finalCurrency = '';
  let normalizedAmount = '';
  let threshold90 = '';
  let periodFlag = '';
  let periodLabel = '';
  let targetFilters = [];
  let budgetMatch = null;
  const fullTopic = `projects/${controlProjectId}/topics/${topicName}`;

  if (!deployFunctionOnly) {
    // 4. 自動查詢帳單帳戶綁定之預設幣別 (currencyCode，如 TWD 或 USD)
    let detectedCurrency = currency ? currency.toUpperCase() : '';
    try {
      const accInfo = JSON.parse(
        execSyncImpl(`${gcloud} billing accounts describe ${billingAccountId} --format=json`, {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true
        })
      );
      if (accInfo.currencyCode) {
        detectedCurrency = accInfo.currencyCode.toUpperCase();
      }
    } catch (e) {}

    // 5. 解析並正規化金額與幣別 (GCP 要求預算幣別必須與帳單帳戶幣別一致)
    const rawStr = String(budgetAmount).trim().replace(/,/g, '').replace(/^\$/, '');
    const match = rawStr.match(/^(\d+(?:\.\d+)?)\s*([A-Za-z]{3})?$/);
    if (!match) {
      console.error(`❌ 金額格式無效: "${budgetAmount}"。請輸入純數字 (如 10 或 1500) 或含幣別格式 (如 10USD)。`);
      return false;
    }

    numericAmount = match[1];
    const inputCurrency = match[2] ? match[2].toUpperCase() : '';
    finalCurrency = detectedCurrency || inputCurrency || 'USD';

    if (inputCurrency && detectedCurrency && inputCurrency !== detectedCurrency) {
      console.warn(`⚠️ 注意：輸入幣別 (${inputCurrency}) 與帳單帳戶綁定幣別 (${detectedCurrency}) 不同，已自動對齊為帳單帳戶幣別 ${detectedCurrency}。`);
    }

    normalizedAmount = `${numericAmount}${finalCurrency}`;
    threshold90 = (Number(numericAmount) * 0.9).toFixed(2).replace(/\.00$/, '');
    const useCustomStartDate = Boolean(startDate) || !['month', 'quarter', 'year'].includes(calendarPeriod);
    const resolvedStartDate = startDate || getTodayDateString();
    const validPeriod = ['month', 'quarter', 'year'].includes(calendarPeriod) ? calendarPeriod : 'custom';
    periodFlag = useCustomStartDate ? `--start-date=${resolvedStartDate}` : `--calendar-period=${validPeriod}`;
    periodLabel = useCustomStartDate ? `from ${resolvedStartDate}` : validPeriod;

    console.log(
      `[Kill Switch Setup] 控制專案: ${controlProjectId} | 保護目標 (${resolvedTargetProjectIds.length}): ${resolvedTargetProjectIds.join(', ')} | 帳單帳戶: ${billingAccountId} | 設定抵免額: ${numericAmount} ${finalCurrency} (計算區間: ${periodLabel}, 90% 熔斷門檻: ${threshold90} ${finalCurrency})`
    );

    // 6. 先取得全部目標專案編號，並在部署函式前預檢既有預算（避免預算衝突時先覆寫線上函式）
    const targetProjectNumbers = [];
    for (const pid of resolvedTargetProjectIds) {
      try {
        const pNum = execSyncImpl(`${gcloud} projects describe ${pid} --format="value(projectNumber)"`, {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true
        }).trim();
        if (!pNum) {
          console.error(`❌ 無法取得目標專案 (${pid}) 的專案編號，已中止設定。`);
          return false;
        }
        targetProjectNumbers.push(pNum);
      } catch (e) {
        console.error(`❌ 查詢目標專案 (${pid}) 專案編號失敗，已中止設定。`);
        return false;
      }
    }

    targetFilters = targetProjectNumbers.map((n) => `projects/${n}`);

    let budgets;
    try {
      const listOut = execSyncImpl(
        `${gcloud} billing budgets list --billing-account=${billingAccountId} --billing-project=${controlProjectId} --format=json --quiet`,
        { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      );
      budgets = JSON.parse(listOut || '[]');
    } catch (e) {
      console.error('❌ 無法讀取帳單帳戶的既有預算，為避免重複建立或覆蓋熔斷預算，已中止設定。');
      const stderr = (e.stderr || '').toString().trim();
      if (stderr) console.error(stderr.split('\n').slice(-5).join('\n'));
      return false;
    }

    budgetMatch = resolveBudgetMatch({
      budgets,
      fullTopic,
      targetFilters,
      syncTargets
    });

    if (budgetMatch.action === 'conflict') {
      console.error(`❌ 主題 ${fullTopic} 已串接其他專案範圍的熔斷預算，為避免意外覆蓋其他專案防護，已中止設定：`);
      for (const b of budgetMatch.conflicting) {
        const projects = b?.budgetFilter?.projects || [];
        console.error(`   - ${b.displayName || b.name} (專案過濾: ${projects.join(', ') || '全部專案'})`);
      }
      if (budgetMatch.reason === 'disjoint_targets') {
        console.error('💡 若要改由同一控制專案接管此次勾選的專案清單，請加上 --sync-targets 重新執行；或改用其他 --control-project。');
      } else {
        console.error('💡 請改用其他控制專案 (--control-project) 部署，或先清理重複的熔斷預算後重新執行。');
      }
      return false;
    }

    for (const w of budgetMatch.warnings || []) {
      console.warn(`⚠️ ${w}`);
    }
  } else {
    console.log(
      `[Kill Switch Function Only] 控制專案: ${controlProjectId} | 保護目標 (${resolvedTargetProjectIds.length}): ${resolvedTargetProjectIds.join(', ')} | 帳單帳戶: ${billingAccountId}（僅部署 Pub/Sub、熔斷函式與 IAM，不建立 90% 預算）`
    );
  }

  // 7. 確認 / 建立 Pub/Sub Topic 並授予 Cloud Billing Budget 服務帳戶發布權限
  try {
    execSyncImpl(`${gcloud} pubsub topics describe ${topicName} --project=${controlProjectId}`, { stdio: 'ignore', windowsHide: true });
    console.log(`✅ Pub/Sub 主題已存在: projects/${controlProjectId}/topics/${topicName}`);
  } catch (e) {
    console.log(`正在建立 Pub/Sub 主題: ${topicName}...`);
    execSyncImpl(`${gcloud} pubsub topics create ${topicName} --project=${controlProjectId}`, { stdio: 'inherit', windowsHide: true });
  }

  // 預算通知服務代理必須能發布至主題，否則預算觸發時 Pub/Sub 訊息送不出去，熔斷函式永遠不會執行
  const publisherOk = runIamBinding(
    `${gcloud} pubsub topics add-iam-policy-binding ${topicName} --project=${controlProjectId} --member="serviceAccount:billing-budget-alert@system.gserviceaccount.com" --role="roles/pubsub.publisher" --quiet`,
    `授予 billing-budget-alert@system.gserviceaccount.com 主題 (${topicName}) roles/pubsub.publisher`,
    execSyncImpl
  );
  if (!publisherOk) {
    console.error('❌ 預算通知無法發布至 Pub/Sub 主題，熔斷將無法觸發，已中止設定。');
    console.error('💡 請確認執行者具備控制專案 Owner (或 Pub/Sub Admin) 權限後重新執行。');
    return false;
  }

  // 8. 檢查並確保自動熔斷 Cloud Run 函式 (billing-kill-switch-fn) 已部署且為最新版本
  //    無論是否跳過部署，都先讀取線上函式的實際執行服務帳戶，避免權限授予到錯誤的身分
  const deployed = describeDeployedFunction(gcloud, functionName, region, controlProjectId, execSyncImpl);
  let runtimeSa = deployed?.serviceAccount || '';
  const deployedTargets = parseProjectIdList(deployed?.env?.TARGET_PROJECT_IDS || deployed?.env?.TARGET_PROJECT_ID || '');
  if (skipFunctionDeploy && deployed && !areSameProjectSets(deployedTargets, resolvedTargetProjectIds)) {
    console.warn(
      `⚠️ 已跳過函式部署，但線上函式的保護目標 (${deployedTargets.join(', ') || '未設定'}) 與本次目標專案 (${resolvedTargetProjectIds.join(', ')}) 不同。`
    );
  }
  if (!skipFunctionDeploy && fsImpl.existsSync(path.join(CLOUD_FUNCTION_DIR, 'index.js'))) {
    const localHash = computeSourceHashImpl();
    let functionReady = false;
    if (!redeployFunction && deployed) {
      const sameTargets = areSameProjectSets(deployedTargets, resolvedTargetProjectIds);
      const sameControl = (deployed.env.CONTROL_PROJECT_ID || '') === controlProjectId;
      const sameSource = deployed.env.SOURCE_HASH === localHash;
      if (deployed.state === 'ACTIVE' && sameTargets && sameControl && sameSource) {
        functionReady = true;
        console.log(
          `✅ 偵測到自動熔斷 Cloud Run 函式 (${functionName}) 已就緒且為最新版本 (保護目標: ${resolvedTargetProjectIds.join(', ')}, SOURCE_HASH=${localHash})。`
        );
      } else if (deployed.state === 'ACTIVE' && (!sameSource || !sameTargets || !sameControl)) {
        console.log(
          `🔄 雲端函式設定或版本 (SOURCE_HASH=${deployed.env.SOURCE_HASH || '未設定'}, 保護目標=${deployedTargets.join(',') || '未設定'}) 與本次目標不同，將重新部署。`
        );
      }
    }

    if (!functionReady) {
      console.log(
        `🚀 正在部署自動熔斷 Cloud Run 函式 (${functionName}) 至專案 ${controlProjectId} (保護目標: ${resolvedTargetProjectIds.join(', ')})...`
      );
      const sourceArg = CLOUD_FUNCTION_DIR.includes(' ') ? `"${CLOUD_FUNCTION_DIR}"` : CLOUD_FUNCTION_DIR;
      const envVarsValue = buildFunctionEnvVars({
        targetProjectIds: resolvedTargetProjectIds,
        controlProjectId,
        sourceHash: localHash,
        monitoringUnlinkScope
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
      try {
        runtimeSa = execSyncImpl(
          `${gcloud} functions describe ${functionName} --gen2 --region=${region} --project=${controlProjectId} --format="value(serviceConfig.serviceAccountEmail)"`,
          { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }
        ).trim();
      } catch (e) {}
    }
  }

  // 9. 確保 Cloud Run 執行服務帳戶具備解除所有目標專案帳單的 IAM 權限
  //    依 Cloud Billing 文件，解除帳單需同時具備：
  //    - 每個目標專案：Project Billing Manager + Project Browser
  //    - 帳單帳戶：Billing Account Viewer (或 Administrator)
  //    任一項失敗即中止，避免建立出「會觸發卻拔不掉帳單」的熔斷預算
  if (!runtimeSa) {
    try {
      const controlProjectNumber = execSyncImpl(`${gcloud} projects describe ${controlProjectId} --format="value(projectNumber)"`, {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true
      }).trim();
      if (controlProjectNumber) {
        runtimeSa = `${controlProjectNumber}-compute@developer.gserviceaccount.com`;
      }
    } catch (e) {}
  }

  if (!runtimeSa) {
    console.error('❌ 無法取得函式執行服務帳戶，已中止設定。');
    return false;
  }

  const member = `serviceAccount:${runtimeSa}`;
  const iamChecks = [];
  for (const pid of resolvedTargetProjectIds) {
    iamChecks.push(
      runIamBinding(
        `${gcloud} projects add-iam-policy-binding ${pid} --member="${member}" --role="roles/billing.projectManager" --condition=None --quiet`,
        `授予 ${runtimeSa} 目標專案 (${pid}) roles/billing.projectManager`,
        execSyncImpl
      ),
      runIamBinding(
        `${gcloud} projects add-iam-policy-binding ${pid} --member="${member}" --role="roles/browser" --condition=None --quiet`,
        `授予 ${runtimeSa} 目標專案 (${pid}) roles/browser`,
        execSyncImpl
      )
    );
  }
  iamChecks.push(
    runIamBinding(
      `${gcloud} billing accounts add-iam-policy-binding ${billingAccountId} --billing-project=${controlProjectId} --member="${member}" --role="roles/billing.viewer" --quiet`,
      `授予 ${runtimeSa} 帳單帳戶 (${billingAccountId}) roles/billing.viewer`,
      execSyncImpl
    )
  );

  if (!iamChecks.every(Boolean)) {
    console.error('❌ 服務帳戶權限設定未完成，熔斷函式將無法拔除帳單 (PERMISSION_DENIED)，已中止建立預算。');
    console.error('💡 請確認執行者具備目標專案 Owner (或 Project IAM Admin) 及帳單帳戶 Billing Account Administrator 權限後重新執行。');
    return false;
  }

  if (deployFunctionOnly) {
    for (const pid of resolvedTargetProjectIds) {
      syncProjectGuardLabels({
        gcloud,
        projectId: pid,
        labels: buildGuardLabelUpdates({ managed: true }),
        quotaProjectId: controlProjectId || pid,
        execSyncImpl,
        syncRestImpl: deps.syncProjectLabelsImpl
      });
    }
    console.log(
      `✅ 熔斷函式 (${functionName})、Pub/Sub 主題 (${fullTopic}) 與 IAM 解綁權限已就緒（保護專案: ${resolvedTargetProjectIds.join(', ')}），可接續串接 Cloud Monitoring 脈搏警報！`
    );
    return true;
  }

  // 10. 建立或更新共用 90% 熔斷預算
  const budgetDisplayName = formatBudgetDisplayName({
    targetCount: resolvedTargetProjectIds.length,
    numericAmount,
    finalCurrency,
    periodLabel
  });
  const filterProjectsArg = targetFilters.join(',');

  try {
    if (budgetMatch.action === 'update' && budgetMatch.budget?.name) {
      const existingBudgetName = budgetMatch.budget.name.split('/').pop();
      if (budgetMatch.reason === 'legacy_add_filter') {
        console.log(`ℹ️ 將更新舊版熔斷預算 (${budgetMatch.budget.displayName || existingBudgetName})，並補上專案過濾條件。`);
      } else if (budgetMatch.reason === 'update_targets') {
        console.log(`ℹ️ 將同步更新既有熔斷預算 (${budgetMatch.budget.displayName || existingBudgetName}) 的保護專案範圍。`);
      }
      console.log(`正在更新既有 90% 熔斷預算 (${existingBudgetName}) 金額為 ${normalizedAmount} (區間: ${periodLabel}, 涵蓋 ${resolvedTargetProjectIds.length} 個專案)...`);
      const updateCmd = [
        `${gcloud} billing budgets update ${existingBudgetName}`,
        `--billing-account=${billingAccountId}`,
        `--billing-project=${controlProjectId}`,
        `--display-name="${budgetDisplayName}"`,
        `--budget-amount=${normalizedAmount}`,
        `--credit-types-treatment=exclude-all-credits`,
        `--filter-projects=${filterProjectsArg}`,
        periodFlag,
        // 注意：gcloud update 說明文字寫 percent 為 0~100 整數，但實作與 create 相同，
        // 直接寫入 API 欄位 thresholdPercent (1.0 為基準，0.9 = 90%)，不可改成 90
        '--clear-threshold-rules',
        '--add-threshold-rule=percent=0.9,basis=current-spend',
        '--add-threshold-rule=percent=1.0,basis=current-spend',
        `--notifications-rule-pubsub-topic=${fullTopic}`,
        '--quiet'
      ].join(' ');
      execSyncImpl(updateCmd, { stdio: 'inherit', windowsHide: true });
      console.log(`✅ 90% 熔斷預算已成功更新為 ${numericAmount} ${finalCurrency} (區間: ${periodLabel}，90% 觸發點: ${threshold90} ${finalCurrency}，涵蓋專案: ${resolvedTargetProjectIds.join(', ')})！`);
    } else {
      console.log(`正在建立 90% 預算警示 (金額: ${normalizedAmount}, 區間: ${periodLabel}, 涵蓋 ${resolvedTargetProjectIds.length} 個專案)...`);
      const createCmd = [
        `${gcloud} billing budgets create`,
        `--billing-account=${billingAccountId}`,
        `--billing-project=${controlProjectId}`,
        `--display-name="${budgetDisplayName}"`,
        `--budget-amount=${normalizedAmount}`,
        `--credit-types-treatment=exclude-all-credits`,
        `--filter-projects=${filterProjectsArg}`,
        periodFlag,
        '--threshold-rule=percent=0.9,basis=current-spend',
        '--threshold-rule=percent=1.0,basis=current-spend',
        `--notifications-rule-pubsub-topic=${fullTopic}`,
        '--quiet'
      ].join(' ');
      execSyncImpl(createCmd, { stdio: 'inherit', windowsHide: true });
      console.log(`✅ 90% 預算警示與 Pub/Sub 串接建立成功 (${numericAmount} ${finalCurrency}，區間: ${periodLabel}，90% 觸發點: ${threshold90} ${finalCurrency}，涵蓋專案: ${resolvedTargetProjectIds.join(', ')})！`);
    }

    for (const pid of resolvedTargetProjectIds) {
      syncProjectGuardLabels({
        gcloud,
        projectId: pid,
        labels: buildGuardLabelUpdates({ budgetGuard: 'active' }),
        quotaProjectId: controlProjectId || pid,
        execSyncImpl,
        syncRestImpl: deps.syncProjectLabelsImpl
      });
    }
    const nextTargetSet = new Set(resolvedTargetProjectIds);
    for (const oldPid of deployedTargets) {
      if (!nextTargetSet.has(oldPid)) {
        syncProjectGuardLabels({
          gcloud,
          projectId: oldPid,
          labels: buildGuardLabelUpdates({ budgetGuard: 'off' }),
          quotaProjectId: controlProjectId || oldPid,
          execSyncImpl,
          syncRestImpl: deps.syncProjectLabelsImpl
        });
      }
    }
    return true;
  } catch (err) {
    console.error('❌ 設定預算失敗，請檢查權限或帳單帳戶 ID 是否正確。');
    return false;
  }
}

/**
 * 嘗試移除 IAM 權限繫結；若原本即不存在或受限則輸出警告並回傳 false，不中斷整體流程
 */
function tryRemoveIamBinding(cmd, description, execSyncImpl = execSync) {
  try {
    execSyncImpl(cmd, { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    console.log(`✅ ${description}`);
    return true;
  } catch (err) {
    const stderr = (err.stderr || '').toString().trim();
    console.warn(`⚠️ 略過移除 (${description})${stderr ? `：${stderr.split('\n').slice(-2).join(' ')}` : ''}`);
    return false;
  }
}

/**
 * 自動推斷重啟帳單所需之帳單帳戶 ID（優先從尚有帳單綁定的專案推斷，其次檢查唯一開放之帳單帳戶）
 */
function resolveBillingAccountForResume({ gcloud, controlProjectId, targetIds, execSyncImpl }) {
  const probeIds = parseProjectIdList([...targetIds, controlProjectId]);
  for (const pid of probeIds) {
    try {
      const info = JSON.parse(
        execSyncImpl(`${gcloud} billing projects describe ${pid} --format=json`, {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true
        })
      );
      if (info.billingAccountName) {
        return info.billingAccountName.replace('billingAccounts/', '');
      }
    } catch (e) {}
  }

  try {
    const accounts = JSON.parse(
      execSyncImpl(`${gcloud} billing accounts list --filter="open=true" --format=json`, {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true
      }) || '[]'
    );
    if (accounts.length === 1 && accounts[0].name) {
      return accounts[0].name.replace('billingAccounts/', '');
    }
    if (accounts.length > 1) {
      console.error('❌ 偵測到多個開放中的帳單帳戶，請明確指定要重新連結的帳單帳戶：');
      for (const acc of accounts) {
        const id = (acc.name || '').replace('billingAccounts/', '');
        console.error(`   - ${id}${acc.displayName ? ` (${acc.displayName})` : ''}`);
      }
      console.error('💡 請加上 --billing-account=<ACCOUNT_ID> 後重新執行。');
      return '';
    }
  } catch (e) {}

  console.error('❌ 無法自動偵測有效的帳單帳戶 ID，請加上 --billing-account=<ACCOUNT_ID> 後重新執行。');
  return '';
}

/**
 * 從預算物件推斷顯示名稱用的金額、幣別與區間標籤
 */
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

/**
 * 從既有預算物件產生更新時應顯式保留之過濾旗標（避免 updateMask 重設 creditTypesTreatment 或計算區間）
 */
export function buildBudgetFilterPreservationFlags(budget) {
  const flags = [];
  const rawTreatment = budget?.budgetFilter?.creditTypesTreatment || 'EXCLUDE_ALL_CREDITS';
  const treatmentFlag = String(rawTreatment).toLowerCase().replace(/_/g, '-');
  flags.push(`--credit-types-treatment=${treatmentFlag}`);

  const customStart = budget?.budgetFilter?.customPeriod?.startDate;
  const customEnd = budget?.budgetFilter?.customPeriod?.endDate;
  const calPeriod = budget?.budgetFilter?.calendarPeriod;

  if (customStart?.year && customStart?.month && customStart?.day) {
    const startMm = String(customStart.month).padStart(2, '0');
    const startDd = String(customStart.day).padStart(2, '0');
    flags.push(`--start-date=${customStart.year}-${startMm}-${startDd}`);
    if (customEnd?.year && customEnd?.month && customEnd?.day) {
      const endMm = String(customEnd.month).padStart(2, '0');
      const endDd = String(customEnd.day).padStart(2, '0');
      flags.push(`--end-date=${customEnd.year}-${endMm}-${endDd}`);
    }
  } else if (calPeriod && calPeriod !== 'CALENDAR_PERIOD_UNSPECIFIED') {
    flags.push(`--calendar-period=${String(calPeriod).toLowerCase()}`);
  }
  return flags;
}

/**
 * 查詢專案目前帳單啟用狀態與帳單帳戶 ID
 */
function getProjectBillingStatus(gcloud, projectId, execSyncImpl = execSync) {
  try {
    const info = JSON.parse(
      execSyncImpl(`${gcloud} billing projects describe ${projectId} --format=json`, {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
    );
    return {
      ok: true,
      billingEnabled: Boolean(info.billingEnabled),
      billingAccountId: info.billingAccountName ? info.billingAccountName.replace('billingAccounts/', '') : ''
    };
  } catch (e) {
    return { ok: false, billingEnabled: false, billingAccountId: '' };
  }
}

/**
 * 重啟指定專案之雲端帳單並取消 90% 自動熔斷保護（支援多專案部分解除或全部解除）
 * 安全順序：先移除目標專案之熔斷拔電 IAM 權限，再重新連結帳單，最後依各預算實際範圍更新或清理預算與函式
 */
export function resumeProjectsBilling({
  billingAccountId = '',
  targetProjectId = '',
  targetProjectIds = '',
  controlProjectId = '',
  region = 'us-central1',
  topicName = 'billing-kill-switch',
  functionName = 'billing-kill-switch-fn',
  skipFunctionDeploy = false,
  deps = {}
} = {}) {
  const env = deps.env ?? process.env;
  const execSyncImpl = deps.execSyncImpl ?? execSync;
  const detectGcloudImpl = deps.detectGcloudImpl ?? detectGcloud;
  const computeSourceHashImpl = deps.computeSourceHashImpl ?? computeSourceHash;
  const fsImpl = deps.fsImpl ?? fs;

  billingAccountId = billingAccountId || env.BILLING_ACCOUNT_ID || '';
  controlProjectId = controlProjectId || env.CONTROL_PROJECT_ID || '';
  region = region || env.FUNCTION_REGION || 'us-central1';

  const g = detectGcloudImpl();
  if (!g.installed) {
    console.error('❌ 錯誤：未偵測到 gcloud CLI，請先安裝 Google Cloud SDK 後再執行。');
    return false;
  }
  if (!g.runnable && g.configAccessBlocked) {
    console.error(`❌ 已偵測到 gcloud (${g.path})，但目前執行環境無法存取設定目錄 (${g.configDir})（可能受限於沙盒或目錄權限不足），請以非沙盒模式或於本機終端機執行。`);
    if (g.error) console.error(`   詳細原因：${g.error}`);
    return false;
  }
  if (!g.runnable) {
    console.error(`❌ 已偵測到 gcloud (${g.path})，但執行失敗：${g.error || '未知錯誤'}`);
    return false;
  }

  const gcloud = formatShellCmd(g.path);
  let resolvedResumeIds = parseProjectIdList([
    ...(Array.isArray(targetProjectIds) ? targetProjectIds : [targetProjectIds]),
    targetProjectId
  ]);

  if (resolvedResumeIds.length === 0) {
    const defProj = readDefaultGcloudProject(gcloud, g.configDir, execSyncImpl);
    if (defProj.blocked) return false;
    if (defProj.project) resolvedResumeIds = [defProj.project];
  }

  if (resolvedResumeIds.length === 0) {
    console.error('❌ 錯誤：未指定要重啟帳單與取消熔斷的專案 ID，請傳入 --target-projects=<P1>,<P2>。');
    return false;
  }

  if (!controlProjectId) {
    const defProj = readDefaultGcloudProject(gcloud, g.configDir, execSyncImpl);
    if (defProj.blocked) return false;
    controlProjectId = defProj.project || resolvedResumeIds[0];
  }

  if (!billingAccountId) {
    billingAccountId = resolveBillingAccountForResume({
      gcloud,
      controlProjectId,
      targetIds: resolvedResumeIds,
      execSyncImpl
    });
    if (!billingAccountId) return false;
  }

  console.log(
    `[Resume Billing] 目標重啟專案 (${resolvedResumeIds.length}): ${resolvedResumeIds.join(', ')} | 帳單帳戶: ${billingAccountId} | 控制專案: ${controlProjectId}`
  );

  // 1. 先讀取線上熔斷函式並立刻撤銷目標專案的拔電 IAM 權限（防止重啟帳單當下因舊警示重送而瞬間再次被熔斷）
  const deployed = describeDeployedFunction(gcloud, functionName, region, controlProjectId, execSyncImpl);
  const runtimeSa = deployed?.serviceAccount || '';
  const deployedTargets = parseProjectIdList(deployed?.env?.TARGET_PROJECT_IDS || deployed?.env?.TARGET_PROJECT_ID || '');
  const resumeSet = new Set(resolvedResumeIds);
  const removedFromFn = deployedTargets.filter((p) => resumeSet.has(p));
  const remainingFnTargets = deployedTargets.filter((p) => !resumeSet.has(p));

  if (runtimeSa) {
    const member = `serviceAccount:${runtimeSa}`;
    for (const pid of resolvedResumeIds) {
      tryRemoveIamBinding(
        `${gcloud} projects remove-iam-policy-binding ${pid} --member="${member}" --role="roles/billing.projectManager" --all --quiet`,
        `移除 ${runtimeSa} 於專案 (${pid}) 之 roles/billing.projectManager`,
        execSyncImpl
      );
      if (pid !== controlProjectId || remainingFnTargets.length === 0) {
        tryRemoveIamBinding(
          `${gcloud} projects remove-iam-policy-binding ${pid} --member="${member}" --role="roles/browser" --all --quiet`,
          `移除 ${runtimeSa} 於專案 (${pid}) 之 roles/browser`,
          execSyncImpl
        );
      }
    }
  }

  // 2. 逐一確認並重啟目標專案的帳單連結
  for (const pid of resolvedResumeIds) {
    const currentStatus = getProjectBillingStatus(gcloud, pid, execSyncImpl);
    if (currentStatus.billingEnabled && currentStatus.billingAccountId === billingAccountId) {
      console.log(`✅ 專案 (${pid}) 帳單已處於啟用狀態 (${billingAccountId})，無須重複連結。`);
      continue;
    }

    try {
      execSyncImpl(
        `${gcloud} billing projects link ${pid} --billing-account=${billingAccountId} --quiet`,
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
      );
      console.log(`✅ 已為專案 (${pid}) 重新連結帳單帳戶 (${billingAccountId})！`);
    } catch (err) {
      const rawErr = extractExecErrorOutput(err);
      const summary = summarizeGcloudError(rawErr);
      console.error(`❌ 為專案 (${pid}) 重新連結帳單帳戶 (${billingAccountId}) 失敗：${summary || '未知錯誤'}`);
      return false;
    }
  }

  // 確認控制專案是否已啟用帳單；若未啟用，則改用剛啟用帳單的目標專案作為預算 API 配額專案 (--billing-project)
  const controlBillingEnabled = resumeSet.has(controlProjectId)
    ? true
    : getProjectBillingStatus(gcloud, controlProjectId, execSyncImpl).billingEnabled;
  const billingQuotaProjectId = controlBillingEnabled ? controlProjectId : resolvedResumeIds[0];

  if (!controlBillingEnabled) {
    console.log(
      `ℹ️ 控制專案 (${controlProjectId}) 帳單目前未啟用，已改用已啟用帳單的專案 (${billingQuotaProjectId}) 作為預算 API 配額專案。`
    );
    try {
      execSyncImpl(
        `${gcloud} services enable billingbudgets.googleapis.com cloudbilling.googleapis.com --project=${billingQuotaProjectId} --quiet`,
        { stdio: 'ignore', windowsHide: true }
      );
    } catch (e) {}
  }

  let hadErrors = false;

  // 3. 查詢並精準更新／刪除串接該主題的既有預算（依每筆預算實際過濾清單計算，絕不誤刪無關預算）
  const fullTopic = `projects/${controlProjectId}/topics/${topicName}`;
  let onTopicBudgets = [];
  let budgetsListed = false;
  try {
    const listOut = execSyncImpl(
      `${gcloud} billing budgets list --billing-account=${billingAccountId} --billing-project=${billingQuotaProjectId} --format=json --quiet`,
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    const allBudgets = JSON.parse(listOut || '[]');
    onTopicBudgets = allBudgets.filter((b) => {
      const rule = b?.notificationsRule || b?.allUpdatesRule;
      return rule && rule.pubsubTopic === fullTopic;
    });
    budgetsListed = true;
  } catch (err) {
    hadErrors = true;
    const summary = summarizeGcloudError(extractExecErrorOutput(err));
    console.error(`❌ 讀取既有熔斷預算失敗（請至 Google Cloud 控制台確認並手動調整）：${summary || '未知錯誤'}`);
  }

  const budgetRemovedProjectIds = new Set();

  if (budgetsListed && onTopicBudgets.length > 0) {
    const resumeProjectFilters = new Set();
    const filterToResumeProjectId = new Map();
    let numberLookupFailed = false;
    for (const pid of resolvedResumeIds) {
      try {
        const pNum = execSyncImpl(`${gcloud} projects describe ${pid} --format="value(projectNumber)"`, {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true
        }).trim();
        if (pNum) {
          const filterStr = `projects/${pNum}`;
          resumeProjectFilters.add(filterStr);
          filterToResumeProjectId.set(filterStr, pid);
        } else {
          numberLookupFailed = true;
        }
      } catch (e) {
        numberLookupFailed = true;
      }
    }

    if (numberLookupFailed) {
      hadErrors = true;
      console.error('❌ 無法取得部分目標專案的專案編號，為避免誤改預算已略過預算調整，請至 Google Cloud 控制台手動確認。');
    } else {
      for (const budget of onTopicBudgets) {
        const budgetId = (budget.name || '').split('/').pop();
        if (!budgetId) continue;
        const existingFilters = budget?.budgetFilter?.projects || [];

        if (existingFilters.length === 0) {
          if (deployed !== null && removedFromFn.length > 0 && remainingFnTargets.length === 0) {
            try {
              execSyncImpl(
                `${gcloud} billing budgets delete ${budgetId} --billing-account=${billingAccountId} --billing-project=${billingQuotaProjectId} --quiet`,
                { stdio: 'inherit', windowsHide: true }
              );
              console.log(`✅ 已刪除舊版 90% 熔斷預算 (${budgetId})`);
              for (const pid of removedFromFn) {
                budgetRemovedProjectIds.add(pid);
              }
            } catch (err) {
              hadErrors = true;
              console.error(`❌ 刪除舊版預算 (${budgetId}) 失敗，請至 Google Cloud 控制台手動移除。`);
            }
          } else {
            console.warn(
              `⚠️ 偵測到未設專案過濾的舊版熔斷預算 (${budget.displayName || budgetId})，為避免誤刪其他專案防護未自動刪除，請至控制台手動確認。`
            );
          }
          continue;
        }

        const matchedFilters = existingFilters.filter((f) => resumeProjectFilters.has(f));
        if (matchedFilters.length === 0) {
          continue;
        }

        const nextFilters = existingFilters.filter((f) => !resumeProjectFilters.has(f));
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
                `--billing-project=${billingQuotaProjectId}`,
                `--display-name="${updatedDisplayName}"`,
                `--filter-projects=${nextFilters.join(',')}`,
                ...preservationFlags,
                '--quiet'
              ].join(' '),
              { stdio: 'inherit', windowsHide: true }
            );
            console.log(`✅ 已更新熔斷預算 (${budgetId}) 過濾範圍，移除已取消熔斷之專案（剩餘 ${nextFilters.length} 個專案）。`);
            for (const f of matchedFilters) {
              const pid = filterToResumeProjectId.get(f);
              if (pid) budgetRemovedProjectIds.add(pid);
            }
          } catch (err) {
            hadErrors = true;
            const summary = summarizeGcloudError(extractExecErrorOutput(err));
            console.error(`❌ 更新熔斷預算 (${budgetId}) 失敗：${summary || '未知錯誤'}`);
          }
        } else {
          try {
            execSyncImpl(
              `${gcloud} billing budgets delete ${budgetId} --billing-account=${billingAccountId} --billing-project=${billingQuotaProjectId} --quiet`,
              { stdio: 'inherit', windowsHide: true }
            );
            console.log(`✅ 已刪除 90% 熔斷預算 (${budgetId})`);
            for (const f of matchedFilters) {
              const pid = filterToResumeProjectId.get(f);
              if (pid) budgetRemovedProjectIds.add(pid);
            }
          } catch (err) {
            hadErrors = true;
            const summary = summarizeGcloudError(extractExecErrorOutput(err));
            console.error(`❌ 刪除熔斷預算 (${budgetId}) 失敗：${summary || '未知錯誤'}`);
          }
        }
      }
    }
  }

  // 4. 僅當函式存在且目標清單實際有交集時，才更新或刪除 Cloud Run 熔斷函式
  if (deployed && removedFromFn.length > 0) {
    if (remainingFnTargets.length > 0) {
      if (!skipFunctionDeploy && fsImpl.existsSync(path.join(CLOUD_FUNCTION_DIR, 'index.js'))) {
        if (!controlBillingEnabled) {
          console.warn(
            `⚠️ 控制專案 (${controlProjectId}) 帳單目前未啟用，無法重新部署 Cloud Run 熔斷函式 (${functionName})。所選專案之熔斷 IAM 權限與預算過濾已移除；待控制專案重啟帳單後請重新同步函式設定。`
          );
        } else {
          const localHash = computeSourceHashImpl();
          const sourceArg = CLOUD_FUNCTION_DIR.includes(' ') ? `"${CLOUD_FUNCTION_DIR}"` : CLOUD_FUNCTION_DIR;
          const envVarsValue = buildFunctionEnvVars({
            targetProjectIds: remainingFnTargets,
            controlProjectId,
            sourceHash: localHash
          });
          console.log(
            `🔄 正在更新熔斷函式 (${functionName})，剩餘受保護專案 (${remainingFnTargets.length}): ${remainingFnTargets.join(', ')}...`
          );
          try {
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
          } catch (err) {
            hadErrors = true;
            const summary = summarizeGcloudError(extractExecErrorOutput(err));
            console.error(`❌ 重新部署熔斷函式 (${functionName}) 失敗：${summary || '未知錯誤'}`);
          }
        }
      }
    } else {
      try {
        execSyncImpl(
          `${gcloud} functions delete ${functionName} --gen2 --region=${region} --project=${controlProjectId} --quiet`,
          { stdio: 'inherit', windowsHide: true }
        );
        console.log(`✅ 已刪除 Cloud Run 熔斷函式 (${functionName})`);
      } catch (err) {
        hadErrors = true;
        const summary = summarizeGcloudError(extractExecErrorOutput(err));
        console.error(`❌ 刪除熔斷函式 (${functionName}) 失敗，請手動移除：${summary || '未知錯誤'}`);
      }

      if (runtimeSa) {
        tryRemoveIamBinding(
          `${gcloud} billing accounts remove-iam-policy-binding ${billingAccountId} --billing-project=${billingQuotaProjectId} --member="serviceAccount:${runtimeSa}" --role="roles/billing.viewer" --quiet`,
          `移除 ${runtimeSa} 於帳單帳戶 (${billingAccountId}) 之 roles/billing.viewer`,
          execSyncImpl
        );
      }
    }
  } else if (!deployed) {
    console.log(`ℹ️ 控制專案 (${controlProjectId}) 上未偵測到作用中的熔斷函式 (${functionName})，僅執行帳單重啟與既有預算檢查。`);
  } else {
    console.log(`ℹ️ 所選專案 (${resolvedResumeIds.join(', ')}) 原先未列於熔斷函式保護目標 (${deployedTargets.join(', ')})，未變更函式設定。`);
  }

  if (hadErrors) {
    console.error('⚠️ 重啟帳單已完成，但部分預算或熔斷函式清理步驟發生錯誤，請依上述訊息確認。');
    return false;
  }

  const budgetGuardDisabledIds = new Set([...removedFromFn, ...budgetRemovedProjectIds]);
  for (const pid of resolvedResumeIds) {
    if (budgetGuardDisabledIds.has(pid)) {
      syncProjectGuardLabels({
        gcloud,
        projectId: pid,
        labels: buildGuardLabelUpdates({ budgetGuard: 'off' }),
        quotaProjectId: billingQuotaProjectId || pid,
        execSyncImpl,
        syncRestImpl: deps.syncProjectLabelsImpl
      });
    }
  }

  if (deployed && removedFromFn.length > 0 && remainingFnTargets.length > 0) {
    console.log(
      `🎉 完成！已重啟帳單並取消熔斷專案：${resolvedResumeIds.join(', ')}；剩餘仍受 90% 熔斷保護專案：${remainingFnTargets.join(', ')}。`
    );
  } else if (deployed && removedFromFn.length > 0 && remainingFnTargets.length === 0) {
    console.log(`🎉 完成！已重啟帳單並全面取消 90% 熔斷保護（專案：${resolvedResumeIds.join(', ')}）。`);
  } else {
    console.log(`🎉 完成！已確認並重啟專案帳單：${resolvedResumeIds.join(', ')}。`);
  }

  return true;
}

if (process.argv[1] && process.argv[1].endsWith('setup-killswitch.mjs')) {
  const cliOptions = parseCliArgs(process.argv.slice(2));
  const ok = setupKillSwitch(cliOptions);
  if (!ok) {
    process.exitCode = 1;
  }
}

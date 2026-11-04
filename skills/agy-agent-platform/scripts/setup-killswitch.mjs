import { execSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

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
function describeDeployedFunction(gcloud, functionName, region, controlProjectId) {
  try {
    const raw = execSync(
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
function runIamBinding(cmd, description) {
  try {
    execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    console.log(`✅ ${description}`);
    return true;
  } catch (err) {
    const stderr = (err.stderr || '').toString().trim();
    console.error(`❌ 失敗：${description}`);
    if (stderr) console.error(stderr.split('\n').slice(-5).join('\n'));
    return false;
  }
}

/**
 * 尋找跨平台 gcloud 執行檔路徑
 */
function resolveGcloudCmd() {
  try {
    execSync('gcloud --version', { stdio: 'ignore', windowsHide: true });
    return 'gcloud';
  } catch (e) {
    const isWin = os.platform() === 'win32';
    const candidates = isWin
      ? [
          path.join(process.env.LOCALAPPDATA || '', 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin', 'gcloud.cmd'),
          'C:\\Program Files\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd',
          'C:\\Program Files (x86)\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd'
        ]
      : [
          '/opt/homebrew/bin/gcloud',
          '/opt/homebrew/share/google-cloud-sdk/bin/gcloud',
          '/usr/local/bin/gcloud',
          '/usr/local/share/google-cloud-sdk/bin/gcloud',
          path.join(os.homedir(), 'google-cloud-sdk', 'bin', 'gcloud')
        ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        return p.includes(' ') ? `"${p}"` : p;
      }
    }
    return 'gcloud';
  }
}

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
 * 解析命令列參數 (--amount=1300 --start-date=YYYY-MM-DD --period=custom|month|year --currency=TWD --billing-account=... --control-project=... --target-project=... --region=us-central1 --skip-function-deploy --redeploy-function --dry-run-test)
 */
function parseCliArgs(argv) {
  const parsed = {};
  for (const arg of argv) {
    if (arg.startsWith('--amount=')) parsed.budgetAmount = arg.split('=')[1];
    else if (arg.startsWith('--currency=')) parsed.currency = arg.split('=')[1];
    else if (arg.startsWith('--billing-account=')) parsed.billingAccountId = arg.split('=')[1];
    else if (arg.startsWith('--control-project=')) parsed.controlProjectId = arg.split('=')[1];
    else if (arg.startsWith('--target-project=')) parsed.targetProjectId = arg.split('=')[1];
    else if (arg.startsWith('--period=')) parsed.calendarPeriod = arg.split('=')[1];
    else if (arg.startsWith('--start-date=')) parsed.startDate = arg.split('=')[1];
    else if (arg.startsWith('--region=')) parsed.region = arg.split('=')[1];
    else if (arg === '--skip-function-deploy') parsed.skipFunctionDeploy = true;
    else if (arg === '--redeploy-function') parsed.redeployFunction = true;
    else if (arg === '--dry-run-test') parsed.dryRunTest = true;
  }
  return parsed;
}

/**
 * 自動設定 90% 雲端熔斷防刷卡預算、Cloud Run 函式與 Pub/Sub 串接
 * 注意：禁止硬編碼預設金額，必須由使用者透過 ask_question 確認後傳入 budgetAmount
 */
export function setupKillSwitch({
  billingAccountId = process.env.BILLING_ACCOUNT_ID || '',
  targetProjectId = process.env.TARGET_PROJECT_ID || '',
  controlProjectId = process.env.CONTROL_PROJECT_ID || '',
  budgetAmount = process.env.BUDGET_AMOUNT || '',
  currency = process.env.BILLING_CURRENCY || '',
  calendarPeriod = process.env.BUDGET_PERIOD || 'custom',
  startDate = process.env.BUDGET_START_DATE || '',
  region = process.env.FUNCTION_REGION || 'us-central1',
  topicName = 'billing-kill-switch',
  functionName = 'billing-kill-switch-fn',
  skipFunctionDeploy = false,
  redeployFunction = false,
  dryRunTest = false
} = {}) {
  const gcloud = resolveGcloudCmd();

  // 1. 自動偵測目標專案與控制專案 ID (預設單一專案模式，不硬編碼私人專案 ID)
  if (!targetProjectId) {
    try {
      const proj = execSync(`${gcloud} config get-value project`, {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true
      }).trim();
      if (proj && proj !== '(unset)') {
        targetProjectId = proj;
      }
    } catch (e) {}
  }

  if (!targetProjectId) {
    console.error('❌ 錯誤：未指定目標專案 ID，且 gcloud 尚未設定預設專案。');
    console.error('💡 請先執行 gcloud config set project <PROJECT_ID> 或傳入 --target-project=<PROJECT_ID>');
    process.exitCode = 1;
    return false;
  }

  if (!controlProjectId) {
    controlProjectId = targetProjectId;
  }

  // 若為 --dry-run-test 模式，發送測試演練訊息至 Pub/Sub 驗證管線 (使用雙引號轉義相容 Windows cmd 與 POSIX sh)
  if (dryRunTest) {
    // 舊版函式不認得 dryRun 欄位，會把測試訊息當成真實警示而直接拔除帳單；必須先確認雲端版本與本地一致
    const deployed = describeDeployedFunction(gcloud, functionName, region, controlProjectId);
    if (!deployed) {
      console.error(`❌ 找不到已部署之函式 ${functionName}（專案 ${controlProjectId}，區域 ${region}），請先完成部署。`);
      process.exitCode = 1;
      return false;
    }
    const localHash = computeSourceHash();
    if (deployed.env.SOURCE_HASH !== localHash) {
      console.error(
        `❌ 已中止演練：雲端函式版本 (SOURCE_HASH=${deployed.env.SOURCE_HASH || '未設定'}) 與本地程式碼 (${localHash}) 不一致。`
      );
      console.error('   舊版函式可能不支援 dryRun，測試訊息會被當成真實警示而實際拔除帳單。');
      console.error('💡 請先以 --redeploy-function 重新部署後再執行演練。');
      process.exitCode = 1;
      return false;
    }
    console.log(`🧪 正在發送安全演練 (Dry-Run) 測試訊息至 projects/${controlProjectId}/topics/${topicName} ...`);
    try {
      const payload = JSON.stringify({ dryRun: true, targetProjectId });
      const escapedPayload = JSON.stringify(payload);
      execSync(`${gcloud} pubsub topics publish ${topicName} --project=${controlProjectId} --message=${escapedPayload}`, {
        stdio: 'inherit',
        windowsHide: true
      });
      console.log('✅ 測試訊息已發送！Cloud Run 函式將驗證帳單 API 讀取權限（不會實際拔除帳單）。');
      return true;
    } catch (err) {
      console.error('❌ 發送測試訊息失敗，請確認 Pub/Sub 主題是否已建立。');
      process.exitCode = 1;
      return false;
    }
  }

  if (!budgetAmount || String(budgetAmount).trim() === '') {
    console.error('❌ 錯誤：未指定抵免額預算金額 (budgetAmount)！');
    console.error('💡 Google Cloud API 未開放自動查詢促銷抵免額餘額，請先使用 ask_question 詢問使用者抵免額總額，再以 --amount=<金額> 執行：');
    console.error('   node skills/agy-agent-platform/scripts/setup-killswitch.mjs --amount=10 --period=month');
    process.exitCode = 1;
    return false;
  }

  // 2. 自動偵測帳單帳戶 ID
  if (!billingAccountId) {
    try {
      const projBilling = JSON.parse(
        execSync(`${gcloud} billing projects describe ${targetProjectId} --format=json`, {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true
        })
      );
      if (projBilling.billingAccountName) {
        billingAccountId = projBilling.billingAccountName.replace('billingAccounts/', '');
      }
    } catch (e) {}
  }

  if (!billingAccountId) {
    console.error(`❌ 無法從專案 (${targetProjectId}) 自動偵測帳單帳戶 ID，請確認該專案已連結有效帳單帳戶，或使用 --billing-account=<ACCOUNT_ID> 指定。`);
    process.exitCode = 1;
    return false;
  }

  // 3. 確保自動熔斷與預算所需之雲端 API 已啟用
  try {
    console.log(`🔧 正在確認專案 (${controlProjectId}) 已啟用自動熔斷與預算必要 API...`);
    execSync(
      `${gcloud} services enable cloudresourcemanager.googleapis.com cloudbilling.googleapis.com billingbudgets.googleapis.com pubsub.googleapis.com cloudfunctions.googleapis.com run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com eventarc.googleapis.com --project=${controlProjectId} --quiet`,
      { stdio: 'ignore', windowsHide: true }
    );
    if (targetProjectId !== controlProjectId) {
      execSync(
        `${gcloud} services enable cloudresourcemanager.googleapis.com cloudbilling.googleapis.com --project=${targetProjectId} --quiet`,
        { stdio: 'ignore', windowsHide: true }
      );
    }
  } catch (e) {}

  // 4. 自動查詢帳單帳戶綁定之預設幣別 (currencyCode，如 TWD 或 USD)
  let detectedCurrency = currency ? currency.toUpperCase() : '';
  try {
    const accInfo = JSON.parse(
      execSync(`${gcloud} billing accounts describe ${billingAccountId} --format=json`, {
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
    process.exitCode = 1;
    return false;
  }

  const numericAmount = match[1];
  const inputCurrency = match[2] ? match[2].toUpperCase() : '';
  const finalCurrency = detectedCurrency || inputCurrency || 'USD';

  if (inputCurrency && detectedCurrency && inputCurrency !== detectedCurrency) {
    console.warn(`⚠️ 注意：輸入幣別 (${inputCurrency}) 與帳單帳戶綁定幣別 (${detectedCurrency}) 不同，已自動對齊為帳單帳戶幣別 ${detectedCurrency}。`);
  }

  const normalizedAmount = `${numericAmount}${finalCurrency}`;
  const threshold90 = (Number(numericAmount) * 0.9).toFixed(2).replace(/\.00$/, '');
  const useCustomStartDate = Boolean(startDate) || !['month', 'quarter', 'year'].includes(calendarPeriod);
  const resolvedStartDate = startDate || getTodayDateString();
  const validPeriod = ['month', 'quarter', 'year'].includes(calendarPeriod) ? calendarPeriod : 'custom';
  const periodFlag = useCustomStartDate ? `--start-date=${resolvedStartDate}` : `--calendar-period=${validPeriod}`;
  const periodLabel = useCustomStartDate ? `from ${resolvedStartDate}` : validPeriod;

  console.log(
    `[Kill Switch Setup] 目標專案: ${targetProjectId} | 帳單帳戶: ${billingAccountId} | 設定抵免額: ${numericAmount} ${finalCurrency} (計算區間: ${periodLabel}, 90% 熔斷門檻: ${threshold90} ${finalCurrency})`
  );

  // 6. 確認 / 建立 Pub/Sub Topic 並授予 Cloud Billing Budget 服務帳戶發布權限
  try {
    execSync(`${gcloud} pubsub topics describe ${topicName} --project=${controlProjectId}`, { stdio: 'ignore', windowsHide: true });
    console.log(`✅ Pub/Sub 主題已存在: projects/${controlProjectId}/topics/${topicName}`);
  } catch (e) {
    console.log(`正在建立 Pub/Sub 主題: ${topicName}...`);
    execSync(`${gcloud} pubsub topics create ${topicName} --project=${controlProjectId}`, { stdio: 'inherit', windowsHide: true });
  }

  // 預算通知服務代理必須能發布至主題，否則預算觸發時 Pub/Sub 訊息送不出去，熔斷函式永遠不會執行
  const publisherOk = runIamBinding(
    `${gcloud} pubsub topics add-iam-policy-binding ${topicName} --project=${controlProjectId} --member="serviceAccount:billing-budget-alert@system.gserviceaccount.com" --role="roles/pubsub.publisher" --quiet`,
    `授予 billing-budget-alert@system.gserviceaccount.com 主題 (${topicName}) roles/pubsub.publisher`
  );
  if (!publisherOk) {
    console.error('❌ 預算通知無法發布至 Pub/Sub 主題，熔斷將無法觸發，已中止設定。');
    console.error('💡 請確認執行者具備控制專案 Owner (或 Pub/Sub Admin) 權限後重新執行。');
    process.exitCode = 1;
    return false;
  }

  // 7. 檢查並確保自動熔斷 Cloud Run 函式 (billing-kill-switch-fn) 已部署且為最新版本
  //    無論是否跳過部署，都先讀取線上函式的實際執行服務帳戶，避免權限授予到錯誤的身分
  const deployed = describeDeployedFunction(gcloud, functionName, region, controlProjectId);
  let runtimeSa = deployed?.serviceAccount || '';
  if (skipFunctionDeploy && deployed && deployed.env.TARGET_PROJECT_ID !== targetProjectId) {
    console.warn(
      `⚠️ 已跳過函式部署，但線上函式的保護目標 (${deployed.env.TARGET_PROJECT_ID || '未設定'}) 與本次目標專案 (${targetProjectId}) 不同。`
    );
  }
  if (!skipFunctionDeploy && fs.existsSync(path.join(CLOUD_FUNCTION_DIR, 'index.js'))) {
    const localHash = computeSourceHash();
    let functionReady = false;
    if (!redeployFunction) {
      if (deployed) {
        const sameTarget = deployed.env.TARGET_PROJECT_ID === targetProjectId;
        const sameSource = deployed.env.SOURCE_HASH === localHash;
        if (deployed.state === 'ACTIVE' && sameTarget && sameSource) {
          functionReady = true;
          console.log(`✅ 偵測到自動熔斷 Cloud Run 函式 (${functionName}) 已就緒且為最新版本 (保護目標: ${targetProjectId}, SOURCE_HASH=${localHash})。`);
        } else if (deployed.state === 'ACTIVE' && sameTarget && !sameSource) {
          console.log(
            `🔄 雲端函式版本 (SOURCE_HASH=${deployed.env.SOURCE_HASH || '未設定'}) 與本地程式碼 (${localHash}) 不一致，將重新部署。`
          );
        }
      }
    }

    if (!functionReady) {
      console.log(`🚀 正在部署自動熔斷 Cloud Run 函式 (${functionName}) 至專案 ${controlProjectId} (保護目標: ${targetProjectId})...`);
      const sourceArg = CLOUD_FUNCTION_DIR.includes(' ') ? `"${CLOUD_FUNCTION_DIR}"` : CLOUD_FUNCTION_DIR;
      execSync(
        [
          `${gcloud} functions deploy ${functionName}`,
          '--gen2',
          '--runtime=nodejs22',
          `--region=${region}`,
          `--source=${sourceArg}`,
          '--entry-point=stopBilling',
          `--trigger-topic=${topicName}`,
          `--project=${controlProjectId}`,
          `--set-env-vars="TARGET_PROJECT_ID=${targetProjectId},KILL_SWITCH_THRESHOLD=0.9,SOURCE_HASH=${localHash}"`,
          '--quiet'
        ].join(' '),
        { stdio: 'inherit', windowsHide: true }
      );
      try {
        runtimeSa = execSync(
          `${gcloud} functions describe ${functionName} --gen2 --region=${region} --project=${controlProjectId} --format="value(serviceConfig.serviceAccountEmail)"`,
          { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }
        ).trim();
      } catch (e) {}
    }
  }

  // 8. 確保 Cloud Run 執行服務帳戶具備解除目標專案帳單的 IAM 權限
  //    依 Cloud Billing 文件，解除帳單需同時具備：
  //    - 目標專案：Project Billing Manager + Project Browser
  //    - 帳單帳戶：Billing Account Viewer (或 Administrator)
  //    任一項失敗即中止，避免建立出「會觸發卻拔不掉帳單」的熔斷預算
  let targetProjectNumber = '';
  try {
    targetProjectNumber = execSync(`${gcloud} projects describe ${targetProjectId} --format="value(projectNumber)"`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true
    }).trim();
    if (!runtimeSa) {
      const controlProjectNumber = execSync(`${gcloud} projects describe ${controlProjectId} --format="value(projectNumber)"`, {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true
      }).trim();
      if (controlProjectNumber) {
        runtimeSa = `${controlProjectNumber}-compute@developer.gserviceaccount.com`;
      }
    }
  } catch (e) {}

  if (!runtimeSa || !targetProjectNumber) {
    console.error('❌ 無法取得函式執行服務帳戶或目標專案編號，已中止設定。');
    process.exitCode = 1;
    return false;
  }

  const member = `serviceAccount:${runtimeSa}`;
  const iamOk = [
    runIamBinding(
      `${gcloud} projects add-iam-policy-binding ${targetProjectId} --member="${member}" --role="roles/billing.projectManager" --condition=None --quiet`,
      `授予 ${runtimeSa} 目標專案 (${targetProjectId}) roles/billing.projectManager`
    ),
    runIamBinding(
      `${gcloud} projects add-iam-policy-binding ${targetProjectId} --member="${member}" --role="roles/browser" --condition=None --quiet`,
      `授予 ${runtimeSa} 目標專案 (${targetProjectId}) roles/browser`
    ),
    runIamBinding(
      `${gcloud} billing accounts add-iam-policy-binding ${billingAccountId} --billing-project=${controlProjectId} --member="${member}" --role="roles/billing.viewer" --quiet`,
      `授予 ${runtimeSa} 帳單帳戶 (${billingAccountId}) roles/billing.viewer`
    )
  ].every(Boolean);

  if (!iamOk) {
    console.error('❌ 服務帳戶權限設定未完成，熔斷函式將無法拔除帳單 (PERMISSION_DENIED)，已中止建立預算。');
    console.error('💡 請確認執行者具備目標專案 Owner (或 Project IAM Admin) 及帳單帳戶 Billing Account Administrator 權限後重新執行。');
    process.exitCode = 1;
    return false;
  }

  // 9. 尋找串接本主題的既有熔斷預算，若有則更新，若無則新建
  //    比對順序：(a) 主題相同且專案過濾為目標專案 → (b) 主題相同但未設專案過濾之舊版預算 (更新時補上過濾)
  //    主題與函式名稱固定、函式只認 TARGET_PROJECT_ID，因此同一控制專案只支援保護單一目標專案；
  //    若主題上已有指向其他專案的預算，中止以免覆蓋其他專案的防護
  const fullTopic = `projects/${controlProjectId}/topics/${topicName}`;
  const targetFilter = `projects/${targetProjectNumber}`;
  const budgetDisplayName = `90% Credit Kill-Switch (${numericAmount} ${finalCurrency}, ${periodLabel})`.slice(0, 60);

  let existingBudgetName = '';
  let budgets;
  try {
    const listOut = execSync(
      `${gcloud} billing budgets list --billing-account=${billingAccountId} --billing-project=${controlProjectId} --format=json --quiet`,
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    budgets = JSON.parse(listOut || '[]');
  } catch (e) {
    console.error('❌ 無法讀取帳單帳戶的既有預算，為避免重複建立熔斷預算，已中止設定。');
    const stderr = (e.stderr || '').toString().trim();
    if (stderr) console.error(stderr.split('\n').slice(-5).join('\n'));
    process.exitCode = 1;
    return false;
  }

  const onTopic = budgets.filter((b) => {
    const rule = b.notificationsRule || b.allUpdatesRule;
    return rule && rule.pubsubTopic === fullTopic;
  });
  const projectsOf = (b) => b?.budgetFilter?.projects || [];
  const exact = onTopic.find((b) => {
    const p = projectsOf(b);
    return p.length === 1 && p[0] === targetFilter;
  });
  const legacy = onTopic.find((b) => projectsOf(b).length === 0);
  const conflicting = onTopic.filter((b) => b !== exact && b !== legacy);

  if (conflicting.length > 0) {
    console.error(`❌ 主題 ${fullTopic} 已串接其他專案範圍的熔斷預算，本工具每個控制專案只支援保護單一目標專案：`);
    for (const b of conflicting) {
      console.error(`   - ${b.displayName || b.name} (專案過濾: ${projectsOf(b).join(', ')})`);
    }
    console.error('💡 請改用其他控制專案 (--control-project) 部署，或先刪除上述預算後重新執行。');
    process.exitCode = 1;
    return false;
  }
  if (exact && legacy) {
    console.warn(
      `⚠️ 主題上另有一筆未設專案過濾的舊版預算 (${legacy.displayName || legacy.name})，它會以整個帳單帳戶的花費觸發熔斷，請確認後手動刪除。`
    );
  }
  const found = exact || legacy;
  if (found && found.name) {
    existingBudgetName = found.name.split('/').pop();
    if (!exact) console.log(`ℹ️ 將更新舊版熔斷預算 (${found.displayName || existingBudgetName})，並補上專案過濾條件。`);
  }

  try {
    if (existingBudgetName) {
      console.log(`正在更新既有 90% 熔斷預算 (${existingBudgetName}) 金額為 ${normalizedAmount} (區間: ${periodLabel})...`);
      const updateCmd = [
        `${gcloud} billing budgets update ${existingBudgetName}`,
        `--billing-account=${billingAccountId}`,
        `--billing-project=${controlProjectId}`,
        `--display-name="${budgetDisplayName}"`,
        `--budget-amount=${normalizedAmount}`,
        `--credit-types-treatment=exclude-all-credits`,
        `--filter-projects=${targetFilter}`,
        periodFlag,
        // 注意：gcloud update 說明文字寫 percent 為 0~100 整數，但實作與 create 相同，
        // 直接寫入 API 欄位 thresholdPercent (1.0 為基準，0.9 = 90%)，不可改成 90
        '--clear-threshold-rules',
        '--add-threshold-rule=percent=0.9,basis=current-spend',
        '--add-threshold-rule=percent=1.0,basis=current-spend',
        `--notifications-rule-pubsub-topic=${fullTopic}`,
        '--quiet'
      ].join(' ');
      execSync(updateCmd, { stdio: 'inherit', windowsHide: true });
      console.log(`✅ 90% 熔斷預算已成功更新為 ${numericAmount} ${finalCurrency} (區間: ${periodLabel}，90% 觸發點: ${threshold90} ${finalCurrency})！`);
    } else {
      console.log(`正在建立 90% 預算警示 (金額: ${normalizedAmount}, 區間: ${periodLabel})...`);
      const createCmd = [
        `${gcloud} billing budgets create`,
        `--billing-account=${billingAccountId}`,
        `--billing-project=${controlProjectId}`,
        `--display-name="${budgetDisplayName}"`,
        `--budget-amount=${normalizedAmount}`,
        `--credit-types-treatment=exclude-all-credits`,
        `--filter-projects=${targetFilter}`,
        periodFlag,
        '--threshold-rule=percent=0.9,basis=current-spend',
        '--threshold-rule=percent=1.0,basis=current-spend',
        `--notifications-rule-pubsub-topic=${fullTopic}`,
        '--quiet'
      ].join(' ');
      execSync(createCmd, { stdio: 'inherit', windowsHide: true });
      console.log(`✅ 90% 預算警示與 Pub/Sub 串接建立成功 (${numericAmount} ${finalCurrency}，區間: ${periodLabel}，90% 觸發點: ${threshold90} ${finalCurrency})！`);
    }
    return true;
  } catch (err) {
    console.error('❌ 設定預算失敗，請檢查權限或帳單帳戶 ID 是否正確。');
    process.exitCode = 1;
    return false;
  }
}

if (process.argv[1] && process.argv[1].endsWith('setup-killswitch.mjs')) {
  const cliOptions = parseCliArgs(process.argv.slice(2));
  setupKillSwitch(cliOptions);
}

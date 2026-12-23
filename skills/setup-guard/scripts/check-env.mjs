import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  checkPathAccess,
  classifyGcloudError,
  detectGcloud,
  extractExecErrorOutput,
  formatShellCmd,
  summarizeGcloudError
} from './gcloud-utils.mjs';
import {
  buildBillingAnomaliesConsoleUrl,
  buildVertexQuotaConsoleUrl,
  computeUnprotectedBillingProjects
} from '../../../scripts/cost-guard-policy.mjs';
import { parseProjectGuardLabels } from './project-labels.mjs';

/**
 * 跨平台環境預檢腳本 (Check Environment)
 * 檢查 gcloud、沙盒/權限狀態、網路連線、登入狀態、ADC 憑證、GCP 專案與帳單狀態
 */
export function checkEnv({ targetProject = '', billingAccountId = '', deps = {} } = {}) {
  const platform = deps.platform ?? os.platform(); // 'win32', 'darwin', 'linux'
  const env = deps.env ?? process.env;
  const homedir = deps.homedir ?? os.homedir();
  const fsImpl = deps.fsImpl ?? fs;
  const execSyncImpl = deps.execSyncImpl ?? execSync;

  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  const pathMod = isWin ? path.win32 : path.posix;
  const requestedBillingAccountId = String(billingAccountId || '')
    .trim()
    .replace(/^billingAccounts\//, '');

  const detected = detectGcloud({ platform, env, homedir, fsImpl, execSyncImpl });

  const result = {
    status: 'missing_gcloud',
    platform,
    isWindows: isWin,
    isMacOS: isMac,
    gcloudInstalled: detected.installed,
    gcloudRunnable: detected.runnable,
    gcloudPath: detected.path,
    gcloudVersion: detected.version,
    gcloudConfigDir: detected.configDir,
    configAccessBlocked: detected.configAccessBlocked,
    gcloudError: detected.error,
    authenticatedAccount: '',
    currentProject: targetProject || '',
    adcExists: false,
    adcPath: '',
    adcQuotaProject: '',
    adcAccessBlocked: false,
    networkBlocked: false,
    billingEnabled: false,
    billingAccountId: requestedBillingAccountId,
    selectedBillingAccountId: requestedBillingAccountId,
    billingAccountDisplayName: '',
    billingCurrency: '',
    openBillingAccounts: [],
    billingAccountProjects: [],
    accessibleProjects: [],
    unlinkedProjects: [],
    killSwitchFunctionDeployed: false,
    killSwitchProtectedProjects: [],
    protectedProjects: [],
    projectGuardStatus: {},
    unprotectedBillingProjects: [],
    quotaConsoleUrls: {},
    anomalyConsoleUrl: '',
    killSwitchSourceHash: '',
    checkWarnings: [],
    creditCheckNote:
      'Google Cloud API 未開放查詢促銷抵免額 (Promotional Credits) 餘額。請依三段式流程：先單選帳單帳戶、再多選欲執行的帳單操作（全面設定／連線專案／斷開專案），設定 90% 預算或 Spend Cap 前須詢問使用者自訂金額，嚴禁硬編碼預設金額。',
    costGuardReminder:
      '雲端防護支援三層自由組合：官方原生 Spend Cap（數分鐘暫停指定服務新請求；不中斷進行中請求且有短暫回報延遲，建議預留安全緩衝）、Cloud Monitoring 脈搏斷電（1–3 分鐘詞元／429 暴衝拔除專案帳單）與 90% 預算熔斷（跨日全服務兜底）；另可透過 quota-guard.mjs（Cloud Quotas REST API v1）或 quotaConsoleUrls 下調 Vertex AI API 每分鐘請求／詞元配額上限、檢視 anomalyConsoleUrl 確認費用異常偵測與通知已啟用並清理未保護專案帳單，本機並已自動啟用 SessionStart 靜默成本掃描與 PreToolUse 費用安檢門。',
    recommendation: ''
  };

  if (detected.error) {
    result.checkWarnings.push(`gcloud 執行異常：${detected.error}`);
  }

  // 輔助：執行 gcloud 指令並分析失敗原因（區分權限/沙盒與網路問題）
  function runGcloudQuery(cmd, label, { checkNetwork = false } = {}) {
    try {
      return execSyncImpl(cmd, {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (err) {
      const rawErr = extractExecErrorOutput(err);
      const classified = classifyGcloudError(rawErr);
      const summary = summarizeGcloudError(rawErr);
      if (classified.isPermissionError) {
        result.configAccessBlocked = true;
      }
      if (checkNetwork && classified.isNetworkError) {
        result.networkBlocked = true;
      }
      if (summary) {
        result.checkWarnings.push(`${label}失敗：${summary}`);
      }
      return null;
    }
  }

  const rawProjectLabelsById = new Map();
  let projectsListFetched = false;

  // 2. 僅在 gcloud 可執行時查詢登入身分、預設專案、帳單帳戶幣別、熔斷函式與專案防護標籤狀態
  if (result.gcloudInstalled && result.gcloudRunnable) {
    const gCmd = formatShellCmd(result.gcloudPath);

    const accOut = runGcloudQuery(`${gCmd} config get-value account`, '讀取 gcloud 登入帳號');
    if (accOut !== null) {
      const acc = accOut.trim();
      if (acc && acc !== '(unset)') {
        result.authenticatedAccount = acc;
      }
    }

    if (!result.currentProject) {
      const projOut = runGcloudQuery(`${gCmd} config get-value project`, '讀取 gcloud 預設專案');
      if (projOut !== null) {
        const proj = projOut.trim();
        if (proj && proj !== '(unset)') {
          result.currentProject = proj;
        }
      }
    }

    if (result.authenticatedAccount && result.currentProject) {
      const billingProjRaw = runGcloudQuery(
        `${gCmd} billing projects describe ${result.currentProject} --format=json`,
        `查詢專案 (${result.currentProject}) 帳單狀態`,
        { checkNetwork: true }
      );
      if (billingProjRaw !== null) {
        try {
          const billingProj = JSON.parse(billingProjRaw);
          result.billingEnabled = Boolean(billingProj.billingEnabled);
          if (billingProj.billingAccountName && !requestedBillingAccountId) {
            result.billingAccountId = billingProj.billingAccountName.replace('billingAccounts/', '');
          }
        } catch (e) {
          result.checkWarnings.push(`解析專案 (${result.currentProject}) 帳單回應失敗`);
        }
      }

      const fnOut = runGcloudQuery(
        `${gCmd} functions describe billing-kill-switch-fn --gen2 --region=us-central1 --project=${result.currentProject} --format=json`,
        '查詢熔斷函式部署狀態',
        { checkNetwork: true }
      );
      if (fnOut && fnOut.trim()) {
        const trimmedFn = fnOut.trim();
        if (trimmedFn === 'ACTIVE') {
          result.killSwitchFunctionDeployed = true;
        } else {
          try {
            const fnDesc = JSON.parse(trimmedFn);
            if (fnDesc?.state === 'ACTIVE') {
              result.killSwitchFunctionDeployed = true;
              const fnEnv = fnDesc?.serviceConfig?.environmentVariables || {};
              if (fnEnv.SOURCE_HASH) {
                result.killSwitchSourceHash = fnEnv.SOURCE_HASH;
              }
              const rawProtected = fnEnv.TARGET_PROJECT_IDS || fnEnv.TARGET_PROJECT_ID || '';
              if (rawProtected) {
                const seenProtected = new Set();
                for (const part of String(rawProtected).split(/[\s,;+]+/)) {
                  const pid = part.trim();
                  if (pid && !seenProtected.has(pid)) {
                    seenProtected.add(pid);
                    result.killSwitchProtectedProjects.push(pid);
                  }
                }
              }
            }
          } catch (e) {}
        }
      }
    }

    // 2.2 一律查詢所有開放中的帳單帳戶（供第一次對話單選帳單帳戶使用）
    if (result.authenticatedAccount && !result.networkBlocked && !result.configAccessBlocked) {
      const openAccountsRaw = runGcloudQuery(
        `${gCmd} billing accounts list --filter="open=true" --format=json`,
        '查詢可用帳單帳戶清單',
        { checkNetwork: true }
      );
      if (openAccountsRaw && openAccountsRaw.trim()) {
        try {
          const items = JSON.parse(openAccountsRaw);
          if (Array.isArray(items)) {
            result.openBillingAccounts = items
              .filter((item) => item && item.name)
              .map((item) => ({
                accountId: String(item.name).replace('billingAccounts/', ''),
                displayName: item.displayName || '',
                currencyCode: item.currencyCode || ''
              }));
          }
        } catch (e) {}
      }
    }

    // 決定本次要檢視的目標帳單帳戶（顯式 --billing-account > 目前專案帳單帳戶 > 唯一開放帳單帳戶）
    const activeBillingAccountId =
      requestedBillingAccountId ||
      result.billingAccountId ||
      (result.openBillingAccounts.length === 1 ? result.openBillingAccounts[0].accountId : '');
    result.selectedBillingAccountId = activeBillingAccountId;
    if (requestedBillingAccountId) {
      result.billingAccountId = requestedBillingAccountId;
    }

    // 2.3 查詢目標帳單帳戶詳細資訊（幣別、顯示名稱）與已連線專案清單
    if (
      activeBillingAccountId &&
      result.authenticatedAccount &&
      !result.networkBlocked &&
      !result.configAccessBlocked
    ) {
      const matchedOpen = result.openBillingAccounts.find((a) => a.accountId === activeBillingAccountId);
      if (matchedOpen) {
        result.billingCurrency = matchedOpen.currencyCode || '';
        result.billingAccountDisplayName = matchedOpen.displayName || '';
      }

      if (!result.billingCurrency || !result.billingAccountDisplayName) {
        const billingAccRaw = runGcloudQuery(
          `${gCmd} billing accounts describe ${activeBillingAccountId} --format=json`,
          `查詢帳單帳戶 (${activeBillingAccountId}) 資訊`,
          { checkNetwork: true }
        );
        if (billingAccRaw !== null) {
          try {
            const billingAcc = JSON.parse(billingAccRaw);
            result.billingCurrency = billingAcc.currencyCode || result.billingCurrency;
            result.billingAccountDisplayName = billingAcc.displayName || result.billingAccountDisplayName;
          } catch (e) {
            result.checkWarnings.push(`解析帳單帳戶 (${activeBillingAccountId}) 回應失敗`);
          }
        }
      }

      if (!result.networkBlocked) {
        const billingProjectsRaw = runGcloudQuery(
          `${gCmd} billing projects list --billing-account=${activeBillingAccountId} --format=json`,
          `查詢帳單帳戶 (${activeBillingAccountId}) 關聯專案`,
          { checkNetwork: true }
        );
        if (billingProjectsRaw && billingProjectsRaw.trim()) {
          try {
            const items = JSON.parse(billingProjectsRaw);
            if (Array.isArray(items)) {
              result.billingAccountProjects = items
                .filter((item) => item && item.projectId && item.billingEnabled !== false)
                .map((item) => ({
                  projectId: item.projectId,
                  billingEnabled: Boolean(item.billingEnabled)
                }));
            }
          } catch (e) {}
        }
      }
    }

    // 2.4 一律查詢可存取之 GCP 專案清單與專案層級防護標籤（供選項 2 連線未連結專案與防護狀態判讀使用）
    if (result.authenticatedAccount && !result.networkBlocked && !result.configAccessBlocked) {
      const accessibleRaw = runGcloudQuery(
        `${gCmd} projects list --limit=200 --format="json(projectId,name,projectNumber,labels)"`,
        '查詢可存取 GCP 專案與防護標籤清單',
        { checkNetwork: true }
      );
      if (accessibleRaw && accessibleRaw.trim()) {
        try {
          const items = JSON.parse(accessibleRaw);
          if (Array.isArray(items)) {
            projectsListFetched = true;
            for (const item of items) {
              if (item && item.projectId) {
                rawProjectLabelsById.set(
                  item.projectId,
                  item.labels && typeof item.labels === 'object' ? item.labels : {}
                );
              }
            }
            result.accessibleProjects = items
              .filter((item) => item && item.projectId)
              .map((item) => ({
                projectId: item.projectId,
                name: item.name || item.projectId,
                projectNumber: item.projectNumber ? String(item.projectNumber) : ''
              }));
          }
        } catch (e) {}
      }
    }

    if (
      projectsListFetched &&
      result.billingAccountProjects.length > 0 &&
      !result.networkBlocked &&
      !result.configAccessBlocked
    ) {
      const missingLabelProjects = result.billingAccountProjects
        .map((item) => item?.projectId)
        .filter((pid) => pid && !rawProjectLabelsById.has(pid));
      if (missingLabelProjects.length > 0 && missingLabelProjects.length <= 10) {
        for (const pid of missingLabelProjects) {
          const descRaw = runGcloudQuery(
            `${gCmd} projects describe ${pid} --format="json(projectId,labels)"`,
            `查詢專案 (${pid}) 標籤`,
            { checkNetwork: true }
          );
          if (descRaw && descRaw.trim()) {
            try {
              const desc = JSON.parse(descRaw);
              rawProjectLabelsById.set(
                pid,
                desc?.labels && typeof desc.labels === 'object' ? desc.labels : {}
              );
            } catch (e) {}
          }
        }
      }
    }
  }

  // 3. 檢查 ADC 憑證路徑與配額專案 (quota_project_id)，明確區分不存在與權限阻擋
  const rawAdcPaths = [];
  if ((env.GOOGLE_APPLICATION_CREDENTIALS || '').trim()) {
    rawAdcPaths.push(env.GOOGLE_APPLICATION_CREDENTIALS.trim());
  }
  rawAdcPaths.push(pathMod.join(result.gcloudConfigDir, 'application_default_credentials.json'));
  if (isWin) {
    if (env.APPDATA) {
      rawAdcPaths.push(pathMod.join(env.APPDATA, 'gcloud', 'application_default_credentials.json'));
    }
    rawAdcPaths.push(pathMod.join(homedir, '.config', 'gcloud', 'application_default_credentials.json'));
  } else {
    rawAdcPaths.push(pathMod.join(homedir, '.config', 'gcloud', 'application_default_credentials.json'));
  }

  const seenAdcPaths = new Set();
  for (const ap of rawAdcPaths) {
    if (!ap || seenAdcPaths.has(ap)) continue;
    seenAdcPaths.add(ap);
    const access = checkPathAccess(ap, fsImpl);
    if (access.accessible) {
      result.adcExists = true;
      result.adcPath = ap;
      try {
        const adcJson = JSON.parse(fsImpl.readFileSync(ap, 'utf8'));
        if (adcJson.quota_project_id) {
          result.adcQuotaProject = adcJson.quota_project_id;
        }
      } catch (e) {}
      break;
    } else if (access.permissionDenied) {
      result.adcAccessBlocked = true;
    }
  }

  if (!result.adcExists && result.configAccessBlocked) {
    // 當父目錄受沙盒限制時，macOS 對底下檔案可能回報不可靠結果，一併標記受阻
    result.adcAccessBlocked = true;
  }

  // 3.5 彙整各專案之多層防護標籤狀態、同帳單未受保護專案與 Vertex AI 配額頁面直達連結
  const killSwitchProtectedSet = new Set(result.killSwitchProtectedProjects);
  const allKnownProjects = new Set();
  if (result.currentProject) {
    allKnownProjects.add(result.currentProject);
  }
  for (const item of result.billingAccountProjects) {
    if (item?.projectId) allKnownProjects.add(item.projectId);
  }
  for (const pid of result.killSwitchProtectedProjects) {
    allKnownProjects.add(pid);
  }
  for (const item of result.accessibleProjects) {
    if (item?.projectId) allKnownProjects.add(item.projectId);
  }

  const protectedProjectsSet = new Set();
  for (const pid of allKnownProjects) {
    const parsed = parseProjectGuardLabels(rawProjectLabelsById.get(pid));
    const protectedByKillSwitchFn = killSwitchProtectedSet.has(pid);
    const isProtected = parsed.isProtectedByLabels || protectedByKillSwitchFn;
    result.projectGuardStatus[pid] = {
      managed: parsed.managed,
      spendCap: parsed.spendCap,
      pulseGuard: parsed.pulseGuard,
      budgetGuard: parsed.budgetGuard,
      quotaGuard: parsed.quotaGuard,
      activeLayers: parsed.activeLayers,
      protectedByKillSwitchFn,
      protected: isProtected
    };
    if (isProtected) {
      protectedProjectsSet.add(pid);
    }
  }
  result.protectedProjects = [...protectedProjectsSet];

  if (result.billingAccountProjects.length > 0) {
    result.unprotectedBillingProjects = computeUnprotectedBillingProjects(
      result.billingAccountProjects,
      result.protectedProjects
    );
    if (result.unprotectedBillingProjects.length > 0) {
      const inactiveNotes = [];
      for (const pid of result.unprotectedBillingProjects) {
        const st = result.projectGuardStatus[pid];
        if (!st) continue;
        const notes = [];
        if (st.spendCap === 'lifted') notes.push('Spend Cap=lifted');
        if (st.pulseGuard === 'paused') notes.push('脈搏=paused');
        if (notes.length > 0) {
          inactiveNotes.push(`${pid} (${notes.join(', ')})`);
        }
      }
      const inactiveHint = inactiveNotes.length > 0 ? `；其中暫停／當月解除中：${inactiveNotes.join('、')}` : '';
      result.checkWarnings.push(
        `同一帳單帳戶 (${result.billingAccountId || 'unknown'}) 下尚有 ${result.unprotectedBillingProjects.length} 個已啟用帳單但尚未啟用任何雲端防護（Spend Cap／脈搏斷電／90% 預算）之專案：${result.unprotectedBillingProjects.join(', ')}${inactiveHint}。建議將使用中專案納入防護，或先解除閒置專案帳單綁定。`
      );
    }
  }

  const quotaTargetProjects = new Set();
  if (result.currentProject) {
    quotaTargetProjects.add(result.currentProject);
  }
  for (const pid of result.protectedProjects) {
    quotaTargetProjects.add(pid);
  }
  for (const item of result.billingAccountProjects) {
    if (item?.projectId) {
      quotaTargetProjects.add(item.projectId);
    }
  }
  for (const pid of quotaTargetProjects) {
    result.quotaConsoleUrls[pid] = buildVertexQuotaConsoleUrl(pid);
  }

  const linkedProjectIds = new Set(
    result.billingAccountProjects.map((item) => item?.projectId).filter(Boolean)
  );
  result.unlinkedProjects = result.accessibleProjects.filter(
    (item) => item?.projectId && !linkedProjectIds.has(item.projectId)
  );

  const effectiveBillingAccountForUrl =
    result.selectedBillingAccountId ||
    result.billingAccountId ||
    (result.openBillingAccounts.length === 1 ? result.openBillingAccounts[0].accountId : '');
  result.anomalyConsoleUrl = buildBillingAnomaliesConsoleUrl(effectiveBillingAccountForUrl);

  // 4. 決定狀態碼與診斷建議
  const versionLabel = result.gcloudVersion ? `（${result.gcloudVersion}）` : '';

  if (!result.gcloudInstalled) {
    result.status = 'missing_gcloud';
    result.recommendation = isWin
      ? '未偵測到 gcloud CLI。建議使用 winget 或官方安裝程式進行安裝。'
      : isMac
      ? '未偵測到 gcloud CLI。建議使用 Homebrew (brew install --cask gcloud-cli) 進行安裝。'
      : '未偵測到 gcloud CLI。請使用官方 curl 腳本安裝。';
  } else if (!result.gcloudRunnable && result.configAccessBlocked) {
    result.status = 'sandbox_or_permission_blocked';
    result.recommendation = `已偵測到本機 gcloud CLI（${result.gcloudPath}）${versionLabel}，但目前執行環境無法讀取設定目錄（${result.gcloudConfigDir}），可能受沙盒限制或目錄權限不足。切勿重新安裝 gcloud，請改以非沙盒模式（BypassSandbox）或於本機終端機重新執行預檢。`;
  } else if (!result.gcloudRunnable) {
    result.status = 'gcloud_broken';
    result.recommendation = `已偵測到 gcloud CLI（${result.gcloudPath}），但執行失敗：${result.gcloudError || '未知錯誤'}。請檢查 Python 環境（CLOUDSDK_PYTHON）或 SDK 安裝完整性。`;
  } else if (!result.authenticatedAccount) {
    result.status = 'not_authenticated';
    result.recommendation = '已安裝 gcloud，但尚未登入 Google 帳號。請執行 gcloud auth login 完成登入。';
  } else if (!result.currentProject) {
    result.status = 'no_project';
    result.recommendation = '已登入 gcloud，但尚未設定預設 GCP 專案。請執行 gcloud config set project <PROJECT_ID>。';
  } else if (result.networkBlocked) {
    result.status = 'network_blocked';
    result.recommendation = `已登入 gcloud（${result.authenticatedAccount}）並設定專案（${result.currentProject}），但目前環境無法連線至 Google Cloud API（可能處於離線或沙盒無網路模式），無法查詢帳單與函式狀態。請以非沙盒模式（BypassSandbox）或於有網路的終端機重跑預檢。`;
  } else if (!result.billingEnabled) {
    result.status = 'billing_disabled';
    result.recommendation = result.killSwitchFunctionDeployed
      ? `目前專案 (${result.currentProject}) 帳單已停用（可能已觸發 90% 自動熔斷）。請確認抵免額狀態，或透過多選流程重啟指定專案帳單並取消熔斷（自費繼續執行）。`
      : `目前專案 (${result.currentProject}) 尚未綁定有效帳單帳戶 (或未啟用 cloudbilling.googleapis.com)。請先確認專案已連結帳單帳戶，或使用重啟帳單流程連結可用帳單帳戶。`;
  } else if (!result.adcExists && result.adcAccessBlocked) {
    result.status = 'sandbox_or_permission_blocked';
    result.recommendation = `已偵測到本機 gcloud CLI 與專案設定，但無法讀取 ADC 憑證路徑（${result.gcloudConfigDir}）。請以非沙盒模式或檢查目錄權限後重試。`;
  } else if (!result.adcExists) {
    result.status = 'adc_missing';
    result.recommendation = `已設定專案 (${result.currentProject})，但尚未設定應用程式預設憑證 (ADC)。建議執行 gcloud auth application-default login --project=${result.currentProject}。`;
  } else if (result.currentProject && result.adcQuotaProject && result.currentProject !== result.adcQuotaProject) {
    result.status = 'adc_mismatch';
    result.recommendation = `目前 gcloud 預設專案 (${result.currentProject}) 與 ADC 配額專案 (${result.adcQuotaProject}) 不一致。若需使用 ADC，建議執行 gcloud auth application-default login --project=${result.currentProject} 重新對齊。`;
  } else {
    result.status = 'ready';
    const currencyHint = result.billingCurrency ? ` (帳單預設幣別: ${result.billingCurrency})` : '';
    result.recommendation = `環境完備${currencyHint}。設定 90% 自動熔斷預算前，請務必使用 ask_question 多選確認目標 Google Cloud 專案，並詢問剩餘抵免額總額與計算區間 (預設 custom 從今日起算)。`;
  }

  return result;
}

if (process.argv[1] && process.argv[1].endsWith('check-env.mjs')) {
  const argv = process.argv.slice(2);
  const projArg = argv.find((a) => a.startsWith('--project='));
  const baArg = argv.find((a) => a.startsWith('--billing-account='));
  const targetProject = projArg ? projArg.slice('--project='.length) : '';
  const billingAccountId = baArg ? baArg.slice('--billing-account='.length) : '';
  console.log(JSON.stringify(checkEnv({ targetProject, billingAccountId }), null, 2));
}

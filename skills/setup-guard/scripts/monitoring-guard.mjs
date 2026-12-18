import { execSync } from 'child_process';
import {
  detectGcloud,
  extractExecErrorOutput,
  formatGoogleApiError,
  formatShellCmd,
  getGcloudAccessToken,
  summarizeGcloudError
} from './gcloud-utils.mjs';
import { computeSourceHash, parseProjectIdList } from './setup-killswitch.mjs';
import { buildGuardLabelUpdates, syncProjectGuardLabelsAsync } from './project-labels.mjs';

const MONITORING_API_BASE = 'https://monitoring.googleapis.com/v3';

export const MANAGED_USER_LABELS = Object.freeze({
  managed_by: 'antigravity-agent-platform',
  guard_type: 'pulse-kill-switch'
});

/**
 * 預設 5 分鐘脈搏斷電門檻：
 * - 詞元暴衝：5 分鐘內累計超過 2,000,000 tokens（遠高於日常單人開發對話，但在每分鐘數百萬詞元失控時 1–3 分鐘即截斷）
 * - HTTP 429 風暴：5 分鐘內累計超過 50 次 aiplatform.googleapis.com 429 錯誤
 */
export const DEFAULT_TOKEN_THRESHOLD_5M = 2000000;
export const DEFAULT_RATE_LIMIT_THRESHOLD_5M = 50;
export const DEFAULT_ALIGNMENT_PERIOD = '300s';
export const DEFAULT_AUTO_CLOSE = '1800s';

export const MONITORING_PRICING_NOTICE =
  '費用透明提醒：GCP 平台系統指標目前免費擷取；Cloud Monitoring Alerting Policy 計費依官方公告最快自 2027 年 9 月 1 日起開始計收（每條規則引用指標約 $0.35/月 ＋ 查詢 $0.50/百萬點）。本規則已採 REDUCE_SUM 彙整為單一總計時間序列以最小化查詢點數。';

/**
 * 計算專案對應之 Cloud Monitoring Notifications 服務代理信箱
 */
export function buildMonitoringServiceAgentEmail(projectNumber) {
  const num = String(projectNumber || '').trim();
  if (!num) {
    throw new Error('buildMonitoringServiceAgentEmail requires projectNumber');
  }
  return `service-${num}@gcp-sa-monitoring-notification.iam.gserviceaccount.com`;
}

/**
 * 驗證並解析非負數門檻值（0 代表停用該單一條件）
 */
export function parseNonNegativeThreshold(rawValue, fallback) {
  if (rawValue === undefined || rawValue === null || rawValue === '') return fallback;
  const n = Number(String(rawValue).trim().replace(/,/g, ''));
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/**
 * 驗證並正規化 Cloud Monitoring 時間區間字串（例如 60s、300s、1800s）
 */
export function normalizeDurationSeconds(rawValue, fallback = DEFAULT_ALIGNMENT_PERIOD, minSeconds = 60) {
  if (rawValue === undefined || rawValue === null || rawValue === '') return fallback;
  const trimmed = String(rawValue).trim().toLowerCase();
  const match = trimmed.match(/^(\d+)(s|m)?$/);
  if (!match) return null;
  const num = Number(match[1]);
  const unit = match[2] || 's';
  const seconds = unit === 'm' ? num * 60 : num;
  if (!Number.isFinite(seconds) || seconds < minSeconds) return null;
  return `${seconds}s`;
}

/**
 * 建構指向 Pub/Sub 主題的 Cloud Monitoring NotificationChannel 物件
 */
export function buildPubSubChannelPayload({ topicResourceName, displayName = '' }) {
  if (!topicResourceName || !/^projects\/[^/]+\/topics\/[^/]+$/.test(topicResourceName)) {
    throw new Error(`Invalid Pub/Sub topic resource name: ${topicResourceName}`);
  }
  return {
    type: 'pubsub',
    displayName: displayName || 'Antigravity Pulse Kill-Switch (Pub/Sub)',
    description: 'Managed by antigravity-agent-platform: routes 1-3 min pulse kill-switch alerts to billing-kill-switch Pub/Sub topic.',
    labels: {
      topic: topicResourceName
    },
    userLabels: { ...MANAGED_USER_LABELS },
    enabled: true
  };
}

/**
 * 建構 1–3 分鐘脈搏斷電 Cloud Monitoring AlertPolicy 物件
 * 使用 REDUCE_SUM（空 groupByFields）將指標彙整為單一專案總計序列，同時避免跨模型漏網與高基數計費
 */
export function buildPulseAlertPolicyPayload({
  projectId,
  channelName,
  tokenThreshold = DEFAULT_TOKEN_THRESHOLD_5M,
  rateLimitThreshold = DEFAULT_RATE_LIMIT_THRESHOLD_5M,
  alignmentPeriod = DEFAULT_ALIGNMENT_PERIOD,
  autoClose = DEFAULT_AUTO_CLOSE,
  enabled = true
}) {
  if (!projectId) {
    throw new Error('buildPulseAlertPolicyPayload requires projectId');
  }
  if (!channelName) {
    throw new Error('buildPulseAlertPolicyPayload requires channelName');
  }

  const conditions = [];

  if (tokenThreshold > 0) {
    conditions.push({
      displayName: `Vertex AI Token Burst (> ${tokenThreshold.toLocaleString('en-US')} / ${alignmentPeriod})`,
      conditionThreshold: {
        filter:
          'metric.type="aiplatform.googleapis.com/publisher/online_serving/token_count" AND resource.type="aiplatform.googleapis.com/PublisherModel"',
        aggregations: [
          {
            alignmentPeriod,
            perSeriesAligner: 'ALIGN_SUM',
            crossSeriesReducer: 'REDUCE_SUM'
          }
        ],
        comparison: 'COMPARISON_GT',
        thresholdValue: tokenThreshold,
        duration: '0s',
        trigger: { count: 1 }
      }
    });
  }

  if (rateLimitThreshold > 0) {
    conditions.push({
      displayName: `Vertex AI HTTP 429 Storm (> ${rateLimitThreshold.toLocaleString('en-US')} / ${alignmentPeriod})`,
      conditionThreshold: {
        filter:
          'metric.type="serviceruntime.googleapis.com/api/request_count" AND resource.type="consumed_api" AND resource.labels.service="aiplatform.googleapis.com" AND metric.labels.response_code="429"',
        aggregations: [
          {
            alignmentPeriod,
            perSeriesAligner: 'ALIGN_SUM',
            crossSeriesReducer: 'REDUCE_SUM'
          }
        ],
        comparison: 'COMPARISON_GT',
        thresholdValue: rateLimitThreshold,
        duration: '0s',
        trigger: { count: 1 }
      }
    });
  }

  if (conditions.length === 0) {
    throw new Error('至少必須啟用一項脈搏斷電條件（tokenThreshold > 0 或 rateLimitThreshold > 0）。');
  }

  const docLines = [
    'Managed by `antigravity-agent-platform` (1–3 min Pulse Kill-Switch).',
    `Target project: \`${projectId}\``,
    tokenThreshold > 0 ? `- Vertex AI token burst threshold: > ${tokenThreshold} tokens per ${alignmentPeriod}` : null,
    rateLimitThreshold > 0 ? `- Vertex AI HTTP 429 storm threshold: > ${rateLimitThreshold} responses per ${alignmentPeriod}` : null,
    '',
    'When opened, publishes a Cloud Monitoring v1.2 incident to `billing-kill-switch`, triggering `billing-kill-switch-fn` to unlink this project from billing.',
    'To pause before an intentional heavy batch run, disable this policy or run `monitoring-guard.mjs --disable`.'
  ].filter((line) => line !== null);

  return {
    displayName: `Antigravity Pulse Kill-Switch (${projectId})`,
    documentation: {
      content: docLines.join('\n'),
      mimeType: 'text/markdown'
    },
    userLabels: { ...MANAGED_USER_LABELS },
    combiner: 'OR',
    conditions,
    notificationChannels: [channelName],
    alertStrategy: {
      autoClose
    },
    enabled: Boolean(enabled)
  };
}

/**
 * 判斷 AlertPolicy 是否由本外掛建立管理
 */
export function isManagedPulsePolicy(policy) {
  const labels = policy?.userLabels || {};
  return (
    labels.managed_by === MANAGED_USER_LABELS.managed_by &&
    labels.guard_type === MANAGED_USER_LABELS.guard_type
  );
}

/**
 * 在既有通道清單中找出指向目標 Pub/Sub 主題的已啟用通道
 */
export function findMatchingPubSubChannel(channels = [], topicResourceName) {
  return (
    channels.find(
      (ch) =>
        ch &&
        ch.type === 'pubsub' &&
        ch.enabled !== false &&
        ch?.labels?.topic === topicResourceName
    ) || null
  );
}

/**
 * 解析命令列參數
 */
export function parseMonitoringCliArgs(argv) {
  const parsed = {};
  const targets = [];
  for (const arg of argv) {
    if (arg.startsWith('--target-projects=')) {
      targets.push(...parseProjectIdList(arg.slice('--target-projects='.length)));
    } else if (arg.startsWith('--target-project=')) {
      targets.push(...parseProjectIdList(arg.slice('--target-project='.length)));
    } else if (arg.startsWith('--control-project=')) {
      parsed.controlProjectId = arg.slice('--control-project='.length);
    } else if (arg.startsWith('--topic=')) {
      parsed.topicName = arg.slice('--topic='.length);
    } else if (arg.startsWith('--region=')) {
      parsed.region = arg.slice('--region='.length);
    } else if (arg.startsWith('--token-threshold=')) {
      parsed.tokenThreshold = arg.slice('--token-threshold='.length);
    } else if (arg.startsWith('--rate-limit-threshold=')) {
      parsed.rateLimitThreshold = arg.slice('--rate-limit-threshold='.length);
    } else if (arg.startsWith('--alignment-period=')) {
      parsed.alignmentPeriod = arg.slice('--alignment-period='.length);
    } else if (arg.startsWith('--auto-close=')) {
      parsed.autoClose = arg.slice('--auto-close='.length);
    } else if (arg === '--skip-function-check') {
      parsed.skipFunctionCheck = true;
    } else if (arg === '--list') {
      parsed.mode = 'list';
    } else if (arg === '--disable') {
      parsed.mode = 'disable';
    } else if (arg === '--enable') {
      parsed.mode = 'enable';
    } else if (arg === '--delete') {
      parsed.mode = 'delete';
    } else if (arg === '--json') {
      parsed.jsonOutput = true;
    }
  }
  if (targets.length > 0) {
    parsed.targetProjectIds = parseProjectIdList(targets);
  }
  return parsed;
}

/**
 * 共用 Cloud Monitoring v3 REST API 呼叫包裝
 */
async function callMonitoringApi({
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

async function listProjectResources({
  projectId,
  resourcePath,
  responseKey,
  accessToken,
  fetchImpl
}) {
  const items = [];
  let pageToken = '';
  do {
    const query = pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : '';
    const data = await callMonitoringApi({
      url: `${MONITORING_API_BASE}/projects/${encodeURIComponent(projectId)}/${resourcePath}${query}`,
      method: 'GET',
      accessToken,
      quotaProjectId: projectId,
      fetchImpl
    });
    if (Array.isArray(data[responseKey])) {
      items.push(...data[responseKey]);
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return items;
}

function resolveMonitoringContext({
  targetProjectIds = [],
  controlProjectId = '',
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

  if (resolvedTargets.length === 0) {
    return {
      ok: false,
      error: '未指定目標專案 ID，且 gcloud 尚未設定預設專案。請傳入 --target-projects=<PROJECT_1>,<PROJECT_2>。'
    };
  }

  const resolvedControl = String(controlProjectId || resolvedTargets[0]).trim();
  const tokenRes = getGcloudAccessToken(gcloud, execSyncImpl);
  if (!tokenRes.ok) {
    return { ok: false, error: tokenRes.error };
  }

  return {
    ok: true,
    gcloud,
    targetProjectIds: resolvedTargets,
    controlProjectId: resolvedControl,
    accessToken: tokenRes.token,
    execSyncImpl
  };
}

/**
 * 確認控制專案上的 billing-kill-switch-fn 已部署且與本地原始碼一致（支援 Monitoring Schema 1.2）
 */
function verifyKillSwitchFunctionReady({
  gcloud,
  controlProjectId,
  region,
  functionName,
  targetProjectIds,
  execSyncImpl,
  computeSourceHashImpl
}) {
  let desc;
  try {
    const raw = execSyncImpl(
      `${gcloud} functions describe ${functionName} --gen2 --region=${region} --project=${controlProjectId} --format=json`,
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }
    );
    desc = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      error: `控制專案 (${controlProjectId}) 尚未部署熔斷函式 (${functionName})。請先執行：node skills/setup-guard/scripts/setup-killswitch.mjs --deploy-function-only --target-projects=${targetProjectIds.join(',')} --control-project=${controlProjectId}`
    };
  }

  if (desc?.state !== 'ACTIVE') {
    return {
      ok: false,
      error: `控制專案 (${controlProjectId}) 的熔斷函式 (${functionName}) 狀態為 "${desc?.state || 'UNKNOWN'}"（非 ACTIVE），請先完成重新部署。`
    };
  }

  const envVars = desc?.serviceConfig?.environmentVariables || {};
  const localHash = computeSourceHashImpl();
  if (envVars.SOURCE_HASH !== localHash) {
    return {
      ok: false,
      error: `線上熔斷函式版本 (SOURCE_HASH=${envVars.SOURCE_HASH || '未設定'}) 與本地版本 (${localHash}) 不一致，舊版函式無法辨識 Cloud Monitoring Schema 1.2 警報。請先執行 setup-killswitch.mjs --deploy-function-only --redeploy-function --target-projects=${targetProjectIds.join(',')} --control-project=${controlProjectId} 更新函式。`
    };
  }

  const deployedTargets = parseProjectIdList(envVars.TARGET_PROJECT_IDS || envVars.TARGET_PROJECT_ID || '');
  const deployedSet = new Set(deployedTargets);
  const missingTargets = targetProjectIds.filter((pid) => !deployedSet.has(pid));
  if (missingTargets.length > 0) {
    return {
      ok: false,
      error: `線上熔斷函式的保護白名單 (${deployedTargets.join(', ') || '空'}) 未包含專案 [${missingTargets.join(', ')}]，警報觸發時將被白名單攔截。請先重新部署函式納入全部目標專案。`
    };
  }

  return { ok: true };
}

/**
 * 建立或更新 1–3 分鐘 Cloud Monitoring 脈搏斷電機制
 * 安全順序：驗證函式版本 -> 確認 Pub/Sub 主題 -> 對各目標專案啟用 Monitoring API -> 建立 Pub/Sub 通道（自動佈建服務代理）-> 授予主題 roles/pubsub.publisher -> 冪等建立/更新 AlertPolicy
 */
export async function setupMonitoringGuard({
  targetProjectIds = [],
  controlProjectId = '',
  topicName = 'billing-kill-switch',
  functionName = 'billing-kill-switch-fn',
  region = 'us-central1',
  tokenThreshold = DEFAULT_TOKEN_THRESHOLD_5M,
  rateLimitThreshold = DEFAULT_RATE_LIMIT_THRESHOLD_5M,
  alignmentPeriod = DEFAULT_ALIGNMENT_PERIOD,
  autoClose = DEFAULT_AUTO_CLOSE,
  skipFunctionCheck = false,
  deps = {}
} = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const computeSourceHashImpl = deps.computeSourceHashImpl ?? computeSourceHash;

  const parsedTokenThreshold = parseNonNegativeThreshold(tokenThreshold, DEFAULT_TOKEN_THRESHOLD_5M);
  if (parsedTokenThreshold === null) {
    const msg = `無效的詞元門檻值 (--token-threshold=${tokenThreshold})，請輸入非負整數（0 代表停用此條件）。`;
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, results: [] };
  }

  const parsedRateThreshold = parseNonNegativeThreshold(rateLimitThreshold, DEFAULT_RATE_LIMIT_THRESHOLD_5M);
  if (parsedRateThreshold === null) {
    const msg = `無效的 429 門檻值 (--rate-limit-threshold=${rateLimitThreshold})，請輸入非負整數（0 代表停用此條件）。`;
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, results: [] };
  }

  if (parsedTokenThreshold === 0 && parsedRateThreshold === 0) {
    const msg = '詞元門檻與 429 門檻不可同時為 0，至少須啟用一項脈搏斷電條件。';
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, results: [] };
  }

  const normalizedAlignment = normalizeDurationSeconds(alignmentPeriod, DEFAULT_ALIGNMENT_PERIOD, 60);
  if (!normalizedAlignment) {
    const msg = `無效的對齊視窗 (--alignment-period=${alignmentPeriod})，須至少 60s（例如 60s、300s）。`;
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, results: [] };
  }

  const normalizedAutoClose = normalizeDurationSeconds(autoClose, DEFAULT_AUTO_CLOSE, 1800);
  if (!normalizedAutoClose) {
    const msg = `無效的自動關閉時間 (--auto-close=${autoClose})，Cloud Monitoring 規定最短為 1800s（30 分鐘）。`;
    console.error(`❌ ${msg}`);
    return { ok: false, error: msg, results: [] };
  }

  const ctx = resolveMonitoringContext({ targetProjectIds, controlProjectId, deps });
  if (!ctx.ok) {
    console.error(`❌ ${ctx.error}`);
    return { ok: false, error: ctx.error, results: [] };
  }

  if (!skipFunctionCheck) {
    const fnCheck = verifyKillSwitchFunctionReady({
      gcloud: ctx.gcloud,
      controlProjectId: ctx.controlProjectId,
      region,
      functionName,
      targetProjectIds: ctx.targetProjectIds,
      execSyncImpl: ctx.execSyncImpl,
      computeSourceHashImpl
    });
    if (!fnCheck.ok) {
      console.error(`❌ ${fnCheck.error}`);
      return { ok: false, error: fnCheck.error, results: [] };
    }
  }

  const fullTopic = `projects/${ctx.controlProjectId}/topics/${topicName}`;

  // 確保控制專案已啟用 pubsub.googleapis.com 並建立主題
  try {
    ctx.execSyncImpl(`${ctx.gcloud} services enable pubsub.googleapis.com --project=${ctx.controlProjectId} --quiet`, {
      stdio: 'ignore',
      windowsHide: true
    });
  } catch (e) {}

  try {
    ctx.execSyncImpl(`${ctx.gcloud} pubsub topics describe ${topicName} --project=${ctx.controlProjectId}`, {
      stdio: 'ignore',
      windowsHide: true
    });
  } catch {
    try {
      ctx.execSyncImpl(`${ctx.gcloud} pubsub topics create ${topicName} --project=${ctx.controlProjectId} --quiet`, {
        stdio: 'inherit',
        windowsHide: true
      });
    } catch (err) {
      const msg = `建立 Pub/Sub 主題 (${fullTopic}) 失敗：${summarizeGcloudError(extractExecErrorOutput(err))}`;
      console.error(`❌ ${msg}`);
      return { ok: false, error: msg, results: [] };
    }
  }

  console.log(`ℹ️ ${MONITORING_PRICING_NOTICE}`);

  const results = [];
  let hadErrors = false;

  for (const pid of ctx.targetProjectIds) {
    try {
      // 1. 啟用目標專案的 Cloud Monitoring API
      ctx.execSyncImpl(`${ctx.gcloud} services enable monitoring.googleapis.com --project=${pid} --quiet`, {
        stdio: 'ignore',
        windowsHide: true
      });

      // 2. 取得目標專案編號（用以組合 gcp-sa-monitoring-notification 服務代理）
      const projectNumber = ctx
        .execSyncImpl(`${ctx.gcloud} projects describe ${pid} --format="value(projectNumber)"`, {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        })
        .trim();
      if (!projectNumber) {
        throw new Error(`無法取得專案 (${pid}) 的專案編號。`);
      }

      // 3. 先建立或重用 Pub/Sub Notification Channel（首次建立會自動觸發佈建 gcp-sa-monitoring-notification 服務代理）
      const existingChannels = await listProjectResources({
        projectId: pid,
        resourcePath: 'notificationChannels',
        responseKey: 'notificationChannels',
        accessToken: ctx.accessToken,
        fetchImpl
      });
      let channel = findMatchingPubSubChannel(existingChannels, fullTopic);
      let channelAction = 'reused';
      if (!channel) {
        channel = await callMonitoringApi({
          url: `${MONITORING_API_BASE}/projects/${encodeURIComponent(pid)}/notificationChannels`,
          method: 'POST',
          accessToken: ctx.accessToken,
          quotaProjectId: pid,
          body: buildPubSubChannelPayload({ topicResourceName: fullTopic }),
          fetchImpl
        });
        channelAction = 'created';
      }

      // 4. 授予該專案 Cloud Monitoring 服務代理對控制專案主題的 roles/pubsub.publisher
      const monitoringSa = buildMonitoringServiceAgentEmail(projectNumber);
      try {
        ctx.execSyncImpl(
          `${ctx.gcloud} pubsub topics add-iam-policy-binding ${topicName} --project=${ctx.controlProjectId} --member="serviceAccount:${monitoringSa}" --role="roles/pubsub.publisher" --quiet`,
          { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
        );
      } catch (err) {
        const summary = summarizeGcloudError(extractExecErrorOutput(err));
        throw new Error(
          `無法授予 ${monitoringSa} 主題 (${fullTopic}) roles/pubsub.publisher（警報將無法送達熔斷函式）：${summary || '未知錯誤'}`
        );
      }

      // 5. 冪等建立或更新受管的 Pulse AlertPolicy
      const existingPolicies = await listProjectResources({
        projectId: pid,
        resourcePath: 'alertPolicies',
        responseKey: 'alertPolicies',
        accessToken: ctx.accessToken,
        fetchImpl
      });
      const managedPolicy = existingPolicies.find(isManagedPulsePolicy);
      const policyPayload = buildPulseAlertPolicyPayload({
        projectId: pid,
        channelName: channel.name,
        tokenThreshold: parsedTokenThreshold,
        rateLimitThreshold: parsedRateThreshold,
        alignmentPeriod: normalizedAlignment,
        autoClose: normalizedAutoClose,
        enabled: true
      });

      let savedPolicy;
      let policyAction;
      if (managedPolicy?.name) {
        savedPolicy = await callMonitoringApi({
          url: `${MONITORING_API_BASE}/${managedPolicy.name}?updateMask=displayName,documentation,userLabels,combiner,conditions,notificationChannels,alertStrategy,enabled`,
          method: 'PATCH',
          accessToken: ctx.accessToken,
          quotaProjectId: pid,
          body: {
            name: managedPolicy.name,
            ...policyPayload
          },
          fetchImpl
        });
        policyAction = 'updated';
      } else {
        savedPolicy = await callMonitoringApi({
          url: `${MONITORING_API_BASE}/projects/${encodeURIComponent(pid)}/alertPolicies`,
          method: 'POST',
          accessToken: ctx.accessToken,
          quotaProjectId: pid,
          body: policyPayload,
          fetchImpl
        });
        policyAction = 'created';
      }

      console.log(
        `✅ 專案 (${pid}) 1–3 分鐘脈搏斷電已就緒 (${policyAction})：詞元>${parsedTokenThreshold} / 429>${parsedRateThreshold}（每 ${normalizedAlignment}）-> ${fullTopic}`
      );
      const labelSync = await syncProjectGuardLabelsAsync({
        gcloud: ctx.gcloud,
        projectId: pid,
        labels: buildGuardLabelUpdates({ pulseGuard: 'active' }),
        accessToken: ctx.accessToken,
        quotaProjectId: pid,
        execSyncImpl: ctx.execSyncImpl,
        fetchImpl
      });
      results.push({
        projectId: pid,
        channelName: channel.name,
        channelAction,
        policyName: savedPolicy?.name || managedPolicy?.name || '',
        policyAction,
        monitoringServiceAgent: monitoringSa,
        labelSync
      });
    } catch (err) {
      hadErrors = true;
      console.error(`❌ 專案 (${pid}) 設定脈搏斷電失敗：${err.message}`);
      results.push({ projectId: pid, policyAction: 'failed', error: err.message });
    }
  }

  return { ok: !hadErrors, topic: fullTopic, results };
}

/**
 * 列出目標專案中受本外掛管理的脈搏斷電警報規則
 */
export async function listMonitoringGuards({ targetProjectIds = [], deps = {} } = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const ctx = resolveMonitoringContext({ targetProjectIds, deps });
  if (!ctx.ok) {
    console.error(`❌ ${ctx.error}`);
    return { ok: false, error: ctx.error, policies: [] };
  }

  const policies = [];
  let hadErrors = false;
  for (const pid of ctx.targetProjectIds) {
    try {
      const list = await listProjectResources({
        projectId: pid,
        resourcePath: 'alertPolicies',
        responseKey: 'alertPolicies',
        accessToken: ctx.accessToken,
        fetchImpl
      });
      for (const p of list.filter(isManagedPulsePolicy)) {
        policies.push({
          projectId: pid,
          name: p.name,
          displayName: p.displayName || '',
          enabled: p.enabled !== false,
          conditions: (p.conditions || []).map((c) => c.displayName || '')
        });
      }
    } catch (err) {
      hadErrors = true;
      console.error(`❌ 查詢專案 (${pid}) 脈搏斷電規則失敗：${err.message}`);
    }
  }

  return { ok: !hadErrors, policies };
}

/**
 * 啟用或暫停目標專案中的受管脈搏斷電警報（例如執行重度合法批次前暫停，或復原後重啟）
 */
export async function setMonitoringGuardsEnabled({ targetProjectIds = [], enabled = false, deps = {} } = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const ctx = resolveMonitoringContext({ targetProjectIds, deps });
  if (!ctx.ok) {
    console.error(`❌ ${ctx.error}`);
    return { ok: false, error: ctx.error, updated: [] };
  }

  const updated = [];
  const labelSyncs = [];
  let hadErrors = false;
  for (const pid of ctx.targetProjectIds) {
    try {
      const list = await listProjectResources({
        projectId: pid,
        resourcePath: 'alertPolicies',
        responseKey: 'alertPolicies',
        accessToken: ctx.accessToken,
        fetchImpl
      });
      const managed = list.filter(isManagedPulsePolicy);
      if (managed.length === 0) {
        console.log(`ℹ️ 專案 (${pid}) 目前無受管的脈搏斷電警報規則。`);
        continue;
      }
      for (const p of managed) {
        await callMonitoringApi({
          url: `${MONITORING_API_BASE}/${p.name}?updateMask=enabled`,
          method: 'PATCH',
          accessToken: ctx.accessToken,
          quotaProjectId: pid,
          body: { name: p.name, enabled: Boolean(enabled) },
          fetchImpl
        });
        console.log(`✅ 已${enabled ? '啟用' : '暫停'}脈搏斷電警報：${p.displayName || p.name}`);
        updated.push({ projectId: pid, name: p.name, enabled: Boolean(enabled) });
      }
      labelSyncs.push(
        await syncProjectGuardLabelsAsync({
          gcloud: ctx.gcloud,
          projectId: pid,
          labels: buildGuardLabelUpdates({ pulseGuard: enabled ? 'active' : 'paused' }),
          accessToken: ctx.accessToken,
          quotaProjectId: pid,
          execSyncImpl: ctx.execSyncImpl,
          fetchImpl
        })
      );
    } catch (err) {
      hadErrors = true;
      console.error(`❌ ${enabled ? '啟用' : '暫停'}專案 (${pid}) 脈搏斷電警報失敗：${err.message}`);
    }
  }

  return { ok: !hadErrors, updated, labelSyncs };
}

/**
 * 刪除目標專案中受本外掛管理的脈搏斷電警報規則
 */
export async function deleteMonitoringGuards({ targetProjectIds = [], deps = {} } = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const ctx = resolveMonitoringContext({ targetProjectIds, deps });
  if (!ctx.ok) {
    console.error(`❌ ${ctx.error}`);
    return { ok: false, error: ctx.error, deleted: [] };
  }

  const deleted = [];
  const labelSyncs = [];
  let hadErrors = false;
  for (const pid of ctx.targetProjectIds) {
    try {
      const list = await listProjectResources({
        projectId: pid,
        resourcePath: 'alertPolicies',
        responseKey: 'alertPolicies',
        accessToken: ctx.accessToken,
        fetchImpl
      });
      const managed = list.filter(isManagedPulsePolicy);
      if (managed.length === 0) {
        console.log(`ℹ️ 專案 (${pid}) 目前無受管的脈搏斷電警報規則可刪除。`);
        continue;
      }
      for (const p of managed) {
        await callMonitoringApi({
          url: `${MONITORING_API_BASE}/${p.name}`,
          method: 'DELETE',
          accessToken: ctx.accessToken,
          quotaProjectId: pid,
          fetchImpl
        });
        console.log(`✅ 已刪除脈搏斷電警報：${p.displayName || p.name}`);
        deleted.push({ projectId: pid, name: p.name });
      }
      labelSyncs.push(
        await syncProjectGuardLabelsAsync({
          gcloud: ctx.gcloud,
          projectId: pid,
          labels: buildGuardLabelUpdates({ pulseGuard: 'off' }),
          accessToken: ctx.accessToken,
          quotaProjectId: pid,
          execSyncImpl: ctx.execSyncImpl,
          fetchImpl
        })
      );
    } catch (err) {
      hadErrors = true;
      console.error(`❌ 刪除專案 (${pid}) 脈搏斷電警報失敗：${err.message}`);
    }
  }

  return { ok: !hadErrors, deleted, labelSyncs };
}

export async function runMonitoringGuardCli(argv = process.argv.slice(2), deps = {}) {
  const opts = parseMonitoringCliArgs(argv);
  let res;
  if (opts.mode === 'list') {
    res = await listMonitoringGuards({ ...opts, deps });
    if (opts.jsonOutput) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      if (res.policies.length === 0) {
        console.log('ℹ️ 指定專案目前未設定任何 1–3 分鐘脈搏斷電警報規則。');
      } else {
        console.log(`📋 偵測到 ${res.policies.length} 條 1–3 分鐘脈搏斷電警報規則：`);
        for (const p of res.policies) {
          console.log(`  - [${p.enabled ? 'ENABLED' : 'DISABLED'}] ${p.projectId}: ${p.displayName || p.name} (${p.conditions.join(' | ')})`);
        }
      }
    }
  } else if (opts.mode === 'disable') {
    res = await setMonitoringGuardsEnabled({ ...opts, enabled: false, deps });
    if (opts.jsonOutput) console.log(JSON.stringify(res, null, 2));
  } else if (opts.mode === 'enable') {
    res = await setMonitoringGuardsEnabled({ ...opts, enabled: true, deps });
    if (opts.jsonOutput) console.log(JSON.stringify(res, null, 2));
  } else if (opts.mode === 'delete') {
    res = await deleteMonitoringGuards({ ...opts, deps });
    if (opts.jsonOutput) console.log(JSON.stringify(res, null, 2));
  } else {
    res = await setupMonitoringGuard({ ...opts, deps });
    if (opts.jsonOutput) console.log(JSON.stringify(res, null, 2));
  }

  return Boolean(res?.ok);
}

if (process.argv[1] && process.argv[1].endsWith('monitoring-guard.mjs')) {
  runMonitoringGuardCli().then((ok) => {
    if (!ok) process.exitCode = 1;
  });
}

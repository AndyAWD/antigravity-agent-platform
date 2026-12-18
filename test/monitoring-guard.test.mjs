import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ALIGNMENT_PERIOD,
  DEFAULT_AUTO_CLOSE,
  DEFAULT_RATE_LIMIT_THRESHOLD_5M,
  DEFAULT_TOKEN_THRESHOLD_5M,
  MANAGED_USER_LABELS,
  buildMonitoringServiceAgentEmail,
  buildPubSubChannelPayload,
  buildPulseAlertPolicyPayload,
  deleteMonitoringGuards,
  findMatchingPubSubChannel,
  isManagedPulsePolicy,
  listMonitoringGuards,
  normalizeDurationSeconds,
  parseMonitoringCliArgs,
  setMonitoringGuardsEnabled,
  setupMonitoringGuard
} from '../skills/setup-guard/scripts/monitoring-guard.mjs';

function createMockFetchResponse({ ok = true, status = 200, body = {} } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok,
    status,
    async text() {
      return raw;
    }
  };
}

function createReadyDeps({ execSyncImpl, fetchImpl, sourceHash = 'hash12345678' }) {
  return {
    detectGcloudImpl: () => ({
      installed: true,
      runnable: true,
      path: '/opt/homebrew/bin/gcloud',
      configDir: '/Users/test/.config/gcloud',
      configAccessBlocked: false,
      error: ''
    }),
    computeSourceHashImpl: () => sourceHash,
    execSyncImpl,
    fetchImpl
  };
}

test('buildMonitoringServiceAgentEmail, buildPubSubChannelPayload 與 buildPulseAlertPolicyPayload: 應符合 Cloud Monitoring v3 與 REDUCE_SUM 規格', () => {
  assert.equal(
    buildMonitoringServiceAgentEmail('7310654404'),
    'service-7310654404@gcp-sa-monitoring-notification.iam.gserviceaccount.com'
  );

  const channel = buildPubSubChannelPayload({
    topicResourceName: 'projects/ctrl-proj/topics/billing-kill-switch'
  });
  assert.equal(channel.type, 'pubsub');
  assert.equal(channel.labels.topic, 'projects/ctrl-proj/topics/billing-kill-switch');
  assert.equal(channel.enabled, true);

  const policy = buildPulseAlertPolicyPayload({
    projectId: 'app-proj',
    channelName: 'projects/app-proj/notificationChannels/ch-1'
  });
  assert.equal(policy.combiner, 'OR');
  assert.equal(policy.enabled, true);
  assert.deepEqual(policy.userLabels, MANAGED_USER_LABELS);
  assert.deepEqual(policy.notificationChannels, ['projects/app-proj/notificationChannels/ch-1']);
  assert.deepEqual(policy.alertStrategy, { autoClose: DEFAULT_AUTO_CLOSE });
  assert.equal(policy.conditions.length, 2);

  const tokenCond = policy.conditions[0].conditionThreshold;
  assert.match(tokenCond.filter, /aiplatform\.googleapis\.com\/publisher\/online_serving\/token_count/);
  assert.match(tokenCond.filter, /aiplatform\.googleapis\.com\/PublisherModel/);
  assert.equal(tokenCond.thresholdValue, DEFAULT_TOKEN_THRESHOLD_5M);
  assert.deepEqual(tokenCond.aggregations, [
    {
      alignmentPeriod: DEFAULT_ALIGNMENT_PERIOD,
      perSeriesAligner: 'ALIGN_SUM',
      crossSeriesReducer: 'REDUCE_SUM'
    }
  ]);

  const rateCond = policy.conditions[1].conditionThreshold;
  assert.match(rateCond.filter, /serviceruntime\.googleapis\.com\/api\/request_count/);
  assert.match(rateCond.filter, /resource\.type="consumed_api"/);
  assert.match(rateCond.filter, /resource\.labels\.service="aiplatform\.googleapis\.com"/);
  assert.match(rateCond.filter, /metric\.labels\.response_code="429"/);
  assert.equal(rateCond.thresholdValue, DEFAULT_RATE_LIMIT_THRESHOLD_5M);
  assert.deepEqual(rateCond.aggregations, [
    {
      alignmentPeriod: DEFAULT_ALIGNMENT_PERIOD,
      perSeriesAligner: 'ALIGN_SUM',
      crossSeriesReducer: 'REDUCE_SUM'
    }
  ]);

  assert.throws(() =>
    buildPulseAlertPolicyPayload({
      projectId: 'app-proj',
      channelName: 'projects/app-proj/notificationChannels/ch-1',
      tokenThreshold: 0,
      rateLimitThreshold: 0
    })
  );

  assert.equal(normalizeDurationSeconds('5m', '300s', 60), '300s');
  assert.equal(normalizeDurationSeconds('30s', '300s', 60), null);
  assert.equal(isManagedPulsePolicy(policy), true);
  assert.equal(isManagedPulsePolicy({ userLabels: { managed_by: 'other' } }), false);
  assert.equal(findMatchingPubSubChannel([channel], 'projects/ctrl-proj/topics/billing-kill-switch'), channel);
});

test('parseMonitoringCliArgs: 應正確解析門檻、視窗與操作模式旗標', () => {
  const args = parseMonitoringCliArgs([
    '--target-projects=p1,p2',
    '--control-project=ctrl',
    '--token-threshold=1000000',
    '--rate-limit-threshold=25',
    '--alignment-period=120s',
    '--disable',
    '--skip-function-check'
  ]);
  assert.deepEqual(args.targetProjectIds, ['p1', 'p2']);
  assert.equal(args.controlProjectId, 'ctrl');
  assert.equal(args.tokenThreshold, '1000000');
  assert.equal(args.rateLimitThreshold, '25');
  assert.equal(args.alignmentPeriod, '120s');
  assert.equal(args.mode, 'disable');
  assert.equal(args.skipFunctionCheck, true);
});

test('setupMonitoringGuard 端到端: 先建通道再綁定 gcp-sa-monitoring-notification 發布權限，並冪等更新既有規則', async () => {
  const events = [];
  const execSyncImpl = (cmd) => {
    events.push(`CMD:${cmd}`);
    if (cmd.includes('auth print-access-token')) return 'mock-access-token\n';
    if (cmd.includes('functions describe')) {
      return JSON.stringify({
        state: 'ACTIVE',
        serviceConfig: {
          environmentVariables: {
            TARGET_PROJECT_IDS: 'proj-a+proj-b',
            SOURCE_HASH: 'hash12345678'
          }
        }
      });
    }
    if (cmd.includes('projects describe proj-a')) return '111111\n';
    if (cmd.includes('projects describe proj-b')) return '222222\n';
    return '';
  };

  const fetchImpl = async (url, init) => {
    events.push(`HTTP:${init.method}:${url}`);
    if (url.includes('/projects/proj-a/notificationChannels') && init.method === 'GET') {
      return createMockFetchResponse({ body: { notificationChannels: [] } });
    }
    if (url.includes('/projects/proj-a/notificationChannels') && init.method === 'POST') {
      return createMockFetchResponse({ body: { name: 'projects/proj-a/notificationChannels/ch-a' } });
    }
    if (url.includes('/projects/proj-a/alertPolicies') && init.method === 'GET') {
      return createMockFetchResponse({ body: { alertPolicies: [] } });
    }
    if (url.includes('/projects/proj-a/alertPolicies') && init.method === 'POST') {
      return createMockFetchResponse({ body: { name: 'projects/proj-a/alertPolicies/pol-a' } });
    }
    // proj-b: 通道與規則都已存在 -> 應重用通道並走 PATCH 更新規則
    if (url.includes('/projects/proj-b/notificationChannels') && init.method === 'GET') {
      return createMockFetchResponse({
        body: {
          notificationChannels: [
            {
              name: 'projects/proj-b/notificationChannels/ch-b-existing',
              type: 'pubsub',
              enabled: true,
              labels: { topic: 'projects/proj-a/topics/billing-kill-switch' }
            }
          ]
        }
      });
    }
    if (url.includes('/projects/proj-b/alertPolicies') && init.method === 'GET') {
      return createMockFetchResponse({
        body: {
          alertPolicies: [
            {
              name: 'projects/proj-b/alertPolicies/pol-b-existing',
              userLabels: { ...MANAGED_USER_LABELS }
            }
          ]
        }
      });
    }
    if (url.includes('/projects/proj-b/alertPolicies/pol-b-existing') && init.method === 'PATCH') {
      return createMockFetchResponse({ body: { name: 'projects/proj-b/alertPolicies/pol-b-existing' } });
    }
    return createMockFetchResponse({ body: {} });
  };

  const res = await setupMonitoringGuard({
    targetProjectIds: ['proj-a', 'proj-b'],
    controlProjectId: 'proj-a',
    deps: createReadyDeps({ execSyncImpl, fetchImpl })
  });

  assert.equal(res.ok, true);
  assert.equal(res.results.length, 2);
  assert.equal(res.results[0].channelAction, 'created');
  assert.equal(res.results[0].policyAction, 'created');
  assert.equal(res.results[1].channelAction, 'reused');
  assert.equal(res.results[1].policyAction, 'updated');

  // 驗證安全順序：proj-a 必須先 POST 建立通道（自動佈建服務代理），再綁定 IAM publisher，最後才 POST AlertPolicy
  const chCreateIdx = events.findIndex((e) => e.includes('HTTP:POST:') && e.includes('/projects/proj-a/notificationChannels'));
  const iamBindIdx = events.findIndex(
    (e) => e.includes('pubsub topics add-iam-policy-binding') && e.includes('service-111111@gcp-sa-monitoring-notification.iam.gserviceaccount.com')
  );
  const policyCreateIdx = events.findIndex((e) => e.includes('HTTP:POST:') && e.includes('/projects/proj-a/alertPolicies'));
  assert.ok(chCreateIdx >= 0 && iamBindIdx >= 0 && policyCreateIdx >= 0);
  assert.ok(chCreateIdx < iamBindIdx, '必須先建立 Pub/Sub 通道以觸發服務代理佈建，再綁定主題發布 IAM');
  assert.ok(iamBindIdx < policyCreateIdx, '必須確認主題發布權限綁定成功後，才建立 AlertPolicy');
});

test('setupMonitoringGuard 邊界防呆: 線上函式版本過舊或缺少目標專案時應拒絕建立脈搏警報', async () => {
  const execSyncImpl = (cmd) => {
    if (cmd.includes('auth print-access-token')) return 'mock-token\n';
    if (cmd.includes('functions describe')) {
      return JSON.stringify({
        state: 'ACTIVE',
        serviceConfig: {
          environmentVariables: {
            TARGET_PROJECT_IDS: 'proj-a',
            SOURCE_HASH: 'oldhash00000'
          }
        }
      });
    }
    return '';
  };

  let httpCalled = 0;
  const res = await setupMonitoringGuard({
    targetProjectIds: ['proj-a'],
    controlProjectId: 'proj-a',
    deps: createReadyDeps({
      execSyncImpl,
      fetchImpl: async () => {
        httpCalled += 1;
        return createMockFetchResponse();
      }
    })
  });

  assert.equal(res.ok, false);
  assert.match(res.error, /SOURCE_HASH/);
  assert.equal(httpCalled, 0);
});

test('listMonitoringGuards, setMonitoringGuardsEnabled 與 deleteMonitoringGuards: 僅操作受管規則且絕不誤動使用者自建警報', async () => {
  const execSyncImpl = (cmd) => {
    if (cmd.includes('auth print-access-token')) return 'mock-token\n';
    return '';
  };

  const samplePolicies = [
    {
      name: 'projects/proj-a/alertPolicies/user-custom-cpu',
      displayName: 'User CPU Alert',
      enabled: true,
      userLabels: { team: 'ops' },
      conditions: [{ displayName: 'High CPU' }]
    },
    {
      name: 'projects/proj-a/alertPolicies/managed-pulse',
      displayName: 'Antigravity Pulse Kill-Switch (proj-a)',
      enabled: true,
      userLabels: { ...MANAGED_USER_LABELS },
      conditions: [{ displayName: 'Vertex AI Token Burst' }]
    }
  ];

  // 1. list 只回傳受管規則
  const listRes = await listMonitoringGuards({
    targetProjectIds: ['proj-a'],
    deps: createReadyDeps({
      execSyncImpl,
      fetchImpl: async () => createMockFetchResponse({ body: { alertPolicies: samplePolicies } })
    })
  });
  assert.equal(listRes.ok, true);
  assert.equal(listRes.policies.length, 1);
  assert.equal(listRes.policies[0].name, 'projects/proj-a/alertPolicies/managed-pulse');

  // 2. disable 只對受管規則發送 PATCH ?updateMask=enabled
  const patchCalls = [];
  const disableRes = await setMonitoringGuardsEnabled({
    targetProjectIds: ['proj-a'],
    enabled: false,
    deps: createReadyDeps({
      execSyncImpl,
      fetchImpl: async (url, init) => {
        if (url.includes('cloudresourcemanager.googleapis.com')) {
          return createMockFetchResponse({ body: { labels: {}, done: true } });
        }
        if (init.method === 'GET') {
          return createMockFetchResponse({ body: { alertPolicies: samplePolicies } });
        }
        patchCalls.push({ url, method: init.method, body: JSON.parse(init.body) });
        return createMockFetchResponse({ body: {} });
      }
    })
  });
  assert.equal(disableRes.ok, true);
  assert.equal(patchCalls.length, 1);
  assert.match(patchCalls[0].url, /managed-pulse\?updateMask=enabled$/);
  assert.deepEqual(patchCalls[0].body, {
    name: 'projects/proj-a/alertPolicies/managed-pulse',
    enabled: false
  });

  // 3. delete 只刪除受管規則，絕不動 user-custom-cpu
  const deleteCalls = [];
  const deleteRes = await deleteMonitoringGuards({
    targetProjectIds: ['proj-a'],
    deps: createReadyDeps({
      execSyncImpl,
      fetchImpl: async (url, init) => {
        if (url.includes('cloudresourcemanager.googleapis.com')) {
          return createMockFetchResponse({ body: { labels: {}, done: true } });
        }
        if (init.method === 'GET') {
          return createMockFetchResponse({ body: { alertPolicies: samplePolicies } });
        }
        deleteCalls.push({ url, method: init.method });
        return createMockFetchResponse({ body: {} });
      }
    })
  });
  assert.equal(deleteRes.ok, true);
  assert.equal(deleteCalls.length, 1);
  assert.match(deleteCalls[0].url, /managed-pulse$/);
});

test('monitoring-guard 專案標籤同步: setup 寫 active、disable 寫 paused、enable 寫 active、delete 寫 off 且標籤失敗不阻斷主流程', async () => {
  const execSyncImpl = (cmd) => {
    if (cmd.includes('auth print-access-token')) return 'mock-token\n';
    if (cmd.includes('functions describe')) {
      return JSON.stringify({
        state: 'ACTIVE',
        serviceConfig: {
          environmentVariables: { TARGET_PROJECT_IDS: 'proj-a', SOURCE_HASH: 'hash12345678' }
        }
      });
    }
    if (cmd.includes('projects describe proj-a')) return '111111\n';
    return '';
  };

  const managedPolicies = [
    {
      name: 'projects/proj-a/alertPolicies/managed-pulse',
      displayName: 'Antigravity Pulse Kill-Switch (proj-a)',
      enabled: true,
      userLabels: { ...MANAGED_USER_LABELS }
    }
  ];

  // 1. setup 成功應在建立警報後透過 REST API v3 同步 agy_pulse_guard=active
  const setupLabelPatches = [];
  const setupRes = await setupMonitoringGuard({
    targetProjectIds: ['proj-a'],
    controlProjectId: 'proj-a',
    deps: createReadyDeps({
      execSyncImpl,
      fetchImpl: async (url, init) => {
        if (url.includes('cloudresourcemanager.googleapis.com')) {
          if (init.method === 'GET') return createMockFetchResponse({ body: { labels: { env: 'dev' } } });
          setupLabelPatches.push(JSON.parse(init.body));
          return createMockFetchResponse({ body: { done: true } });
        }
        if (url.includes('/notificationChannels') && init.method === 'GET') {
          return createMockFetchResponse({ body: { notificationChannels: [] } });
        }
        if (url.includes('/notificationChannels') && init.method === 'POST') {
          return createMockFetchResponse({ body: { name: 'projects/proj-a/notificationChannels/ch-1' } });
        }
        if (url.includes('/alertPolicies') && init.method === 'GET') {
          return createMockFetchResponse({ body: { alertPolicies: [] } });
        }
        return createMockFetchResponse({ body: { name: 'projects/proj-a/alertPolicies/managed-pulse' } });
      }
    })
  });
  assert.equal(setupRes.ok, true);
  assert.equal(setupRes.results[0].labelSync.ok, true);
  assert.equal(setupLabelPatches.length, 1);
  assert.deepEqual(setupLabelPatches[0].labels, {
    env: 'dev',
    agy_managed: 'true',
    agy_pulse_guard: 'active'
  });

  // 2. disable -> paused；enable -> active；delete -> off
  function makePolicyFetch() {
    const labelPatches = [];
    const fetchImpl = async (url, init) => {
      if (url.includes('cloudresourcemanager.googleapis.com')) {
        if (init.method === 'GET') return createMockFetchResponse({ body: { labels: {} } });
        labelPatches.push(JSON.parse(init.body));
        return createMockFetchResponse({ body: { done: true } });
      }
      return init.method === 'GET'
        ? createMockFetchResponse({ body: { alertPolicies: managedPolicies } })
        : createMockFetchResponse({ body: {} });
    };
    return { fetchImpl, labelPatches };
  }

  const dis = makePolicyFetch();
  const disableRes = await setMonitoringGuardsEnabled({
    targetProjectIds: ['proj-a'],
    enabled: false,
    deps: createReadyDeps({ execSyncImpl, fetchImpl: dis.fetchImpl })
  });
  assert.equal(disableRes.ok, true);
  assert.equal(dis.labelPatches[0].labels.agy_pulse_guard, 'paused');

  const en = makePolicyFetch();
  const enableRes = await setMonitoringGuardsEnabled({
    targetProjectIds: ['proj-a'],
    enabled: true,
    deps: createReadyDeps({ execSyncImpl, fetchImpl: en.fetchImpl })
  });
  assert.equal(enableRes.ok, true);
  assert.equal(en.labelPatches[0].labels.agy_pulse_guard, 'active');

  const del = makePolicyFetch();
  const deleteRes = await deleteMonitoringGuards({
    targetProjectIds: ['proj-a'],
    deps: createReadyDeps({ execSyncImpl, fetchImpl: del.fetchImpl })
  });
  assert.equal(deleteRes.ok, true);
  assert.equal(del.labelPatches[0].labels.agy_pulse_guard, 'off');

  // 3. Resource Manager PATCH 失敗時不應阻斷主流程
  const permDeniedRes = await deleteMonitoringGuards({
    targetProjectIds: ['proj-a'],
    deps: createReadyDeps({
      execSyncImpl,
      fetchImpl: async (url, init) => {
        if (url.includes('cloudresourcemanager.googleapis.com')) {
          return createMockFetchResponse({
            ok: false,
            status: 403,
            body: { error: { status: 'PERMISSION_DENIED', message: 'no update permission' } }
          });
        }
        return init.method === 'GET'
          ? createMockFetchResponse({ body: { alertPolicies: managedPolicies } })
          : createMockFetchResponse({ body: {} });
      }
    })
  });
  assert.equal(permDeniedRes.ok, true);
  assert.equal(permDeniedRes.labelSyncs[0].ok, false);
});

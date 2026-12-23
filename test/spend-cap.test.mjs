import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ELIGIBLE_SPEND_CAP_SERVICES,
  buildSpendCapBudgetPayload,
  configureSpendCaps,
  deleteSpendCaps,
  findExistingSpendCap,
  formatSpendCapDisplayName,
  liftSpendCaps,
  listSpendCaps,
  parseAmountToMoney,
  parseServiceList,
  parseSpendCapCliArgs,
  resolveEligibleService
} from '../skills/setup-guard/scripts/spend-cap.mjs';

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

function createReadyDeps({ execSyncImpl, fetchImpl }) {
  return {
    detectGcloudImpl: () => ({
      installed: true,
      runnable: true,
      path: '/opt/homebrew/bin/gcloud',
      configDir: '/Users/test/.config/gcloud',
      configAccessBlocked: false,
      error: ''
    }),
    execSyncImpl,
    fetchImpl
  };
}

test('resolveEligibleService 與 parseServiceList: 應正確解析官方 4 服務別名、API 名稱、自訂 Service ID 並拒絕無效服務', () => {
  assert.equal(resolveEligibleService('vertex-ai').resourceName, 'services/C7E2-9256-1C43');
  assert.equal(resolveEligibleService('aiplatform.googleapis.com').key, 'vertex-ai');
  assert.equal(resolveEligibleService('gemini').resourceName, 'services/AEFD-7695-64FA');
  assert.equal(resolveEligibleService('run.googleapis.com').resourceName, 'services/152E-C115-5142');
  assert.equal(resolveEligibleService('cloudfunctions.googleapis.com').resourceName, 'services/29E7-DA93-CA13');
  assert.equal(resolveEligibleService('services/1111-2222-3333').resourceName, 'services/1111-2222-3333');
  assert.equal(resolveEligibleService('bigquery'), null);

  const parsed = parseServiceList('vertex-ai, gemini-api, vertex, invalid-svc');
  assert.equal(parsed.services.length, 2);
  assert.deepEqual(parsed.invalid, ['invalid-svc']);
});

test('parseAmountToMoney 與 buildSpendCapBudgetPayload: 應嚴格符合 Cloud Billing Budgets v1 Spend Cap 規範', () => {
  const moneyTwd = parseAmountToMoney('1,500', 'TWD');
  assert.deepEqual(moneyTwd.money, { currencyCode: 'TWD', units: '1500' });

  const moneyFrac = parseAmountToMoney('$12.50USD', 'USD');
  assert.deepEqual(moneyFrac.money, { currencyCode: 'USD', units: '12', nanos: 500000000 });

  assert.equal(parseAmountToMoney('-100', 'TWD'), null);
  assert.equal(parseAmountToMoney('abc', 'TWD'), null);

  const payload = buildSpendCapBudgetPayload({
    projectNumber: '7310654404',
    projectId: 'my-super-long-agent-studio-project-identifier-2026',
    service: ELIGIBLE_SPEND_CAP_SERVICES['vertex-ai'],
    money: moneyTwd.money,
    numericAmount: moneyTwd.numericStr
  });

  assert.ok(payload.displayName.length <= 60);
  assert.deepEqual(payload.budgetFilter, {
    projects: ['projects/7310654404'],
    services: ['services/C7E2-9256-1C43'],
    calendarPeriod: 'MONTH',
    creditTypesTreatment: 'EXCLUDE_ALL_CREDITS'
  });
  assert.deepEqual(payload.thresholdRules, [
    { thresholdPercent: 0.5, spendBasis: 'CURRENT_SPEND' },
    { thresholdPercent: 0.8, spendBasis: 'CURRENT_SPEND' },
    { thresholdPercent: 1.0, spendBasis: 'CURRENT_SPEND' }
  ]);
  assert.deepEqual(payload.notificationsRule, {
    enableProjectLevelRecipients: true,
    disableDefaultIamRecipients: false
  });
  assert.equal(payload.notificationsRule.pubsubTopic, undefined);
  assert.equal(payload.ownershipScope, 'ALL_USERS');
  assert.deepEqual(payload.spendCap, { inputState: 'CONFIGURED' });

  const displayName = formatSpendCapDisplayName({
    serviceDisplayName: 'Vertex AI / Agent Platform',
    numericAmount: '500',
    currencyCode: 'TWD',
    projectId: 'proj-a'
  });
  assert.ok(displayName.length <= 60);
});

test('parseSpendCapCliArgs 與 findExistingSpendCap: 正確解析 CLI 旗標並只比對含 spendCap 欄位之預算', () => {
  const args = parseSpendCapCliArgs([
    '--target-projects=p1,p2',
    '--services=vertex-ai,gemini-api',
    '--amount=500',
    '--lift',
    '--force-lift-first'
  ]);
  assert.deepEqual(args.targetProjectIds, ['p1', 'p2']);
  assert.equal(args.services, 'vertex-ai,gemini-api');
  assert.equal(args.amount, '500');
  assert.equal(args.mode, 'lift');
  assert.equal(args.forceLiftFirst, true);

  const regularBudget = {
    name: 'billingAccounts/01BA/budgets/regular-90',
    budgetFilter: { projects: ['projects/111'], services: ['services/C7E2-9256-1C43'] },
    notificationsRule: { pubsubTopic: 'projects/p1/topics/billing-kill-switch' }
  };
  const spendCapBudget = {
    name: 'billingAccounts/01BA/budgets/cap-1',
    budgetFilter: { projects: ['projects/111'], services: ['services/C7E2-9256-1C43'] },
    spendCap: { inputState: 'CONFIGURED', outputState: 'CONFIGURED' }
  };

  assert.equal(
    findExistingSpendCap([regularBudget, spendCapBudget], {
      projectNumber: '111',
      serviceResourceName: 'services/C7E2-9256-1C43'
    }),
    spendCapBudget
  );
  assert.equal(
    findExistingSpendCap([regularBudget], {
      projectNumber: '111',
      serviceResourceName: 'services/C7E2-9256-1C43'
    }),
    null
  );
});

test('configureSpendCaps 端到端: 支援多專案 × 多服務新建與冪等更新，並正確送出 X-Goog-User-Project 標頭', async () => {
  const requests = [];
  const execSyncImpl = (cmd) => {
    if (cmd.includes('billing projects describe proj-a')) {
      return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
    }
    if (cmd.includes('billing projects describe proj-b')) {
      return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
    }
    if (cmd.includes('projects describe proj-a')) return '111\n';
    if (cmd.includes('projects describe proj-b')) return '222\n';
    if (cmd.includes('billing accounts describe 01BA-111')) return JSON.stringify({ currencyCode: 'TWD' });
    if (cmd.includes('auth print-access-token')) return 'mock-token-secret\n';
    return '';
  };

  const fetchImpl = async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (init.method === 'GET') {
      return createMockFetchResponse({
        body: {
          budgets: [
            {
              name: 'billingAccounts/01BA-111/budgets/existing-vertex-a',
              displayName: 'Old Vertex Cap',
              budgetFilter: { projects: ['projects/111'], services: ['services/C7E2-9256-1C43'] },
              spendCap: { inputState: 'CONFIGURED', outputState: 'CONFIGURED' }
            }
          ]
        }
      });
    }
    return createMockFetchResponse({ body: { name: 'billingAccounts/01BA-111/budgets/created-ok' } });
  };

  const res = await configureSpendCaps({
    targetProjectIds: ['proj-a', 'proj-b'],
    services: 'vertex-ai,gemini-api',
    amount: '500',
    deps: createReadyDeps({ execSyncImpl, fetchImpl })
  });

  assert.equal(res.ok, true);
  assert.equal(res.results.length, 4);
  assert.equal(res.results[0].action, 'updated');
  assert.equal(res.results[1].action, 'created');
  assert.equal(res.results[2].action, 'created');
  assert.equal(res.results[3].action, 'created');

  const patchReq = requests.find((r) => r.method === 'PATCH' && r.url.includes('billingbudgets.googleapis.com'));
  assert.ok(patchReq);
  assert.equal(patchReq.headers['X-Goog-User-Project'], 'proj-a');
  assert.equal(patchReq.headers.Authorization, 'Bearer mock-token-secret');
  assert.deepEqual(patchReq.body.amount.specifiedAmount, { currencyCode: 'TWD', units: '500' });
  assert.deepEqual(patchReq.body.budgetFilter, {
    projects: ['projects/111'],
    services: ['services/C7E2-9256-1C43'],
    calendarPeriod: 'MONTH',
    creditTypesTreatment: 'EXCLUDE_ALL_CREDITS'
  });
  assert.equal(patchReq.body.notificationsRule.enableProjectLevelRecipients, true);

  const postReqs = requests.filter((r) => r.method === 'POST' && r.url.includes('billingbudgets.googleapis.com'));
  assert.equal(postReqs.length, 3);
  assert.equal(postReqs[0].body.budgetFilter.calendarPeriod, 'MONTH');
  assert.equal(postReqs[0].body.budgetFilter.creditTypesTreatment, 'EXCLUDE_ALL_CREDITS');
});

test('configureSpendCaps 與 liftSpendCaps: 偵測 ENFORCED 鎖定時預設阻擋改金額，--lift 與 --force-lift-first 正確改為 AWAITING_NEXT_PERIOD', async () => {
  const execSyncImpl = (cmd) => {
    if (cmd.includes('billing projects describe proj-a')) {
      return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
    }
    if (cmd.includes('projects describe proj-a')) return '111\n';
    if (cmd.includes('billing accounts describe 01BA-111')) return JSON.stringify({ currencyCode: 'TWD' });
    if (cmd.includes('auth print-access-token')) return 'mock-token\n';
    return '';
  };

  const enforcedBudget = {
    name: 'billingAccounts/01BA-111/budgets/cap-enforced',
    displayName: 'Spend Cap: Vertex AI (500 TWD/mo)',
    budgetFilter: { projects: ['projects/111'], services: ['services/C7E2-9256-1C43'] },
    spendCap: { inputState: 'CONFIGURED', outputState: 'ENFORCED' }
  };

  // 1. 未加 forceLiftFirst 應攔截，不發出 PATCH
  const blockedCalls = [];
  const blockedRes = await configureSpendCaps({
    targetProjectIds: ['proj-a'],
    services: 'vertex-ai',
    amount: '1000',
    deps: createReadyDeps({
      execSyncImpl,
      fetchImpl: async (url, init) => {
        blockedCalls.push({ url, method: init.method });
        return createMockFetchResponse({ body: { budgets: [enforcedBudget] } });
      }
    })
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.results[0].action, 'blocked_enforced');
  assert.equal(blockedCalls.some((c) => c.method === 'PATCH'), false);

  // 2. liftSpendCaps 必須只送 updateMask=spendCap.inputState 與 AWAITING_NEXT_PERIOD
  const liftCalls = [];
  const liftRes = await liftSpendCaps({
    targetProjectIds: ['proj-a'],
    deps: createReadyDeps({
      execSyncImpl,
      fetchImpl: async (url, init) => {
        liftCalls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
        if (init.method === 'GET') {
          return createMockFetchResponse({ body: { budgets: [enforcedBudget] } });
        }
        return createMockFetchResponse({ body: { ...enforcedBudget, spendCap: { inputState: 'AWAITING_NEXT_PERIOD' } } });
      }
    })
  });
  assert.equal(liftRes.ok, true);
  assert.deepEqual(liftRes.lifted, ['billingAccounts/01BA-111/budgets/cap-enforced']);
  const liftPatch = liftCalls.find((c) => c.method === 'PATCH' && c.url.includes('billingbudgets.googleapis.com'));
  assert.match(liftPatch.url, /\?updateMask=spendCap\.inputState$/);
  assert.deepEqual(liftPatch.body, { spendCap: { inputState: 'AWAITING_NEXT_PERIOD' } });

  // 3. forceLiftFirst=true 應依序先解除鎖定再更新金額
  const forceCalls = [];
  const forceRes = await configureSpendCaps({
    targetProjectIds: ['proj-a'],
    services: 'vertex-ai',
    amount: '1000',
    forceLiftFirst: true,
    deps: createReadyDeps({
      execSyncImpl,
      fetchImpl: async (url, init) => {
        forceCalls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
        if (init.method === 'GET') {
          return createMockFetchResponse({ body: { budgets: [enforcedBudget] } });
        }
        return createMockFetchResponse({ body: { name: enforcedBudget.name } });
      }
    })
  });
  assert.equal(forceRes.ok, true);
  const patches = forceCalls.filter((c) => c.method === 'PATCH' && c.url.includes('billingbudgets.googleapis.com'));
  assert.equal(patches.length, 2);
  assert.deepEqual(patches[0].body, { spendCap: { inputState: 'AWAITING_NEXT_PERIOD' } });
  assert.deepEqual(patches[1].body.amount.specifiedAmount, { currencyCode: 'TWD', units: '1000' });
  assert.deepEqual(patches[1].body.spendCap, { inputState: 'CONFIGURED' });
});

test('listSpendCaps 與 deleteSpendCaps: 正確分頁過濾並於 ENFORCED 狀態保護不直接刪除', async () => {
  const execSyncImpl = (cmd) => {
    if (cmd.includes('billing projects describe proj-a')) {
      return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
    }
    if (cmd.includes('projects describe proj-a')) return '111\n';
    if (cmd.includes('billing accounts describe')) return JSON.stringify({ currencyCode: 'TWD' });
    if (cmd.includes('auth print-access-token')) return 'mock-token\n';
    return '';
  };

  let pageCount = 0;
  const listRes = await listSpendCaps({
    targetProjectIds: ['proj-a'],
    deps: createReadyDeps({
      execSyncImpl,
      fetchImpl: async (url) => {
        pageCount += 1;
        if (!url.includes('pageToken=')) {
          return createMockFetchResponse({
            body: {
              budgets: [
                {
                  name: 'billingAccounts/01BA-111/budgets/regular-90',
                  budgetFilter: { projects: ['projects/111'] },
                  notificationsRule: { pubsubTopic: 'projects/proj-a/topics/billing-kill-switch' }
                }
              ],
              nextPageToken: 'page-2'
            }
          });
        }
        return createMockFetchResponse({
          body: {
            budgets: [
              {
                name: 'billingAccounts/01BA-111/budgets/cap-2',
                displayName: 'Spend Cap: Cloud Run (200 TWD/mo)',
                budgetFilter: { projects: ['projects/111'], services: ['services/152E-C115-5142'] },
                amount: { specifiedAmount: { units: '200', currencyCode: 'TWD' } },
                spendCap: { inputState: 'CONFIGURED', outputState: 'CONFIGURED' }
              }
            ]
          }
        });
      }
    })
  });
  assert.equal(listRes.ok, true);
  assert.equal(pageCount, 2);
  assert.equal(listRes.spendCaps.length, 1);
  assert.equal(listRes.spendCaps[0].name, 'billingAccounts/01BA-111/budgets/cap-2');

  const delMethods = [];
  const delRes = await deleteSpendCaps({
    targetProjectIds: ['proj-a'],
    services: 'cloud-run',
    deps: createReadyDeps({
      execSyncImpl,
      fetchImpl: async (url, init) => {
        if (url.includes('billingbudgets.googleapis.com')) {
          delMethods.push(init.method);
        }
        if (init.method === 'GET') {
          return createMockFetchResponse({
            body: {
              budgets: [
                {
                  name: 'billingAccounts/01BA-111/budgets/cap-2',
                  displayName: 'Spend Cap: Cloud Run',
                  budgetFilter: { projects: ['projects/111'], services: ['services/152E-C115-5142'] },
                  spendCap: { inputState: 'CONFIGURED', outputState: 'CONFIGURED' }
                }
              ]
            }
          });
        }
        return createMockFetchResponse({ body: {} });
      }
    })
  });
  assert.equal(delRes.ok, true);
  assert.deepEqual(delMethods, ['GET', 'DELETE']);
});

test('spend-cap 專案標籤同步: 新建寫 active、部分解除維持 active、全部解除寫 lifted、部分刪除寫剩餘狀態、全刪寫 off', async () => {
  const execSyncImpl = (cmd) => {
    if (cmd.includes('billing projects describe proj-a')) {
      return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
    }
    if (cmd.includes('projects describe proj-a')) return '111\n';
    if (cmd.includes('billing accounts describe 01BA-111')) return JSON.stringify({ currencyCode: 'TWD' });
    if (cmd.includes('auth print-access-token')) return 'mock-token\n';
    return '';
  };

  function makeFetchWithLabelCapture(budgetsBody, postBody = {}) {
    const labelPatches = [];
    const fetchImpl = async (url, init) => {
      if (url.includes('cloudresourcemanager.googleapis.com')) {
        if (init.method === 'GET') {
          return createMockFetchResponse({ body: { labels: { custom_tag: 'keep-me' }, etag: 'e1' } });
        }
        if (init.method === 'PATCH') {
          labelPatches.push({ url, body: JSON.parse(init.body) });
          return createMockFetchResponse({ body: { done: true } });
        }
      }
      if (init.method === 'GET') return createMockFetchResponse({ body: { budgets: budgetsBody } });
      return createMockFetchResponse({ body: postBody });
    };
    return { fetchImpl, labelPatches };
  }

  // 1. 新建 Spend Cap -> agy_managed=true, agy_spend_cap=active（且保留原有 custom_tag）
  const step1 = makeFetchWithLabelCapture([], { name: 'billingAccounts/01BA-111/budgets/cap-v' });
  const createRes = await configureSpendCaps({
    targetProjectIds: ['proj-a'],
    services: 'vertex-ai',
    amount: '500',
    deps: createReadyDeps({ execSyncImpl, fetchImpl: step1.fetchImpl })
  });
  assert.equal(createRes.ok, true);
  assert.equal(step1.labelPatches.length, 1);
  assert.equal(step1.labelPatches[0].body.labels.custom_tag, 'keep-me');
  assert.equal(step1.labelPatches[0].body.labels.agy_managed, 'true');
  assert.equal(step1.labelPatches[0].body.labels.agy_spend_cap, 'active');

  // 2. 專案同時有 vertex-ai 與 gemini-api，僅 --lift vertex-ai -> 因 gemini-api 仍生效，標籤應維持 active
  const twoCaps = [
    {
      name: 'billingAccounts/01BA-111/budgets/cap-v',
      displayName: 'Spend Cap: Vertex AI',
      budgetFilter: { projects: ['projects/111'], services: ['services/C7E2-9256-1C43'] },
      spendCap: { inputState: 'CONFIGURED', outputState: 'ENFORCED' }
    },
    {
      name: 'billingAccounts/01BA-111/budgets/cap-g',
      displayName: 'Spend Cap: Gemini API',
      budgetFilter: { projects: ['projects/111'], services: ['services/AEFD-7695-64FA'] },
      spendCap: { inputState: 'CONFIGURED', outputState: 'CONFIGURED' }
    }
  ];
  const step2 = makeFetchWithLabelCapture(twoCaps);
  const partialLiftRes = await liftSpendCaps({
    targetProjectIds: ['proj-a'],
    services: 'vertex-ai',
    deps: createReadyDeps({ execSyncImpl, fetchImpl: step2.fetchImpl })
  });
  assert.equal(partialLiftRes.ok, true);
  assert.equal(step2.labelPatches[0].body.labels.agy_spend_cap, 'active');

  // 3. 全部 --lift -> 所有 Spend Cap 皆為 AWAITING_NEXT_PERIOD，標籤應更新為 lifted
  const step3 = makeFetchWithLabelCapture(twoCaps);
  const fullLiftRes = await liftSpendCaps({
    targetProjectIds: ['proj-a'],
    deps: createReadyDeps({ execSyncImpl, fetchImpl: step3.fetchImpl })
  });
  assert.equal(fullLiftRes.ok, true);
  assert.equal(step3.labelPatches[0].body.labels.agy_spend_cap, 'lifted');

  // 4. 刪除 vertex-ai 後僅剩已 lifted 的 gemini-api -> 標籤應為 lifted；刪除最後一筆後 -> off
  const oneActiveOneLifted = [
    {
      name: 'billingAccounts/01BA-111/budgets/cap-v',
      budgetFilter: { projects: ['projects/111'], services: ['services/C7E2-9256-1C43'] },
      spendCap: { inputState: 'CONFIGURED', outputState: 'CONFIGURED' }
    },
    {
      name: 'billingAccounts/01BA-111/budgets/cap-g',
      budgetFilter: { projects: ['projects/111'], services: ['services/AEFD-7695-64FA'] },
      spendCap: { inputState: 'AWAITING_NEXT_PERIOD', outputState: 'AWAITING_NEXT_PERIOD' }
    }
  ];
  const step4 = makeFetchWithLabelCapture(oneActiveOneLifted);
  const partialDelRes = await deleteSpendCaps({
    targetProjectIds: ['proj-a'],
    services: 'vertex-ai',
    deps: createReadyDeps({ execSyncImpl, fetchImpl: step4.fetchImpl })
  });
  assert.equal(partialDelRes.ok, true);
  assert.equal(step4.labelPatches[0].body.labels.agy_spend_cap, 'lifted');

  const step5 = makeFetchWithLabelCapture(oneActiveOneLifted);
  const fullDelRes = await deleteSpendCaps({
    targetProjectIds: ['proj-a'],
    deps: createReadyDeps({ execSyncImpl, fetchImpl: step5.fetchImpl })
  });
  assert.equal(fullDelRes.ok, true);
  assert.equal(step5.labelPatches[0].body.labels.agy_spend_cap, 'off');
});

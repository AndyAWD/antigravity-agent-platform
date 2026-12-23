import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOUD_QUOTAS_API_BASE,
  DEFAULT_QUOTA_SERVICE,
  MANAGED_QUOTA_ANNOTATIONS,
  SERVICE_USAGE_API_BASE,
  VERTEX_QUOTA_CATALOG,
  VERTEX_QUOTA_PRESETS,
  areSameDimensions,
  buildPreferenceId,
  buildQuotaPreferencePatchPayload,
  configureVertexQuotaCaps,
  deriveQuotaGuardLabelState,
  extractCurrentQuotaValue,
  isActiveManagedQuotaPreference,
  isManagedQuotaPreference,
  listVertexQuotaCaps,
  listVertexQuotaInfos,
  parseDimensionsArg,
  parseQuotaGuardCliArgs,
  resetVertexQuotaCaps
} from '../skills/setup-guard/scripts/quota-guard.mjs';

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
    execSyncImpl:
      execSyncImpl ||
      ((cmd) => {
        if (cmd.includes('auth print-access-token')) return 'mock-token\n';
        if (cmd.includes('config get-value account')) return 'owner@example.com\n';
        if (cmd.includes('config get-value project')) return 'proj-a\n';
        return '';
      }),
    fetchImpl
  };
}

function makeQuotaInfoResponse(quotaId, value, { isFixed = false, dimensions = ['region'] } = {}) {
  const entry = Object.values(VERTEX_QUOTA_CATALOG).find((e) => e.quotaId === quotaId);
  return {
    quotaId,
    service: DEFAULT_QUOTA_SERVICE,
    metric: `aiplatform.googleapis.com/${quotaId}`,
    isFixed,
    dimensions: entry ? [...entry.dimensions] : dimensions,
    dimensionsInfos: [
      {
        dimensions: {},
        details: { value: String(value) }
      }
    ]
  };
}

test('parseQuotaGuardCliArgs / parseDimensionsArg / buildPreferenceId: 應正確解析參數並產生合法無碰撞 ID', () => {
  const args = parseQuotaGuardCliArgs([
    '--target-projects=p1,p2',
    '--preset=strict',
    '--eval-rpm=45',
    '--region=us-central1',
    '--dimensions=region=us-central1,base_model=custom-model',
    '--validate-only',
    '--allow-increase',
    '--json'
  ]);
  assert.deepEqual(args.targetProjectIds, ['p1', 'p2']);
  assert.equal(args.preset, 'strict');
  assert.deepEqual(args.overrides, { 'eval-rpm': '45' });
  assert.equal(args.region, 'us-central1');
  assert.deepEqual(args.dimensions, { base_model: 'custom-model', region: 'us-central1' });
  assert.equal(args.validateOnly, true);
  assert.equal(args.allowIncrease, true);
  assert.equal(args.jsonOutput, true);

  assert.deepEqual(parseDimensionsArg('region=asia-east1, base_model=test'), {
    base_model: 'test',
    region: 'asia-east1'
  });
  assert.equal(areSameDimensions({ a: '1', b: '2' }, { b: '2', a: '1' }), true);
  assert.equal(areSameDimensions({ a: '1' }, { a: '2' }), false);

  const simpleId = buildPreferenceId({ quotaKey: 'eval-rpm', quotaId: 'Eval', dimensions: {} });
  assert.equal(simpleId, 'agy-cap-eval-rpm');
  assert.match(simpleId, /^[a-z][a-z0-9-]{0,62}$/);

  const regionalId = buildPreferenceId({
    quotaKey: 'eval-rpm',
    quotaId: 'Eval',
    dimensions: { region: 'us-central1' }
  });
  assert.equal(regionalId, 'agy-cap-eval-rpm-us-central1');
  assert.match(regionalId, /^[a-z][a-z0-9-]{0,62}$/);

  // 超長且含多維度 -> 必須截斷於 63 字元內並附雜湊防止碰撞
  const longA = buildPreferenceId({
    quotaKey: 'very-long-quota-identifier-for-vertex-ai-model-endpoint',
    quotaId: 'VeryLongQuotaIdentifier',
    dimensions: { region: 'us-central1', base_model: 'model-variant-alpha-12345' }
  });
  const longB = buildPreferenceId({
    quotaKey: 'very-long-quota-identifier-for-vertex-ai-model-endpoint',
    quotaId: 'VeryLongQuotaIdentifier',
    dimensions: { region: 'us-central1', base_model: 'model-variant-alpha-12346' }
  });
  assert.ok(longA.length <= 63 && longB.length <= 63);
  assert.match(longA, /^[a-z][a-z0-9-]{0,62}$/);
  assert.notEqual(longA, longB);
});

test('extractCurrentQuotaValue 與 buildQuotaPreferencePatchPayload: 支援 -1 無上限與省略空 dimensions', () => {
  const info = {
    dimensionsInfos: [
      { dimensions: { region: 'us-central1' }, details: { value: '500' } },
      { dimensions: {}, details: { value: '-1' } }
    ]
  };
  assert.equal(extractCurrentQuotaValue(info, { region: 'us-central1' }), 500);
  assert.equal(extractCurrentQuotaValue(info, {}), -1);

  const payload = buildQuotaPreferencePatchPayload({
    quotaId: 'EvaluationRequestsPerMinutePerProjectPerRegion',
    preferredValue: 60,
    dimensions: {},
    originalValue: 10000
  });
  assert.equal('dimensions' in payload, false, '空 dimensions 必須省略該鍵');
  assert.equal(payload.quotaConfig.preferredValue, '60');
  assert.equal(payload.quotaConfig.annotations.managed_by, MANAGED_QUOTA_ANNOTATIONS.managed_by);
  assert.equal(payload.quotaConfig.annotations.original_value, '10000');
});

test('configureVertexQuotaCaps: 套用 balanced / strict、絕不送 X-Goog-User-Project、全球配額不塞 region', async () => {
  const requests = [];
  const labelPatches = [];

  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, method, headers: init.headers || {}, body });

    if (url.includes('cloudresourcemanager.googleapis.com')) {
      if (method === 'GET') return createMockFetchResponse({ body: { labels: { keep: 'yes' }, etag: 'e1' } });
      if (method === 'PATCH') {
        labelPatches.push(body);
        return createMockFetchResponse({ body: { done: true } });
      }
    }
    if (url.includes('/quotaPreferences') && method === 'GET') {
      return createMockFetchResponse({ body: {} });
    }
    if (url.includes('/quotaInfos/') && method === 'GET') {
      const qid = decodeURIComponent(url.split('/quotaInfos/')[1]);
      const val = qid.includes('InputTokens') ? -1 : 10000;
      return createMockFetchResponse({ body: makeQuotaInfoResponse(qid, val) });
    }
    if (url.includes('/quotaPreferences/') && method === 'PATCH') {
      return createMockFetchResponse({ body: {} });
    }
    return createMockFetchResponse({ body: {} });
  };

  const res = await configureVertexQuotaCaps({
    targetProjectIds: ['proj-a'],
    preset: 'strict',
    region: 'us-central1',
    deps: createReadyDeps({ fetchImpl })
  });

  assert.equal(res.ok, true);
  assert.equal(res.results.length, 6);

  const quotaReqs = requests.filter((r) => r.url.startsWith(CLOUD_QUOTAS_API_BASE));
  assert.ok(quotaReqs.length >= 13);
  for (const r of quotaReqs) {
    assert.equal(r.headers['X-Goog-User-Project'], undefined, '絕不可送出 X-Goog-User-Project 標頭');
  }

  const patchReqs = quotaReqs.filter((r) => r.method === 'PATCH');
  assert.equal(patchReqs.length, 6);
  for (const pr of patchReqs) {
    assert.match(pr.url, /allowMissing=true/);
    assert.match(pr.url, /ignoreSafetyChecks=QUOTA_DECREASE_PERCENTAGE_TOO_HIGH/);
    assert.match(pr.url, /ignoreSafetyChecks=QUOTA_DECREASE_BELOW_USAGE/);
    const isGlobal = pr.body.quotaId.startsWith('Global');
    if (isGlobal) {
      assert.equal(pr.body.dimensions, undefined, 'Global 配額絕不可硬塞 region 維度');
    } else {
      assert.deepEqual(pr.body.dimensions, { region: 'us-central1' });
    }
  }

  const evalPatch = patchReqs.find((p) => p.body.quotaId === VERTEX_QUOTA_CATALOG['eval-rpm'].quotaId);
  assert.equal(evalPatch.body.quotaConfig.preferredValue, String(VERTEX_QUOTA_PRESETS.strict['eval-rpm']));

  assert.equal(labelPatches.length, 1);
  assert.equal(labelPatches[0].labels.keep, 'yes');
  assert.equal(labelPatches[0].labels.agy_managed, 'true');
  assert.equal(labelPatches[0].labels.agy_quota_guard, 'active');
});

test('configureVertexQuotaCaps: 既有偏好冪等更新保留 original_value、--validate-only 不寫標籤且攔截調高與固定配額', async () => {
  const patchUrls = [];
  const patchBodies = [];
  let labelCalled = false;

  const existingPref = {
    name: 'projects/proj-a/locations/global/quotaPreferences/existing-eval',
    service: DEFAULT_QUOTA_SERVICE,
    quotaId: VERTEX_QUOTA_CATALOG['eval-rpm'].quotaId,
    etag: 'etag-prev',
    quotaConfig: {
      preferredValue: '100',
      annotations: {
        ...MANAGED_QUOTA_ANNOTATIONS,
        guard_state: 'active',
        original_value: '10000'
      }
    }
  };

  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (url.includes('cloudresourcemanager.googleapis.com')) {
      labelCalled = true;
      return createMockFetchResponse({ body: { done: true } });
    }
    if (url.includes('/quotaPreferences') && method === 'GET') {
      return createMockFetchResponse({ body: { quotaPreferences: [existingPref] } });
    }
    if (url.includes('/quotaInfos/EvaluationRequestsPerMinutePerProjectPerRegion')) {
      return createMockFetchResponse({
        body: makeQuotaInfoResponse('EvaluationRequestsPerMinutePerProjectPerRegion', 100)
      });
    }
    if (url.includes('/quotaInfos/FixedQuotaId')) {
      return createMockFetchResponse({
        body: makeQuotaInfoResponse('FixedQuotaId', 50, { isFixed: true, dimensions: [] })
      });
    }
    if (url.includes('/quotaInfos/OnlinePredictionRequestsPerMinutePerProjectPerRegion')) {
      return createMockFetchResponse({
        body: makeQuotaInfoResponse('OnlinePredictionRequestsPerMinutePerProjectPerRegion', 120)
      });
    }
    if (url.includes('/quotaInfos/GenerateContentInputTokensPerMinutePerRegionPerBaseModel')) {
      return createMockFetchResponse({
        body: makeQuotaInfoResponse('GenerateContentInputTokensPerMinutePerRegionPerBaseModel', -1)
      });
    }
    if (method === 'PATCH') {
      patchUrls.push(url);
      patchBodies.push(JSON.parse(init.body));
      return createMockFetchResponse({ body: {} });
    }
    return createMockFetchResponse({ body: {} });
  };

  // 1. 既有偏好更新 + --validate-only + -1 轉有限正整數應放行
  const valRes = await configureVertexQuotaCaps({
    targetProjectIds: ['proj-a'],
    overrides: { 'eval-rpm': '60', 'gen-input-tpm': '500000' },
    validateOnly: true,
    deps: createReadyDeps({ fetchImpl })
  });
  assert.equal(valRes.ok, true);
  assert.equal(labelCalled, false, 'validateOnly 模式不可同步專案標籤');
  assert.equal(patchUrls.length, 2);
  assert.match(patchUrls[0], /quotaPreferences\/existing-eval\?/);
  assert.match(patchUrls[0], /updateMask=quotaConfig%2Cjustification/);
  assert.match(patchUrls[0], /validateOnly=true/);
  assert.equal(patchBodies[0].etag, 'etag-prev');
  assert.equal(patchBodies[0].quotaConfig.annotations.original_value, '10000', '不可覆蓋原本紀錄的 original_value');
  assert.equal(patchBodies[1].quotaConfig.preferredValue, '500000', '-1 無上限轉有限數值應視為調降放行');

  // 2. isFixed 跳過 + 未加 allowIncrease 攔截調高
  const blockedRes = await configureVertexQuotaCaps({
    targetProjectIds: ['proj-a'],
    overrides: { 'online-pred-rpm': '500' },
    deps: createReadyDeps({ fetchImpl })
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.results[0].action, 'blocked_increase');

  const fixedRes = await configureVertexQuotaCaps({
    targetProjectIds: ['proj-a'],
    quotaId: 'FixedQuotaId',
    preferredValue: '10',
    deps: createReadyDeps({ fetchImpl })
  });
  assert.equal(fixedRes.ok, true);
  assert.equal(fixedRes.results[0].action, 'skipped_fixed');
});

test('listVertexQuotaInfos 與 listVertexQuotaCaps: 過濾固定配額並區分受管與外部偏好', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/quotaInfos')) {
      return createMockFetchResponse({
        body: {
          quotaInfos: [
            makeQuotaInfoResponse('EvaluationRequestsPerMinutePerProjectPerRegion', 10000, { isFixed: false }),
            makeQuotaInfoResponse('GenerateContentImageInputFixed', 100, { isFixed: true }),
            makeQuotaInfoResponse('UnrelatedQuota', 50, { isFixed: false })
          ]
        }
      });
    }
    if (url.includes('/quotaPreferences')) {
      return createMockFetchResponse({
        body: {
          quotaPreferences: [
            {
              name: 'projects/proj-a/locations/global/quotaPreferences/agy-cap-eval-rpm',
              service: DEFAULT_QUOTA_SERVICE,
              quotaId: 'EvaluationRequestsPerMinutePerProjectPerRegion',
              quotaConfig: {
                preferredValue: '60',
                annotations: { ...MANAGED_QUOTA_ANNOTATIONS, guard_state: 'active', original_value: '10000' }
              }
            },
            {
              name: 'projects/proj-a/locations/global/quotaPreferences/user-custom',
              service: DEFAULT_QUOTA_SERVICE,
              quotaId: 'OnlinePredictionRequestsPerMinutePerProjectPerRegion',
              quotaConfig: { preferredValue: '500' }
            }
          ]
        }
      });
    }
    return createMockFetchResponse({ body: {} });
  };

  const infosRes = await listVertexQuotaInfos({
    targetProjectIds: ['proj-a'],
    deps: createReadyDeps({ fetchImpl })
  });
  assert.equal(infosRes.ok, true);
  assert.equal(infosRes.projects['proj-a'].quotaInfos.length, 1);
  assert.equal(infosRes.projects['proj-a'].quotaInfos[0].quotaId, 'EvaluationRequestsPerMinutePerProjectPerRegion');

  const managedOnly = await listVertexQuotaCaps({
    targetProjectIds: ['proj-a'],
    includeAll: false,
    deps: createReadyDeps({ fetchImpl })
  });
  assert.equal(managedOnly.projects['proj-a'].preferences.length, 1);

  const allCaps = await listVertexQuotaCaps({
    targetProjectIds: ['proj-a'],
    includeAll: true,
    deps: createReadyDeps({ fetchImpl })
  });
  assert.equal(allCaps.projects['proj-a'].preferences.length, 2);
});

test('resetVertexQuotaCaps: 僅還原受管項目、依 original_value -> Service Usage -> 目錄預設值優先序還原並同步標籤 off', async () => {
  const patches = [];
  const labelPatches = [];

  const managedWithOrig = {
    name: 'projects/proj-a/locations/global/quotaPreferences/agy-cap-eval-rpm',
    service: DEFAULT_QUOTA_SERVICE,
    quotaId: VERTEX_QUOTA_CATALOG['eval-rpm'].quotaId,
    etag: 'e-eval',
    quotaConfig: {
      preferredValue: '60',
      annotations: { ...MANAGED_QUOTA_ANNOTATIONS, guard_state: 'active', original_value: '10000' }
    }
  };
  const managedNoOrigServiceUsage = {
    name: 'projects/proj-a/locations/global/quotaPreferences/agy-cap-online-pred-rpm',
    service: DEFAULT_QUOTA_SERVICE,
    quotaId: VERTEX_QUOTA_CATALOG['online-pred-rpm'].quotaId,
    etag: 'e-online',
    quotaConfig: {
      preferredValue: '120',
      annotations: { ...MANAGED_QUOTA_ANNOTATIONS, guard_state: 'active' }
    }
  };
  const managedNoOrigCatalog = {
    name: 'projects/proj-a/locations/global/quotaPreferences/agy-cap-gen-input-tpm',
    service: DEFAULT_QUOTA_SERVICE,
    quotaId: VERTEX_QUOTA_CATALOG['gen-input-tpm'].quotaId,
    etag: 'e-tpm',
    quotaConfig: {
      preferredValue: '500000',
      annotations: { ...MANAGED_QUOTA_ANNOTATIONS, guard_state: 'active' }
    }
  };
  const externalPref = {
    name: 'projects/proj-a/locations/global/quotaPreferences/user-manual',
    service: DEFAULT_QUOTA_SERVICE,
    quotaId: 'SomeOtherQuota',
    quotaConfig: { preferredValue: '10' }
  };

  assert.equal(isManagedQuotaPreference(externalPref), false);
  assert.equal(isActiveManagedQuotaPreference(managedWithOrig), true);
  assert.equal(deriveQuotaGuardLabelState([managedWithOrig]), 'active');

  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (url.includes('cloudresourcemanager.googleapis.com')) {
      if (method === 'GET') return createMockFetchResponse({ body: { labels: { agy_quota_guard: 'active' } } });
      if (method === 'PATCH') {
        labelPatches.push(JSON.parse(init.body));
        return createMockFetchResponse({ body: { done: true } });
      }
    }
    if (url.includes('/quotaPreferences') && method === 'GET') {
      return createMockFetchResponse({
        body: {
          quotaPreferences: [
            managedWithOrig,
            managedNoOrigServiceUsage,
            managedNoOrigCatalog,
            externalPref
          ]
        }
      });
    }
    if (url.includes('/quotaInfos/')) {
      const qid = decodeURIComponent(url.split('/quotaInfos/')[1]);
      return createMockFetchResponse({ body: makeQuotaInfoResponse(qid, 120) });
    }
    if (url.startsWith(SERVICE_USAGE_API_BASE)) {
      return createMockFetchResponse({
        body: {
          metrics: [
            {
              metric: 'aiplatform.googleapis.com/OnlinePredictionRequestsPerMinutePerProjectPerRegion',
              consumerQuotaLimits: [
                {
                  metric: 'aiplatform.googleapis.com/OnlinePredictionRequestsPerMinutePerProjectPerRegion',
                  quotaBuckets: [{ defaultLimit: '25000' }]
                }
              ]
            }
          ]
        }
      });
    }
    if (method === 'PATCH') {
      patches.push({ url, body: JSON.parse(init.body) });
      return createMockFetchResponse({ body: {} });
    }
    return createMockFetchResponse({ body: {} });
  };

  const res = await resetVertexQuotaCaps({
    targetProjectIds: ['proj-a'],
    deps: createReadyDeps({ fetchImpl })
  });

  assert.equal(res.ok, true);
  assert.equal(patches.length, 3, '絕不可更動使用者自建的 externalPref');

  const byId = Object.fromEntries(patches.map((p) => [p.body.quotaId, p.body]));
  assert.equal(byId[VERTEX_QUOTA_CATALOG['eval-rpm'].quotaId].quotaConfig.preferredValue, '10000');
  assert.equal(byId[VERTEX_QUOTA_CATALOG['eval-rpm'].quotaId].quotaConfig.annotations.guard_state, 'reset');
  assert.equal(byId[VERTEX_QUOTA_CATALOG['eval-rpm'].quotaId].contactEmail, 'owner@example.com');

  assert.equal(
    byId[VERTEX_QUOTA_CATALOG['online-pred-rpm'].quotaId].quotaConfig.preferredValue,
    '25000',
    '無 original_value 時應回退使用 Service Usage defaultLimit'
  );
  assert.equal(
    byId[VERTEX_QUOTA_CATALOG['gen-input-tpm'].quotaId].quotaConfig.preferredValue,
    '-1',
    'Service Usage 無資料時應回退使用目錄 fallbackDefault (-1)'
  );

  assert.equal(labelPatches.length, 1);
  assert.equal(labelPatches[0].labels.agy_quota_guard, 'off');
});

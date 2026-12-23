import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROJECT_LABEL_KEYS,
  PROJECT_LABEL_VALUES,
  RESOURCE_MANAGER_API_BASE,
  buildGuardLabelUpdates,
  deriveSpendCapLabelState,
  formatUpdateLabelsArg,
  parseProjectGuardLabels,
  syncProjectGuardLabels,
  syncProjectGuardLabelsAsync,
  validateProjectLabelUpdates
} from '../skills/setup-guard/scripts/project-labels.mjs';

function createMockFetchResponse({ ok = true, status = 200, body = {} } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok,
    status,
    async text() {
      return text;
    }
  };
}

test('buildGuardLabelUpdates 與 validateProjectLabelUpdates: 應嚴格區分三層允許狀態值並拒絕跨層誤用', () => {
  assert.deepEqual(buildGuardLabelUpdates({ spendCap: 'active' }), {
    agy_managed: 'true',
    agy_spend_cap: 'active'
  });
  assert.deepEqual(buildGuardLabelUpdates({ spendCap: 'lifted' }), {
    agy_managed: 'true',
    agy_spend_cap: 'lifted'
  });
  assert.deepEqual(buildGuardLabelUpdates({ pulseGuard: 'paused' }), {
    agy_managed: 'true',
    agy_pulse_guard: 'paused'
  });
  assert.deepEqual(buildGuardLabelUpdates({ budgetGuard: 'off' }), {
    agy_managed: 'true',
    agy_budget_guard: 'off'
  });
  assert.deepEqual(buildGuardLabelUpdates({ quotaGuard: 'active' }), {
    agy_managed: 'true',
    agy_quota_guard: 'active'
  });
  assert.deepEqual(buildGuardLabelUpdates({ quotaGuard: 'off' }), {
    agy_managed: 'true',
    agy_quota_guard: 'off'
  });
  assert.deepEqual(buildGuardLabelUpdates({ managed: true }), {
    agy_managed: 'true'
  });

  // 跨層誤用與非法鍵值必須被拒絕
  assert.throws(() => buildGuardLabelUpdates({ spendCap: 'paused' }), /Unsupported value/);
  assert.throws(() => buildGuardLabelUpdates({ pulseGuard: 'lifted' }), /Unsupported value/);
  assert.throws(() => buildGuardLabelUpdates({ budgetGuard: 'paused' }), /Unsupported value/);
  assert.throws(() => buildGuardLabelUpdates({ quotaGuard: 'paused' }), /Unsupported value/);
  assert.throws(() => validateProjectLabelUpdates({ '1invalid': 'true' }), /Invalid GCP project label key/);
  assert.throws(() => validateProjectLabelUpdates({ agy_managed: 'yes' }), /Unsupported value/);
  assert.deepEqual(PROJECT_LABEL_VALUES.spendCap, ['active', 'lifted', 'off']);
  assert.deepEqual(PROJECT_LABEL_VALUES.pulseGuard, ['active', 'paused', 'off']);
  assert.deepEqual(PROJECT_LABEL_VALUES.budgetGuard, ['active', 'off']);
  assert.deepEqual(PROJECT_LABEL_VALUES.quotaGuard, ['active', 'off']);
  assert.equal(PROJECT_LABEL_KEYS.managed, 'agy_managed');
  assert.equal(PROJECT_LABEL_KEYS.quotaGuard, 'agy_quota_guard');
});

test('formatUpdateLabelsArg 與 syncProjectGuardLabelsAsync: 應經 REST API v3 先讀後合併保留既有自訂標籤、處理 LRO 並於權限失敗時非阻斷降級', async () => {
  assert.equal(
    formatUpdateLabelsArg({ agy_spend_cap: 'active', agy_managed: 'true' }),
    'agy_managed=true,agy_spend_cap=active'
  );

  // 1. 正常情境：先 GET 取得既有中英文自訂標籤與 etag -> 合併後 PATCH ?updateMask=labels -> 輪詢 LRO
  const requests = [];
  let pollCount = 0;
  const okRes = await syncProjectGuardLabelsAsync({
    projectId: 'my-proj-1',
    labels: buildGuardLabelUpdates({ pulseGuard: 'paused' }),
    accessToken: 'secret-token',
    quotaProjectId: 'ctrl-proj',
    pollIntervalMs: 0,
    fetchImpl: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ url, method: init.method, headers: init.headers, body });
      if (url === `${RESOURCE_MANAGER_API_BASE}/projects/my-proj-1` && init.method === 'GET') {
        return createMockFetchResponse({
          body: {
            projectId: 'my-proj-1',
            etag: 'etag-123',
            labels: {
              repo_host: 'github',
              用途: '個人代理部署',
              agy_spend_cap: 'active'
            }
          }
        });
      }
      if (url === `${RESOURCE_MANAGER_API_BASE}/projects/my-proj-1?updateMask=labels` && init.method === 'PATCH') {
        return createMockFetchResponse({ body: { name: 'operations/op-1', done: false } });
      }
      if (url === `${RESOURCE_MANAGER_API_BASE}/operations/op-1` && init.method === 'GET') {
        pollCount += 1;
        return createMockFetchResponse({ body: { name: 'operations/op-1', done: true } });
      }
      return createMockFetchResponse({ body: {} });
    },
    quiet: true
  });

  assert.equal(okRes.ok, true);
  assert.equal(pollCount, 1);
  assert.equal(requests.length, 3);
  assert.equal(requests[1].headers.Authorization, 'Bearer secret-token');
  assert.equal(requests[1].headers['X-Goog-User-Project'], 'ctrl-proj');
  assert.equal(requests[1].body.etag, 'etag-123');
  assert.deepEqual(requests[1].body.labels, {
    repo_host: 'github',
    用途: '個人代理部署',
    agy_spend_cap: 'active',
    agy_managed: 'true',
    agy_pulse_guard: 'paused'
  });

  // 2. 防止非法專案 ID 進入 API 請求
  let calledOnInvalid = 0;
  const badProjRes = await syncProjectGuardLabelsAsync({
    projectId: 'proj-a; rm -rf /',
    labels: { agy_managed: 'true' },
    accessToken: 'secret-token',
    fetchImpl: async () => {
      calledOnInvalid += 1;
      return createMockFetchResponse();
    },
    quiet: true
  });
  assert.equal(badProjRes.ok, false);
  assert.equal(calledOnInvalid, 0);

  // 3. 模擬無 resourcemanager.projects.update 權限 -> 回傳 ok=false 但不拋例外
  const permDeniedRes = await syncProjectGuardLabelsAsync({
    projectId: 'proj-a',
    labels: buildGuardLabelUpdates({ spendCap: 'active' }),
    accessToken: 'secret-token',
    fetchImpl: async (url, init) => {
      if (init.method === 'GET') {
        return createMockFetchResponse({ body: { labels: {} } });
      }
      return createMockFetchResponse({
        ok: false,
        status: 403,
        body: { error: { status: 'PERMISSION_DENIED', message: 'resourcemanager.projects.update denied' } }
      });
    },
    quiet: true
  });
  assert.equal(permDeniedRes.ok, false);
  assert.match(permDeniedRes.error, /PERMISSION_DENIED/);
});

test('syncProjectGuardLabels (同步介面): 透過 stdin 傳遞權杖呼叫 --sync-stdin，絕不把權杖放進命令列參數', () => {
  let capturedArgs = null;
  let capturedInput = '';
  const res = syncProjectGuardLabels({
    gcloud: '/opt/homebrew/bin/gcloud',
    projectId: 'my-proj-1',
    labels: buildGuardLabelUpdates({ budgetGuard: 'active' }),
    quotaProjectId: 'ctrl-proj',
    execSyncImpl: (cmd) => {
      if (cmd.includes('auth print-access-token')) return 'secret-oauth-token\n';
      return '';
    },
    execFileSyncImpl: (bin, args, opts) => {
      capturedArgs = args;
      capturedInput = opts.input;
      return JSON.stringify({ ok: true, operationName: 'operations/op-sync' });
    },
    quiet: true
  });

  assert.equal(res.ok, true);
  assert.ok(capturedArgs.includes('--sync-stdin'));
  assert.equal(capturedArgs.join(' ').includes('secret-oauth-token'), false, '權杖絕不可出現在命令列參數');
  const stdinPayload = JSON.parse(capturedInput);
  assert.equal(stdinPayload.projectId, 'my-proj-1');
  assert.equal(stdinPayload.accessToken, 'secret-oauth-token');
  assert.equal(stdinPayload.quotaProjectId, 'ctrl-proj');
  assert.deepEqual(stdinPayload.labels, { agy_managed: 'true', agy_budget_guard: 'active' });
});

test('parseProjectGuardLabels: 僅於至少一層為 active 時判定 isProtectedByLabels=true，lifted 與 paused 不計為生效保護', () => {
  const spendOnly = parseProjectGuardLabels({
    agy_managed: 'true',
    agy_spend_cap: 'active'
  });
  assert.equal(spendOnly.managed, true);
  assert.equal(spendOnly.spendCap, 'active');
  assert.deepEqual(spendOnly.activeLayers, ['spend_cap']);
  assert.equal(spendOnly.isProtectedByLabels, true);

  const liftedAndPaused = parseProjectGuardLabels({
    agy_managed: 'true',
    agy_spend_cap: 'lifted',
    agy_pulse_guard: 'paused',
    agy_budget_guard: 'off'
  });
  assert.equal(liftedAndPaused.managed, true);
  assert.equal(liftedAndPaused.spendCap, 'lifted');
  assert.equal(liftedAndPaused.pulseGuard, 'paused');
  assert.equal(liftedAndPaused.budgetGuard, 'off');
  assert.deepEqual(liftedAndPaused.activeLayers, []);
  assert.equal(liftedAndPaused.isProtectedByLabels, false);

  const emptyOrInvalid = parseProjectGuardLabels({
    agy_spend_cap: 'unknown_val',
    other_label: 'foo'
  });
  assert.equal(emptyOrInvalid.managed, false);
  assert.equal(emptyOrInvalid.spendCap, '');
  assert.equal(emptyOrInvalid.isProtectedByLabels, false);
  assert.equal(emptyOrInvalid.hasAnyGuardLabel, false);

  // 僅設定 agy_quota_guard=active 時，activeLayers 含 quota_guard，但不視為具備帳單費用熔斷保護
  const quotaOnly = parseProjectGuardLabels({
    agy_managed: 'true',
    agy_quota_guard: 'active'
  });
  assert.equal(quotaOnly.quotaGuard, 'active');
  assert.deepEqual(quotaOnly.activeLayers, ['quota_guard']);
  assert.equal(quotaOnly.isProtectedByLabels, false);
  assert.equal(quotaOnly.hasAnyGuardLabel, true);
});

test('deriveSpendCapLabelState: 應精準處理多服務部分解除、全數解除、ENFORCED 與全數刪除', () => {
  const mkCap = (projectNum, inputState, outputState = inputState) => ({
    budgetFilter: { projects: [`projects/${projectNum}`] },
    spendCap: { inputState, outputState }
  });

  // 0 筆 -> off
  assert.equal(deriveSpendCapLabelState([], '111'), 'off');

  // 僅其他專案有 Spend Cap -> 目標專案為 off
  assert.equal(deriveSpendCapLabelState([mkCap('222', 'CONFIGURED')], '111'), 'off');

  // 1 筆解除 + 1 筆仍生效 -> 維持 active
  assert.equal(
    deriveSpendCapLabelState([mkCap('111', 'AWAITING_NEXT_PERIOD'), mkCap('111', 'CONFIGURED')], '111'),
    'active'
  );

  // 全部筆數皆為 AWAITING_NEXT_PERIOD（且非 ENFORCED）-> lifted
  assert.equal(
    deriveSpendCapLabelState([mkCap('111', 'AWAITING_NEXT_PERIOD'), mkCap('111', 'AWAITING_NEXT_PERIOD')], '111'),
    'lifted'
  );

  // outputState 仍為 ENFORCED -> 仍視為 active（鎖定生效中）
  assert.equal(deriveSpendCapLabelState([mkCap('111', 'CONFIGURED', 'ENFORCED')], '111'), 'active');
});

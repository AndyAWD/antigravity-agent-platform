import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROJECT_LABEL_KEYS,
  PROJECT_LABEL_VALUES,
  buildGuardLabelUpdates,
  deriveSpendCapLabelState,
  formatUpdateLabelsArg,
  parseProjectGuardLabels,
  syncProjectGuardLabels,
  validateProjectLabelUpdates
} from '../skills/setup-guard/scripts/project-labels.mjs';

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
  assert.deepEqual(buildGuardLabelUpdates({ managed: true }), {
    agy_managed: 'true'
  });

  // 跨層誤用與非法鍵值必須被拒絕
  assert.throws(() => buildGuardLabelUpdates({ spendCap: 'paused' }), /Unsupported value/);
  assert.throws(() => buildGuardLabelUpdates({ pulseGuard: 'lifted' }), /Unsupported value/);
  assert.throws(() => buildGuardLabelUpdates({ budgetGuard: 'paused' }), /Unsupported value/);
  assert.throws(() => validateProjectLabelUpdates({ '1invalid': 'true' }), /Invalid GCP project label key/);
  assert.throws(() => validateProjectLabelUpdates({ agy_managed: 'yes' }), /Unsupported value/);
  assert.deepEqual(PROJECT_LABEL_VALUES.spendCap, ['active', 'lifted', 'off']);
  assert.deepEqual(PROJECT_LABEL_VALUES.pulseGuard, ['active', 'paused', 'off']);
  assert.deepEqual(PROJECT_LABEL_VALUES.budgetGuard, ['active', 'off']);
  assert.equal(PROJECT_LABEL_KEYS.managed, 'agy_managed');
});

test('formatUpdateLabelsArg 與 syncProjectGuardLabels: 應確定性排序參數、阻擋非法專案 ID 並於權限失敗時非阻斷降級', () => {
  assert.equal(
    formatUpdateLabelsArg({ agy_spend_cap: 'active', agy_managed: 'true' }),
    'agy_managed=true,agy_spend_cap=active'
  );

  const commands = [];
  const okRes = syncProjectGuardLabels({
    gcloud: '/opt/homebrew/bin/gcloud',
    projectId: 'my-proj-1',
    labels: buildGuardLabelUpdates({ pulseGuard: 'paused' }),
    execSyncImpl: (cmd) => {
      commands.push(cmd);
      return '';
    },
    quiet: true
  });
  assert.equal(okRes.ok, true);
  assert.equal(
    commands[0],
    '/opt/homebrew/bin/gcloud projects update my-proj-1 --update-labels=agy_managed=true,agy_pulse_guard=paused --quiet'
  );

  // 防止命令注入字串進入 gcloud 指令
  let calledOnInvalid = 0;
  const badProjRes = syncProjectGuardLabels({
    gcloud: 'gcloud',
    projectId: 'proj-a; rm -rf /',
    labels: { agy_managed: 'true' },
    execSyncImpl: () => {
      calledOnInvalid += 1;
      return '';
    },
    quiet: true
  });
  assert.equal(badProjRes.ok, false);
  assert.equal(calledOnInvalid, 0);

  // 模擬無 resourcemanager.projects.update 權限 -> 回傳 ok=false 但不拋例外
  const permDeniedRes = syncProjectGuardLabels({
    gcloud: 'gcloud',
    projectId: 'proj-a',
    labels: buildGuardLabelUpdates({ spendCap: 'active' }),
    execSyncImpl: () => {
      const err = new Error('PERMISSION_DENIED');
      err.stderr = Buffer.from('ERROR: (gcloud.projects.update) PERMISSION_DENIED: resourcemanager.projects.update');
      throw err;
    },
    quiet: true
  });
  assert.equal(permDeniedRes.ok, false);
  assert.match(permDeniedRes.error, /PERMISSION_DENIED/);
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

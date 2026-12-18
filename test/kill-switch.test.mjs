import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createStopBillingHandler,
  evaluateKillSwitchTrigger,
  extractIncidentProjectId,
  orderTargetProjectsForUnlink,
  parsePubSubPayload,
  parseTargetProjectIds
} from '../cloud-function/index.js';
import {
  buildBudgetFilterPreservationFlags,
  buildFunctionEnvVars,
  formatBudgetDisplayName,
  parseCliArgs,
  parseProjectIdList,
  resolveBudgetMatch,
  resumeProjectsBilling,
  setupKillSwitch
} from '../skills/setup-guard/scripts/setup-killswitch.mjs';

function encodePubSubEvent(payload) {
  return {
    data: {
      message: {
        data: Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
      }
    }
  };
}

function createReadyGcloudDeps(execSyncImpl, extra = {}) {
  return {
    detectGcloudImpl: () => ({
      installed: true,
      runnable: true,
      path: '/opt/homebrew/bin/gcloud',
      configDir: '/Users/test/.config/gcloud',
      configAccessBlocked: false,
      error: ''
    }),
    computeSourceHashImpl: () => 'hash12345678',
    fsImpl: { existsSync: () => true },
    syncProjectLabelsImpl: () => ({ ok: true }),
    env: {},
    execSyncImpl,
    ...extra
  };
}

test('parseTargetProjectIds 與 orderTargetProjectsForUnlink: 應去重、忽略純空白並將控制專案排在最後解除', () => {
  const parsed = parseTargetProjectIds({
    TARGET_PROJECT_IDS: 'proj-ctrl+proj-a, proj-b;proj-a'
  });
  assert.deepEqual(parsed, ['proj-ctrl', 'proj-a', 'proj-b']);

  const ordered = orderTargetProjectsForUnlink(parsed, 'proj-ctrl');
  assert.deepEqual(ordered, ['proj-a', 'proj-b', 'proj-ctrl']);

  const whitespaceFallback = parseTargetProjectIds({
    TARGET_PROJECT_IDS: '   ',
    TARGET_PROJECT_ID: 'single-proj'
  });
  assert.deepEqual(whitespaceFallback, ['single-proj']);
});

test('parsePubSubPayload: 應相容 Gen1 字串、Gen2 Eventarc 與純物件格式', () => {
  const gen1 = { data: Buffer.from('{"costAmount":95}', 'utf8').toString('base64') };
  assert.deepEqual(parsePubSubPayload(gen1), { costAmount: 95 });

  const gen2 = encodePubSubEvent({ dryRun: true });
  assert.deepEqual(parsePubSubPayload(gen2), { dryRun: true });
});

test('createStopBillingHandler dryRun: 應檢查全部受保護專案且不呼叫 updateProjectBillingInfo', async () => {
  const inspected = [];
  let updated = 0;
  const mockClient = {
    async getProjectBillingInfo({ name }) {
      inspected.push(name);
      return [{ billingEnabled: true, billingAccountName: 'billingAccounts/01TEST' }];
    },
    async updateProjectBillingInfo() {
      updated += 1;
    }
  };

  const handler = createStopBillingHandler({
    billingClient: mockClient,
    env: {
      TARGET_PROJECT_IDS: 'proj-a+proj-b',
      CONTROL_PROJECT_ID: 'proj-a'
    }
  });

  await handler(encodePubSubEvent({ dryRun: true, targetProjectId: 'evil-proj' }));
  assert.deepEqual(inspected, ['projects/proj-a', 'projects/proj-b']);
  assert.equal(updated, 0);
});

test('createStopBillingHandler: 未達 90% 門檻、無效門檻設定或非數值負載皆不應誤拔帳單', async () => {
  let called = 0;
  const mockClient = {
    async getProjectBillingInfo() {
      called += 1;
      return [{ billingEnabled: true }];
    },
    async updateProjectBillingInfo() {
      called += 1;
    }
  };

  const handlerWithBadThreshold = createStopBillingHandler({
    billingClient: mockClient,
    env: {
      TARGET_PROJECT_IDS: 'proj-a+proj-b',
      KILL_SWITCH_THRESHOLD: '90%'
    }
  });

  await handlerWithBadThreshold(encodePubSubEvent({ costAmount: 0, budgetAmount: 100, alertThresholdExceeded: 0 }));
  await handlerWithBadThreshold(encodePubSubEvent({ costAmount: 'abc', budgetAmount: 'xyz', alertThresholdExceeded: 'nope' }));
  assert.equal(called, 0);
});

test('createStopBillingHandler: 達 90% 門檻時應依序批次解綁所有受保護專案，並將控制專案留到最後且忽略訊息偽造專案', async () => {
  const unlinkOrder = [];
  const mockClient = {
    async getProjectBillingInfo({ name }) {
      return [{ billingEnabled: name !== 'projects/proj-already-off' }];
    },
    async updateProjectBillingInfo({ name, projectBillingInfo }) {
      assert.equal(projectBillingInfo.billingAccountName, '');
      unlinkOrder.push(name);
    }
  };

  const handler = createStopBillingHandler({
    billingClient: mockClient,
    env: {
      TARGET_PROJECT_IDS: 'proj-ctrl+proj-a+proj-already-off+proj-b',
      CONTROL_PROJECT_ID: 'proj-ctrl'
    }
  });

  await handler(
    encodePubSubEvent({
      costAmount: 90,
      budgetAmount: 100,
      targetProjectId: 'evil-other-proj',
      targetProjectIds: ['evil-proj-2']
    })
  );

  assert.deepEqual(unlinkOrder, ['projects/proj-a', 'projects/proj-b', 'projects/proj-ctrl']);
});

test('createStopBillingHandler: 部分專案解綁失敗時仍應繼續處理其餘專案並於最後擲出錯誤', async () => {
  const attempted = [];
  const mockClient = {
    async getProjectBillingInfo({ name }) {
      if (name === 'projects/proj-fail') {
        throw new Error('PERMISSION_DENIED');
      }
      return [{ billingEnabled: true }];
    },
    async updateProjectBillingInfo({ name }) {
      attempted.push(name);
    }
  };

  const handler = createStopBillingHandler({
    billingClient: mockClient,
    env: {
      TARGET_PROJECT_IDS: 'proj-fail+proj-ok',
      CONTROL_PROJECT_ID: 'proj-ok'
    }
  });

  await assert.rejects(
    () => handler(encodePubSubEvent({ costAmount: 95, budgetAmount: 100 })),
    /proj-fail/
  );
  assert.deepEqual(attempted, ['projects/proj-ok']);
});

test('setup-killswitch 輔助函式: parseProjectIdList, parseCliArgs, buildFunctionEnvVars 與 formatBudgetDisplayName', () => {
  assert.deepEqual(parseProjectIdList('p1, p2+p1;p3'), ['p1', 'p2', 'p3']);

  const args = parseCliArgs([
    '--target-projects=p1,p2',
    '--target-project=p3',
    '--control-project=p1',
    '--amount=300',
    '--period=custom',
    '--sync-targets'
  ]);
  assert.deepEqual(args.targetProjectIds, ['p1', 'p2', 'p3']);
  assert.equal(args.controlProjectId, 'p1');
  assert.equal(args.budgetAmount, '300');
  assert.equal(args.calendarPeriod, 'custom');
  assert.equal(args.syncTargets, true);

  const envVars = buildFunctionEnvVars({
    targetProjectIds: ['p1', 'p2'],
    controlProjectId: 'p1',
    sourceHash: 'deadbeef1234'
  });
  assert.equal(
    envVars,
    'TARGET_PROJECT_IDS=p1+p2,TARGET_PROJECT_ID=p1,CONTROL_PROJECT_ID=p1,KILL_SWITCH_THRESHOLD=0.9,SOURCE_HASH=deadbeef1234'
  );

  const multiName = formatBudgetDisplayName({
    targetCount: 4,
    numericAmount: '10000',
    finalCurrency: 'TWD',
    periodLabel: 'from 2026-12-07'
  });
  assert.ok(multiName.length <= 60);
  assert.match(multiName, /from 2026-12-07\)$/);
});

test('resolveBudgetMatch: 應正確判斷新建、完全符合、舊版補過濾、重疊擴編與不相交衝突', () => {
  const fullTopic = 'projects/ctrl/topics/billing-kill-switch';
  const mkBudget = (name, projects, topic = fullTopic) => ({
    name,
    displayName: name,
    budgetFilter: { projects },
    notificationsRule: { pubsubTopic: topic }
  });

  assert.equal(
    resolveBudgetMatch({ budgets: [], fullTopic, targetFilters: ['projects/1', 'projects/2'] }).action,
    'create'
  );

  const exactRes = resolveBudgetMatch({
    budgets: [mkBudget('b1', ['projects/2', 'projects/1'])],
    fullTopic,
    targetFilters: ['projects/1', 'projects/2']
  });
  assert.equal(exactRes.action, 'update');
  assert.equal(exactRes.reason, 'exact');

  const legacyRes = resolveBudgetMatch({
    budgets: [mkBudget('b-legacy', [])],
    fullTopic,
    targetFilters: ['projects/1', 'projects/2']
  });
  assert.equal(legacyRes.action, 'update');
  assert.equal(legacyRes.reason, 'legacy_add_filter');

  const expandRes = resolveBudgetMatch({
    budgets: [mkBudget('b1', ['projects/1'])],
    fullTopic,
    targetFilters: ['projects/1', 'projects/2']
  });
  assert.equal(expandRes.action, 'update');
  assert.equal(expandRes.reason, 'update_targets');

  const disjointConflict = resolveBudgetMatch({
    budgets: [mkBudget('b1', ['projects/9'])],
    fullTopic,
    targetFilters: ['projects/1', 'projects/2'],
    syncTargets: false
  });
  assert.equal(disjointConflict.action, 'conflict');
  assert.equal(disjointConflict.reason, 'disjoint_targets');

  const disjointSynced = resolveBudgetMatch({
    budgets: [mkBudget('b1', ['projects/9'])],
    fullTopic,
    targetFilters: ['projects/1', 'projects/2'],
    syncTargets: true
  });
  assert.equal(disjointSynced.action, 'update');
  assert.equal(disjointSynced.reason, 'update_targets');

  const multiConflict = resolveBudgetMatch({
    budgets: [mkBudget('b1', ['projects/1']), mkBudget('b2', ['projects/3'])],
    fullTopic,
    targetFilters: ['projects/1', 'projects/2']
  });
  assert.equal(multiConflict.action, 'conflict');
  assert.equal(multiConflict.reason, 'multiple_budgets');
});

test('setupKillSwitch 端到端: 多專案完整部署、防呆忽略殘留 TARGET_PROJECT_ID 與共用預算建立', () => {
  const commands = [];
  const execSyncImpl = (cmd) => {
    commands.push(cmd);
    if (cmd.includes('billing projects describe proj-a')) {
      return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
    }
    if (cmd.includes('billing projects describe proj-b')) {
      return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
    }
    if (cmd.includes('billing accounts describe 01BA-111')) {
      return JSON.stringify({ currencyCode: 'TWD' });
    }
    if (cmd.includes('projects describe proj-a --format="value(projectNumber)"')) return '111\n';
    if (cmd.includes('projects describe proj-b --format="value(projectNumber)"')) return '222\n';
    if (cmd.includes('billing budgets list')) return '[]';
    if (cmd.includes('functions describe')) {
      if (commands.some((c) => c.includes('functions deploy'))) {
        return 'sa-kill@ctrl.iam.gserviceaccount.com\n';
      }
      throw new Error('Not found');
    }
    return '';
  };

  const ok = setupKillSwitch({
    targetProjectIds: ['proj-a', 'proj-b'],
    controlProjectId: 'proj-a',
    budgetAmount: '300',
    calendarPeriod: 'custom',
    startDate: '2026-12-07',
    deps: createReadyGcloudDeps(execSyncImpl, {
      env: { TARGET_PROJECT_ID: 'stale-old-proj' }
    })
  });

  assert.equal(ok, true);
  assert.equal(commands.some((c) => c.includes('stale-old-proj')), false);

  const deployCmd = commands.find((c) => c.includes('functions deploy billing-kill-switch-fn'));
  assert.ok(deployCmd);
  assert.match(deployCmd, /TARGET_PROJECT_IDS=proj-a\+proj-b/);
  assert.match(deployCmd, /CONTROL_PROJECT_ID=proj-a/);

  assert.ok(commands.some((c) => c.includes('projects add-iam-policy-binding proj-a') && c.includes('roles/billing.projectManager')));
  assert.ok(commands.some((c) => c.includes('projects add-iam-policy-binding proj-a') && c.includes('roles/browser')));
  assert.ok(commands.some((c) => c.includes('projects add-iam-policy-binding proj-b') && c.includes('roles/billing.projectManager')));
  assert.ok(commands.some((c) => c.includes('projects add-iam-policy-binding proj-b') && c.includes('roles/browser')));
  assert.ok(commands.some((c) => c.includes('billing accounts add-iam-policy-binding 01BA-111') && c.includes('roles/billing.viewer')));

  const createBudgetCmd = commands.find((c) => c.includes('billing budgets create'));
  assert.ok(createBudgetCmd);
  assert.match(createBudgetCmd, /--filter-projects=projects\/111,projects\/222/);
  assert.match(createBudgetCmd, /--credit-types-treatment=exclude-all-credits/);
  assert.match(createBudgetCmd, /--budget-amount=300TWD/);
});

test('setupKillSwitch 端到端: 不同帳單帳戶與預算衝突皆應在部署函式前中止', () => {
  const diffBaCommands = [];
  const diffBaOk = setupKillSwitch({
    targetProjectIds: ['proj-a', 'proj-b'],
    budgetAmount: '300',
    deps: createReadyGcloudDeps((cmd) => {
      diffBaCommands.push(cmd);
      if (cmd.includes('billing projects describe proj-a')) {
        return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
      }
      if (cmd.includes('billing projects describe proj-b')) {
        return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-222' });
      }
      return '';
    })
  });
  assert.equal(diffBaOk, false);
  assert.equal(diffBaCommands.some((c) => c.includes('services enable') || c.includes('functions deploy')), false);

  const conflictCommands = [];
  const conflictOk = setupKillSwitch({
    targetProjectIds: ['proj-a', 'proj-b'],
    controlProjectId: 'proj-a',
    budgetAmount: '300',
    deps: createReadyGcloudDeps((cmd) => {
      conflictCommands.push(cmd);
      if (cmd.includes('billing projects describe')) {
        return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
      }
      if (cmd.includes('billing accounts describe')) {
        return JSON.stringify({ currencyCode: 'TWD' });
      }
      if (cmd.includes('projects describe proj-a')) return '111\n';
      if (cmd.includes('projects describe proj-b')) return '222\n';
      if (cmd.includes('billing budgets list')) {
        return JSON.stringify([
          {
            name: 'billingAccounts/01BA-111/budgets/other',
            displayName: 'Other Budget',
            budgetFilter: { projects: ['projects/999'] },
            notificationsRule: { pubsubTopic: 'projects/proj-a/topics/billing-kill-switch' }
          }
        ]);
      }
      return '';
    })
  });
  assert.equal(conflictOk, false);
  assert.equal(conflictCommands.some((c) => c.includes('functions deploy') || c.includes('billing budgets create')), false);
});

test('setupKillSwitch 端到端: dryRunTest 支援僅傳 controlProjectId，且在目標清單不符時拒絕演練', () => {
  const dryRunCommands = [];
  const dryRunOk = setupKillSwitch({
    controlProjectId: 'ctrl-proj',
    dryRunTest: true,
    deps: createReadyGcloudDeps((cmd) => {
      dryRunCommands.push(cmd);
      if (cmd.includes('config get-value project')) return '(unset)\n';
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
      return '';
    })
  });
  assert.equal(dryRunOk, true);
  const pubCmd = dryRunCommands.find((c) => c.includes('pubsub topics publish'));
  assert.ok(pubCmd);
  assert.doesNotMatch(pubCmd, /targetProjectId/);

  const mismatchCommands = [];
  const mismatchOk = setupKillSwitch({
    controlProjectId: 'ctrl-proj',
    targetProjectIds: ['proj-a', 'proj-c'],
    dryRunTest: true,
    deps: createReadyGcloudDeps((cmd) => {
      mismatchCommands.push(cmd);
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
      return '';
    })
  });
  assert.equal(mismatchOk, false);
  assert.equal(mismatchCommands.some((c) => c.includes('pubsub topics publish')), false);
});

test('parseCliArgs: 應正確解析 --resume-billing 旗標與多專案目標', () => {
  const parsed = parseCliArgs([
    '--resume-billing',
    '--target-projects=proj-a,proj-b',
    '--control-project=ctrl-proj',
    '--billing-account=01BA-111'
  ]);
  assert.equal(parsed.resumeBilling, true);
  assert.deepEqual(parsed.targetProjectIds, ['proj-a', 'proj-b']);
  assert.equal(parsed.controlProjectId, 'ctrl-proj');
  assert.equal(parsed.billingAccountId, '01BA-111');
});

test('resumeProjectsBilling: 部分專案重啟帳單與取消熔斷時應先撤銷 IAM 再重連帳單，並保留預算條件與縮減函式', () => {
  const executed = [];
  const ok = setupKillSwitch({
    resumeBilling: true,
    controlProjectId: 'ctrl-proj',
    targetProjectIds: ['proj-a'],
    billingAccountId: '01BA-111',
    deps: createReadyGcloudDeps((cmd) => {
      executed.push(cmd);
      if (cmd.includes('billing projects describe proj-a')) {
        return JSON.stringify({ billingEnabled: false, billingAccountName: '' });
      }
      if (cmd.includes('billing projects describe ctrl-proj')) {
        return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
      }
      if (cmd.includes('functions describe')) {
        return JSON.stringify({
          state: 'ACTIVE',
          serviceConfig: {
            serviceAccountEmail: 'sa-kill@ctrl.iam.gserviceaccount.com',
            environmentVariables: {
              TARGET_PROJECT_IDS: 'proj-a+proj-b',
              CONTROL_PROJECT_ID: 'ctrl-proj',
              SOURCE_HASH: 'hash12345678'
            }
          }
        });
      }
      if (cmd.includes('billing budgets list')) {
        return JSON.stringify([
          {
            name: 'billingAccounts/01BA-111/budgets/b-123',
            displayName: '90% Kill-Switch (2 projects, 325 TWD, from 2026-12-07)',
            amount: { specifiedAmount: { units: '325', currencyCode: 'TWD' } },
            budgetFilter: {
              creditTypesTreatment: 'EXCLUDE_ALL_CREDITS',
              projects: ['projects/111', 'projects/222'],
              customPeriod: { startDate: { year: 2026, month: 12, day: 7 } }
            },
            notificationsRule: { pubsubTopic: 'projects/ctrl-proj/topics/billing-kill-switch' }
          }
        ]);
      }
      if (cmd.includes('projects describe proj-a')) return '111\n';
      return '';
    })
  });

  assert.equal(ok, true);
  const removeIamIdx = executed.findIndex(
    (c) => c.includes('projects remove-iam-policy-binding proj-a') && c.includes('roles/billing.projectManager')
  );
  const linkIdx = executed.findIndex((c) => c.includes('billing projects link proj-a --billing-account=01BA-111'));
  assert.ok(removeIamIdx >= 0 && linkIdx >= 0);
  assert.ok(removeIamIdx < linkIdx, '應先撤銷拔電 IAM 權限再重啟帳單，避免競態條件');

  assert.ok(executed.some((c) => c.includes('projects remove-iam-policy-binding proj-a') && c.includes('roles/browser')));
  assert.equal(executed.some((c) => c.includes('projects remove-iam-policy-binding proj-b')), false);

  const deployCmd = executed.find((c) => c.includes('functions deploy billing-kill-switch-fn'));
  assert.ok(deployCmd);
  assert.match(deployCmd, /TARGET_PROJECT_IDS=proj-b,/);

  const updateBudgetCmd = executed.find((c) => c.includes('billing budgets update b-123'));
  assert.ok(updateBudgetCmd);
  assert.match(updateBudgetCmd, /--filter-projects=projects\/222/);
  assert.match(updateBudgetCmd, /--credit-types-treatment=exclude-all-credits/);
  assert.match(updateBudgetCmd, /--start-date=2026-12-07/);
  assert.equal(executed.some((c) => c.includes('billing budgets delete')), false);
  assert.equal(executed.some((c) => c.includes('functions delete')), false);
});

test('resumeProjectsBilling: 全部專案皆取消熔斷時應自動偵測帳單帳戶並刪除預算與熔斷函式', () => {
  const executed = [];
  const ok = resumeProjectsBilling({
    controlProjectId: 'ctrl-proj',
    targetProjectIds: ['proj-a', 'proj-b'],
    deps: createReadyGcloudDeps((cmd) => {
      executed.push(cmd);
      if (cmd.includes('billing projects describe')) {
        return JSON.stringify({ billingEnabled: false, billingAccountName: '' });
      }
      if (cmd.includes('billing accounts list')) {
        return JSON.stringify([{ name: 'billingAccounts/01BA-AUTO', open: true }]);
      }
      if (cmd.includes('functions describe')) {
        return JSON.stringify({
          state: 'ACTIVE',
          serviceConfig: {
            serviceAccountEmail: 'sa-kill@ctrl.iam.gserviceaccount.com',
            environmentVariables: {
              TARGET_PROJECT_IDS: 'proj-a+proj-b',
              CONTROL_PROJECT_ID: 'ctrl-proj'
            }
          }
        });
      }
      if (cmd.includes('billing budgets list')) {
        return JSON.stringify([
          {
            name: 'billingAccounts/01BA-AUTO/budgets/b-999',
            budgetFilter: { projects: ['projects/111', 'projects/222'] },
            notificationsRule: { pubsubTopic: 'projects/ctrl-proj/topics/billing-kill-switch' }
          }
        ]);
      }
      if (cmd.includes('projects describe proj-a')) return '111\n';
      if (cmd.includes('projects describe proj-b')) return '222\n';
      return '';
    })
  });

  assert.equal(ok, true);
  assert.ok(executed.some((c) => c.includes('billing projects link proj-a --billing-account=01BA-AUTO')));
  assert.ok(executed.some((c) => c.includes('billing projects link proj-b --billing-account=01BA-AUTO')));
  assert.ok(executed.some((c) => c.includes('billing budgets delete b-999 --billing-account=01BA-AUTO')));
  assert.ok(executed.some((c) => c.includes('functions delete billing-kill-switch-fn')));
  assert.ok(executed.some((c) => c.includes('billing accounts remove-iam-policy-binding 01BA-AUTO') && c.includes('roles/billing.viewer')));
});

test('resumeProjectsBilling 邊界 1: 控制專案仍斷電時，應自動切換預算 API 配額專案且不因函式部署失敗崩潰', () => {
  const executed = [];
  const ok = resumeProjectsBilling({
    controlProjectId: 'ctrl-proj',
    targetProjectIds: ['proj-a'],
    billingAccountId: '01BA-111',
    deps: createReadyGcloudDeps((cmd) => {
      executed.push(cmd);
      if (cmd.includes('billing projects describe')) {
        return JSON.stringify({ billingEnabled: false, billingAccountName: '' });
      }
      if (cmd.includes('functions describe')) {
        return JSON.stringify({
          state: 'ACTIVE',
          serviceConfig: {
            serviceAccountEmail: 'sa-kill@ctrl.iam.gserviceaccount.com',
            environmentVariables: {
              TARGET_PROJECT_IDS: 'ctrl-proj+proj-a',
              CONTROL_PROJECT_ID: 'ctrl-proj'
            }
          }
        });
      }
      if (cmd.includes('billing budgets list')) {
        return JSON.stringify([
          {
            name: 'billingAccounts/01BA-111/budgets/b-ctrl',
            amount: { specifiedAmount: { units: '325', currencyCode: 'TWD' } },
            budgetFilter: {
              creditTypesTreatment: 'EXCLUDE_ALL_CREDITS',
              projects: ['projects/100', 'projects/111'],
              calendarPeriod: 'MONTH'
            },
            notificationsRule: { pubsubTopic: 'projects/ctrl-proj/topics/billing-kill-switch' }
          }
        ]);
      }
      if (cmd.includes('projects describe proj-a')) return '111\n';
      return '';
    })
  });

  assert.equal(ok, true);
  const listCmd = executed.find((c) => c.includes('billing budgets list'));
  assert.match(listCmd, /--billing-project=proj-a/);
  const updateCmd = executed.find((c) => c.includes('billing budgets update b-ctrl'));
  assert.ok(updateCmd);
  assert.match(updateCmd, /--billing-project=proj-a/);
  assert.match(updateCmd, /--filter-projects=projects\/100/);
  assert.match(updateCmd, /--calendar-period=month/);
  assert.equal(executed.some((c) => c.includes('functions deploy')), false);
});

test('resumeProjectsBilling 邊界 2: 找不到熔斷函式時絕不誤刪不相關專案的既有預算', () => {
  const executed = [];
  const ok = resumeProjectsBilling({
    controlProjectId: 'ctrl-proj',
    targetProjectIds: ['proj-unrelated'],
    billingAccountId: '01BA-111',
    deps: createReadyGcloudDeps((cmd) => {
      executed.push(cmd);
      if (cmd.includes('billing projects describe ctrl-proj')) {
        return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
      }
      if (cmd.includes('billing projects describe proj-unrelated')) {
        return JSON.stringify({ billingEnabled: false, billingAccountName: '' });
      }
      if (cmd.includes('functions describe')) {
        throw new Error('NOT_FOUND');
      }
      if (cmd.includes('billing budgets list')) {
        return JSON.stringify([
          {
            name: 'billingAccounts/01BA-111/budgets/b-other',
            budgetFilter: { projects: ['projects/999'] },
            notificationsRule: { pubsubTopic: 'projects/ctrl-proj/topics/billing-kill-switch' }
          }
        ]);
      }
      if (cmd.includes('projects describe proj-unrelated')) return '888\n';
      return '';
    })
  });

  assert.equal(ok, true);
  assert.ok(executed.some((c) => c.includes('billing projects link proj-unrelated')));
  assert.equal(executed.some((c) => c.includes('billing budgets delete')), false);
  assert.equal(executed.some((c) => c.includes('billing budgets update')), false);
  assert.equal(executed.some((c) => c.includes('functions delete')), false);
});

test('buildBudgetFilterPreservationFlags: 應正確保留 exclude-all-credits 與 customPeriod/calendarPeriod', () => {
  assert.deepEqual(
    buildBudgetFilterPreservationFlags({
      budgetFilter: {
        creditTypesTreatment: 'EXCLUDE_ALL_CREDITS',
        customPeriod: {
          startDate: { year: 2026, month: 12, day: 7 },
          endDate: { year: 2026, month: 12, day: 31 }
        }
      }
    }),
    ['--credit-types-treatment=exclude-all-credits', '--start-date=2026-12-07', '--end-date=2026-12-31']
  );

  assert.deepEqual(
    buildBudgetFilterPreservationFlags({
      budgetFilter: {
        creditTypesTreatment: 'EXCLUDE_ALL_CREDITS',
        calendarPeriod: 'MONTH'
      }
    }),
    ['--credit-types-treatment=exclude-all-credits', '--calendar-period=month']
  );
});

test('createStopBillingHandler (Cloud Monitoring v1.2): 僅於 incident.state=open 且在白名單時精準斷電，closed 與未授權專案一律略過', async () => {
  const unlinked = [];
  const mockClient = {
    async getProjectBillingInfo() {
      return [{ billingEnabled: true }];
    },
    async updateProjectBillingInfo({ name, projectBillingInfo }) {
      assert.equal(projectBillingInfo.billingAccountName, '');
      unlinked.push(name);
    }
  };

  const handler = createStopBillingHandler({
    billingClient: mockClient,
    env: {
      TARGET_PROJECT_IDS: 'proj-ctrl+proj-a+proj-b',
      CONTROL_PROJECT_ID: 'proj-ctrl'
    }
  });

  // 1. closed 復原事件絕不可觸發二度斷電
  await handler(
    encodePubSubEvent({
      version: '1.2',
      incident: {
        incident_id: 'inc-1',
        scoping_project_id: 'proj-b',
        state: 'closed',
        policy_name: 'Antigravity Pulse Kill-Switch (proj-b)',
        condition_name: 'Vertex AI Token Burst'
      }
    })
  );
  assert.deepEqual(unlinked, []);

  // 2. 偽造或未在白名單的專案絕不可觸發任何專案斷電
  await handler(
    encodePubSubEvent({
      version: '1.2',
      incident: {
        incident_id: 'inc-2',
        scoping_project_id: 'evil-unlisted-proj',
        state: 'open',
        policy_name: 'Spoofed Policy'
      }
    })
  );
  assert.deepEqual(unlinked, []);

  // 3. 合法白名單專案 open 事件：預設只精準解綁該失控專案，不波及其他專案
  await handler(
    encodePubSubEvent({
      version: '1.2',
      incident: {
        incident_id: 'inc-3',
        scoping_project_id: 'proj-b',
        state: 'open',
        policy_name: 'Antigravity Pulse Kill-Switch (proj-b)',
        condition_name: 'Vertex AI HTTP 429 Storm'
      }
    })
  );
  assert.deepEqual(unlinked, ['projects/proj-b']);
});

test('evaluateKillSwitchTrigger: 支援 MONITORING_UNLINK_SCOPE=all 全員斷電、單專案缺 scoping 降級與多專案缺 scoping 拒絕誤殺', () => {
  assert.equal(
    extractIncidentProjectId({ resource: { labels: { project_id: 'proj-from-resource' } } }),
    'proj-from-resource'
  );

  const allScope = evaluateKillSwitchTrigger(
    {
      version: '1.2',
      incident: { state: 'open', scoping_project_id: 'proj-a', policy_name: 'Pulse' }
    },
    {
      targetProjectIds: ['proj-ctrl', 'proj-a', 'proj-b'],
      controlProjectId: 'proj-ctrl',
      monitoringUnlinkScope: 'all'
    }
  );
  assert.equal(allScope.shouldUnlink, true);
  assert.deepEqual(allScope.targets, ['proj-a', 'proj-b', 'proj-ctrl']);

  const multiMissingProject = evaluateKillSwitchTrigger(
    { version: '1.2', incident: { state: 'open', policy_name: 'Pulse' } },
    { targetProjectIds: ['proj-a', 'proj-b'], controlProjectId: 'proj-a' }
  );
  assert.equal(multiMissingProject.shouldUnlink, false);
  assert.equal(multiMissingProject.reason, 'missing_incident_project_multi_target');

  const singleMissingProject = evaluateKillSwitchTrigger(
    { version: '1.2', incident: { state: 'open', policy_name: 'Pulse' } },
    { targetProjectIds: ['proj-solo'], controlProjectId: 'proj-solo' }
  );
  assert.equal(singleMissingProject.shouldUnlink, true);
  assert.deepEqual(singleMissingProject.targets, ['proj-solo']);
});

test('setupKillSwitch --deploy-function-only: 無須 --amount 即可部署 Pub/Sub、函式與 IAM 且不建立 90% 預算', () => {
  const parsed = parseCliArgs([
    '--deploy-function-only',
    '--target-projects=proj-a,proj-b',
    '--control-project=proj-a',
    '--monitoring-scope=all'
  ]);
  assert.equal(parsed.deployFunctionOnly, true);
  assert.equal(parsed.monitoringUnlinkScope, 'all');

  const commands = [];
  const syncedLabels = [];
  const ok = setupKillSwitch({
    deployFunctionOnly: true,
    targetProjectIds: ['proj-a', 'proj-b'],
    controlProjectId: 'proj-a',
    monitoringUnlinkScope: 'all',
    deps: createReadyGcloudDeps(
      (cmd) => {
        commands.push(cmd);
        if (cmd.includes('billing projects describe proj-a')) {
          return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
        }
        if (cmd.includes('billing projects describe proj-b')) {
          return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
        }
        if (cmd.includes('functions describe')) {
          if (commands.some((c) => c.includes('functions deploy'))) {
            return 'sa-kill@ctrl.iam.gserviceaccount.com\n';
          }
          throw new Error('NOT_FOUND');
        }
        return '';
      },
      {
        syncProjectLabelsImpl: (req) => {
          syncedLabels.push(req);
          return { ok: true };
        }
      }
    )
  });

  assert.equal(ok, true);
  const deployCmd = commands.find((c) => c.includes('functions deploy billing-kill-switch-fn'));
  assert.ok(deployCmd);
  assert.match(deployCmd, /MONITORING_UNLINK_SCOPE=all/);
  assert.equal(commands.some((c) => c.includes('billing budgets')), false);
  assert.ok(commands.some((c) => c.includes('projects add-iam-policy-binding proj-b') && c.includes('roles/billing.projectManager')));
  // --deploy-function-only 僅寫 agy_managed=true，不可誤寫 agy_budget_guard=active
  assert.ok(syncedLabels.some((r) => r.projectId === 'proj-a' && r.labelArg === 'agy_managed=true'));
  assert.ok(syncedLabels.some((r) => r.projectId === 'proj-b' && r.labelArg === 'agy_managed=true'));
  assert.equal(syncedLabels.some((r) => r.labelArg.includes('agy_budget_guard=active')), false);
});

test('setupKillSwitch 與 resumeProjectsBilling 專案標籤同步: 建預算寫 active、縮編移出寫 off、重啟取消寫 off 且無關專案與 dry-run 不寫標籤', () => {
  // 1. 建立 90% 預算並從 [proj-a, proj-old] 縮減為 [proj-a] -> proj-a 寫 active，被移出的 proj-old 寫 off
  const setupCmds = [];
  const setupLabels = [];
  const setupOk = setupKillSwitch({
    targetProjectIds: ['proj-a'],
    controlProjectId: 'proj-a',
    budgetAmount: '300',
    calendarPeriod: 'custom',
    startDate: '2026-12-07',
    deps: createReadyGcloudDeps(
      (cmd) => {
        setupCmds.push(cmd);
        if (cmd.includes('billing projects describe proj-a')) {
          return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
        }
        if (cmd.includes('billing accounts describe 01BA-111')) return JSON.stringify({ currencyCode: 'TWD' });
        if (cmd.includes('projects describe proj-a')) return '111\n';
        if (cmd.includes('billing budgets list')) {
          return JSON.stringify([
            {
              name: 'billingAccounts/01BA-111/budgets/b-1',
              budgetFilter: { projects: ['projects/111', 'projects/999'] },
              notificationsRule: { pubsubTopic: 'projects/proj-a/topics/billing-kill-switch' }
            }
          ]);
        }
        if (cmd.includes('functions describe')) {
          if (setupCmds.some((c) => c.includes('functions deploy'))) {
            return 'sa-kill@ctrl.iam.gserviceaccount.com\n';
          }
          return JSON.stringify({
            state: 'ACTIVE',
            serviceConfig: {
              serviceAccountEmail: 'sa-kill@ctrl.iam.gserviceaccount.com',
              environmentVariables: {
                TARGET_PROJECT_IDS: 'proj-a+proj-old',
                CONTROL_PROJECT_ID: 'proj-a',
                SOURCE_HASH: 'hash12345678'
              }
            }
          });
        }
        return '';
      },
      {
        syncProjectLabelsImpl: (req) => {
          setupLabels.push(req);
          return { ok: true };
        }
      }
    )
  });
  assert.equal(setupOk, true);
  assert.ok(
    setupLabels.some((r) => r.projectId === 'proj-a' && r.labelArg === 'agy_budget_guard=active,agy_managed=true')
  );
  assert.ok(
    setupLabels.some((r) => r.projectId === 'proj-old' && r.labelArg === 'agy_budget_guard=off,agy_managed=true')
  );

  // 2. resumeProjectsBilling 取消 proj-a 90% 預算 -> proj-a 寫 off，剩餘仍受保護的 proj-b 不寫 off
  const resumeLabels = [];
  const resumeOk = resumeProjectsBilling({
    controlProjectId: 'ctrl-proj',
    targetProjectIds: ['proj-a'],
    billingAccountId: '01BA-111',
    deps: createReadyGcloudDeps(
      (cmd) => {
        if (cmd.includes('billing projects describe proj-a')) {
          return JSON.stringify({ billingEnabled: false, billingAccountName: '' });
        }
        if (cmd.includes('billing projects describe ctrl-proj')) {
          return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
        }
        if (cmd.includes('functions describe')) {
          return JSON.stringify({
            state: 'ACTIVE',
            serviceConfig: {
              serviceAccountEmail: 'sa-kill@ctrl.iam.gserviceaccount.com',
              environmentVariables: { TARGET_PROJECT_IDS: 'proj-a+proj-b', CONTROL_PROJECT_ID: 'ctrl-proj' }
            }
          });
        }
        if (cmd.includes('billing budgets list')) {
          return JSON.stringify([
            {
              name: 'billingAccounts/01BA-111/budgets/b-1',
              amount: { specifiedAmount: { units: '300', currencyCode: 'TWD' } },
              budgetFilter: { projects: ['projects/111', 'projects/222'], calendarPeriod: 'MONTH' },
              notificationsRule: { pubsubTopic: 'projects/ctrl-proj/topics/billing-kill-switch' }
            }
          ]);
        }
        if (cmd.includes('projects describe proj-a')) return '111\n';
        return '';
      },
      {
        syncProjectLabelsImpl: (req) => {
          resumeLabels.push(req);
          return { ok: true };
        }
      }
    )
  });
  assert.equal(resumeOk, true);
  assert.ok(
    resumeLabels.some((r) => r.projectId === 'proj-a' && r.labelArg === 'agy_budget_guard=off,agy_managed=true')
  );
  assert.equal(resumeLabels.some((r) => r.projectId === 'proj-b'), false);

  // 3. 無關專案重啟帳單（原不在預算與函式保護內）不應寫入標籤
  const unrelatedLabels = [];
  const unrelatedOk = resumeProjectsBilling({
    controlProjectId: 'ctrl-proj',
    targetProjectIds: ['proj-unrelated'],
    billingAccountId: '01BA-111',
    deps: createReadyGcloudDeps(
      (cmd) => {
        if (cmd.includes('billing projects describe ctrl-proj')) {
          return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-111' });
        }
        if (cmd.includes('billing projects describe proj-unrelated')) {
          return JSON.stringify({ billingEnabled: false, billingAccountName: '' });
        }
        if (cmd.includes('functions describe')) throw new Error('NOT_FOUND');
        if (cmd.includes('billing budgets list')) return '[]';
        return '';
      },
      {
        syncProjectLabelsImpl: (req) => {
          unrelatedLabels.push(req);
          return { ok: true };
        }
      }
    )
  });
  assert.equal(unrelatedOk, true);
  assert.equal(unrelatedLabels.length, 0);

  // 4. dryRunTest 不得修改專案標籤
  const dryLabels = [];
  const dryOk = setupKillSwitch({
    controlProjectId: 'ctrl-proj',
    dryRunTest: true,
    deps: createReadyGcloudDeps(
      (cmd) => {
        if (cmd.includes('functions describe')) {
          return JSON.stringify({
            state: 'ACTIVE',
            serviceConfig: {
              environmentVariables: { TARGET_PROJECT_IDS: 'proj-a', SOURCE_HASH: 'hash12345678' }
            }
          });
        }
        return '';
      },
      {
        syncProjectLabelsImpl: (req) => {
          dryLabels.push(req);
          return { ok: true };
        }
      }
    )
  });
  assert.equal(dryOk, true);
  assert.equal(dryLabels.length, 0);
});

test('createStopBillingHandler & evaluateKillSwitchTrigger: 收到 Cloud Billing Cost Anomaly 通知時應明確辨識為 billing_anomaly 且不誤拔帳單', async () => {
  const anomalyPayload = {
    anomalyName: 'billingAccounts/0154ED-964B54-8D7CF0/anomalies/abc123',
    billingAccountName: 'billingAccounts/0154ED-964B54-8D7CF0',
    resourceName: '//cloudresourcemanager.googleapis.com/projects/proj-a',
    resourceDisplayName: 'proj-a',
    detectionDate: '2026-12-18',
    scope: 'PROJECT',
    actualSpendAmount: 2775,
    deviationAmount: 2600,
    deviationPercentage: 1485.7
  };

  const decision = evaluateKillSwitchTrigger(anomalyPayload, {
    targetProjectIds: ['proj-a'],
    controlProjectId: 'proj-a'
  });
  assert.equal(decision.shouldUnlink, false);
  assert.equal(decision.source, 'billing_anomaly');
  assert.equal(decision.reason, 'anomaly_notification_info_only');
  assert.deepEqual(decision.targets, []);

  let billingCalls = 0;
  const mockClient = {
    async getProjectBillingInfo() {
      billingCalls += 1;
      return [{ billingEnabled: true }];
    },
    async updateProjectBillingInfo() {
      billingCalls += 1;
    }
  };
  const handler = createStopBillingHandler({
    billingClient: mockClient,
    env: { TARGET_PROJECT_IDS: 'proj-a', CONTROL_PROJECT_ID: 'proj-a' }
  });
  await handler(encodePubSubEvent(anomalyPayload));
  assert.equal(billingCalls, 0);
});

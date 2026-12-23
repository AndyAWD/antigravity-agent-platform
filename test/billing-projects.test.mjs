import test from 'node:test';
import assert from 'node:assert/strict';
import {
  linkProjectsToBillingAccount,
  listBillingAccountProjects,
  parseBillingProjectsCliArgs,
  unlinkProjectsFromBillingAccount
} from '../skills/setup-guard/scripts/billing-projects.mjs';

function createReadyDeps(execSyncImpl, extra = {}) {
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
    execSyncImpl,
    ...extra
  };
}

test('parseBillingProjectsCliArgs: 應正確解析 --list / --link / --unlink / --cleanup-guards 與目標專案清單', () => {
  const parsed = parseBillingProjectsCliArgs([
    '--unlink',
    '--billing-account=billingAccounts/0154ED-964B54-8D7CF0',
    '--target-projects=proj-a,proj-b',
    '--target-project=proj-c',
    '--control-project=proj-ctrl',
    '--cleanup-guards',
    '--json'
  ]);
  assert.equal(parsed.mode, 'unlink');
  assert.equal(parsed.billingAccountId, '0154ED-964B54-8D7CF0');
  assert.deepEqual(parsed.targetProjectIds, ['proj-a', 'proj-b', 'proj-c']);
  assert.equal(parsed.controlProjectId, 'proj-ctrl');
  assert.equal(parsed.cleanupGuards, true);
  assert.equal(parsed.jsonOutput, true);
});

test('listBillingAccountProjects: 應正確拆分已連線專案與尚未連線至此帳單帳戶之專案', () => {
  const res = listBillingAccountProjects({
    billingAccountId: '01BA-MAIN',
    deps: createReadyDeps((cmd) => {
      if (cmd.includes('billing projects list --billing-account=01BA-MAIN')) {
        return JSON.stringify([
          { projectId: 'proj-linked', billingEnabled: true },
          { projectId: 'proj-off', billingEnabled: false }
        ]);
      }
      if (cmd.includes('projects list')) {
        return JSON.stringify([
          { projectId: 'proj-linked', name: 'Linked', projectNumber: '101' },
          { projectId: 'proj-free', name: 'Free', projectNumber: '102' },
          { projectId: 'proj-other-ba', name: 'Other BA', projectNumber: '103' }
        ]);
      }
      return '';
    })
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.linkedProjects, [{ projectId: 'proj-linked', billingEnabled: true }]);
  assert.deepEqual(res.unlinkedProjects, [
    { projectId: 'proj-free', name: 'Free', projectNumber: '102' },
    { projectId: 'proj-other-ba', name: 'Other BA', projectNumber: '103' }
  ]);
});

test('linkProjectsToBillingAccount: 應冪等略過已連線同帳單專案、連線無帳單專案並記錄改綁舊帳單', () => {
  const commands = [];
  const res = linkProjectsToBillingAccount({
    billingAccountId: '01BA-NEW',
    targetProjectIds: ['proj-already', 'proj-unlinked', 'proj-move'],
    deps: createReadyDeps((cmd) => {
      commands.push(cmd);
      if (cmd.includes('billing projects describe proj-already')) {
        return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-NEW' });
      }
      if (cmd.includes('billing projects describe proj-unlinked')) {
        return JSON.stringify({ billingEnabled: false, billingAccountName: '' });
      }
      if (cmd.includes('billing projects describe proj-move')) {
        return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-OLD' });
      }
      return '';
    })
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.alreadyLinked, ['proj-already']);
  assert.deepEqual(res.linked, [
    { projectId: 'proj-unlinked', previousBillingAccountId: '' },
    { projectId: 'proj-move', previousBillingAccountId: '01BA-OLD' }
  ]);
  assert.equal(commands.some((c) => c.includes('billing projects link proj-already')), false);
  assert.ok(commands.some((c) => c.includes('billing projects link proj-unlinked --billing-account=01BA-NEW')));
  assert.ok(commands.some((c) => c.includes('billing projects link proj-move --billing-account=01BA-NEW')));
});

test('unlinkProjectsFromBillingAccount (純斷開模式): 僅斷開帳單不清理防護，且安全拒絕誤斷歸屬其他帳單之專案', async () => {
  const commands = [];
  let spendCapDeleteCalled = 0;
  let monitoringDeleteCalled = 0;

  const res = await unlinkProjectsFromBillingAccount({
    billingAccountId: '01BA-TARGET',
    targetProjectIds: ['proj-ok', 'proj-other-ba', 'proj-already-off'],
    cleanupGuards: false,
    deps: createReadyDeps(
      (cmd) => {
        commands.push(cmd);
        if (cmd.includes('billing projects describe proj-ok')) {
          return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-TARGET' });
        }
        if (cmd.includes('billing projects describe proj-other-ba')) {
          return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-OTHER' });
        }
        if (cmd.includes('billing projects describe proj-already-off')) {
          return JSON.stringify({ billingEnabled: false, billingAccountName: '' });
        }
        return '';
      },
      {
        deleteSpendCapsImpl: async () => {
          spendCapDeleteCalled += 1;
          return { ok: true, deleted: [] };
        },
        deleteMonitoringGuardsImpl: async () => {
          monitoringDeleteCalled += 1;
          return { ok: true, deleted: [] };
        }
      }
    )
  });

  assert.equal(res.ok, false);
  assert.deepEqual(res.unlinked, ['proj-ok']);
  assert.deepEqual(res.alreadyUnlinked, ['proj-already-off']);
  assert.equal(res.skippedMismatch.length, 1);
  assert.equal(res.skippedMismatch[0].projectId, 'proj-other-ba');
  assert.equal(spendCapDeleteCalled, 0);
  assert.equal(monitoringDeleteCalled, 0);
  assert.ok(commands.some((c) => c.includes('billing projects unlink proj-ok')));
  assert.equal(commands.some((c) => c.includes('billing projects unlink proj-other-ba')), false);
});

test('unlinkProjectsFromBillingAccount (--cleanup-guards 模式): 應於斷開前依序清理 Spend Cap、脈搏斷電、90% 預算與 IAM，並將控制專案壓軸斷開', async () => {
  const events = [];

  const res = await unlinkProjectsFromBillingAccount({
    billingAccountId: '01BA-MAIN',
    targetProjectIds: ['proj-ctrl', 'proj-app'],
    controlProjectId: 'proj-ctrl',
    cleanupGuards: true,
    deps: createReadyDeps(
      (cmd) => {
        events.push(`cmd:${cmd}`);
        if (cmd.includes('billing projects describe proj-ctrl')) {
          return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-MAIN' });
        }
        if (cmd.includes('billing projects describe proj-app')) {
          return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-MAIN' });
        }
        if (cmd.includes('functions describe billing-kill-switch-fn')) {
          return JSON.stringify({
            state: 'ACTIVE',
            serviceConfig: {
              serviceAccountEmail: 'sa-kill@proj-ctrl.iam.gserviceaccount.com',
              environmentVariables: {
                TARGET_PROJECT_IDS: 'proj-ctrl+proj-app',
                CONTROL_PROJECT_ID: 'proj-ctrl'
              }
            }
          });
        }
        if (cmd.includes('billing budgets list')) {
          return JSON.stringify([
            {
              name: 'billingAccounts/01BA-MAIN/budgets/b-all',
              budgetFilter: { projects: ['projects/111', 'projects/222'] },
              notificationsRule: { pubsubTopic: 'projects/proj-ctrl/topics/billing-kill-switch' }
            }
          ]);
        }
        if (cmd.includes('projects describe proj-ctrl --format="value(projectNumber)"')) return '111\n';
        if (cmd.includes('projects describe proj-app --format="value(projectNumber)"')) return '222\n';
        return '';
      },
      {
        deleteSpendCapsImpl: async ({ targetProjectIds, forceLiftFirst }) => {
          events.push(`cleanup:spend-cap:${targetProjectIds.join(',')}:forceLift=${forceLiftFirst}`);
          return { ok: true, deleted: ['cap-1'] };
        },
        deleteMonitoringGuardsImpl: async ({ targetProjectIds }) => {
          events.push(`cleanup:monitoring:${targetProjectIds.join(',')}`);
          return { ok: true, deleted: [{ projectId: 'proj-app', name: 'pol-1' }] };
        },
        resetVertexQuotaCapsImpl: async ({ targetProjectIds }) => {
          events.push(`cleanup:quota:${targetProjectIds.join(',')}`);
          return { ok: true, reset: [{ projectId: 'proj-app', quotaId: 'eval-rpm' }] };
        },
        syncProjectLabelsAsyncImpl: async ({ projectId, labels }) => {
          events.push(`cleanup:labels:${projectId}:${JSON.stringify(labels)}`);
          return { ok: true };
        }
      }
    )
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.unlinked, ['proj-app', 'proj-ctrl']);

  const spendCapIdx = events.findIndex((e) => e.startsWith('cleanup:spend-cap:'));
  const monitoringIdx = events.findIndex((e) => e.startsWith('cleanup:monitoring:'));
  const quotaIdx = events.findIndex((e) => e.startsWith('cleanup:quota:'));
  const deleteBudgetIdx = events.findIndex((e) => e.includes('billing budgets delete b-all'));
  const deleteFnIdx = events.findIndex((e) => e.includes('functions delete billing-kill-switch-fn'));
  const unlinkAppIdx = events.findIndex((e) => e.includes('billing projects unlink proj-app'));
  const unlinkCtrlIdx = events.findIndex((e) => e.includes('billing projects unlink proj-ctrl'));

  assert.ok(spendCapIdx >= 0 && monitoringIdx > spendCapIdx);
  assert.ok(quotaIdx > monitoringIdx);
  assert.ok(deleteBudgetIdx > quotaIdx);
  assert.ok(deleteFnIdx > deleteBudgetIdx);
  assert.ok(unlinkAppIdx > deleteFnIdx, '須先完成所有防護清理後才可斷開帳單');
  assert.ok(unlinkCtrlIdx > unlinkAppIdx, '控制專案必須排在最後斷開');
  assert.ok(events.some((e) => e.includes('cleanup:labels:proj-ctrl:') && e.includes('"agy_budget_guard":"off"')));
  assert.ok(events.some((e) => e.includes('cleanup:labels:proj-app:') && e.includes('"agy_budget_guard":"off"')));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyGcloudError,
  detectGcloud,
  summarizeGcloudError
} from '../skills/setup-guard/scripts/gcloud-utils.mjs';
import { checkEnv } from '../skills/setup-guard/scripts/check-env.mjs';

const MACOS_SANDBOX_GCLOUD_STDERR = `ERROR: gcloud failed to load. This usually indicates corruption in your gcloud installation or problems with your Python interpreter.

Please verify that the following is the path to a working Python 3.10-3.14 executable:
    /opt/homebrew/bin/python3.13

If it is not, please set the CLOUDSDK_PYTHON environment variable to point to a working Python executable.

If you are still experiencing problems, please reinstall the Google Cloud CLI using the instructions here:
    https://cloud.google.com/sdk/docs/install


Traceback (most recent call last):
  File "/opt/homebrew/Caskroom/gcloud-cli/571.0.0/google-cloud-sdk/lib/googlecloudsdk/core/util/files.py", line 1307, in _FileOpener
    return io.open(path, mode, encoding=encoding, newline=newline)
PermissionError: [Errno 1] Operation not permitted: '/Users/test/.config/gcloud/active_config'

googlecloudsdk.core.configurations.named_configs.NamedConfigFileAccessError: Active configuration name could not be read from: [/Users/test/.config/gcloud/active_config].
  Unable to read file [/Users/test/.config/gcloud/active_config]: [Errno 1] Operation not permitted: '/Users/test/.config/gcloud/active_config'`;

function createMockFs({ files = {}, symlinks = {}, deniedPaths = new Set() } = {}) {
  return {
    statSync(p) {
      if (files[p] !== undefined) {
        return { isFile: () => true };
      }
      const err = new Error(`ENOENT: no such file or directory, stat '${p}'`);
      err.code = 'ENOENT';
      throw err;
    },
    accessSync(p) {
      if (deniedPaths.has(p)) {
        const err = new Error(`EPERM: operation not permitted, access '${p}'`);
        err.code = 'EPERM';
        throw err;
      }
      if (files[p] !== undefined) {
        return;
      }
      const err = new Error(`ENOENT: no such file or directory, access '${p}'`);
      err.code = 'ENOENT';
      throw err;
    },
    realpathSync(p) {
      return symlinks[p] || p;
    },
    readFileSync(p) {
      if (deniedPaths.has(p)) {
        const err = new Error(`EPERM: operation not permitted, open '${p}'`);
        err.code = 'EPERM';
        throw err;
      }
      if (files[p] !== undefined) {
        return files[p];
      }
      const err = new Error(`ENOENT: no such file or directory, open '${p}'`);
      err.code = 'ENOENT';
      throw err;
    }
  };
}

test('classifyGcloudError: 同時含 CLOUDSDK_PYTHON 標題與 PermissionError 時應優先分類為 permission_or_sandbox', () => {
  const res = classifyGcloudError(MACOS_SANDBOX_GCLOUD_STDERR);
  assert.equal(res.isPermissionError, true);
  assert.equal(res.category, 'permission_or_sandbox');
});

test('classifyGcloudError: 應正確辨識網路錯誤與純 Python 環境錯誤', () => {
  const net = classifyGcloudError('ERROR: (gcloud.billing.projects.describe) HTTPError: Unable to reach https://cloudbilling.googleapis.com (Could not resolve host)');
  assert.equal(net.isNetworkError, true);
  assert.equal(net.category, 'network');

  const py = classifyGcloudError(
    'ERROR: gcloud failed to load.\nPlease verify that the following is the path to a working Python 3.10-3.14 executable:\n    /opt/homebrew/bin/python3.13\nIf it is not, please set the CLOUDSDK_PYTHON environment variable.'
  );
  assert.equal(py.isPythonError, true);
  assert.equal(py.isPermissionError, false);
  assert.equal(py.category, 'python_env');
});

test('summarizeGcloudError: 應略過泛用 gcloud failed to load 樣板並抽出真正錯誤原因', () => {
  const summary = summarizeGcloudError(MACOS_SANDBOX_GCLOUD_STDERR);
  assert.doesNotMatch(summary, /gcloud failed to load/i);
  assert.doesNotMatch(summary, /CLOUDSDK_PYTHON/i);
  assert.match(summary, /Operation not permitted|NamedConfigFileAccessError/i);
});

test('detectGcloud 情境 1: 執行檔存在於 PATH 但因 Operation not permitted 失敗時，應回報已安裝且 configAccessBlocked=true 並讀取 VERSION 檔', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/opt/homebrew/share/google-cloud-sdk/bin/gcloud': '#!/bin/sh',
      '/opt/homebrew/share/google-cloud-sdk/VERSION': '571.0.0\n'
    },
    symlinks: {
      '/opt/homebrew/bin/gcloud': '/opt/homebrew/share/google-cloud-sdk/bin/gcloud'
    },
    deniedPaths: new Set([
      '/Users/test/.config/gcloud',
      '/Users/test/.config/gcloud/active_config'
    ])
  });

  const execSyncImpl = () => {
    const err = new Error('Command failed');
    err.stderr = Buffer.from(MACOS_SANDBOX_GCLOUD_STDERR);
    throw err;
  };

  const detected = detectGcloud({
    platform: 'darwin',
    env: { PATH: '/opt/homebrew/bin:/usr/bin' },
    homedir: '/Users/test',
    fsImpl,
    execSyncImpl
  });

  assert.equal(detected.installed, true);
  assert.equal(detected.runnable, false);
  assert.equal(detected.path, '/opt/homebrew/bin/gcloud');
  assert.equal(detected.version, 'Google Cloud SDK 571.0.0');
  assert.equal(detected.configAccessBlocked, true);
  assert.equal(detected.errorCategory, 'permission_or_sandbox');
});

test('detectGcloud 情境 2: 執行檔存在但 Python 環境損壞（無權限錯誤）應分類為 python_env', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/Users/test/.config/gcloud': ''
    }
  });

  const execSyncImpl = () => {
    const err = new Error('Command failed');
    err.stderr = Buffer.from(
      'ERROR: gcloud failed to load.\nPlease verify that the following is the path to a working Python 3.10-3.14 executable:\n/opt/homebrew/bin/python3.13\nIf it is not, please set the CLOUDSDK_PYTHON environment variable.'
    );
    throw err;
  };

  const detected = detectGcloud({
    platform: 'darwin',
    env: { PATH: '/opt/homebrew/bin' },
    homedir: '/Users/test',
    fsImpl,
    execSyncImpl
  });

  assert.equal(detected.installed, true);
  assert.equal(detected.runnable, false);
  assert.equal(detected.configAccessBlocked, false);
  assert.equal(detected.errorCategory, 'python_env');
});

test('detectGcloud 情境 3: PATH 與候選路徑皆無且 shell 報 command not found 應回報 installed=false', () => {
  const fsImpl = createMockFs({ files: {} });
  const execSyncImpl = () => {
    const err = new Error('sh: gcloud: command not found');
    err.stderr = Buffer.from('sh: gcloud: command not found');
    throw err;
  };

  const detected = detectGcloud({
    platform: 'darwin',
    env: { PATH: '/usr/bin:/bin' },
    homedir: '/Users/test',
    fsImpl,
    execSyncImpl
  });

  assert.equal(detected.installed, false);
  assert.equal(detected.runnable, false);
  assert.equal(detected.path, '');
});

test('detectGcloud 情境 4: 執行檔存在且 --version 正常時應回報 installed=true 與 runnable=true', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/Users/test/.config/gcloud': '',
      '/Users/test/.config/gcloud/active_config': 'default'
    }
  });
  const execSyncImpl = (cmd) => {
    if (cmd.includes('--version')) {
      return 'Google Cloud SDK 571.0.0\ncore 2026.06.01\n';
    }
    return '';
  };

  const detected = detectGcloud({
    platform: 'darwin',
    env: { PATH: '/opt/homebrew/bin' },
    homedir: '/Users/test',
    fsImpl,
    execSyncImpl
  });

  assert.equal(detected.installed, true);
  assert.equal(detected.runnable, true);
  assert.equal(detected.version, 'Google Cloud SDK 571.0.0');
  assert.equal(detected.configAccessBlocked, false);
});

test('checkEnv 情境 A: 沙盒權限受限應回報 sandbox_or_permission_blocked，且不建議重裝 gcloud', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/opt/homebrew/share/google-cloud-sdk/bin/gcloud': '#!/bin/sh',
      '/opt/homebrew/share/google-cloud-sdk/VERSION': '571.0.0\n'
    },
    symlinks: {
      '/opt/homebrew/bin/gcloud': '/opt/homebrew/share/google-cloud-sdk/bin/gcloud'
    },
    deniedPaths: new Set([
      '/Users/test/.config/gcloud',
      '/Users/test/.config/gcloud/active_config',
      '/Users/test/.config/gcloud/application_default_credentials.json'
    ])
  });

  const execSyncImpl = () => {
    const err = new Error('Command failed');
    err.stderr = Buffer.from(MACOS_SANDBOX_GCLOUD_STDERR);
    throw err;
  };

  const res = checkEnv({
    deps: {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
      homedir: '/Users/test',
      fsImpl,
      execSyncImpl
    }
  });

  assert.equal(res.status, 'sandbox_or_permission_blocked');
  assert.equal(res.gcloudInstalled, true);
  assert.equal(res.gcloudRunnable, false);
  assert.equal(res.gcloudPath, '/opt/homebrew/bin/gcloud');
  assert.equal(res.gcloudVersion, 'Google Cloud SDK 571.0.0');
  assert.equal(res.configAccessBlocked, true);
  assert.equal(res.adcAccessBlocked, true);
  assert.match(res.recommendation, /切勿重新安裝/);
});

test('checkEnv 情境 B: 已登入與設專案但遠端查詢斷網時應回報 network_blocked，不誤判為 billing_disabled', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/Users/test/.config/gcloud': '',
      '/Users/test/.config/gcloud/active_config': 'default',
      '/Users/test/.config/gcloud/application_default_credentials.json': '{"quota_project_id": "demo-proj"}'
    }
  });

  const execSyncImpl = (cmd) => {
    if (cmd.includes('--version')) return 'Google Cloud SDK 571.0.0\n';
    if (cmd.includes('config get-value account')) return 'user@example.com\n';
    if (cmd.includes('config get-value project')) return 'demo-proj\n';
    if (cmd.includes('billing projects describe') || cmd.includes('functions describe')) {
      const err = new Error('Network error');
      err.stderr = Buffer.from('ERROR: (gcloud) Unable to reach https://cloudbilling.googleapis.com: Could not resolve host');
      throw err;
    }
    return '';
  };

  const res = checkEnv({
    deps: {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
      homedir: '/Users/test',
      fsImpl,
      execSyncImpl
    }
  });

  assert.equal(res.status, 'network_blocked');
  assert.equal(res.gcloudInstalled, true);
  assert.equal(res.gcloudRunnable, true);
  assert.equal(res.authenticatedAccount, 'user@example.com');
  assert.equal(res.currentProject, 'demo-proj');
  assert.equal(res.networkBlocked, true);
  assert.equal(res.adcExists, true);
});

test('checkEnv 情境 C: 就緒環境應列出同帳單帳戶專案與已保護專案清單', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/Users/test/.config/gcloud': '',
      '/Users/test/.config/gcloud/active_config': 'default',
      '/Users/test/.config/gcloud/application_default_credentials.json': '{"quota_project_id": "ctrl-proj"}'
    }
  });

  const execSyncImpl = (cmd) => {
    if (cmd.includes('--version')) return 'Google Cloud SDK 571.0.0\n';
    if (cmd.includes('config get-value account')) return 'user@example.com\n';
    if (cmd.includes('config get-value project')) return 'ctrl-proj\n';
    if (cmd.includes('billing projects describe')) {
      return JSON.stringify({
        billingEnabled: true,
        billingAccountName: 'billingAccounts/01ABCD-234567-89EFGH'
      });
    }
    if (cmd.includes('billing accounts describe')) {
      return JSON.stringify({
        currencyCode: 'TWD',
        displayName: 'Test Billing'
      });
    }
    if (cmd.includes('billing projects list')) {
      return JSON.stringify([
        { projectId: 'ctrl-proj', billingEnabled: true },
        { projectId: 'app-proj', billingEnabled: true },
        { projectId: 'disabled-proj', billingEnabled: false }
      ]);
    }
    if (cmd.includes('functions describe')) {
      return JSON.stringify({
        state: 'ACTIVE',
        serviceConfig: {
          environmentVariables: {
            TARGET_PROJECT_IDS: 'ctrl-proj+app-proj',
            SOURCE_HASH: 'abc123def456'
          }
        }
      });
    }
    return '';
  };

  const res = checkEnv({
    deps: {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
      homedir: '/Users/test',
      fsImpl,
      execSyncImpl
    }
  });

  assert.equal(res.status, 'ready');
  assert.equal(res.billingCurrency, 'TWD');
  assert.equal(res.killSwitchFunctionDeployed, true);
  assert.equal(res.killSwitchSourceHash, 'abc123def456');
  assert.deepEqual(res.killSwitchProtectedProjects, ['ctrl-proj', 'app-proj']);
  assert.deepEqual(res.billingAccountProjects, [
    { projectId: 'ctrl-proj', billingEnabled: true },
    { projectId: 'app-proj', billingEnabled: true }
  ]);
  assert.deepEqual(res.accessibleProjects, []);
});

test('checkEnv 情境 D: 未設定預設專案時應回傳 accessibleProjects 供多選清單使用', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/Users/test/.config/gcloud': '',
      '/Users/test/.config/gcloud/active_config': 'default'
    }
  });

  const execSyncImpl = (cmd) => {
    if (cmd.includes('--version')) return 'Google Cloud SDK 571.0.0\n';
    if (cmd.includes('config get-value account')) return 'user@example.com\n';
    if (cmd.includes('config get-value project')) return '(unset)\n';
    if (cmd.includes('projects list')) {
      return JSON.stringify([
        { projectId: 'proj-1', name: 'Project One', projectNumber: '111' },
        { projectId: 'proj-2', name: 'Project Two', projectNumber: '222' }
      ]);
    }
    return '';
  };

  const res = checkEnv({
    deps: {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
      homedir: '/Users/test',
      fsImpl,
      execSyncImpl
    }
  });

  assert.equal(res.status, 'no_project');
  assert.deepEqual(res.accessibleProjects, [
    { projectId: 'proj-1', name: 'Project One', projectNumber: '111' },
    { projectId: 'proj-2', name: 'Project Two', projectNumber: '222' }
  ]);
});

test('checkEnv 情境 E: 熔斷函式狀態非 ACTIVE 時不應回報為已部署或填入受保護清單', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/Users/test/.config/gcloud': '',
      '/Users/test/.config/gcloud/active_config': 'default',
      '/Users/test/.config/gcloud/application_default_credentials.json': '{"quota_project_id": "ctrl-proj"}'
    }
  });

  const execSyncImpl = (cmd) => {
    if (cmd.includes('--version')) return 'Google Cloud SDK 571.0.0\n';
    if (cmd.includes('config get-value account')) return 'user@example.com\n';
    if (cmd.includes('config get-value project')) return 'ctrl-proj\n';
    if (cmd.includes('billing projects describe')) {
      return JSON.stringify({
        billingEnabled: true,
        billingAccountName: 'billingAccounts/01ABCD-234567-89EFGH'
      });
    }
    if (cmd.includes('billing accounts describe')) {
      return JSON.stringify({ currencyCode: 'TWD', displayName: 'Test Billing' });
    }
    if (cmd.includes('functions describe')) {
      return JSON.stringify({
        state: 'FAILED',
        serviceConfig: {
          environmentVariables: {
            TARGET_PROJECT_IDS: 'ctrl-proj+app-proj',
            SOURCE_HASH: 'abc123def456'
          }
        }
      });
    }
    return '';
  };

  const res = checkEnv({
    deps: {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
      homedir: '/Users/test',
      fsImpl,
      execSyncImpl
    }
  });

  assert.equal(res.status, 'ready');
  assert.equal(res.killSwitchFunctionDeployed, false);
  assert.equal(res.killSwitchSourceHash, '');
  assert.deepEqual(res.killSwitchProtectedProjects, []);
});

test('checkEnv 情境 F: 專案已觸發熔斷 (billing_disabled) 時應查詢 openBillingAccounts 並回報受保護專案', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/Users/test/.config/gcloud': '',
      '/Users/test/.config/gcloud/active_config': 'default',
      '/Users/test/.config/gcloud/application_default_credentials.json': '{"quota_project_id": "ctrl-proj"}'
    }
  });

  const execSyncImpl = (cmd) => {
    if (cmd.includes('--version')) return 'Google Cloud SDK 571.0.0\n';
    if (cmd.includes('config get-value account')) return 'user@example.com\n';
    if (cmd.includes('config get-value project')) return 'ctrl-proj\n';
    if (cmd.includes('billing projects describe')) {
      return JSON.stringify({ billingEnabled: false, billingAccountName: '' });
    }
    if (cmd.includes('functions describe')) {
      return JSON.stringify({
        state: 'ACTIVE',
        serviceConfig: {
          environmentVariables: {
            TARGET_PROJECT_IDS: 'ctrl-proj+app-proj',
            SOURCE_HASH: 'abc123def456'
          }
        }
      });
    }
    if (cmd.includes('projects list')) {
      return JSON.stringify([
        { projectId: 'ctrl-proj', name: 'Control', projectNumber: '111' },
        { projectId: 'app-proj', name: 'App', projectNumber: '222' }
      ]);
    }
    if (cmd.includes('billing accounts list')) {
      return JSON.stringify([
        { name: 'billingAccounts/01OPEN-1234', displayName: 'Main Account', currencyCode: 'TWD', open: true }
      ]);
    }
    return '';
  };

  const res = checkEnv({
    deps: {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
      homedir: '/Users/test',
      fsImpl,
      execSyncImpl
    }
  });

  assert.equal(res.status, 'billing_disabled');
  assert.equal(res.killSwitchFunctionDeployed, true);
  assert.deepEqual(res.killSwitchProtectedProjects, ['ctrl-proj', 'app-proj']);
  assert.deepEqual(res.openBillingAccounts, [
    { accountId: '01OPEN-1234', displayName: 'Main Account', currencyCode: 'TWD' }
  ]);
  assert.match(res.recommendation, /重啟指定專案帳單並取消熔斷/);
});

test('checkEnv 情境 G: 應自動找出同帳單帳戶下未納入 90% 熔斷名單之裸奔專案並產出配額連結', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/Users/test/.config/gcloud': '',
      '/Users/test/.config/gcloud/active_config': 'default',
      '/Users/test/.config/gcloud/application_default_credentials.json': JSON.stringify({
        quota_project_id: 'ctrl-proj'
      })
    }
  });

  const execSyncImpl = (cmd) => {
    if (cmd.includes('--version')) return 'Google Cloud SDK 571.0.0\n';
    if (cmd.includes('config get-value account')) return 'user@example.com\n';
    if (cmd.includes('config get-value project')) return 'ctrl-proj\n';
    if (cmd.includes('billing projects describe')) {
      return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01TEST-9999' });
    }
    if (cmd.includes('billing accounts describe')) {
      return JSON.stringify({ displayName: 'Dev Card', currencyCode: 'TWD' });
    }
    if (cmd.includes('billing projects list')) {
      return JSON.stringify([
        { projectId: 'ctrl-proj', billingEnabled: true },
        { projectId: 'app-proj', billingEnabled: true },
        { projectId: 'orphan-exp-1', billingEnabled: true },
        { projectId: 'orphan-exp-2', billingEnabled: true },
        { projectId: 'disabled-proj', billingEnabled: false }
      ]);
    }
    if (cmd.includes('functions describe')) {
      return JSON.stringify({
        state: 'ACTIVE',
        serviceConfig: {
          environmentVariables: {
            TARGET_PROJECT_IDS: 'ctrl-proj+app-proj',
            SOURCE_HASH: 'abc123def456'
          }
        }
      });
    }
    return '';
  };

  const res = checkEnv({
    deps: {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
      homedir: '/Users/test',
      fsImpl,
      execSyncImpl
    }
  });

  assert.equal(res.status, 'ready');
  assert.deepEqual(res.unprotectedBillingProjects, ['orphan-exp-1', 'orphan-exp-2']);
  assert.equal(
    res.quotaConsoleUrls['ctrl-proj'],
    'https://console.cloud.google.com/iam-admin/quotas?project=ctrl-proj'
  );
  assert.equal(
    res.quotaConsoleUrls['orphan-exp-1'],
    'https://console.cloud.google.com/iam-admin/quotas?project=orphan-exp-1'
  );
  assert.ok(res.checkWarnings.some((w) => w.includes('orphan-exp-1') && w.includes('尚未啟用任何雲端防護')));
});

test('checkEnv 情境 H: 應依據 GCP 專案標籤識別 Spend Cap / 脈搏 / 90% 預算防護，並區分 lifted 與 paused 非生效狀態', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/Users/test/.config/gcloud': '',
      '/Users/test/.config/gcloud/active_config': 'default',
      '/Users/test/.config/gcloud/application_default_credentials.json': JSON.stringify({
        quota_project_id: 'proj-spend-only'
      })
    }
  });

  const execSyncImpl = (cmd) => {
    if (cmd.includes('--version')) return 'Google Cloud SDK 571.0.0\n';
    if (cmd.includes('config get-value account')) return 'user@example.com\n';
    if (cmd.includes('config get-value project')) return 'proj-spend-only\n';
    if (cmd.includes('billing projects describe')) {
      return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01TEST-9999' });
    }
    if (cmd.includes('billing accounts describe')) {
      return JSON.stringify({ displayName: 'Dev Card', currencyCode: 'TWD' });
    }
    if (cmd.includes('billing projects list')) {
      return JSON.stringify([
        { projectId: 'proj-spend-only', billingEnabled: true },
        { projectId: 'proj-pulse-only', billingEnabled: true },
        { projectId: 'proj-lifted-only', billingEnabled: true },
        { projectId: 'proj-paused-only', billingEnabled: true },
        { projectId: 'proj-quota-only', billingEnabled: true },
        { projectId: 'proj-naked', billingEnabled: true }
      ]);
    }
    if (cmd.includes('functions describe')) {
      throw new Error('NOT_FOUND');
    }
    if (cmd.includes('projects list')) {
      return JSON.stringify([
        { projectId: 'proj-spend-only', labels: { agy_managed: 'true', agy_spend_cap: 'active' } },
        { projectId: 'proj-pulse-only', labels: { agy_managed: 'true', agy_pulse_guard: 'active' } },
        { projectId: 'proj-lifted-only', labels: { agy_managed: 'true', agy_spend_cap: 'lifted' } },
        { projectId: 'proj-paused-only', labels: { agy_managed: 'true', agy_pulse_guard: 'paused' } },
        { projectId: 'proj-quota-only', labels: { agy_managed: 'true', agy_quota_guard: 'active' } },
        { projectId: 'proj-naked', labels: {} }
      ]);
    }
    return '';
  };

  const res = checkEnv({
    deps: {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
      homedir: '/Users/test',
      fsImpl,
      execSyncImpl
    }
  });

  assert.equal(res.status, 'ready');
  assert.equal(res.killSwitchFunctionDeployed, false);
  // 即使未部署 90% 熔斷函式，僅設 Spend Cap 或脈搏的專案也應判定為受保護
  assert.deepEqual(res.protectedProjects, ['proj-spend-only', 'proj-pulse-only']);
  // lifted、paused、僅配額限制（無費用防護層）與全未設定的專案皆應歸入未保護名單
  assert.deepEqual(res.unprotectedBillingProjects, ['proj-lifted-only', 'proj-paused-only', 'proj-quota-only', 'proj-naked']);

  assert.equal(res.projectGuardStatus['proj-spend-only'].protected, true);
  assert.deepEqual(res.projectGuardStatus['proj-spend-only'].activeLayers, ['spend_cap']);
  assert.equal(res.projectGuardStatus['proj-pulse-only'].protected, true);
  assert.deepEqual(res.projectGuardStatus['proj-pulse-only'].activeLayers, ['pulse_guard']);
  assert.equal(res.projectGuardStatus['proj-lifted-only'].spendCap, 'lifted');
  assert.equal(res.projectGuardStatus['proj-lifted-only'].protected, false);
  assert.equal(res.projectGuardStatus['proj-paused-only'].pulseGuard, 'paused');
  assert.equal(res.projectGuardStatus['proj-paused-only'].protected, false);
  assert.equal(res.projectGuardStatus['proj-quota-only'].quotaGuard, 'active');
  assert.deepEqual(res.projectGuardStatus['proj-quota-only'].activeLayers, ['quota_guard']);
  assert.equal(res.projectGuardStatus['proj-quota-only'].protected, false);

  assert.ok(
    res.checkWarnings.some(
      (w) => w.includes('proj-lifted-only (Spend Cap=lifted)') && w.includes('proj-paused-only (脈搏=paused)')
    )
  );
});

test('checkEnv 情境 I: 若同帳單專案不在 projects list 結果內，應透過 projects describe 補查標籤', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/Users/test/.config/gcloud': '',
      '/Users/test/.config/gcloud/active_config': 'default',
      '/Users/test/.config/gcloud/application_default_credentials.json': JSON.stringify({
        quota_project_id: 'proj-main'
      })
    }
  });

  const execSyncImpl = (cmd) => {
    if (cmd.includes('--version')) return 'Google Cloud SDK 571.0.0\n';
    if (cmd.includes('config get-value account')) return 'user@example.com\n';
    if (cmd.includes('config get-value project')) return 'proj-main\n';
    if (cmd.includes('billing projects describe')) {
      return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01TEST-9999' });
    }
    if (cmd.includes('billing accounts describe')) {
      return JSON.stringify({ displayName: 'Dev Card', currencyCode: 'TWD' });
    }
    if (cmd.includes('billing projects list')) {
      return JSON.stringify([
        { projectId: 'proj-main', billingEnabled: true },
        { projectId: 'proj-overflow', billingEnabled: true }
      ]);
    }
    if (cmd.includes('functions describe')) throw new Error('NOT_FOUND');
    if (cmd.includes('projects list')) {
      return JSON.stringify([
        { projectId: 'proj-main', labels: { agy_managed: 'true', agy_spend_cap: 'active' } }
      ]);
    }
    if (cmd.includes('projects describe proj-overflow')) {
      return JSON.stringify({
        projectId: 'proj-overflow',
        labels: { agy_managed: 'true', agy_budget_guard: 'active' }
      });
    }
    return '';
  };

  const res = checkEnv({
    deps: {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
      homedir: '/Users/test',
      fsImpl,
      execSyncImpl
    }
  });

  assert.equal(res.status, 'ready');
  assert.deepEqual(res.protectedProjects, ['proj-main', 'proj-overflow']);
  assert.deepEqual(res.unprotectedBillingProjects, []);
  assert.deepEqual(res.projectGuardStatus['proj-overflow'].activeLayers, ['budget_guard']);
  assert.equal(
    res.anomalyConsoleUrl,
    'https://console.cloud.google.com/billing/01TEST-9999/anomalies'
  );
});

test('checkEnv 情境 J: anomalyConsoleUrl 應支援從單一 openBillingAccounts 推斷並在無帳單時回退標準網址', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/Users/test/.config/gcloud': '',
      '/Users/test/.config/gcloud/active_config': 'default',
      '/Users/test/.config/gcloud/application_default_credentials.json': '{"quota_project_id": "proj-1"}'
    }
  });

  const singleOpenRes = checkEnv({
    deps: {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
      homedir: '/Users/test',
      fsImpl,
      execSyncImpl: (cmd) => {
        if (cmd.includes('--version')) return 'Google Cloud SDK 571.0.0\n';
        if (cmd.includes('config get-value account')) return 'user@example.com\n';
        if (cmd.includes('config get-value project')) return 'proj-1\n';
        if (cmd.includes('billing projects describe')) {
          return JSON.stringify({ billingEnabled: false, billingAccountName: '' });
        }
        if (cmd.includes('billing accounts list')) {
          return JSON.stringify([
            { name: 'billingAccounts/0154ED-964B54-8D7CF0', displayName: 'Main', currencyCode: 'TWD', open: true }
          ]);
        }
        return '';
      }
    }
  });
  assert.equal(
    singleOpenRes.anomalyConsoleUrl,
    'https://console.cloud.google.com/billing/0154ED-964B54-8D7CF0/anomalies'
  );

  const fallbackRes = checkEnv({
    deps: {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
      homedir: '/Users/test',
      fsImpl,
      execSyncImpl: (cmd) => {
        if (cmd.includes('--version')) return 'Google Cloud SDK 571.0.0\n';
        if (cmd.includes('config get-value account')) return 'user@example.com\n';
        if (cmd.includes('config get-value project')) return '(unset)\n';
        if (cmd.includes('billing accounts list')) return '[]';
        if (cmd.includes('projects list')) return '[]';
        return '';
      }
    }
  });
  assert.equal(fallbackRes.anomalyConsoleUrl, 'https://console.cloud.google.com/billing/anomalies');
  assert.match(fallbackRes.costGuardReminder, /anomalyConsoleUrl/);
});

test('checkEnv 情境 K: 應一律回傳所有開放帳單帳戶與未連線專案，並支援 --billing-account 切換檢視目標帳單', () => {
  const fsImpl = createMockFs({
    files: {
      '/opt/homebrew/bin/gcloud': '#!/bin/sh',
      '/Users/test/.config/gcloud': '',
      '/Users/test/.config/gcloud/active_config': 'default',
      '/Users/test/.config/gcloud/application_default_credentials.json': '{"quota_project_id": "proj-a"}'
    }
  });

  const res = checkEnv({
    billingAccountId: '01BA-SECOND',
    deps: {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
      homedir: '/Users/test',
      fsImpl,
      execSyncImpl: (cmd) => {
        if (cmd.includes('--version')) return 'Google Cloud SDK 571.0.0\n';
        if (cmd.includes('config get-value account')) return 'user@example.com\n';
        if (cmd.includes('config get-value project')) return 'proj-a\n';
        if (cmd.includes('billing projects describe proj-a')) {
          return JSON.stringify({ billingEnabled: true, billingAccountName: 'billingAccounts/01BA-FIRST' });
        }
        if (cmd.includes('billing accounts list')) {
          return JSON.stringify([
            { name: 'billingAccounts/01BA-FIRST', displayName: 'Primary', currencyCode: 'TWD', open: true },
            { name: 'billingAccounts/01BA-SECOND', displayName: 'Secondary', currencyCode: 'USD', open: true }
          ]);
        }
        if (cmd.includes('billing projects list --billing-account=01BA-SECOND')) {
          return JSON.stringify([{ projectId: 'proj-b', billingEnabled: true }]);
        }
        if (cmd.includes('projects list')) {
          return JSON.stringify([
            { projectId: 'proj-a', name: 'Project A', projectNumber: '111', labels: {} },
            { projectId: 'proj-b', name: 'Project B', projectNumber: '222', labels: { agy_managed: 'true', agy_spend_cap: 'active' } },
            { projectId: 'proj-c', name: 'Project C', projectNumber: '333', labels: {} }
          ]);
        }
        return '';
      }
    }
  });

  assert.equal(res.status, 'ready');
  assert.equal(res.selectedBillingAccountId, '01BA-SECOND');
  assert.equal(res.billingCurrency, 'USD');
  assert.equal(res.billingAccountDisplayName, 'Secondary');
  assert.equal(res.openBillingAccounts.length, 2);
  assert.deepEqual(res.billingAccountProjects, [{ projectId: 'proj-b', billingEnabled: true }]);
  assert.deepEqual(
    res.unlinkedProjects.map((p) => p.projectId),
    ['proj-a', 'proj-c']
  );
  assert.equal(res.anomalyConsoleUrl, 'https://console.cloud.google.com/billing/01BA-SECOND/anomalies');
});

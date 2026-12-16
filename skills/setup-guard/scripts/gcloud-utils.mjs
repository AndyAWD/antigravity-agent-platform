import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';

/**
 * 取得 gcloud 設定目錄路徑（優先讀取 CLOUDSDK_CONFIG）
 */
export function getGcloudConfigDir({
  platform = os.platform(),
  env = process.env,
  homedir = os.homedir()
} = {}) {
  const override = (env.CLOUDSDK_CONFIG || '').trim();
  if (override) {
    return override;
  }
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') {
    const appData = env.APPDATA || pathMod.join(homedir, 'AppData', 'Roaming');
    return pathMod.join(appData, 'gcloud');
  }
  return pathMod.join(homedir, '.config', 'gcloud');
}

/**
 * 檢查路徑是否可讀取，明確區分不存在 (ENOENT) 與權限/沙盒阻擋 (EPERM/EACCES)
 */
export function checkPathAccess(targetPath, fsImpl = fs) {
  if (!targetPath) {
    return {
      accessible: false,
      notFound: true,
      permissionDenied: false,
      errorCode: 'ENOENT',
      errorMessage: 'Path is empty'
    };
  }
  try {
    fsImpl.accessSync(targetPath, fs.constants.R_OK);
    return {
      accessible: true,
      notFound: false,
      permissionDenied: false,
      errorCode: '',
      errorMessage: ''
    };
  } catch (err) {
    const code = err?.code || '';
    return {
      accessible: false,
      notFound: code === 'ENOENT' || code === 'ENOTDIR',
      permissionDenied: code === 'EPERM' || code === 'EACCES',
      errorCode: code,
      errorMessage: err?.message || String(err)
    };
  }
}

/**
 * 檢查檔案是否為可執行之一般檔案（Windows 檢查 isFile，POSIX 額外檢查 X_OK）
 */
function isRunnableFile(filePath, platform, fsImpl) {
  try {
    const stat = fsImpl.statSync(filePath);
    if (!stat || !stat.isFile()) {
      return false;
    }
    if (platform !== 'win32') {
      fsImpl.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 在 PATH 與平台常見安裝路徑中尋找 gcloud 執行檔
 */
export function findGcloudBinary({
  platform = os.platform(),
  env = process.env,
  homedir = os.homedir(),
  fsImpl = fs
} = {}) {
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const delimiter = isWin ? ';' : ':';
  const pathEnv = env.PATH || env.Path || '';
  const binNames = isWin ? ['gcloud.cmd', 'gcloud.exe', 'gcloud.bat', 'gcloud'] : ['gcloud'];

  // 1. 先掃描 PATH
  if (pathEnv) {
    const dirs = pathEnv
      .split(delimiter)
      .map((d) => d.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean);

    for (const dir of dirs) {
      for (const name of binNames) {
        const fullPath = pathMod.join(dir, name);
        if (isRunnableFile(fullPath, platform, fsImpl)) {
          return { path: fullPath, source: 'PATH' };
        }
      }
    }
  }

  // 2. 再掃描平台常見候選路徑（去重）
  const rawCandidates = isWin
    ? [
        env.LOCALAPPDATA
          ? pathMod.join(env.LOCALAPPDATA, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin', 'gcloud.cmd')
          : '',
        env.ProgramFiles
          ? pathMod.join(env.ProgramFiles, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin', 'gcloud.cmd')
          : '',
        env['ProgramFiles(x86)']
          ? pathMod.join(env['ProgramFiles(x86)'], 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin', 'gcloud.cmd')
          : '',
        env.USERPROFILE
          ? pathMod.join(env.USERPROFILE, 'AppData', 'Local', 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin', 'gcloud.cmd')
          : '',
        env.USERPROFILE ? pathMod.join(env.USERPROFILE, 'google-cloud-sdk', 'bin', 'gcloud.cmd') : '',
        pathMod.join(homedir, 'AppData', 'Local', 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin', 'gcloud.cmd'),
        pathMod.join(homedir, 'google-cloud-sdk', 'bin', 'gcloud.cmd'),
        'C:\\Program Files\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd',
        'C:\\Program Files (x86)\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd'
      ]
    : platform === 'darwin'
    ? [
        '/opt/homebrew/bin/gcloud',
        '/opt/homebrew/share/google-cloud-sdk/bin/gcloud',
        '/opt/homebrew/Caskroom/gcloud-cli/latest/google-cloud-sdk/bin/gcloud',
        '/opt/homebrew/Caskroom/google-cloud-sdk/latest/google-cloud-sdk/bin/gcloud',
        '/usr/local/bin/gcloud',
        '/usr/local/share/google-cloud-sdk/bin/gcloud',
        '/usr/local/Caskroom/gcloud-cli/latest/google-cloud-sdk/bin/gcloud',
        '/usr/local/Caskroom/google-cloud-sdk/latest/google-cloud-sdk/bin/gcloud',
        pathMod.join(homedir, 'google-cloud-sdk', 'bin', 'gcloud'),
        pathMod.join(homedir, '.local', 'google-cloud-sdk', 'bin', 'gcloud')
      ]
    : [
        '/usr/bin/gcloud',
        '/usr/local/bin/gcloud',
        '/snap/bin/gcloud',
        '/opt/google-cloud-sdk/bin/gcloud',
        pathMod.join(homedir, 'google-cloud-sdk', 'bin', 'gcloud'),
        pathMod.join(homedir, '.local', 'google-cloud-sdk', 'bin', 'gcloud')
      ];

  const seen = new Set();
  for (const candidate of rawCandidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (isRunnableFile(candidate, platform, fsImpl)) {
      return { path: candidate, source: 'fallback' };
    }
  }

  return { path: '', source: '' };
}

/**
 * 當 gcloud 執行失敗（例如沙盒權限受阻）時，嘗試從 SDK 目錄的 VERSION 檔讀取版本號
 */
export function readGcloudVersionFromSdkDir(gcloudPath, fsImpl = fs) {
  if (!gcloudPath) return '';
  let realPath = gcloudPath;
  try {
    realPath = fsImpl.realpathSync(gcloudPath);
  } catch {
    // 保留原路徑繼續嘗試
  }
  const useWin = realPath.includes('\\') && !realPath.includes('/');
  const pathMod = useWin ? path.win32 : path.posix;
  const versionFile = pathMod.resolve(pathMod.dirname(realPath), '..', 'VERSION');
  try {
    const ver = fsImpl.readFileSync(versionFile, 'utf8').trim();
    return ver ? `Google Cloud SDK ${ver}` : '';
  } catch {
    return '';
  }
}

/**
 * 分類 gcloud 失敗原因
 * 優先序：isPermissionError > isNetworkError > isNotFoundError > isPythonError
 * （gcloud 在發生 PermissionError 時開頭會印出誤導性的 CLOUDSDK_PYTHON 標題，不可誤判為 python_env）
 */
export function classifyGcloudError(rawText = '') {
  const text = String(rawText || '');
  const isPermissionError =
    /Operation not permitted|PermissionError|EPERM|EACCES|NamedConfigFileAccessError|Unable to read file.*gcloud|Insufficient permission/i.test(
      text
    );
  const isNetworkError =
    /Unable to reach|Could not resolve host|Name or service not known|nodename nor servname|Temporary failure in name resolution|Connection refused|ConnectionResetError|NewConnectionError|MaxRetryError|TransportError|network is unreachable|timed out|socket\.gaierror|Failed to establish a new connection|HTTPError.*Unable to find the server/i.test(
      text
    );
  const isNotFoundError =
    /command not found|is not recognized as an internal or external command|ENOENT.*gcloud|No such file or directory.*gcloud/i.test(
      text
    );
  const isPythonError =
    /CLOUDSDK_PYTHON|working Python|python.*not found|No such file or directory.*python/i.test(text);

  let category = '';
  if (text.trim()) {
    if (isPermissionError) category = 'permission_or_sandbox';
    else if (isNetworkError) category = 'network';
    else if (isNotFoundError) category = 'not_found';
    else if (isPythonError) category = 'python_env';
    else category = 'unknown';
  }

  return {
    isPermissionError,
    isNetworkError,
    isPythonError,
    isNotFoundError,
    category
  };
}

const BOILERPLATE_PATTERNS = [
  /^ERROR:\s*gcloud failed to load\./i,
  /^Please verify that the following/i,
  /^If it is not,\s*please set the CLOUDSDK_PYTHON/i,
  /^If you are still experiencing problems/i,
  /^https:\/\/cloud\.google\.com\/sdk\/docs\/install/i,
  /^\/opt\/homebrew\/bin\/python/i,
  /^\/usr\/bin\/python/i
];

const TRACEBACK_NOISE_PATTERNS = [
  /^Traceback \(most recent call last\):/i,
  /^File ".*", line \d+/i,
  /^~+\^+$/,
  /^During handling of the above exception/i,
  /^\.\.\.<\d+ lines>\.\.\.$/
];

/**
 * 將冗長的 gcloud stderr / Python traceback 精簡為最多 2 行的關鍵錯誤摘要
 */
export function summarizeGcloudError(rawText = '') {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return '';

  const filtered = lines.filter((line) => {
    if (BOILERPLATE_PATTERNS.some((re) => re.test(line))) return false;
    if (TRACEBACK_NOISE_PATTERNS.some((re) => re.test(line))) return false;
    return true;
  });

  const pool = filtered.length > 0 ? filtered : lines;
  const priority = pool.filter((line) =>
    /NamedConfigFileAccessError|PermissionError|Operation not permitted|Unable to read file|ERROR:/i.test(line)
  );

  let chosen = [];
  if (priority.length > 0) {
    // 優先取最後 2 筆關鍵錯誤（通常是最底層/最精確原因）
    chosen = priority.slice(-2);
  } else {
    chosen = pool.slice(-2);
  }

  const summary = chosen.join(' | ').trim();
  return summary.length > 300 ? `${summary.slice(0, 297)}...` : summary;
}

/**
 * 若執行檔路徑包含空白且尚未加引號，安全包上雙引號
 */
export function formatShellCmd(binPath) {
  const s = String(binPath || '');
  if (!s) return 'gcloud';
  if (s.startsWith('"') && s.endsWith('"')) return s;
  return s.includes(' ') ? `"${s}"` : s;
}

/**
 * 從 execSync 錯誤物件安全擷取 stderr / stdout / message
 */
export function extractExecErrorOutput(err) {
  if (!err) return '';
  const parts = [];
  if (err.stderr) parts.push(err.stderr.toString());
  if (err.stdout) parts.push(err.stdout.toString());
  if (err.message) parts.push(err.message);
  return parts.join('\n').trim();
}

/**
 * 完整偵測 gcloud 安裝狀態、可執行性、版本與設定目錄權限狀態
 */
export function detectGcloud({
  platform = os.platform(),
  env = process.env,
  homedir = os.homedir(),
  fsImpl = fs,
  execSyncImpl = execSync
} = {}) {
  const configDir = getGcloudConfigDir({ platform, env, homedir });
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const configDirAccess = checkPathAccess(configDir, fsImpl);
  const activeConfigAccess = checkPathAccess(pathMod.join(configDir, 'active_config'), fsImpl);
  const found = findGcloudBinary({ platform, env, homedir, fsImpl });

  const result = {
    installed: false,
    runnable: false,
    path: '',
    pathSource: '',
    version: '',
    configDir,
    configAccessBlocked: false,
    error: '',
    errorCategory: ''
  };

  if (found.path) {
    result.installed = true;
    result.path = found.path;
    result.pathSource = found.source;

    try {
      const stdout = execSyncImpl(`${formatShellCmd(found.path)} --version`, {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
      result.runnable = true;
      result.version = String(stdout || '').split(/\r?\n/)[0].trim();
      return result;
    } catch (err) {
      const rawErr = extractExecErrorOutput(err);
      const classified = classifyGcloudError(rawErr);
      result.runnable = false;
      result.version = readGcloudVersionFromSdkDir(found.path, fsImpl);
      result.configAccessBlocked =
        classified.isPermissionError || configDirAccess.permissionDenied || activeConfigAccess.permissionDenied;
      result.error = summarizeGcloudError(rawErr);
      result.errorCategory = result.configAccessBlocked ? 'permission_or_sandbox' : classified.category || 'unknown';
      return result;
    }
  }

  // 未從 PATH 或候選路徑找到檔案時，做一次防禦性 shell 呼叫（例如 alias 或特殊環境）
  try {
    const stdout = execSyncImpl('gcloud --version', {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    result.installed = true;
    result.runnable = true;
    result.path = 'gcloud';
    result.pathSource = 'shell';
    result.version = String(stdout || '').split(/\r?\n/)[0].trim();
    return result;
  } catch (err) {
    const rawErr = extractExecErrorOutput(err);
    const classified = classifyGcloudError(rawErr);
    if (!classified.isNotFoundError && err?.code !== 'ENOENT' && (classified.isPermissionError || classified.isPythonError)) {
      result.installed = true;
      result.runnable = false;
      result.path = 'gcloud';
      result.pathSource = 'shell';
      result.configAccessBlocked =
        classified.isPermissionError || configDirAccess.permissionDenied || activeConfigAccess.permissionDenied;
      result.error = summarizeGcloudError(rawErr);
      result.errorCategory = result.configAccessBlocked ? 'permission_or_sandbox' : classified.category || 'unknown';
      return result;
    }

    result.installed = false;
    result.runnable = false;
    return result;
  }
}

/**
 * 透過 gcloud auth print-access-token 取得短期 OAuth 存取權杖（切勿將回傳值輸出至日誌）
 */
export function getGcloudAccessToken(gcloudCmd = 'gcloud', execSyncImpl = execSync) {
  try {
    const token = execSyncImpl(`${gcloudCmd} auth print-access-token`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    }).trim();
    if (!token) {
      return { ok: false, token: '', error: 'gcloud auth print-access-token 回傳空值，請先執行 gcloud auth login。' };
    }
    return { ok: true, token, error: '' };
  } catch (err) {
    const rawErr = extractExecErrorOutput(err);
    const summary = summarizeGcloudError(rawErr);
    return { ok: false, token: '', error: summary || '無法取得 gcloud OAuth 存取權杖。' };
  }
}

/**
 * 解析 Google Cloud REST API 錯誤回應為精簡可讀訊息
 */
export function formatGoogleApiError(status, rawBody = '') {
  let message = '';
  let rpcStatus = '';
  try {
    const parsed = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
    message = parsed?.error?.message || '';
    rpcStatus = parsed?.error?.status || '';
  } catch {
    message = String(rawBody || '').trim().slice(0, 240);
  }
  const parts = [`HTTP ${status}`];
  if (rpcStatus) parts.push(rpcStatus);
  if (message) parts.push(message);
  return parts.join(' - ');
}

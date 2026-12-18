#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ALWAYS_ON_INFRA_COMMANDS,
  COST_GUARD_THRESHOLDS,
  HIGH_COST_AI_API_PATTERNS,
  MANAGED_EVAL_METRICS,
  MANAGED_METRIC_SET,
  extractEvalConfigSafeguardRisks,
  inspectCodeRiskFindings
} from './cost-guard-policy.mjs';

export const DEFAULT_THRESHOLDS = COST_GUARD_THRESHOLDS;
export { MANAGED_EVAL_METRICS };

const READ_ONLY_OR_LOCAL_BINARIES = new Set([
  'git',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'sed',
  'awk',
  'ls',
  'dir',
  'find',
  'echo',
  'printf',
  'pwd',
  'which',
  'where',
  'pytest',
  'agy',
  'mkdir',
  'cp',
  'mv',
  'rm',
  'touch',
  'wc',
  'sort',
  'uniq',
  'diff',
  'jq'
]);

const RUNTIME_OR_NETWORK_BINARIES = new Set([
  'python',
  'python3',
  'node',
  'deno',
  'bun',
  'tsx',
  'ts-node',
  'curl',
  'wget',
  'http',
  'agents-cli',
  'bq',
  'terraform'
]);

const GCLOUD_READ_ONLY_VERBS = new Set([
  'help',
  'version',
  'info',
  'list',
  'describe',
  'get-value',
  'get-iam-policy',
  'print-access-token',
  'print-identity-token',
  'read'
]);

/**
 * 將命令列依 &&、||、;、換行切為獨立子命令段（略過引號內分隔符）。
 */
export function splitCommandSegments(commandLine) {
  if (!commandLine || typeof commandLine !== 'string') {
    return [];
  }
  const segments = [];
  let current = '';
  let quote = '';
  let escaped = false;

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      if (current.trim()) {
        segments.push(current.trim());
      }
      current = '';
      continue;
    }
    if ((ch === '&' && commandLine[i + 1] === '&') || (ch === '|' && commandLine[i + 1] === '|')) {
      if (current.trim()) {
        segments.push(current.trim());
      }
      current = '';
      i += 1;
      continue;
    }
    current += ch;
  }

  if (current.trim()) {
    segments.push(current.trim());
  }
  return segments;
}

/**
 * 簡易類 POSIX 引數切詞器（供偵測執行檔與旗標使用）。
 */
export function tokenizeSegment(segment) {
  const tokens = [];
  let current = '';
  let quote = '';
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * 剝除前導環境變數賦值（KEY=VAL），回傳 envMap 與剩餘引數陣列。
 */
export function stripLeadingEnvVars(tokens) {
  const envVars = {};
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) {
    const eqPos = tokens[index].indexOf('=');
    const key = tokens[index].slice(0, eqPos);
    const val = tokens[index].slice(eqPos + 1);
    envVars[key] = val;
    index += 1;
  }
  return { envVars, args: tokens.slice(index) };
}

function getBinaryBasename(token) {
  if (!token) {
    return '';
  }
  const normalized = token.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  return base.replace(/\.(exe|cmd|bat|ps1)$/i, '');
}

/**
 * 從子命令引數中擷取旗標值（支援 --flag value 與 --flag=value）。
 */
export function extractFlagValues(args, flagNames) {
  const values = [];
  const flagSet = new Set(flagNames);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (flagSet.has(arg) && i + 1 < args.length) {
      values.push(args[i + 1]);
      i += 1;
      continue;
    }
    for (const flag of flagNames) {
      if (arg.startsWith(`${flag}=`)) {
        values.push(arg.slice(flag.length + 1));
      }
    }
  }
  return values;
}

function hasAnyFlag(args, flagNames) {
  const flagSet = new Set(flagNames);
  return args.some((arg) => flagSet.has(arg) || flagNames.some((f) => arg.startsWith(`${f}=`)));
}

function isHelpOrDryRun(args) {
  return hasAnyFlag(args, ['--help', '-h', '--dry-run', '--dry_run', '--version']) || args[1] === 'help';
}

const GCLOUD_MUTATING_VERBS = new Set([
  'create',
  'deploy',
  'deploy-model',
  'delete',
  'update',
  'patch',
  'apply',
  'submit',
  'link',
  'unlink',
  'enable',
  'disable',
  'add-iam-policy-binding',
  'remove-iam-policy-binding',
  'set-iam-policy',
  'publish',
  'run',
  'execute',
  'start',
  'stop'
]);

function isGcloudReadOnly(args) {
  if (isHelpOrDryRun(args)) {
    return true;
  }
  const positional = args.slice(1).filter((a) => !a.startsWith('-'));
  if (positional.length === 0) {
    return true;
  }
  if (positional[0] === 'help' || positional[0] === 'version' || positional[0] === 'info' || positional[0] === 'config') {
    return true;
  }
  if (positional.some((p) => GCLOUD_MUTATING_VERBS.has(p))) {
    return false;
  }
  return positional.some((p) => GCLOUD_READ_ONLY_VERBS.has(p));
}

/**
 * 檢核 gcloud run deploy 旗標之成本防護缺口。
 */
export function inspectCloudRunDeployArgs(args) {
  const issues = [];
  if (isHelpOrDryRun(args)) {
    return issues;
  }

  const maxValues = extractFlagValues(args, ['--max-instances', '--max']);
  const minValues = extractFlagValues(args, ['--min-instances', '--min']);
  const allowUnauth = args.includes('--allow-unauthenticated');

  if (minValues.length > 0) {
    const minNum = Number(minValues[minValues.length - 1]);
    if (!Number.isNaN(minNum) && minNum > 0) {
      issues.push(`設定了 --min-instances=${minNum}（常駐執行個體，即使 0 流量仍 24 小時按秒計費，個人開發建議改為 --min-instances=0）`);
    }
  }

  if (maxValues.length === 0) {
    issues.push(
      `未設定 --max-instances 上限（遇到爬蟲、攻擊或 Webhook 自觸發迴圈可能無上限擴展；建議補上 --max-instances=${COST_GUARD_THRESHOLDS.recommendedCloudRunMaxInstances} 或更低）`
    );
  } else {
    const maxNum = Number(maxValues[maxValues.length - 1]);
    if (String(maxValues[maxValues.length - 1]).toLowerCase() === 'default' || (!Number.isNaN(maxNum) && maxNum > 20)) {
      issues.push(`--max-instances=${maxValues[maxValues.length - 1]} 偏高，建議個人開發調低以限制突發流量成本`);
    }
  }

  if (allowUnauth && maxValues.length === 0) {
    issues.push('同時開放 --allow-unauthenticated 公開免認證存取且無實例上限，暴露於外部刷量風險');
  }

  return issues;
}

/**
 * 分析單段指令之風險分類（涵蓋四大類通用雲端費用閘門與全域 429 斷路器對象判定）。
 */
export function analyzeCommandSegment(segment) {
  const tokens = tokenizeSegment(segment);
  const { envVars, args } = stripLeadingEnvVars(tokens);
  if (args.length === 0) {
    return null;
  }

  let effectiveArgs = args;
  let bin = getBinaryBasename(effectiveArgs[0]);

  // 處理常見 runner 包裝（uv run / npx / poetry run）
  if ((bin === 'uv' || bin === 'poetry') && effectiveArgs[1] === 'run' && effectiveArgs.length > 2) {
    effectiveArgs = effectiveArgs.slice(2);
    bin = getBinaryBasename(effectiveArgs[0]);
  } else if (bin === 'npx' && effectiveArgs.length > 1) {
    let idx = 1;
    while (idx < effectiveArgs.length && effectiveArgs[idx].startsWith('-')) {
      idx += 1;
    }
    if (idx < effectiveArgs.length) {
      effectiveArgs = effectiveArgs.slice(idx);
      bin = getBinaryBasename(effectiveArgs[0]);
    }
  }

  if (READ_ONLY_OR_LOCAL_BINARIES.has(bin)) {
    return null;
  }

  // 排除純本機單元測試執行（node --test / npm test / python -m pytest / python -m unittest）
  if (
    (bin === 'node' && effectiveArgs.includes('--test')) ||
    ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn') && effectiveArgs[1] === 'test') ||
    ((bin === 'python' || bin === 'python3') &&
      effectiveArgs[1] === '-m' &&
      (effectiveArgs[2] === 'pytest' || effectiveArgs[2] === 'unittest'))
  ) {
    return null;
  }

  if (isHelpOrDryRun(effectiveArgs)) {
    return null;
  }

  const bypassRequested = envVars.AGY_COST_GUARD_BYPASS === '1';
  const joined = effectiveArgs.join(' ');

  // 閘門 C-1：agents-cli eval [grade|run|...]
  const isAgentsCliEval =
    (bin === 'agents-cli' && effectiveArgs[1] === 'eval') ||
    ((bin === 'python' || bin === 'python3') &&
      effectiveArgs[1] === '-m' &&
      effectiveArgs[2]?.includes('agents_cli') &&
      effectiveArgs.includes('eval'));

  if (isAgentsCliEval) {
    const evalIdx = effectiveArgs.indexOf('eval');
    const subcommand = effectiveArgs[evalIdx + 1] || '';
    const tracePaths = extractFlagValues(effectiveArgs, ['--traces', '--trace', '-t']);
    const configPaths = extractFlagValues(effectiveArgs, ['--config', '-c']);
    const rawMetricFlags = extractFlagValues(effectiveArgs, ['--metrics', '--metric', '-m']);
    const qpsValues = extractFlagValues(effectiveArgs, ['--qps', '--max-qps']);
    const concurrencyValues = extractFlagValues(effectiveArgs, ['--concurrency', '--max-workers', '--parallelism']);
    const retryValues = extractFlagValues(effectiveArgs, ['--max-retries', '--retries']);
    const cliMetrics = [];
    for (const raw of rawMetricFlags) {
      for (const item of raw.split(',')) {
        const cleaned = item.trim();
        if (cleaned) {
          cliMetrics.push(cleaned);
        }
      }
    }

    return {
      kind: 'agents_cli_eval',
      isCloudExecutable: true,
      subcommand,
      tracePaths,
      configPaths,
      cliMetrics,
      qpsValues,
      concurrencyValues,
      retryValues,
      bypassRequested
    };
  }

  // 閘門 A-1：gcloud run deploy（檢查 min-instances / max-instances / allow-unauthenticated）
  if (bin === 'gcloud' && /\bgcloud\s+(?:alpha\s+|beta\s+)?run\s+deploy\b/i.test(joined)) {
    const issues = inspectCloudRunDeployArgs(effectiveArgs);
    return {
      kind: issues.length > 0 ? 'cloud_run_deploy_risk' : 'cloud_executable',
      isCloudExecutable: true,
      issues,
      bypassRequested
    };
  }

  // 閘門 A-2：常駐跳表或高費率雲端基礎設施建立指令（Cloud SQL / GKE / GPU VM / Vertex Endpoint / NAT / terraform apply）
  for (const rule of ALWAYS_ON_INFRA_COMMANDS) {
    if (rule.pattern.test(joined)) {
      return {
        kind: 'always_on_infra',
        isCloudExecutable: true,
        ruleId: rule.id,
        label: rule.label,
        risk: rule.risk,
        bypassRequested
      };
    }
  }

  // 閘門 A-3：BigQuery 查詢缺少 --maximum_bytes_billed（防全表掃描爆帳）
  if (bin === 'bq' && effectiveArgs[1] === 'query' && !hasAnyFlag(effectiveArgs, ['--maximum_bytes_billed'])) {
    return {
      kind: 'bq_unbounded_query',
      isCloudExecutable: true,
      bypassRequested
    };
  }

  // 閘門 C-2：直接呼叫高單價／持續計費 AI API（EvaluateInstances / EvalTask / Context Caching / Veo / Batch API）
  for (const rule of HIGH_COST_AI_API_PATTERNS) {
    const match = joined.match(rule.pattern);
    if (match) {
      return {
        kind: 'high_cost_ai_api',
        isCloudExecutable: true,
        ruleId: rule.id,
        matchedToken: match[1] || match[0],
        label: rule.label,
        risk: rule.risk,
        bypassRequested
      };
    }
  }

  // 閘門 B 對象標記：若近期已觸發全域 429 斷路器，非唯讀 gcloud 或執行時期腳本（python/node/curl 等）皆須受斷路器管束
  if (bin === 'gcloud') {
    if (isGcloudReadOnly(effectiveArgs)) {
      return null;
    }
    return {
      kind: 'cloud_executable',
      isCloudExecutable: true,
      binary: bin,
      bypassRequested
    };
  }

  if (RUNTIME_OR_NETWORK_BINARIES.has(bin)) {
    return {
      kind: 'cloud_executable',
      isCloudExecutable: true,
      binary: bin,
      bypassRequested
    };
  }

  return null;
}

/**
 * 解析 YAML 文字中未被註解之雲端託管評估指標。
 */
export function extractManagedMetricsFromYaml(yamlContent) {
  if (!yamlContent || typeof yamlContent !== 'string') {
    return [];
  }
  const found = new Set();
  const lines = yamlContent.split(/\r?\n/);

  let inMetricsToRun = false;
  let metricsIndent = -1;

  for (const rawLine of lines) {
    const withoutComment = rawLine.replace(/#.*$/, '');
    if (!withoutComment.trim()) {
      continue;
    }

    const indent = withoutComment.length - withoutComment.trimStart().length;
    const trimmed = withoutComment.trim();

    const blockMatch = trimmed.match(/^metrics_to_run\s*:\s*(.*)$/);
    if (blockMatch) {
      inMetricsToRun = true;
      metricsIndent = indent;
      const inlineVal = blockMatch[1].trim();
      if (inlineVal) {
        const cleaned = inlineVal.replace(/^\[|\]$/g, '');
        for (const item of cleaned.split(',')) {
          const metric = item.trim().replace(/^['"]|['"]$/g, '');
          if (MANAGED_METRIC_SET.has(metric)) {
            found.add(metric);
          }
        }
        inMetricsToRun = false;
      }
      continue;
    }

    if (inMetricsToRun) {
      if (indent <= metricsIndent && !trimmed.startsWith('-')) {
        inMetricsToRun = false;
      } else if (trimmed.startsWith('-')) {
        const item = trimmed
          .slice(1)
          .trim()
          .replace(/^['"]|['"]$/g, '')
          .split(/\s+/)[0];
        if (MANAGED_METRIC_SET.has(item)) {
          found.add(item);
        }
        continue;
      }
    }

    if (trimmed.startsWith('-')) {
      const item = trimmed
        .slice(1)
        .trim()
        .replace(/^['"]|['"]$/g, '')
        .split(/\s+/)[0];
      if (MANAGED_METRIC_SET.has(item)) {
        found.add(item);
      }
    }
  }

  return [...found];
}

/**
 * 檢核待寫入之部署／基礎設施設定內容是否存在常駐跳表或無上限暴露風險。
 */
export function inspectConfigWriteRisks(targetPath, writtenText) {
  const risks = [];
  if (!targetPath || !writtenText) {
    return risks;
  }

  const base = path.basename(targetPath).toLowerCase();
  const nonCommentLines = writtenText
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, ''))
    .filter((line) => line.trim());
  const cleanedText = nonCommentLines.join('\n');

  // 1. eval_config.yaml：啟用雲端黑盒託管裁判、過高重試次數或過高 QPS／併發
  if (/^eval[_-]?config\.ya?ml$/i.test(base)) {
    const managedMetrics = extractManagedMetricsFromYaml(writtenText);
    if (managedMetrics.length > 0) {
      risks.push(
        `評估設定檔（${path.basename(targetPath)}）啟用了 Vertex AI 託管裁判指標：${managedMetrics.join(', ')}（會在雲端拆句反覆重讀完整工具輸出上下文）`
      );
    }
    const safeguardRisks = extractEvalConfigSafeguardRisks(writtenText);
    for (const item of safeguardRisks) {
      risks.push(`評估設定檔（${path.basename(targetPath)}）：${item.message}`);
    }
    return risks;
  }

  // 2. Cloud Run / App Hosting YAML（apphosting.yaml、service.yaml、cloudrun*.yaml）
  if (/^(?:apphosting|service|cloudrun.*)\.ya?ml$/i.test(base)) {
    const minMatch = cleanedText.match(/\b(?:minInstances|min_instances|minScale)\s*:\s*['"]?([1-9]\d*)['"]?/i);
    if (minMatch) {
      risks.push(
        `設定檔（${path.basename(targetPath)}）設定了常駐最小實例數 ${minMatch[0]}（0 流量仍 24 小時按秒計費，個人開發建議設為 0）`
      );
    }
  }

  // 3. 部署腳本（deploy*.sh / deploy*.ps1）
  if (/^deploy.*\.(?:sh|ps1)$/i.test(base)) {
    const minFlagMatch = cleanedText.match(/--min(?:-instances)?(?:=|\s+)([1-9]\d*)/i);
    if (minFlagMatch) {
      risks.push(`部署腳本（${path.basename(targetPath)}）包含常駐實例參數 ${minFlagMatch[0]}（0 流量仍持續計費）`);
    }
    if (/gcloud\s+(?:alpha\s+|beta\s+)?run\s+deploy\b/i.test(cleanedText)) {
      const hasMax = /--max(?:-instances)?(?:=|\s+)\S+/i.test(cleanedText);
      const hasUnauth = /--allow-unauthenticated\b/i.test(cleanedText);
      if (hasUnauth && !hasMax) {
        risks.push(
          `部署腳本（${path.basename(targetPath)}）對 Cloud Run 開放了 --allow-unauthenticated 但缺少 --max-instances 上限`
        );
      }
    }
  }

  // 4. Terraform 檔案（*.tf）：偵測常駐按小時計費資源
  if (/\.tf$/i.test(base)) {
    const tfMatches = cleanedText.match(
      /resource\s+"(google_sql_database_instance|google_container_cluster|google_container_node_pool|google_vertex_ai_endpoint|google_compute_router_nat|google_vpc_access_connector)"/g
    );
    if (tfMatches && tfMatches.length > 0) {
      const uniq = [...new Set(tfMatches)];
      risks.push(`Terraform 設定（${path.basename(targetPath)}）宣告了常駐計費雲端資源：${uniq.join(', ')}`);
    }
  }

  return risks;
}

/**
 * 遞迴檢查 trace JSON 中單一工具回傳的最大字元數。
 */
export function findMaxToolResponseChars(obj) {
  let maxChars = 0;
  let maxToolName = '';

  function measure(name, value) {
    let len = 0;
    if (typeof value === 'string') {
      len = value.length;
    } else if (value && typeof value === 'object') {
      if (typeof value.result === 'string') {
        len = value.result.length;
      } else {
        try {
          len = JSON.stringify(value).length;
        } catch {
          len = 0;
        }
      }
    }
    if (len > maxChars) {
      maxChars = len;
      maxToolName = name || 'unknown_tool';
    }
  }

  function walk(node) {
    if (!node || typeof node !== 'object') {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item);
      }
      return;
    }

    for (const key of ['function_response', 'functionResponse', 'tool_response', 'toolResponse']) {
      const fr = node[key];
      if (fr && typeof fr === 'object') {
        measure(fr.name || fr.tool_name, fr.response ?? fr.result ?? fr.output ?? fr);
      }
    }

    for (const [k, v] of Object.entries(node)) {
      if (k === 'function_response' || k === 'functionResponse' || k === 'tool_response' || k === 'toolResponse') {
        continue;
      }
      if (v && typeof v === 'object') {
        walk(v);
      }
    }
  }

  walk(obj);
  return { maxChars, maxToolName };
}

/**
 * 檢查追蹤檔大小與單一工具回傳字數。
 */
export function inspectTraceFile(tracePath, cwd, thresholds = DEFAULT_THRESHOLDS, fsImpl = fs) {
  const resolved = path.isAbsolute(tracePath) ? tracePath : path.resolve(cwd || process.cwd(), tracePath);
  if (!fsImpl.existsSync(resolved)) {
    return { exists: false, resolvedPath: resolved, fileBytes: 0, maxToolChars: 0, maxToolName: '' };
  }

  const stat = fsImpl.statSync(resolved);
  const fileBytes = stat.size;
  let maxToolChars = 0;
  let maxToolName = '';

  if (fileBytes <= 15 * 1024 * 1024) {
    try {
      const raw = fsImpl.readFileSync(resolved, 'utf8');
      const parsed = JSON.parse(raw);
      const result = findMaxToolResponseChars(parsed);
      maxToolChars = result.maxChars;
      maxToolName = result.maxToolName;
    } catch {
      // 非 JSON 或格式異常時仍可依 fileBytes 判斷
    }
  }

  return {
    exists: true,
    resolvedPath: resolved,
    fileBytes,
    maxToolChars,
    maxToolName,
    exceedsFileBytes: fileBytes > thresholds.maxTraceFileBytes,
    exceedsToolChars: maxToolChars > thresholds.maxSingleToolChars
  };
}

/**
 * 掃描近期對話紀錄（transcript.jsonl 尾部）中命令執行輸出或錯誤欄位的 HTTP 429 訊號次數。
 * 兼容 Antigravity CLI / IDE / 2.0 之 `type: "GENERIC"`（命令輸出在 `content`）與結構化 tool output。
 */
export function countRecentHttp429Hits(transcriptPath, thresholds = DEFAULT_THRESHOLDS, fsImpl = fs, nowMs = Date.now()) {
  if (!transcriptPath || !fsImpl.existsSync(transcriptPath)) {
    return 0;
  }

  try {
    const stat = fsImpl.statSync(transcriptPath);
    const readSize = Math.min(stat.size, thresholds.transcriptTailBytes);
    let content = '';
    if (stat.size <= thresholds.transcriptTailBytes) {
      content = fsImpl.readFileSync(transcriptPath, 'utf8');
    } else {
      const fd = fsImpl.openSync(transcriptPath, 'r');
      try {
        const buf = Buffer.alloc(readSize);
        fsImpl.readSync(fd, buf, 0, readSize, stat.size - readSize);
        content = buf.toString('utf8');
      } finally {
        fsImpl.closeSync(fd);
      }
    }

    const lines = content
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .slice(-thresholds.transcriptRecentLines);

    const signalRegex =
      /\b(?:HTTP\s*429|429\s+Too\s+Many\s+Requests|status[_\s]?code[=:\s]+429|RESOURCE_EXHAUSTED|ResourceExhausted)\b/gi;
    const ignoredStepTypes = new Set(['USER_INPUT', 'SYSTEM_MESSAGE', 'PLANNER_RESPONSE', 'CHECKPOINT']);

    let totalHits = 0;
    for (const line of lines) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }

      if (!entry || typeof entry !== 'object') {
        continue;
      }

      const stepType = String(entry.type || '').toUpperCase();
      if (ignoredStepTypes.has(stepType)) {
        continue;
      }

      if (entry.created_at && thresholds.http429WindowMs > 0) {
        const ts = Date.parse(entry.created_at);
        if (!Number.isNaN(ts) && nowMs - ts > thresholds.http429WindowMs) {
          continue;
        }
      }

      const chunks = [];
      if (
        typeof entry.content === 'string' &&
        (entry.content.includes('Command exited with code') ||
          entry.content.includes('Command output:') ||
          stepType === 'RUN_COMMAND' ||
          stepType === 'COMMAND_STATUS')
      ) {
        chunks.push(entry.content);
      }

      const extractToolOutputs = (node, inToolOutput = false) => {
        if (!node) {
          return;
        }
        if (typeof node === 'string') {
          if (inToolOutput && !node.startsWith('Showing lines ')) {
            chunks.push(node);
          }
          return;
        }
        if (Array.isArray(node)) {
          for (const item of node) {
            extractToolOutputs(item, inToolOutput);
          }
          return;
        }
        if (typeof node === 'object') {
          for (const [k, v] of Object.entries(node)) {
            const isOutputKey =
              inToolOutput ||
              k === 'output' ||
              k === 'stdout' ||
              k === 'stderr' ||
              k === 'error' ||
              k === 'toolOutput' ||
              k === 'commandOutput' ||
              k === 'functionResponse' ||
              k === 'function_response';
            extractToolOutputs(v, isOutputKey);
          }
        }
      };
      extractToolOutputs(entry, false);

      const inspectText = chunks
        .join('\n')
        .split(/\r?\n/)
        .filter((l) => !/^\s*(?:✔|✓|ok\s+\d+\s+-)\s/.test(l))
        .join('\n');
      if (!inspectText) {
        continue;
      }
      const matches = inspectText.match(signalRegex);
      if (matches) {
        totalHits += matches.length;
      }
    }
    return totalHits;
  } catch {
    return 0;
  }
}

/**
 * 解析目標 eval_config.yaml 路徑並讀取其中啟用的託管指標。
 */
export function resolveEvalConfigManagedMetrics(configPaths, cwd, fsImpl = fs) {
  const candidates = [];
  for (const p of configPaths || []) {
    candidates.push(path.isAbsolute(p) ? p : path.resolve(cwd || process.cwd(), p));
  }
  if (candidates.length === 0 && cwd) {
    candidates.push(
      path.resolve(cwd, 'tests', 'eval', 'eval_config.yaml'),
      path.resolve(cwd, 'tests', 'eval', 'eval_config.yml'),
      path.resolve(cwd, 'eval_config.yaml'),
      path.resolve(cwd, 'eval_config.yml')
    );
  }

  for (const filePath of candidates) {
    if (fsImpl.existsSync(filePath)) {
      try {
        const content = fsImpl.readFileSync(filePath, 'utf8');
        return {
          configPath: filePath,
          managedMetrics: extractManagedMetricsFromYaml(content),
          safeguardRisks: extractEvalConfigSafeguardRisks(content)
        };
      } catch {
        return { configPath: filePath, managedMetrics: [], safeguardRisks: [] };
      }
    }
  }
  return { configPath: '', managedMetrics: [], safeguardRisks: [] };
}

function collectWrittenTextFromArgs(args) {
  if (!args || typeof args !== 'object') {
    return '';
  }
  const parts = [];
  for (const key of ['Content', 'content', 'CodeContent', 'Replacement', 'replacement']) {
    if (typeof args[key] === 'string') {
      parts.push(args[key]);
    }
  }
  if (Array.isArray(args.Edits)) {
    for (const edit of args.Edits) {
      if (edit && typeof edit.Replacement === 'string') {
        parts.push(edit.Replacement);
      }
    }
  }
  if (Array.isArray(args.ReplacementChunks)) {
    for (const chunk of args.ReplacementChunks) {
      if (chunk && typeof chunk.ReplacementContent === 'string') {
        parts.push(chunk.ReplacementContent);
      }
    }
  }
  return parts.join('\n');
}

/**
 * 檢核待寫入之程式碼檔是否存在高成本風險（無上限工具傾倒、高單價 AI API、未 mock 的真實雲端測試）。
 */
export function inspectCodeWriteRisks(targetPath, writtenText, options = {}) {
  if (!targetPath || !writtenText) {
    return [];
  }
  const cwd = options.cwd || '';
  const relPath =
    cwd && path.isAbsolute(targetPath)
      ? path.relative(cwd, targetPath).replace(/\\/g, '/')
      : String(targetPath).replace(/\\/g, '/');
  const findings = inspectCodeRiskFindings(relPath, writtenText, {
    thresholds: options.thresholds,
    existingContent: options.existingContent
  });
  return findings.map((f) => `${path.basename(targetPath)}：${f.message}（${f.recommendation}）`);
}

/**
 * 評估 PreToolUse 掛鉤輸入並回傳嚴格符合 protojson 的決策物件（僅含 decision 與可選 reason）。
 */
export function evaluatePreToolUse(payload, options = {}) {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(options.thresholds || {}) };
  const fsImpl = options.fsImpl || fs;

  if (!payload || typeof payload !== 'object') {
    return { decision: 'allow' };
  }

  const toolCall = payload.toolCall || {};
  const toolName = String(toolCall.name || '').toLowerCase();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const cwd = payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '') || process.cwd();

  // 閘門 D：危險設定檔與高成本程式碼寫入守門
  if (
    toolName === 'write_file' ||
    toolName === 'edit_file' ||
    toolName === 'write_to_file' ||
    toolName === 'replace_file_content' ||
    toolName === 'multi_replace_file_content'
  ) {
    const targetPath = args.Path || args.path || args.TargetFile || args.targetFile || '';
    const writtenText = collectWrittenTextFromArgs(args);
    const configRisks = inspectConfigWriteRisks(targetPath, writtenText);
    if (configRisks.length > 0) {
      return {
        decision: 'force_ask',
        reason: `[Cost Guard 費用防呆｜設定檔警示] 偵測到高成本風險設定：\n- ${configRisks.join('\n- ')}\n請確認是否確實需要寫入。`
      };
    }

    // 局部編輯時載入原檔內容以辨識是否已具備字數上限或 mock 護欄（覆寫整檔則只檢查新內容）
    const isPartialEdit =
      toolName === 'edit_file' ||
      toolName === 'replace_file_content' ||
      toolName === 'multi_replace_file_content' ||
      Boolean(args.Append || args.append);
    let existingContent = '';
    if (isPartialEdit && targetPath) {
      const resolvedTarget = path.isAbsolute(targetPath) ? targetPath : path.resolve(cwd, targetPath);
      try {
        if (fsImpl.existsSync(resolvedTarget)) {
          existingContent = fsImpl.readFileSync(resolvedTarget, 'utf8');
        }
      } catch {
        existingContent = '';
      }
    }

    const codeRisks = inspectCodeWriteRisks(targetPath, writtenText, {
      cwd,
      thresholds,
      existingContent
    });
    if (codeRisks.length > 0) {
      return {
        decision: 'force_ask',
        reason: `[Cost Guard 費用防呆｜程式碼警示] 偵測到潛在雲端爆帳程式碼模式：\n- ${codeRisks.join('\n- ')}\n請確認已設定上限、TTL 或 mock 閘門後再繼續寫入。`
      };
    }

    return { decision: 'allow' };
  }

  if (toolName !== 'run_command') {
    return { decision: 'allow' };
  }

  const commandLine = args.CommandLine || args.commandLine || '';
  if (!commandLine || typeof commandLine !== 'string') {
    return { decision: 'allow' };
  }

  const segments = splitCommandSegments(commandLine);
  const findings = segments.map((seg) => analyzeCommandSegment(seg)).filter(Boolean);
  if (findings.length === 0) {
    return { decision: 'allow' };
  }

  const bypassRequested = findings.some((f) => f.bypassRequested);
  const denyReasons = [];
  const askReasons = [];

  // 閘門 B：全域 429 斷路器（適用所有可能再次呼叫雲端／AI API 的執行命令）
  if (findings.some((f) => f.isCloudExecutable)) {
    const recent429Hits = countRecentHttp429Hits(
      payload.transcriptPath,
      thresholds,
      fsImpl,
      options.nowMs ?? Date.now()
    );
    if (recent429Hits >= thresholds.http429CircuitBreakerCount) {
      denyReasons.push(
        `近期命令輸出已連續出現 ${recent429Hits} 次 HTTP 429 / RESOURCE_EXHAUSTED（門檻 >= ${thresholds.http429CircuitBreakerCount} 次）。` +
          `全域斷路器已攔截重跑外部／雲端指令；請先檢查單次輸入大小、迴圈重試與配額上限，並向使用者確認後再繼續。`
      );
    }
  }

  // 閘門 A & C：逐段檢查部署資源風險、BigQuery 無上限、評估檔案大小與高單價 AI API
  for (const finding of findings) {
    if (finding.kind === 'cloud_run_deploy_risk') {
      askReasons.push(`Cloud Run 部署存在成本風險：\n  • ${finding.issues.join('\n  • ')}`);
      continue;
    }

    if (finding.kind === 'always_on_infra') {
      askReasons.push(`${finding.label}：${finding.risk}`);
      continue;
    }

    if (finding.kind === 'bq_unbounded_query') {
      askReasons.push(
        'BigQuery 查詢（bq query）未設定 --maximum_bytes_billed 上限，若誤掃未分區大表可能產生高額費用；請補上 --maximum_bytes_billed 或人工確認。'
      );
      continue;
    }

    if (finding.kind === 'high_cost_ai_api') {
      askReasons.push(`${finding.label}（${finding.matchedToken}）：${finding.risk}`);
      continue;
    }

    if (finding.kind === 'agents_cli_eval') {
      for (const tracePath of finding.tracePaths) {
        const info = inspectTraceFile(tracePath, cwd, thresholds, fsImpl);
        if (!info.exists) {
          continue;
        }
        if (info.exceedsFileBytes) {
          const kb = (info.fileBytes / 1024).toFixed(1);
          const limitKb = (thresholds.maxTraceFileBytes / 1024).toFixed(0);
          denyReasons.push(
            `追蹤檔 ${path.basename(info.resolvedPath)} 大小達 ${kb} KB，超過安全上限 ${limitKb} KB；請先瘦身工具回傳或抽樣 1 筆測試。`
          );
        }
        if (info.exceedsToolChars) {
          denyReasons.push(
            `追蹤檔 ${path.basename(info.resolvedPath)} 內單一工具回傳（${info.maxToolName}）達 ${info.maxToolChars.toLocaleString('en-US')} 字元，超過安全上限 ${thresholds.maxSingleToolChars.toLocaleString('en-US')} 字元。`
          );
        }
      }

      const cliManaged = finding.cliMetrics.filter((m) => MANAGED_METRIC_SET.has(m));
      const cfg = resolveEvalConfigManagedMetrics(finding.configPaths, cwd, fsImpl);
      const activeManaged = finding.cliMetrics.length > 0 ? cliManaged : cfg.managedMetrics;

      if (activeManaged.length > 0) {
        askReasons.push(
          `即將執行 Vertex AI 託管評估指標（${activeManaged.join(', ')}），會在雲端拆句反覆重讀工具輸出並由託管模型計費；請確認單筆輸入已瘦身並使用低併發（如 --qps 0.2）。`
        );
      }

      // 檢查 CLI 或 eval_config.yaml 是否設定過高 QPS、併發數或重試上限
      const qpsVals = finding.qpsValues || [];
      const concVals = finding.concurrencyValues || [];
      const retryVals = finding.retryValues || [];
      const cliHasQps = qpsVals.length > 0;
      const cliHasConc = concVals.length > 0;
      const cliHasRetries = retryVals.length > 0;

      if (cliHasQps) {
        const qpsNum = Number(qpsVals[qpsVals.length - 1]);
        if (Number.isFinite(qpsNum) && qpsNum > thresholds.maxEvalQps) {
          askReasons.push(
            `評估指令設定 --qps ${qpsNum}（超過建議上限 ${thresholds.maxEvalQps}），短時間易觸發 429 與帳單暴衝；請調降 QPS 或人工確認。`
          );
        }
      }
      if (cliHasConc) {
        const concNum = Number(concVals[concVals.length - 1]);
        if (Number.isFinite(concNum) && concNum > thresholds.maxEvalConcurrency) {
          askReasons.push(
            `評估指令設定併發數 ${concNum}（超過建議上限 ${thresholds.maxEvalConcurrency}），可能瞬間消耗大量詞元；請調低併發或人工確認。`
          );
        }
      }
      if (cliHasRetries) {
        const retryNum = Number(retryVals[retryVals.length - 1]);
        if (Number.isFinite(retryNum) && retryNum > thresholds.maxRetryAttempts) {
          askReasons.push(
            `評估指令設定重試上限 ${retryNum} 次（超過建議上限 ${thresholds.maxRetryAttempts} 次），異常或限流時易放大費用；請調低重試次數或人工確認。`
          );
        }
      }

      for (const risk of cfg.safeguardRisks || []) {
        if (risk.id === 'eval_config_high_qps' && cliHasQps) continue;
        if (risk.id === 'eval_config_high_concurrency' && cliHasConc) continue;
        if (risk.id === 'eval_config_excessive_retries' && cliHasRetries) continue;
        askReasons.push(risk.message);
      }
    }
  }

  if (denyReasons.length > 0) {
    if (bypassRequested) {
      return {
        decision: 'force_ask',
        reason: `[Cost Guard 費用防呆｜覆寫確認] 偵測到 AGY_COST_GUARD_BYPASS=1，已將硬阻斷降級為人工強制確認：\n- ${denyReasons.join('\n- ')}`
      };
    }
    return {
      decision: 'deny',
      reason:
        `[Cost Guard 費用防呆｜已攔截] 為防止瞬時高額扣款，已阻斷本次執行：\n- ${denyReasons.join('\n- ')}\n` +
        `（如已確認風險並獲使用者明確核准，可加上 AGY_COST_GUARD_BYPASS=1 觸發人工強制確認。）`
    };
  }

  if (askReasons.length > 0) {
    return {
      decision: 'force_ask',
      reason: `[Cost Guard 費用防呆｜請確認]\n- ${askReasons.join('\n- ')}`
    };
  }

  return { decision: 'allow' };
}

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  const raw = readStdinSync();
  if (!raw || !raw.trim()) {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
    return;
  }

  try {
    const payload = JSON.parse(raw);
    const result = evaluatePreToolUse(payload);
    process.stdout.write(JSON.stringify(result));
  } catch {
    // 依官方 Hook 規範，解析失敗時 fail-open 避免阻斷正常開發
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  }
}

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectExecution) {
  main();
}

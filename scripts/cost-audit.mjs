#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CODE_EXTENSIONS,
  COST_GUARD_THRESHOLDS,
  extractEvalConfigSafeguardRisks,
  inspectCodeRiskFindings
} from './cost-guard-policy.mjs';
import {
  extractManagedMetricsFromYaml,
  findMaxToolResponseChars,
  inspectConfigWriteRisks
} from './cost-guard-hook.mjs';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'dist',
  'build',
  '.next',
  'out',
  'coverage',
  '.google-agents-cli'
]);

const CONFIG_NAME_REGEX = /^(?:eval[_-]?config\.ya?ml|apphosting\.ya?ml|service\.ya?ml|cloudrun.*\.ya?ml|cloudbuild.*\.ya?ml|deploy.*\.(?:sh|ps1)|.+\.tf)$/i;
const SEVERITY_RANK = Object.freeze({ high: 0, medium: 1, info: 2 });

function walkProjectFiles(rootDir, { maxFiles = 2000, deadlineMs = 0, nowFn = Date.now, fsImpl = fs } = {}) {
  const results = [];
  const queue = [rootDir];
  let truncatedByTimeBudget = false;

  while (queue.length > 0 && results.length < maxFiles) {
    if (deadlineMs > 0 && nowFn() >= deadlineMs) {
      truncatedByTimeBudget = true;
      break;
    }
    const currentDir = queue.shift();
    let entries;
    try {
      entries = fsImpl.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (results.length >= maxFiles) {
        break;
      }
      if (deadlineMs > 0 && nowFn() >= deadlineMs) {
        truncatedByTimeBudget = true;
        break;
      }
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        queue.push(fullPath);
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  }
  return { files: results, truncatedByTimeBudget };
}

function normalizeRelPath(rootDir, filePath) {
  return path.relative(rootDir, filePath).replace(/\\/g, '/');
}

/**
 * 純本機 0-LLM 靜態成本與防爆風險掃描（不執行程式、不呼叫雲端 API）。
 */
export function auditProject(targetDir, options = {}) {
  const rootDir = path.resolve(targetDir || process.cwd());
  const thresholds = { ...COST_GUARD_THRESHOLDS, ...(options.thresholds || {}) };
  const fsImpl = options.fsImpl || fs;
  const nowFn = options.nowFn || Date.now;
  const maxDurationMs = typeof options.maxDurationMs === 'number' && options.maxDurationMs > 0 ? options.maxDurationMs : 0;
  const deadlineMs = maxDurationMs > 0 ? nowFn() + maxDurationMs : 0;

  const findings = [];
  const walked = walkProjectFiles(rootDir, {
    maxFiles: options.maxFiles || thresholds.sessionAuditMaxFiles || 2000,
    deadlineMs,
    nowFn,
    fsImpl
  });
  let truncatedByTimeBudget = walked.truncatedByTimeBudget;
  let scannedFiles = 0;

  for (const filePath of walked.files) {
    if (deadlineMs > 0 && nowFn() >= deadlineMs) {
      truncatedByTimeBudget = true;
      break;
    }

    const relPath = normalizeRelPath(rootDir, filePath);
    const baseName = path.basename(filePath);
    const ext = path.extname(filePath).toLowerCase();

    let stat;
    try {
      stat = fsImpl.statSync(filePath);
    } catch {
      continue;
    }

    // 1. 檢查既有追蹤檔（traces/*.json）體積與單一工具回傳字數
    const isTraceJson = ext === '.json' && /(?:^|\/)traces\/|trace.*\.json$/i.test(relPath);
    if (isTraceJson) {
      scannedFiles += 1;
      if (stat.size > thresholds.maxTraceFileBytes) {
        findings.push({
          id: 'oversized_trace_file',
          severity: 'high',
          category: 'eval_trace_bloat',
          file: relPath,
          line: 1,
          message: `追蹤檔大小達 ${(stat.size / 1024).toFixed(1)} KB（超過安全上限 ${(thresholds.maxTraceFileBytes / 1024).toFixed(0)} KB）`,
          recommendation: '送交雲端評估前請先瘦身工具回傳內容，或改以 1 筆抽樣驗證避免反覆重讀膨脹帳單。'
        });
      }
      if (stat.size <= 15 * 1024 * 1024) {
        try {
          const parsed = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
          const { maxChars, maxToolName } = findMaxToolResponseChars(parsed);
          if (maxChars > thresholds.maxSingleToolChars) {
            findings.push({
              id: 'oversized_tool_response_in_trace',
              severity: 'high',
              category: 'eval_trace_bloat',
              file: relPath,
              line: 1,
              message: `追蹤檔中工具 ${maxToolName} 單次回傳達 ${maxChars.toLocaleString('en-US')} 字元（超過上限 ${thresholds.maxSingleToolChars.toLocaleString('en-US')} 字元）`,
              recommendation: '於對應工具函式加入目標篩選、去除重複欄位與字數硬上限截斷後，再重新產生追蹤檔。'
            });
          }
        } catch {
          // 忽略非 JSON 或損毀檔
        }
      }
      continue;
    }

    // 跳過超過 1 MB 的一般純文字檔以確保掃描快速
    if (stat.size > 1024 * 1024) {
      continue;
    }

    // 2. 檢查評估與雲端部署設定檔
    if (CONFIG_NAME_REGEX.test(baseName)) {
      scannedFiles += 1;
      let content = '';
      try {
        content = fsImpl.readFileSync(filePath, 'utf8');
      } catch {
        continue;
      }

      if (/^eval[_-]?config\.ya?ml$/i.test(baseName)) {
        const managed = extractManagedMetricsFromYaml(content);
        if (managed.length > 0) {
          findings.push({
            id: 'managed_eval_metrics_enabled',
            severity: 'high',
            category: 'managed_cloud_eval',
            file: relPath,
            line: 1,
            message: `評估設定檔預設啟用了高耗量 Vertex AI 託管裁判：${managed.join(', ')}`,
            recommendation: '日常回歸建議改用 0 詞元確定性規則與輕量指定裁判；託管指標僅於重大發版前手動單項加上 --qps 0.2 執行。'
          });
        }
        const evalSafeguardRisks = extractEvalConfigSafeguardRisks(content, thresholds);
        for (const risk of evalSafeguardRisks) {
          findings.push({
            id: risk.id,
            severity: 'medium',
            category: 'unsafe_retry_or_concurrency',
            file: relPath,
            line: risk.line || 1,
            message: risk.message,
            recommendation: `評估設定建議限制重試上限 <= ${thresholds.maxRetryAttempts} 次、QPS <= ${thresholds.maxEvalQps}、併發度 <= ${thresholds.maxEvalConcurrency}，並排除不可重試錯誤。`
          });
        }
      } else {
        const configRisks = inspectConfigWriteRisks(filePath, content);
        for (const risk of configRisks) {
          findings.push({
            id: 'cloud_deploy_cost_risk',
            severity: 'high',
            category: 'always_on_or_unbounded_deploy',
            file: relPath,
            line: 1,
            message: risk,
            recommendation: '個人開發專案建議設定 min-instances=0 與明確 max-instances 上限，避免常駐跳表或公開端點遭刷量。'
          });
        }
      }
      continue;
    }

    // 3. 檢查程式碼檔（共用政策：工具回傳膨脹、高單價 AI API、未 mock 的真實雲端測試）
    if (!CODE_EXTENSIONS.has(ext)) {
      continue;
    }
    scannedFiles += 1;
    let rawCode = '';
    try {
      rawCode = fsImpl.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }

    const codeFindings = inspectCodeRiskFindings(relPath, rawCode, { thresholds });
    for (const item of codeFindings) {
      findings.push(item);
    }
  }

  findings.sort((a, b) => {
    const rankDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    return a.file.localeCompare(b.file) || a.line - b.line;
  });

  const high = findings.filter((f) => f.severity === 'high').length;
  const medium = findings.filter((f) => f.severity === 'medium').length;
  const info = findings.filter((f) => f.severity === 'info').length;

  return {
    targetDir: rootDir,
    scannedFiles,
    truncatedByTimeBudget,
    summary: {
      high,
      medium,
      info,
      total: findings.length,
      passed: high === 0
    },
    findings,
    cloudChecklist: [
      '執行 node skills/setup-guard/scripts/check-env.mjs 檢查同帳單帳戶是否有未受防護（Spend Cap／脈搏斷電／90% 預算）之裸奔專案（unprotectedBillingProjects），並取得配額與異常偵測直達連結',
      '至 GCP Console「IAM 與管理 > 配額與系統限制」（篩選 aiplatform.googleapis.com）調降 Vertex AI API 每分鐘請求數（RPM）與每分鐘詞元數（TPM）配額上限',
      '至 GCP Console「帳單 > 費用管理 > 異常狀況（Anomalies）」檢視儀表板並確認電子郵件／Pub/Sub 異常警報通知已啟用（含 Vertex AI / Gemini API 早期異常訊號）',
      '評估管線與模型呼叫應強制執行最大酬載大小檢查、嚴格重試上限（<= 3 次＋有上限指數退避），並避免對 400／403／BILLING_DISABLED／硬配額上限等不可重試限制重試',
      '解除暫時不使用或已結束實驗之 GCP 專案帳單關聯（gcloud billing projects unlink <PROJECT_ID>）',
      '切勿依賴預付卡／虛擬卡或故意扣款失敗止損（GCP 不支援預付／虛擬卡，扣款失敗後已產生之費用仍屬未清償欠款）'
    ]
  };
}

/**
 * 將靜態掃描結果格式化為精簡的 SessionStart 系統提醒；0 風險回傳空字串。
 */
export function formatSessionStartNotice(report, options = {}) {
  if (!report || !Array.isArray(report.findings) || report.findings.length === 0) {
    return '';
  }

  const maxItems =
    typeof options.maxItems === 'number' && options.maxItems > 0
      ? options.maxItems
      : COST_GUARD_THRESHOLDS.sessionAuditMaxFindingsInNotice;
  const shown = report.findings.slice(0, maxItems);
  const remaining = report.findings.length - shown.length;

  const lines = [
    `[Cost Guard 費用防呆｜開工自動成本掃描] 於當前工作區偵測到 ${report.summary.total} 項潛在雲端爆帳風險（high: ${report.summary.high}, medium: ${report.summary.medium}）：`
  ];

  for (const item of shown) {
    const tag = String(item.severity || 'info').toUpperCase();
    lines.push(`- [${tag}] ${item.file}:${item.line} — ${item.message}`);
  }

  if (remaining > 0) {
    lines.push(`- （另有 ${remaining} 項未展開，需要完整清單時可執行 node scripts/cost-audit.mjs）`);
  }

  lines.push('請於修改相關檔案、執行雲端評估或部署前主動提醒使用者上述風險並協助修補。');
  return lines.join('\n');
}

/**
 * 評估 SessionStart 掛鉤輸入並回傳嚴格符合 protojson 的結果物件：
 * - 0 風險或目錄無效時回傳 {}（完全靜默、零干擾）
 * - 偵測到風險時透過 injectSteps 注入精簡 systemMessage
 */
export function evaluateSessionStart(payload, options = {}) {
  if (!payload || typeof payload !== 'object') {
    return {};
  }

  const thresholds = { ...COST_GUARD_THRESHOLDS, ...(options.thresholds || {}) };
  const fsImpl = options.fsImpl || fs;
  const targetDir =
    payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '') || '';

  if (!targetDir || typeof targetDir !== 'string') {
    return {};
  }

  const resolvedDir = path.resolve(targetDir);
  try {
    if (!fsImpl.existsSync(resolvedDir)) {
      return {};
    }
  } catch {
    return {};
  }

  const report = auditProject(resolvedDir, {
    thresholds,
    maxFiles: options.maxFiles ?? thresholds.sessionAuditMaxFiles,
    maxDurationMs: options.maxDurationMs ?? thresholds.sessionAuditMaxDurationMs,
    nowFn: options.nowFn,
    fsImpl
  });

  const notice = formatSessionStartNotice(report, {
    maxItems: options.maxItems ?? thresholds.sessionAuditMaxFindingsInNotice
  });
  if (!notice) {
    return {};
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: notice
        }
      }
    ]
  };
}

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--hook')) {
    const raw = readStdinSync();
    if (!raw || !raw.trim()) {
      process.stdout.write('{}');
      return;
    }
    try {
      const payload = JSON.parse(raw);
      const result = evaluateSessionStart(payload);
      process.stdout.write(JSON.stringify(result));
    } catch {
      // 依官方 Hook 規範，解析失敗時 fail-open 輸出空物件避免阻斷啟動
      process.stdout.write('{}');
    }
    return;
  }

  const pathArg = args.find((a) => !a.startsWith('-'));
  const targetDir = pathArg ? path.resolve(pathArg) : process.cwd();
  const report = auditProject(targetDir);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectExecution) {
  main();
}

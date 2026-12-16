#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  COST_GUARD_THRESHOLDS,
  HIGH_COST_AI_API_PATTERNS
} from '../../../scripts/cost-guard-policy.mjs';
import {
  extractManagedMetricsFromYaml,
  findMaxToolResponseChars,
  inspectConfigWriteRisks
} from '../../../scripts/cost-guard-hook.mjs';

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

const CODE_EXTENSIONS = new Set(['.py', '.js', '.mjs', '.cjs', '.ts', '.tsx']);
const CONFIG_NAME_REGEX = /^(?:eval[_-]?config\.ya?ml|apphosting\.ya?ml|service\.ya?ml|cloudrun.*\.ya?ml|cloudbuild.*\.ya?ml|deploy.*\.(?:sh|ps1)|.+\.tf)$/i;
const TEST_FILE_REGEX = /(?:^|\/)(?:tests?|__tests__)\/|(?:\.test\.|\.spec\.|_test\.py$|test_[^/]+\.py$)/i;
const UNIT_TEST_FILENAME_REGEX = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/i;

function walkProjectFiles(rootDir, { maxFiles = 2000, fsImpl = fs } = {}) {
  const results = [];
  const queue = [rootDir];

  while (queue.length > 0 && results.length < maxFiles) {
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
  return results;
}

function findLineNumber(text, matchIndex) {
  if (matchIndex < 0) {
    return 1;
  }
  return text.slice(0, matchIndex).split(/\r?\n/).length;
}

function normalizeRelPath(rootDir, filePath) {
  return path.relative(rootDir, filePath).replace(/\\/g, '/');
}

function stripCommentLines(text, ext) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (ext === '.py' && trimmed.startsWith('#')) {
        return '';
      }
      if ((ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.ts' || ext === '.tsx') && trimmed.startsWith('//')) {
        return '';
      }
      return line;
    })
    .join('\n');
}

/**
 * 純本機 0-LLM 靜態成本與防爆風險掃描（不執行程式、不呼叫雲端 API）。
 */
export function auditProject(targetDir, options = {}) {
  const rootDir = path.resolve(targetDir || process.cwd());
  const thresholds = { ...COST_GUARD_THRESHOLDS, ...(options.thresholds || {}) };
  const fsImpl = options.fsImpl || fs;

  const findings = [];
  const files = walkProjectFiles(rootDir, { maxFiles: options.maxFiles || 2000, fsImpl });
  let scannedFiles = 0;

  for (const filePath of files) {
    const relPath = normalizeRelPath(rootDir, filePath);
    const baseName = path.basename(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const isTestFile = TEST_FILE_REGEX.test(relPath);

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

    // 3. 檢查程式碼檔（工具回傳膨脹、高單價 AI API、未 mock 的真實雲端測試）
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
    const activeCode = stripCommentLines(rawCode, ext);

    // 3a. 工具／代理檔內使用美化縮排傾倒 JSON 且同檔缺少字數上限保護（排除純 CLI scripts/ 目錄）
    const isToolOrAgentFile =
      /(?:^|\/)(?:agents?|tools?)\/|tool[^/]*\.(?:py|[cm]?js|ts)$/i.test(relPath) &&
      !isTestFile &&
      !/^scripts\//i.test(relPath);
    if (isToolOrAgentFile) {
      const prettyDumpRegex = /\b(?:model_dump_json\s*\([^)]*indent\s*=|json\.dumps\s*\([^)]*indent\s*=|JSON\.stringify\s*\([^,]+,\s*null\s*,\s*[1-9])/g;
      const hasCapGuard = /\b(?:max_chars|MAX_CHARS|maxChars|MAX_TOOL|truncate|cap_json|HARD_LIMIT)\b/i.test(activeCode);
      const match = prettyDumpRegex.exec(activeCode);
      if (match && !hasCapGuard) {
        findings.push({
          id: 'unbounded_pretty_tool_dump',
          severity: 'medium',
          category: 'tool_payload_bloat',
          file: relPath,
          line: findLineNumber(activeCode, match.index),
          message: `工具／代理檔案使用美化縮排序列化 JSON（${match[0].slice(0, 40)}），且同檔未偵測到字數上限截斷常數`,
          recommendation: `建議改用緊湊 JSON（移除 indent）並於工具回傳出口強制加入 <= ${thresholds.maxSingleToolChars.toLocaleString('en-US')} 字元硬上限。`
        });
      }
    }

    // 3b. 非測試檔直接呼叫高單價／持續計費 AI API（排除本外掛自身定義檔）
    const isCostGuardInternal = /(?:^|\/)scripts\/cost-guard-(?:policy|hook)\.mjs$/i.test(relPath);
    if (!isTestFile && !isCostGuardInternal) {
      for (const rule of HIGH_COST_AI_API_PATTERNS) {
        const match = activeCode.match(rule.pattern);
        if (match) {
          findings.push({
            id: `high_cost_api_${rule.id}`,
            severity: 'medium',
            category: 'high_cost_ai_api',
            file: relPath,
            line: findLineNumber(activeCode, match.index || 0),
            message: `程式碼呼叫高單價或持續計費介面：${rule.label}（${match[0]}）`,
            recommendation: `${rule.risk} 請確認已設定筆數限制、TTL（快取）或明確的人工開關。`
          });
        }
      }
    }

    // 3c. 單元測試檔（test_*.py / *_test.py / *.test.*）直接呼叫真實模型 SDK 但未見 mock 或 live-test 閘門
    if (UNIT_TEST_FILENAME_REGEX.test(relPath)) {
      const liveSdkMatch = activeCode.match(
        /\b(?:genai\.Client\s*\(|vertexai\.init\s*\(|GenerativeModel\s*\(|generate_content\s*\(|PredictionServiceClient\s*\()/
      );
      if (liveSdkMatch) {
        const hasMockOrGate =
          /\b(?:mock|Mock|MagicMock|AsyncMock|monkeypatch|patch|stub|fake|skipif|pytest\.mark\.skip|RUN_LIVE|LIVE_TEST|INTEGRATION_TEST)\b/i.test(
            activeCode
          );
        if (!hasMockOrGate) {
          findings.push({
            id: 'unmocked_live_llm_test',
            severity: 'medium',
            category: 'live_api_in_tests',
            file: relPath,
            line: findLineNumber(activeCode, liveSdkMatch.index || 0),
            message: `測試檔出現真實模型呼叫特徵（${liveSdkMatch[0]}），且同檔未偵測到 mock 或環境變數開關`,
            recommendation: '日常單元測試應改用 mock 或加上環境變數閘門（如 RUN_LIVE_LLM=1），避免每次跑 pytest / npm test 產生雲端帳單。'
          });
        }
      }
    }
  }

  const high = findings.filter((f) => f.severity === 'high').length;
  const medium = findings.filter((f) => f.severity === 'medium').length;
  const info = findings.filter((f) => f.severity === 'info').length;

  return {
    targetDir: rootDir,
    scannedFiles,
    summary: {
      high,
      medium,
      info,
      total: findings.length,
      passed: high === 0
    },
    findings,
    cloudChecklist: [
      '執行 node skills/agy-agent-platform/scripts/check-env.mjs 檢查同帳單帳戶是否有未受 90% 熔斷保護之裸奔專案（unprotectedBillingProjects）',
      '至 GCP Console「IAM 與管理 > 配額與系統限制」調降 Vertex AI API 每分鐘配額上限（防短時間瞬時暴衝）',
      '解除暫時不使用或已結束實驗之 GCP 專案帳單關聯（gcloud billing projects unlink <PROJECT_ID>）',
      '切勿依賴預付卡／虛擬卡或故意扣款失敗止損（GCP 不支援預付／虛擬卡，扣款失敗後已產生之費用仍屬未清償欠款）'
    ]
  };
}

function main() {
  const args = process.argv.slice(2);
  const pathArg = args.find((a) => !a.startsWith('-'));
  const targetDir = pathArg ? path.resolve(pathArg) : process.cwd();
  const report = auditProject(targetDir);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectExecution) {
  main();
}

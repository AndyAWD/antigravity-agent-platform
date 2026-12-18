import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  auditProject,
  evaluateSessionStart,
  formatSessionStartNotice
} from '../scripts/cost-audit.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const AUDIT_SCRIPT = path.resolve(__dirname, '../scripts/cost-audit.mjs');

function makeTempProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cost-audit-test-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

test('auditProject 應能偵測全部 6 類常見 GCP / AI 爆帳風險並正確分級', (t) => {
  const dir = makeTempProject(t);

  // 1) 預設開啟託管裁判的 eval_config.yaml (high)
  writeRel(dir, 'tests/eval/eval_config.yaml', 'metrics_to_run:\n  - hallucination\n  - final_response_quality\n');

  // 2) 超過 100 KB 且單一工具回傳 > 24,000 字元的追蹤檔 (high)
  writeRel(
    dir,
    'artifacts/traces/traces_bad.json',
    JSON.stringify({
      eval_cases: [
        {
          agent_data: {
            turns: [
              {
                events: [
                  {
                    content: {
                      parts: [
                        {
                          function_response: {
                            name: 'tool_dump_all',
                            response: { result: 'Z'.repeat(110_000) }
                          }
                        }
                      ]
                    }
                  }
                ]
              }
            ]
          }
        }
      ]
    })
  );

  // 3) 工具檔使用 indent=2 傾倒且無上限常數 (medium)
  writeRel(
    dir,
    'agents/data_tool.py',
    'def tool_get_all(ctx):\n    return ctx.model_dump_json(indent=2)\n'
  );

  // 4) 常駐 Cloud Run 設定與公開無上限部署腳本 (high)
  writeRel(dir, 'apphosting.yaml', 'runConfig:\n  minInstances: 2\n');
  writeRel(dir, 'deploy.sh', '#!/bin/bash\ngcloud run deploy api --source . --allow-unauthenticated\n');

  // 5) 高單價影片／快取 API (medium)
  writeRel(dir, 'src/video_worker.py', 'def make_clip(client):\n    return client.models.generate_videos(model="veo-3")\n');

  // 6) 未 mock 的真實 LLM 測試 (medium)
  writeRel(
    dir,
    'tests/test_live_agent.py',
    'from google import genai\ndef test_answer():\n    c = genai.Client()\n    assert c.models.generate_content(model="gemini-2.5-flash", contents="hi")\n'
  );

  const report = auditProject(dir);
  const ids = new Set(report.findings.map((f) => f.id));

  assert.equal(report.summary.passed, false);
  assert.ok(report.summary.high >= 4);
  assert.ok(ids.has('managed_eval_metrics_enabled'));
  assert.ok(ids.has('oversized_trace_file'));
  assert.ok(ids.has('oversized_tool_response_in_trace'));
  assert.ok(ids.has('cloud_deploy_cost_risk'));
  assert.ok(ids.has('unbounded_pretty_tool_dump'));
  assert.ok(ids.has('high_cost_api_video_or_batch_api'));
  assert.ok(ids.has('unmocked_live_llm_test'));
  assert.ok(report.cloudChecklist.length >= 3);
});

test('auditProject 對已完成防呆瘦身與 mock 的安全專案應全數通過（0 findings）', (t) => {
  const dir = makeTempProject(t);

  writeRel(
    dir,
    'tests/eval/eval_config.yaml',
    '# 預設關閉 hallucination\nmetrics_to_run:\n  - deterministic_linter_check\n  - andy_kaohsiung_voice\n'
  );
  writeRel(
    dir,
    'agents/context_tool.py',
    'MAX_CHARS = 24000\ndef tool_get_item(ctx):\n    text = ctx.model_dump_json()\n    return text[:MAX_CHARS]\n'
  );
  writeRel(dir, 'apphosting.yaml', 'runConfig:\n  minInstances: 0\n  maxInstances: 2\n');
  writeRel(
    dir,
    'deploy.sh',
    '#!/bin/bash\ngcloud run deploy api --source . --min-instances=0 --max-instances=2 --no-allow-unauthenticated\n'
  );
  writeRel(
    dir,
    'tests/test_agent_unit.py',
    'from unittest.mock import MagicMock\ndef test_answer():\n    client = MagicMock()\n    assert client.models.generate_content() is not None\n'
  );

  const report = auditProject(dir);
  assert.equal(report.summary.passed, true);
  assert.equal(report.summary.total, 0);
  assert.deepEqual(report.findings, []);
});

test('端到端 CLI 執行 scripts/cost-audit.mjs 應輸出合法 JSON 體檢報告', (t) => {
  const dir = makeTempProject(t);
  writeRel(dir, 'tests/eval/eval_config.yaml', 'metrics_to_run:\n  - deterministic_linter_check\n');

  const stdout = execFileSync(process.execPath, [AUDIT_SCRIPT, dir], { encoding: 'utf8' });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.summary.passed, true);
  assert.equal(parsed.targetDir, path.resolve(dir));
});

test('evaluateSessionStart: 0 風險專案、不存在目錄與本外掛專案本身應回傳 {}（完全靜默）', (t) => {
  const safeDir = makeTempProject(t);
  writeRel(safeDir, 'apphosting.yaml', 'runConfig:\n  minInstances: 0\n  maxInstances: 2\n');

  assert.deepEqual(evaluateSessionStart({ cwd: safeDir }), {});
  assert.deepEqual(evaluateSessionStart({ cwd: path.join(safeDir, 'does-not-exist') }), {});
  assert.deepEqual(evaluateSessionStart({}), {});
  assert.deepEqual(evaluateSessionStart({ cwd: PLUGIN_ROOT }), {});
});

test('evaluateSessionStart: 有風險時應回傳嚴格 protojson injectSteps，且 HIGH 優先並支援超過筆數截斷', (t) => {
  const dir = makeTempProject(t);
  writeRel(dir, 'apphosting.yaml', 'runConfig:\n  minInstances: 2\n');
  writeRel(dir, 'src/video_worker.py', 'def f(c):\n    return c.models.generate_videos(model="veo-3")\n');
  writeRel(dir, 'agents/data_tool.py', 'def t(x):\n    return x.model_dump_json(indent=2)\n');

  const res = evaluateSessionStart({ cwd: dir }, { maxItems: 2 });
  assert.deepEqual(Object.keys(res), ['injectSteps']);
  assert.equal(res.injectSteps.length, 1);
  assert.deepEqual(Object.keys(res.injectSteps[0]), ['systemMessage']);
  assert.deepEqual(Object.keys(res.injectSteps[0].systemMessage), ['systemMessage']);

  const msg = res.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg, /偵測到 3 項潛在雲端爆帳風險（high: 1, medium: 2）/);
  assert.match(msg, /\[HIGH\] apphosting\.yaml:1/);
  assert.match(msg, /另有 1 項未展開/);
  assert.ok(msg.indexOf('[HIGH]') < msg.indexOf('[MEDIUM]'));
  assert.equal(formatSessionStartNotice({ findings: [] }), '');
});

test('auditProject 超過時間預算時應提前中止並標記 truncatedByTimeBudget=true', (t) => {
  const dir = makeTempProject(t);
  writeRel(dir, 'src/a.py', 'print(1)\n');
  writeRel(dir, 'src/b.py', 'print(2)\n');

  let tick = 1000;
  const fakeNow = () => {
    tick += 500;
    return tick;
  };
  const report = auditProject(dir, { maxDurationMs: 100, nowFn: fakeNow });
  assert.equal(report.truncatedByTimeBudget, true);
});

test('端到端 CLI 執行 scripts/cost-audit.mjs --hook 應輸出嚴格 SessionStart protojson（含非法 JSON fail-open）', (t) => {
  const safeDir = makeTempProject(t);
  writeRel(safeDir, 'apphosting.yaml', 'runConfig:\n  minInstances: 0\n');

  const silentOut = execFileSync(process.execPath, [AUDIT_SCRIPT, '--hook'], {
    input: JSON.stringify({ hookEventName: 'SessionStart', cwd: safeDir }),
    encoding: 'utf8'
  });
  assert.deepEqual(JSON.parse(silentOut), {});

  const riskyDir = makeTempProject(t);
  writeRel(riskyDir, 'apphosting.yaml', 'runConfig:\n  minInstances: 3\n');
  const riskyOut = execFileSync(process.execPath, [AUDIT_SCRIPT, '--hook'], {
    input: JSON.stringify({ hookEventName: 'SessionStart', cwd: riskyDir }),
    encoding: 'utf8'
  });
  const parsedRisky = JSON.parse(riskyOut);
  assert.equal(parsedRisky.injectSteps.length, 1);
  assert.match(parsedRisky.injectSteps[0].systemMessage.systemMessage, /apphosting\.yaml/);

  const malformedOut = execFileSync(process.execPath, [AUDIT_SCRIPT, '--hook'], {
    input: '{invalid json',
    encoding: 'utf8'
  });
  assert.deepEqual(JSON.parse(malformedOut), {});
});

test('auditProject 應偵測無上限重試迴圈、重試不可重試錯誤與過高評估重試／QPS，並放行安全有上限指數退避', (t) => {
  const riskyDir = makeTempProject(t);

  writeRel(
    riskyDir,
    'tests/eval/eval_config.yaml',
    'metrics_to_run:\n  - deterministic_linter_check\nmax_retries: 8\nqps: 5\nconcurrency: 12\n'
  );
  writeRel(
    riskyDir,
    'src/eval_runner.py',
    [
      'from tenacity import retry, retry_if_exception_type, stop_after_attempt',
      'from google.api_core.exceptions import PermissionDenied, ResourceExhausted',
      '',
      '@retry()',
      'def run_unbounded():',
      '    pass',
      '',
      '@retry(stop=stop_after_attempt(3), retry=retry_if_exception_type(PermissionDenied))',
      'def run_non_retriable():',
      '    pass',
      '',
      '@retry(stop=stop_after_attempt(3), retry=retry_if_exception_type(ResourceExhausted))',
      'def run_no_backoff():',
      '    pass',
      '',
      'def loop_llm(client):',
      '    while True:',
      '        client.models.generate_content(model="gemini-2.5-flash", contents="hi")'
    ].join('\n')
  );
  writeRel(
    riskyDir,
    'src/http_client.py',
    'status_forcelist = [400, 403, 429, 500]\nmax_retries = 10\n'
  );

  const report = auditProject(riskyDir);
  const ids = new Set(report.findings.map((f) => f.id));

  assert.equal(report.summary.passed, false);
  assert.ok(ids.has('eval_config_excessive_retries'));
  assert.ok(ids.has('eval_config_high_qps'));
  assert.ok(ids.has('eval_config_high_concurrency'));
  assert.ok(ids.has('unbounded_retry_loop'));
  assert.ok(ids.has('retry_on_non_retriable_limit'));
  assert.ok(ids.has('unbounded_retry_backoff'));
  assert.ok(ids.has('excessive_retry_cap'));
  assert.ok(report.cloudChecklist.some((item) => item.includes('Anomalies')));

  // 安全對照組：有上限重試（<= 3）＋有上限指數退避＋不含 400/403 不可重試錯誤 -> 0 findings
  const safeDir = makeTempProject(t);
  writeRel(
    safeDir,
    'tests/eval/eval_config.yaml',
    'metrics_to_run:\n  - deterministic_linter_check\nmax_retries: 2\nqps: 0.5\nconcurrency: 2\n'
  );
  writeRel(
    safeDir,
    'src/eval_runner.py',
    [
      'from tenacity import retry, retry_if_exception_type, stop_after_attempt, wait_exponential',
      'from google.api_core.exceptions import ServiceUnavailable',
      '',
      '@retry(stop=stop_after_attempt(3), wait=wait_exponential(min=1, max=30), retry=retry_if_exception_type(ServiceUnavailable))',
      'def run_safe(client):',
      '    return client.models.generate_content(model="gemini-2.5-flash", contents="ok")'
    ].join('\n')
  );
  writeRel(safeDir, 'src/http_client.py', 'status_forcelist = [500, 502, 503]\nmax_retries = 3\n');

  const safeReport = auditProject(safeDir);
  assert.equal(safeReport.summary.passed, true);
  assert.deepEqual(safeReport.findings, []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditProject } from '../skills/cost-audit/scripts/audit-project.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const AUDIT_SCRIPT = path.resolve(__dirname, '../skills/cost-audit/scripts/audit-project.mjs');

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

test('端到端 CLI 執行 skills/cost-audit/scripts/audit-project.mjs 應輸出合法 JSON 體檢報告', (t) => {
  const dir = makeTempProject(t);
  writeRel(dir, 'tests/eval/eval_config.yaml', 'metrics_to_run:\n  - deterministic_linter_check\n');

  const stdout = execFileSync(process.execPath, [AUDIT_SCRIPT, dir], { encoding: 'utf8' });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.summary.passed, true);
  assert.equal(parsed.targetDir, path.resolve(dir));
});

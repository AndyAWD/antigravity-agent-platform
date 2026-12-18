import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  countRecentHttp429Hits,
  evaluatePreToolUse,
  extractManagedMetricsFromYaml,
  splitCommandSegments
} from '../scripts/cost-guard-hook.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const HOOK_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'cost-guard-hook.mjs');

function makeTempWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cost-guard-test-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeSafeEvalConfig(cwd) {
  const cfgDir = path.join(cwd, 'tests', 'eval');
  fs.mkdirSync(cfgDir, { recursive: true });
  const cfgPath = path.join(cfgDir, 'eval_config.yaml');
  fs.writeFileSync(
    cfgPath,
    [
      '# 費用防呆說明：預設停用 hallucination / final_response_quality',
      'metrics_to_run:',
      '  - deterministic_linter_check',
      '  - skill_and_tool_trajectory',
      '  - andy_kaohsiung_voice'
    ].join('\n'),
    'utf8'
  );
  return cfgPath;
}

function writeManagedEvalConfig(cwd) {
  const cfgDir = path.join(cwd, 'tests', 'eval');
  fs.mkdirSync(cfgDir, { recursive: true });
  const cfgPath = path.join(cfgDir, 'eval_config.yaml');
  fs.writeFileSync(
    cfgPath,
    [
      'metrics_to_run:',
      '  - deterministic_linter_check',
      '  - hallucination',
      '  - final_response_quality'
    ].join('\n'),
    'utf8'
  );
  return cfgPath;
}

test('一般開發、搜尋與本機測試指令應直接放行（零誤擋）', (t) => {
  const cwd = makeTempWorkspace(t);
  const safeCommands = [
    'git commit -m "disable hallucination and final_response_quality"',
    'grep -rn "hallucination" tests/eval/',
    'rg EvaluateInstances agents/',
    'pytest -q',
    'python3 -m pytest -q tests/',
    'node --test',
    'npm test',
    'agy plugin validate .',
    'agents-cli eval --help'
  ];

  for (const cmd of safeCommands) {
    const res = evaluatePreToolUse({
      cwd,
      toolCall: { name: 'run_command', args: { CommandLine: cmd } }
    });
    assert.equal(res.decision, 'allow', `不應攔截一般指令: ${cmd}`);
  }
});

test('輕量評估指令（小型 trace、單工具未超標、無託管裁判）應直接放行', (t) => {
  const cwd = makeTempWorkspace(t);
  writeSafeEvalConfig(cwd);
  const tracePath = path.join(cwd, 'small_trace.json');
  fs.writeFileSync(
    tracePath,
    JSON.stringify({
      eval_cases: [
        {
          eval_case_id: 'case_1',
          agent_data: {
            turns: [
              {
                events: [
                  {
                    content: {
                      parts: [
                        {
                          function_response: {
                            name: 'tool_gather_context',
                            response: { result: 'ok'.repeat(1000) }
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
    }),
    'utf8'
  );

  const res = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'NO_PROXY=127.0.0.1 agents-cli eval grade --traces small_trace.json' }
    }
  });
  assert.deepEqual(res, { decision: 'allow' });
});

test('追蹤檔超過 100 KB 時應直接硬阻斷（deny）', (t) => {
  const cwd = makeTempWorkspace(t);
  writeSafeEvalConfig(cwd);
  const bigTracePath = path.join(cwd, 'huge_trace.json');
  // 製造約 140 KB JSON（即使拆成多個小工具欄位仍超過 100 KB 總檔上限）
  const items = Array.from({ length: 15 }, (_, idx) => ({
    eval_case_id: `case_${idx}`,
    note: 'A'.repeat(9500)
  }));
  fs.writeFileSync(bigTracePath, JSON.stringify({ eval_cases: items }), 'utf8');

  const res = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'agents-cli eval grade --traces huge_trace.json' }
    }
  });
  assert.equal(res.decision, 'deny');
  assert.match(res.reason, /超過安全上限 100 KB/);
});

test('追蹤檔總大小未超過 100 KB 但單一工具回傳超過 24,000 字元時應硬阻斷（deny）', (t) => {
  const cwd = makeTempWorkspace(t);
  writeSafeEvalConfig(cwd);
  const bloatedToolTrace = path.join(cwd, 'bloated_tool.json');
  fs.writeFileSync(
    bloatedToolTrace,
    JSON.stringify({
      eval_cases: [
        {
          eval_case_id: 'devfest_sponsor',
          agent_data: {
            turns: [
              {
                events: [
                  {
                    content: {
                      parts: [
                        {
                          function_response: {
                            name: 'tool_gather_context',
                            response: { result: 'X'.repeat(26_500) }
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
    }),
    'utf8'
  );

  const res = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'uv run agents-cli eval grade --traces=bloated_tool.json' }
    }
  });
  assert.equal(res.decision, 'deny');
  assert.match(res.reason, /tool_gather_context/);
  assert.match(res.reason, /26,500/);
  assert.match(res.reason, /24,000/);
});

test('執行雲端託管裁判（透過 eval_config.yaml 或 --metrics）應強制人工確認（force_ask）', (t) => {
  const cwd = makeTempWorkspace(t);
  writeManagedEvalConfig(cwd);

  const fromConfig = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'agents-cli eval grade' }
    }
  });
  assert.equal(fromConfig.decision, 'force_ask');
  assert.match(fromConfig.reason, /hallucination/);
  assert.match(fromConfig.reason, /final_response_quality/);

  // 即便 eval_config.yaml 安全，若 CLI 明確傳入 --metrics hallucination 仍須 force_ask
  writeSafeEvalConfig(cwd);
  const fromFlag = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'agents-cli eval grade --metrics hallucination --qps 0.2' }
    }
  });
  assert.equal(fromFlag.decision, 'force_ask');
  assert.match(fromFlag.reason, /hallucination/);
});

test('直接以腳本呼叫 Vertex AI EvaluateInstances / EvalTask 應強制人工確認（force_ask）', (t) => {
  const cwd = makeTempWorkspace(t);
  const resPy = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'python3 -c "from vertexai.preview.evaluation import EvalTask; print(EvalTask)"' }
    }
  });
  assert.equal(resPy.decision, 'force_ask');
  assert.match(resPy.reason, /vertexai\.preview\.evaluation|EvalTask/);

  const resCurl = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: {
        CommandLine:
          'curl -X POST https://us-central1-aiplatform.googleapis.com/v1beta1/projects/p/locations/us-central1:evaluateInstances -d "{}"'
      }
    }
  });
  assert.equal(resCurl.decision, 'force_ask');
  assert.match(resCurl.reason, /evaluateInstances/);
});

test('近期命令輸出連續出現 >= 3 次 HTTP 429 / RESOURCE_EXHAUSTED 時應觸發斷路器（deny），且不誤判純討論與過期紀錄', (t) => {
  const cwd = makeTempWorkspace(t);
  writeSafeEvalConfig(cwd);
  const nowMs = Date.parse('2026-12-16T02:00:00Z');
  const recentIso = '2026-12-16T01:55:00Z';
  const staleIso = '2026-12-16T01:00:00Z'; // 超過 15 分鐘視窗

  // 1) 純使用者討論、模型思考、讀檔內容出現 429 不得觸發斷路器
  const safeTranscript = path.join(cwd, 'safe_transcript.jsonl');
  fs.writeFileSync(
    safeTranscript,
    [
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: recentIso,
        content: '為什麼會有那麼多次 HTTP 429 HTTP 429 RESOURCE_EXHAUSTED'
      }),
      JSON.stringify({
        type: 'GENERIC',
        created_at: recentIso,
        content: 'Showing lines 1-5 of 5\n1: HTTP 429\n2: HTTP 429\n3: RESOURCE_EXHAUSTED'
      }),
      JSON.stringify({
        type: 'GENERIC',
        created_at: staleIso,
        content: 'Command exited with code 1.\nCommand output:\nHTTP 429\nHTTP 429\nHTTP 429\nRESOURCE_EXHAUSTED'
      }),
      JSON.stringify({
        type: 'GENERIC',
        created_at: recentIso,
        content:
          'Command exited with code 0.\nCommand output:\n✔ 測試名稱含 HTTP 429 與 RESOURCE_EXHAUSTED 不應誤觸斷路器 (1.2ms)\n✔ HTTP 429 測試 2 (0.8ms)'
      })
    ].join('\n'),
    'utf8'
  );

  assert.equal(countRecentHttp429Hits(safeTranscript, undefined, fs, nowMs), 0);
  const safeRes = evaluatePreToolUse(
    {
      cwd,
      transcriptPath: safeTranscript,
      toolCall: { name: 'run_command', args: { CommandLine: 'agents-cli eval grade' } }
    },
    { nowMs }
  );
  assert.equal(safeRes.decision, 'allow');

  // 2) 真實 Antigravity run_command（type=GENERIC 含 Command exited with code）近期連噴 429 應立即 deny
  const burstTranscript = path.join(cwd, 'burst_transcript.jsonl');
  fs.writeFileSync(
    burstTranscript,
    [
      JSON.stringify({
        type: 'GENERIC',
        created_at: recentIso,
        content:
          'Created At: 2026-12-16T09:55:00+08:00\nCommand exited with code 1.\nCommand output:\n' +
          'Error: HTTP 429 Too Many Requests\nRetry failed: RESOURCE_EXHAUSTED\nstatus_code=429'
      })
    ].join('\n'),
    'utf8'
  );

  assert.ok(countRecentHttp429Hits(burstTranscript, undefined, fs, nowMs) >= 3);
  const blockedRes = evaluatePreToolUse(
    {
      cwd,
      transcriptPath: burstTranscript,
      toolCall: { name: 'run_command', args: { CommandLine: 'agents-cli eval grade' } }
    },
    { nowMs }
  );
  assert.equal(blockedRes.decision, 'deny');
  assert.match(blockedRes.reason, /HTTP 429 \/ RESOURCE_EXHAUSTED/);
});

test('AGY_COST_GUARD_BYPASS=1 僅將 deny 降級為人工強制確認（force_ask），不可靜默放行', (t) => {
  const cwd = makeTempWorkspace(t);
  writeSafeEvalConfig(cwd);
  const bigTracePath = path.join(cwd, 'huge_trace.json');
  fs.writeFileSync(bigTracePath, JSON.stringify({ payload: 'B'.repeat(120_000) }), 'utf8');

  const res = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'AGY_COST_GUARD_BYPASS=1 agents-cli eval grade --traces huge_trace.json' }
    }
  });
  assert.equal(res.decision, 'force_ask');
  assert.match(res.reason, /AGY_COST_GUARD_BYPASS=1/);
});

test('write_file 與 edit_file 修改 eval_config.yaml 寫入託管裁判時應 force_ask；純註解或其他檔案應 allow', (t) => {
  const cwd = makeTempWorkspace(t);

  // 寫入未註解之 hallucination -> force_ask
  const writeManaged = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: {
        Path: path.join(cwd, 'tests', 'eval', 'eval_config.yaml'),
        Content: 'metrics_to_run:\n  - deterministic_linter_check\n  - hallucination\n'
      }
    }
  });
  assert.equal(writeManaged.decision, 'force_ask');
  assert.match(writeManaged.reason, /hallucination/);

  // 透過 edit_file Edits 補進 tool_use_quality -> force_ask
  const editManaged = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'edit_file',
      args: {
        Path: path.join(cwd, 'tests', 'eval', 'eval_config.yaml'),
        Edits: [{ Target: '  - deterministic_linter_check', Replacement: '  - deterministic_linter_check\n  - tool_use_quality' }]
      }
    }
  });
  assert.equal(editManaged.decision, 'force_ask');
  assert.match(editManaged.reason, /tool_use_quality/);

  // 只在註解中提及 hallucination -> allow
  const commentOnly = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: {
        Path: path.join(cwd, 'tests', 'eval', 'eval_config.yaml'),
        Content: '# 停用 hallucination 與 final_response_quality\nmetrics_to_run:\n  - deterministic_linter_check\n'
      }
    }
  });
  assert.deepEqual(commentOnly, { decision: 'allow' });

  // 非 eval_config 檔案寫入同樣字串 -> allow
  const otherFile = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: {
        Path: path.join(cwd, 'README.md'),
        Content: 'metrics_to_run:\n  - hallucination\n'
      }
    }
  });
  assert.deepEqual(otherFile, { decision: 'allow' });
});

test('splitCommandSegments 與 extractManagedMetricsFromYaml 邊界解析正確', () => {
  const segs = splitCommandSegments('echo "a && b" && NO_PROXY=127.0.0.1 agents-cli eval grade --metrics hallucination');
  assert.equal(segs.length, 2);
  assert.equal(segs[0], 'echo "a && b"');

  const inlineMetrics = extractManagedMetricsFromYaml('metrics_to_run: [deterministic_linter_check, hallucination_v2]');
  assert.deepEqual(inlineMetrics, ['hallucination_v2']);
});

test('端到端 CLI 執行 scripts/cost-guard-hook.mjs 應以 exit 0 輸出嚴格 protojson（含非法 JSON fail-open）', (t) => {
  const cwd = makeTempWorkspace(t);
  writeManagedEvalConfig(cwd);

  const stdoutAsk = execFileSync(process.execPath, [HOOK_SCRIPT], {
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      cwd,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'agents-cli eval grade' }
      }
    }),
    encoding: 'utf8'
  });
  const parsedAsk = JSON.parse(stdoutAsk);
  assert.equal(parsedAsk.decision, 'force_ask');
  assert.deepEqual(Object.keys(parsedAsk).sort(), ['decision', 'reason']);

  // 非法 JSON 輸入應安全 fail-open 輸出 {"decision":"allow"} 且不報錯
  const stdoutMalformed = execFileSync(process.execPath, [HOOK_SCRIPT], {
    input: '{broken json',
    encoding: 'utf8'
  });
  assert.deepEqual(JSON.parse(stdoutMalformed), { decision: 'allow' });
});

test('閘門 A: Cloud Run 缺 max-instances 或設 min-instances>=1 應 force_ask；設妥安全上下限則 allow', (t) => {
  const cwd = makeTempWorkspace(t);

  const missingMax = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'gcloud run deploy my-svc --source . --region=us-central1 --allow-unauthenticated' }
    }
  });
  assert.equal(missingMax.decision, 'force_ask');
  assert.match(missingMax.reason, /--max-instances/);
  assert.match(missingMax.reason, /--allow-unauthenticated/);

  const alwaysOnMin = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'gcloud run deploy my-svc --source . --min-instances=1 --max-instances=3' }
    }
  });
  assert.equal(alwaysOnMin.decision, 'force_ask');
  assert.match(alwaysOnMin.reason, /--min-instances=1/);

  const safeDeploy = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: {
        CommandLine:
          'gcloud run deploy my-svc --source . --region=us-central1 --min-instances=0 --max-instances=2 --no-allow-unauthenticated'
      }
    }
  });
  assert.deepEqual(safeDeploy, { decision: 'allow' });
});

test('閘門 A: 建立常駐按小時計費資源（Cloud SQL / GKE / Vertex Endpoint / Terraform）與無上限 bq query 應 force_ask', (t) => {
  const cwd = makeTempWorkspace(t);

  const riskyCommands = [
    ['gcloud sql instances create my-db --tier=db-f1-micro', /Cloud SQL/],
    ['gcloud container clusters create my-gke --num-nodes=3', /GKE/],
    ['gcloud ai endpoints deploy-model 123 --model=456', /Vertex AI 專屬端點/],
    ['terraform apply -auto-approve', /Terraform/],
    ['bq query --use_legacy_sql=false "SELECT * FROM prod.big_table"', /--maximum_bytes_billed/]
  ];

  for (const [cmd, pattern] of riskyCommands) {
    const res = evaluatePreToolUse({
      cwd,
      toolCall: { name: 'run_command', args: { CommandLine: cmd } }
    });
    assert.equal(res.decision, 'force_ask', `應要求確認: ${cmd}`);
    assert.match(res.reason, pattern);
  }

  // 有設 --maximum_bytes_billed 或 --dry_run 的 bq query 應放行
  const safeBq = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'bq query --maximum_bytes_billed=100000000 "SELECT 1"' }
    }
  });
  assert.deepEqual(safeBq, { decision: 'allow' });
});

test('閘門 B: 全域 429 斷路器應一併阻斷自寫 python/node/curl 腳本，但放行本機除錯與唯讀 gcloud', (t) => {
  const cwd = makeTempWorkspace(t);
  const nowMs = Date.parse('2026-12-16T03:00:00Z');
  const transcriptPath = path.join(cwd, 'global_429.jsonl');
  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({
      type: 'GENERIC',
      created_at: '2026-12-16T02:58:00Z',
      content: 'Command exited with code 1.\nCommand output:\nHTTP 429\nRESOURCE_EXHAUSTED\nHTTP 429 Too Many Requests'
    }),
    'utf8'
  );

  for (const cmd of ['python3 scripts/batch_llm.py', 'node run_inference.mjs', 'curl -X POST https://api.example.com']) {
    const blocked = evaluatePreToolUse(
      { cwd, transcriptPath, toolCall: { name: 'run_command', args: { CommandLine: cmd } } },
      { nowMs }
    );
    assert.equal(blocked.decision, 'deny', `全域 429 斷路器應阻斷: ${cmd}`);
  }

  for (const safeCmd of ['git status', 'pytest -q', 'gcloud billing projects describe my-proj --format=json']) {
    const allowed = evaluatePreToolUse(
      { cwd, transcriptPath, toolCall: { name: 'run_command', args: { CommandLine: safeCmd } } },
      { nowMs }
    );
    assert.equal(allowed.decision, 'allow', `不應阻斷本機除錯或唯讀查詢: ${safeCmd}`);
  }
});

test('閘門 C & D: Context Caching / Veo / Batch API 與寫入常駐部署設定檔（apphosting.yaml / deploy.sh / *.tf）應 force_ask', (t) => {
  const cwd = makeTempWorkspace(t);

  const cacheCall = evaluatePreToolUse({
    cwd,
    toolCall: { name: 'run_command', args: { CommandLine: 'python3 -c "client.cached_contents.create(model=m)"' } }
  });
  assert.equal(cacheCall.decision, 'force_ask');
  assert.match(cacheCall.reason, /Context Caching/);

  const veoCall = evaluatePreToolUse({
    cwd,
    toolCall: { name: 'run_command', args: { CommandLine: 'python3 -c "client.models.generate_videos(model=\'veo-3\')"' } }
  });
  assert.equal(veoCall.decision, 'force_ask');
  assert.match(veoCall.reason, /Veo/);

  const apphostingRisk = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: { Path: path.join(cwd, 'apphosting.yaml'), Content: 'runConfig:\n  minInstances: 2\n  maxInstances: 10\n' }
    }
  });
  assert.equal(apphostingRisk.decision, 'force_ask');
  assert.match(apphostingRisk.reason, /minInstances: 2/);

  const apphostingSafe = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: { Path: path.join(cwd, 'apphosting.yaml'), Content: 'runConfig:\n  minInstances: 0\n  maxInstances: 2\n' }
    }
  });
  assert.deepEqual(apphostingSafe, { decision: 'allow' });

  const tfRisk = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: { Path: path.join(cwd, 'main.tf'), Content: 'resource "google_sql_database_instance" "main" {}\n' }
    }
  });
  assert.equal(tfRisk.decision, 'force_ask');
  assert.match(tfRisk.reason, /google_sql_database_instance/);
});

test('閘門 D 程式碼寫入: 無上限工具縮排 JSON、高單價 AI API 與未 mock 真實模型測試應 force_ask，具備護欄或局部編輯已受保護原檔則 allow', (t) => {
  const cwd = makeTempWorkspace(t);

  // 1) 工具檔寫入 indent=2 且無字數上限 -> force_ask；有 MAX_CHARS -> allow
  const unsafeToolWrite = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: {
        Path: path.join(cwd, 'agents', 'data_tool.py'),
        Content: 'def get_data(ctx):\n    return ctx.model_dump_json(indent=2)\n'
      }
    }
  });
  assert.equal(unsafeToolWrite.decision, 'force_ask');
  assert.match(unsafeToolWrite.reason, /美化縮排序列化 JSON/);

  const safeToolWrite = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: {
        Path: path.join(cwd, 'agents', 'data_tool.py'),
        Content: 'MAX_CHARS = 24000\ndef get_data(ctx):\n    return ctx.model_dump_json(indent=2)[:MAX_CHARS]\n'
      }
    }
  });
  assert.deepEqual(safeToolWrite, { decision: 'allow' });

  // 局部 edit_file 修改已定義 MAX_CHARS 的既有工具檔（即使 Replacement 本身不含上限關鍵字）-> allow（零誤報）
  const existingSafeTool = path.join(cwd, 'agents', 'existing_safe_tool.py');
  fs.mkdirSync(path.dirname(existingSafeTool), { recursive: true });
  fs.writeFileSync(existingSafeTool, 'MAX_CHARS = 24000\ndef get_data(x):\n    return str(x)[:MAX_CHARS]\n', 'utf8');
  const safeToolPartialEdit = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'edit_file',
      args: {
        Path: existingSafeTool,
        Replacement: '    raw = json.dumps(x, indent=2)'
      }
    }
  });
  assert.deepEqual(safeToolPartialEdit, { decision: 'allow' });

  // 局部 edit_file 修改未設上限的既有工具檔 -> force_ask
  const existingUnsafeTool = path.join(cwd, 'agents', 'existing_unsafe_tool.py');
  fs.writeFileSync(existingUnsafeTool, 'def get_data(x):\n    return str(x)\n', 'utf8');
  const unsafeToolPartialEdit = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'edit_file',
      args: {
        Path: existingUnsafeTool,
        Replacement: '    return json.dumps(x, indent=2)'
      }
    }
  });
  assert.equal(unsafeToolPartialEdit.decision, 'force_ask');

  // 2) 非測試程式碼寫入高單價 AI API（Veo / Context Caching / EvaluateInstances）-> force_ask；純註解 -> allow
  const veoCodeWrite = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: {
        Path: path.join(cwd, 'src', 'video_worker.py'),
        Content: 'def make_clip(client):\n    return client.models.generate_videos(model="veo-3")\n'
      }
    }
  });
  assert.equal(veoCodeWrite.decision, 'force_ask');
  assert.match(veoCodeWrite.reason, /Veo/);

  const commentOnlyCodeWrite = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: {
        Path: path.join(cwd, 'src', 'video_worker.py'),
        Content: '# 注意不要直接呼叫 generate_videos 或 cached_contents.create\nprint("ok")\n'
      }
    }
  });
  assert.deepEqual(commentOnlyCodeWrite, { decision: 'allow' });

  // 3) 單元測試寫入真實模型 SDK 且缺少 mock／閘門 -> force_ask；有 MagicMock 或局部編輯已含 MagicMock 原檔 -> allow
  const unmockedTestWrite = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: {
        Path: path.join(cwd, 'tests', 'test_live_agent.py'),
        Content: 'from google import genai\ndef test_q():\n    c = genai.Client()\n    assert c.models.generate_content()\n'
      }
    }
  });
  assert.equal(unmockedTestWrite.decision, 'force_ask');
  assert.match(unmockedTestWrite.reason, /真實模型呼叫特徵/);

  const mockedTestWrite = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: {
        Path: path.join(cwd, 'tests', 'test_live_agent.py'),
        Content: 'from unittest.mock import MagicMock\ndef test_q():\n    c = MagicMock()\n    assert c.models.generate_content()\n'
      }
    }
  });
  assert.deepEqual(mockedTestWrite, { decision: 'allow' });

  const existingMockedTest = path.join(cwd, 'tests', 'test_mocked_existing.py');
  fs.mkdirSync(path.dirname(existingMockedTest), { recursive: true });
  fs.writeFileSync(existingMockedTest, 'from unittest.mock import MagicMock\ndef test_base():\n    assert MagicMock()\n', 'utf8');
  const mockedPartialEdit = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'edit_file',
      args: {
        Path: existingMockedTest,
        Replacement: 'def test_new():\n    assert c.models.generate_content()\n'
      }
    }
  });
  assert.deepEqual(mockedPartialEdit, { decision: 'allow' });
});

test('閘門 C & D 應用程式重試護欄: 評估過高 QPS／併發／重試、無上限重試迴圈與重試不可重試錯誤應 force_ask，安全重試設定則 allow', (t) => {
  const cwd = makeTempWorkspace(t);
  writeSafeEvalConfig(cwd);

  // 1) 閘門 C：CLI 傳入過高 --qps / --concurrency / --max-retries -> force_ask
  const highQpsCmd = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'agents-cli eval grade --qps 5 --concurrency 10 --max-retries 6' }
    }
  });
  assert.equal(highQpsCmd.decision, 'force_ask');
  assert.match(highQpsCmd.reason, /--qps 5/);
  assert.match(highQpsCmd.reason, /併發數 10/);
  assert.match(highQpsCmd.reason, /重試上限 6/);

  const safeEvalCmd = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'agents-cli eval grade --qps 0.5 --concurrency 2 --max-retries 2' }
    }
  });
  assert.deepEqual(safeEvalCmd, { decision: 'allow' });

  // 2) 閘門 D：eval_config.yaml 寫入過高 max_retries / qps -> force_ask
  const riskyEvalCfgWrite = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: {
        Path: path.join(cwd, 'tests', 'eval', 'eval_config.yaml'),
        Content: 'metrics_to_run:\n  - deterministic_linter_check\nmax_retries: 6\nqps: 4\n'
      }
    }
  });
  assert.equal(riskyEvalCfgWrite.decision, 'force_ask');
  assert.match(riskyEvalCfgWrite.reason, /重試上限設為 6/);
  assert.match(riskyEvalCfgWrite.reason, /QPS 設為 4/);

  // 3) 閘門 D：程式碼寫入無上限 @retry 或對 403/InvalidArgument 重試 -> force_ask
  const unboundedRetryWrite = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: {
        Path: path.join(cwd, 'src', 'pipeline.py'),
        Content: 'from tenacity import retry\n@retry()\ndef call_eval():\n    pass\n'
      }
    }
  });
  assert.equal(unboundedRetryWrite.decision, 'force_ask');
  assert.match(unboundedRetryWrite.reason, /無上限重試迴圈/);

  const nonRetriableWrite = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: {
        Path: path.join(cwd, 'src', 'retry_http.py'),
        Content: 'RETRY_CODES = [403, 500]\nretryable_statuses = [400, 403, 503]\n'
      }
    }
  });
  assert.equal(nonRetriableWrite.decision, 'force_ask');
  assert.match(nonRetriableWrite.reason, /不可重試 HTTP 狀態碼/);

  // 4) 安全重試寫法（<= 3 次＋有上限指數退避＋僅重試暫時性錯誤）-> allow
  const safeRetryWrite = evaluatePreToolUse({
    cwd,
    toolCall: {
      name: 'write_file',
      args: {
        Path: path.join(cwd, 'src', 'safe_pipeline.py'),
        Content: [
          'from tenacity import retry, retry_if_exception_type, stop_after_attempt, wait_exponential',
          'from google.api_core.exceptions import ServiceUnavailable',
          '@retry(stop=stop_after_attempt(3), wait=wait_exponential(min=1, max=30), retry=retry_if_exception_type(ServiceUnavailable))',
          'def call_eval(client):',
          '    return client.models.generate_content(model="gemini-2.5-flash", contents="ok")'
        ].join('\n')
      }
    }
  });
  assert.deepEqual(safeRetryWrite, { decision: 'allow' });
});

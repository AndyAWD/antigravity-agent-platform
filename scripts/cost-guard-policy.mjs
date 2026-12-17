/**
 * antigravity-agent-platform 單一真相來源費用防呆政策（共用模組）
 * 供 check-env.mjs、cost-guard-hook.mjs 與 scripts/cost-audit.mjs 共享。
 */

import path from 'node:path';

export const COST_GUARD_THRESHOLDS = Object.freeze({
  maxTraceFileBytes: 100 * 1024, // 100 KB
  maxSingleToolChars: 24_000, // 24,000 chars
  http429CircuitBreakerCount: 3, // >= 3 hits in recent command outputs
  http429WindowMs: 15 * 60 * 1000, // 15 minutes cooldown window
  transcriptTailBytes: 256 * 1024,
  transcriptRecentLines: 20,
  recommendedCloudRunMaxInstances: 5,
  sessionAuditMaxFiles: 2000,
  sessionAuditMaxDurationMs: 400,
  sessionAuditMaxFindingsInNotice: 8
});

/**
 * Vertex AI 託管黑盒評估指標（會在雲端拆句並重複帶入完整工具輸出上下文）
 */
export const MANAGED_EVAL_METRICS = Object.freeze([
  'hallucination',
  'hallucination_v2',
  'final_response_quality',
  'final_response_quality_v2',
  'tool_use_quality',
  'tool_use_quality_v2'
]);

export const MANAGED_METRIC_SET = new Set(MANAGED_EVAL_METRICS);

/**
 * 常駐按小時計費或高單價基礎設施建立指令特徵
 */
export const ALWAYS_ON_INFRA_COMMANDS = Object.freeze([
  {
    id: 'cloud_sql_create',
    pattern: /\bgcloud\s+(?:alpha\s+|beta\s+)?sql\s+instances\s+create\b/i,
    label: 'Cloud SQL 執行個體建立（gcloud sql instances create）',
    risk: '開機即 24 小時按小時計費，即使無流量仍持續扣款。'
  },
  {
    id: 'gke_cluster_create',
    pattern: /\bgcloud\s+(?:alpha\s+|beta\s+)?container\s+(?:clusters|node-pools)\s+create\b/i,
    label: 'GKE 叢集／節點池建立（gcloud container create）',
    risk: '節點與控制平面持續按小時計費，個人開發帳號極易快速耗盡抵免額。'
  },
  {
    id: 'vertex_endpoint_deploy',
    pattern: /\bgcloud\s+(?:alpha\s+|beta\s+)?ai\s+(?:endpoints\s+deploy-model|custom-jobs\s+create|hp-tuning-jobs\s+create)\b/i,
    label: 'Vertex AI 專屬端點／訓練任務（gcloud ai）',
    risk: '專屬端點與 GPU 運算持續按小時計費。'
  },
  {
    id: 'gce_vm_create',
    pattern: /\bgcloud\s+(?:alpha\s+|beta\s+)?compute\s+instances\s+create\b/i,
    label: 'Compute Engine VM 建立（gcloud compute instances create）',
    risk: 'VM（尤其掛載 GPU 時）開機即持續按小時計費，忘記關機將不斷扣款。'
  },
  {
    id: 'vpc_nat_or_connector_create',
    pattern: /\bgcloud\s+(?:alpha\s+|beta\s+)?compute\s+(?:routers\s+nats|networks\s+vpc-access\s+connectors)\s+create\b/i,
    label: 'Cloud NAT / VPC Connector 建立',
    risk: '屬常駐網路閘道資源，無流量時仍按小時固定計費。'
  },
  {
    id: 'terraform_apply',
    pattern: /\bterraform\s+apply\b/i,
    label: 'Terraform 基礎設施套用（terraform apply）',
    risk: '將實際建立或變更雲端付費資源，請先檢視 terraform plan 並確認成本上限。'
  }
]);

/**
 * 高單價 AI、批次推理、影片生成與持續計費快取 API 特徵
 */
export const HIGH_COST_AI_API_PATTERNS = Object.freeze([
  {
    id: 'vertex_eval_api',
    pattern: /\b(EvaluateInstances|evaluateInstances|evaluate_instances|EvalTask|vertexai\.preview\.evaluation)\b/,
    label: 'Vertex AI 託管評估介面',
    risk: '會在雲端反覆呼叫託管模型並對完整上下文計費。'
  },
  {
    id: 'context_cache_create',
    pattern: /\b(cached_contents\.create|CachedContent\.create|caching\.CachedContent|cachedContents)\b/,
    label: 'Vertex AI / Gemini Context Caching 建立',
    risk: '快取內容會依「詞元量 × 存放小時」持續計費，務必設定短 TTL 並記得刪除。'
  },
  {
    id: 'video_or_batch_api',
    pattern: /\b(generate_videos|veo-\d|BatchPredictionJob|batch_prediction_jobs|batches\.create)\b/i,
    label: '高單價影片生成或大規模批次推理（Veo / Batch API）',
    risk: '單次影片生成或批量作業費用顯著高於單筆文字推理，請確認筆數與單價。'
  }
]);

export const CODE_EXTENSIONS = new Set(['.py', '.js', '.mjs', '.cjs', '.ts', '.tsx']);
export const TEST_FILE_REGEX = /(?:^|\/)(?:tests?|__tests__)\/|(?:\.test\.|\.spec\.|_test\.py$|test_[^/]+\.py$)/i;
export const UNIT_TEST_FILENAME_REGEX = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/i;
export const TOOL_OR_AGENT_FILE_REGEX = /(?:^|\/)(?:agents?|tools?)\/|tool[^/]*\.(?:py|[cm]?js|ts)$/i;
export const PRETTY_TOOL_DUMP_REGEX =
  /\b(?:model_dump_json\s*\([^)]*indent\s*=|json\.dumps\s*\([^)]*indent\s*=|JSON\.stringify\s*\([^,]+,\s*null\s*,\s*[1-9])/;
export const TOOL_CAP_GUARD_REGEX = /\b(?:max_chars|MAX_CHARS|maxChars|MAX_TOOL|truncate|cap_json|HARD_LIMIT)\b/i;
export const LIVE_LLM_SDK_REGEX =
  /\b(?:genai\.Client\s*\(|vertexai\.init\s*\(|GenerativeModel\s*\(|generate_content\s*\(|PredictionServiceClient\s*\()/;
export const TEST_MOCK_OR_GATE_REGEX =
  /\b(?:mock|Mock|MagicMock|AsyncMock|monkeypatch|patch|stub|fake|skipif|pytest\.mark\.skip|RUN_LIVE|LIVE_TEST|INTEGRATION_TEST)\b/i;
export const COST_GUARD_INTERNAL_FILE_REGEX = /(?:^|\/)scripts\/cost-(?:guard-policy|guard-hook|audit)\.mjs$/i;

export function findLineNumber(text, matchIndex) {
  if (matchIndex < 0) {
    return 1;
  }
  return text.slice(0, matchIndex).split(/\r?\n/).length;
}

export function stripCodeCommentLines(text, ext) {
  if (!text || typeof text !== 'string') {
    return '';
  }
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
 * 檢查單一程式碼檔（或待寫入片段）之 3 類常見成本風險：
 * 1) 工具／代理檔使用美化縮排傾倒 JSON 卻無字數上限保護
 * 2) 非測試檔直接呼叫高單價／持續計費 AI API（EvaluateInstances / Context Caching / Veo / Batch）
 * 3) 單元測試檔直接呼叫真實模型 SDK 卻無 mock 或環境變數閘門
 */
export function inspectCodeRiskFindings(relPath, rawCode, options = {}) {
  const findings = [];
  if (!relPath || !rawCode || typeof rawCode !== 'string') {
    return findings;
  }

  const normalizedPath = String(relPath).replace(/\\/g, '/');
  const ext = path.extname(normalizedPath).toLowerCase();
  if (!CODE_EXTENSIONS.has(ext)) {
    return findings;
  }

  const thresholds = { ...COST_GUARD_THRESHOLDS, ...(options.thresholds || {}) };
  const activeCode = stripCodeCommentLines(rawCode, ext);
  if (!activeCode.trim()) {
    return findings;
  }

  const existingActive =
    typeof options.existingContent === 'string' && options.existingContent
      ? stripCodeCommentLines(options.existingContent, ext)
      : '';
  const combinedActive = existingActive ? `${existingActive}\n${activeCode}` : activeCode;
  const isTestFile = TEST_FILE_REGEX.test(normalizedPath);

  // 1) 工具／代理檔內使用美化縮排傾倒 JSON 且缺少字數上限保護（排除純 CLI scripts/ 目錄）
  const isToolOrAgentFile =
    TOOL_OR_AGENT_FILE_REGEX.test(normalizedPath) && !isTestFile && !/^scripts\//i.test(normalizedPath);
  if (isToolOrAgentFile) {
    const match = PRETTY_TOOL_DUMP_REGEX.exec(activeCode);
    if (match && !TOOL_CAP_GUARD_REGEX.test(combinedActive)) {
      findings.push({
        id: 'unbounded_pretty_tool_dump',
        severity: 'medium',
        category: 'tool_payload_bloat',
        file: normalizedPath,
        line: findLineNumber(activeCode, match.index),
        message: `工具／代理檔案使用美化縮排序列化 JSON（${match[0].slice(0, 40)}），且未偵測到字數上限截斷常數`,
        recommendation: `建議改用緊湊 JSON（移除 indent）並於工具回傳出口強制加入 <= ${thresholds.maxSingleToolChars.toLocaleString('en-US')} 字元硬上限。`
      });
    }
  }

  // 2) 非測試檔直接呼叫高單價／持續計費 AI API（排除本外掛自身定義檔）
  const isCostGuardInternal = COST_GUARD_INTERNAL_FILE_REGEX.test(normalizedPath);
  if (!isTestFile && !isCostGuardInternal) {
    for (const rule of HIGH_COST_AI_API_PATTERNS) {
      const match = activeCode.match(rule.pattern);
      if (match) {
        findings.push({
          id: `high_cost_api_${rule.id}`,
          severity: 'medium',
          category: 'high_cost_ai_api',
          file: normalizedPath,
          line: findLineNumber(activeCode, match.index || 0),
          message: `程式碼呼叫高單價或持續計費介面：${rule.label}（${match[0]}）`,
          recommendation: `${rule.risk} 請確認已設定筆數限制、TTL（快取）或明確的人工開關。`
        });
      }
    }
  }

  // 3) 單元測試檔直接呼叫真實模型 SDK 但未見 mock 或 live-test 閘門
  if (UNIT_TEST_FILENAME_REGEX.test(normalizedPath)) {
    const liveSdkMatch = activeCode.match(LIVE_LLM_SDK_REGEX);
    if (liveSdkMatch && !TEST_MOCK_OR_GATE_REGEX.test(combinedActive)) {
      findings.push({
        id: 'unmocked_live_llm_test',
        severity: 'medium',
        category: 'live_api_in_tests',
        file: normalizedPath,
        line: findLineNumber(activeCode, liveSdkMatch.index || 0),
        message: `測試檔出現真實模型呼叫特徵（${liveSdkMatch[0]}），且未偵測到 mock 或環境變數開關`,
        recommendation: '日常單元測試應改用 mock 或加上環境變數閘門（如 RUN_LIVE_LLM=1），避免每次跑 pytest / npm test 產生雲端帳單。'
      });
    }
  }

  return findings;
}

/**
 * 產生 Google Cloud Console Vertex AI 配額設定頁面直達連結
 */
export function buildVertexQuotaConsoleUrl(projectId) {
  if (!projectId || typeof projectId !== 'string') {
    return 'https://console.cloud.google.com/iam-admin/quotas';
  }
  return `https://console.cloud.google.com/iam-admin/quotas?project=${encodeURIComponent(projectId.trim())}`;
}

/**
 * 計算同帳單帳戶下「已啟用帳單但尚未受任一層雲端防護（Spend Cap／脈搏斷電／90% 預算）」的裸奔專案清單
 */
export function computeUnprotectedBillingProjects(billingAccountProjects = [], protectedProjects = []) {
  const protectedSet = new Set(
    (Array.isArray(protectedProjects) ? protectedProjects : [])
      .map((p) => String(p || '').trim())
      .filter(Boolean)
  );
  const unprotected = [];
  const seen = new Set();

  for (const item of Array.isArray(billingAccountProjects) ? billingAccountProjects : []) {
    const pid = typeof item === 'string' ? item.trim() : String(item?.projectId || '').trim();
    const enabled = typeof item === 'string' ? true : item?.billingEnabled !== false;
    if (!pid || !enabled || seen.has(pid)) {
      continue;
    }
    seen.add(pid);
    if (!protectedSet.has(pid)) {
      unprotected.push(pid);
    }
  }
  return unprotected;
}

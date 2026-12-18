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
  maxRetryAttempts: 3, // strict retry cap for eval / LLM pipelines
  maxEvalQps: 1, // conservative QPS ceiling for eval runs
  maxEvalConcurrency: 4, // conservative concurrency ceiling for eval runs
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
export const RETRY_CONTEXT_REGEX =
  /\b(?:genai|vertexai|aiplatform|generate_content|EvaluateInstances|EvalTask|agents_cli|tenacity|backoff|retry|retries|max_retries|maxRetries|num_retries|retry_attempts|status_forcelist|urllib3|httpx|requests|aiohttp|fetch|axios|gemini|llm)\b/i;
export const RETRY_BOUND_GUARD_REGEX =
  /\b(?:max_retries|maxRetries|max_attempts|maxAttempts|max_turns|maxTurns|MAX_RETRIES|MAX_ATTEMPTS|MAX_ITERATIONS|max_iterations|stop_after_attempt|stop_after_delay)\b/i;
export const BACKOFF_GUARD_REGEX =
  /\b(?:wait_exponential|wait_random_exponential|exponential_backoff|backoff|max_delay|max_wait|maxDelay|maxWait)\b/i;
export const NON_RETRIABLE_STATUS_RETRY_REGEX =
  /\b(?:status_forcelist|retry(?:able)?_?(?:status(?:es)?|codes?)|retry_on)\s*[:=]\s*[\[\(\{][^\]\)\}]*\b(400|401|403)\b/i;
export const NON_RETRIABLE_EXCEPTION_RETRY_REGEX =
  /\b(?:retry_if_exception_type|retry_on_exception|retry_exceptions|retryable_exceptions)\s*(?:\(|[:=])\s*[^;\n\)]{0,160}\b(InvalidArgument|PermissionDenied|FailedPrecondition|Unauthenticated|BillingDisabled|BILLING_DISABLED)\b/;
export const EXCESSIVE_RETRY_PARAM_REGEX =
  /\b(max_retries|maxRetries|num_retries|retry_attempts|max_attempts|maxAttempts)\s*[:=]\s*(\d+)\b/g;
export const UNBOUNDED_WHILE_TRUE_REGEX = /\bwhile\s*(?:\(\s*true\s*\)|True\s*:)/;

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
        recommendation: '日常單元測試應改用 mock 或加上環境變數開關（如 RUN_LIVE_LLM=1），避免每次跑 pytest / npm test 產生雲端帳單。'
      });
    }
  }

  // 4) 應用程式與評估管線重試護欄（無上限重試迴圈、過高重試次數、重試不可重試限制）
  if (!isTestFile && !isCostGuardInternal) {
    // 4a) 明確將不可重試狀態碼（400/401/403）或不可重試例外納入重試白名單
    const nonRetriableStatusMatch = activeCode.match(NON_RETRIABLE_STATUS_RETRY_REGEX);
    if (nonRetriableStatusMatch) {
      findings.push({
        id: 'retry_on_non_retriable_limit',
        severity: 'high',
        category: 'unsafe_retry_policy',
        file: normalizedPath,
        line: findLineNumber(activeCode, nonRetriableStatusMatch.index || 0),
        message: `重試設定包含不可重試 HTTP 狀態碼 ${nonRetriableStatusMatch[1]}（${nonRetriableStatusMatch[0].slice(0, 60)}）`,
        recommendation: '請移除 400 / 401 / 403 等不可重試限制（如酬載過大、權限或帳單停用／Spend Cap），避免無效重試引發額外費用。'
      });
    }

    const nonRetriableExcMatch = activeCode.match(NON_RETRIABLE_EXCEPTION_RETRY_REGEX);
    if (nonRetriableExcMatch) {
      findings.push({
        id: 'retry_on_non_retriable_limit',
        severity: 'high',
        category: 'unsafe_retry_policy',
        file: normalizedPath,
        line: findLineNumber(activeCode, nonRetriableExcMatch.index || 0),
        message: `重試條件包含不可重試例外類型 ${nonRetriableExcMatch[1]}（${nonRetriableExcMatch[0].slice(0, 60)}）`,
        recommendation: '切勿對 InvalidArgument、PermissionDenied、FailedPrecondition 或 BILLING_DISABLED 進行重試，應直接 fail-fast。'
      });
    }

    // 4b) Python tenacity @retry 缺少 stop 上限或次數過高，或對 429/ResourceExhausted 重試卻缺指數退避上限
    if (ext === '.py') {
      const retryDecRegex = /@retry(?:\s*\(([\s\S]{0,400}?)\))?(?=\s*\n)/g;
      let retryMatch;
      while ((retryMatch = retryDecRegex.exec(activeCode)) !== null) {
        const decoratorArgs = retryMatch[1] || '';
        const hasStop = /\bstop\s*=|\bstop_after_attempt\b|\bstop_after_delay\b/.test(decoratorArgs);
        if (!hasStop) {
          findings.push({
            id: 'unbounded_retry_loop',
            severity: 'high',
            category: 'unsafe_retry_policy',
            file: normalizedPath,
            line: findLineNumber(activeCode, retryMatch.index),
            message: '@retry 裝飾器未設定停止條件（stop=stop_after_attempt(...)），可能形成無上限重試迴圈',
            recommendation: `請補上嚴格重試上限（如 stop=stop_after_attempt(${thresholds.maxRetryAttempts})）與有上限指數退避（wait_exponential(min=1, max=30)）。`
          });
        } else {
          const attemptMatch = decoratorArgs.match(/\bstop_after_attempt\s*\(\s*(\d+)\s*\)/);
          if (attemptMatch && Number(attemptMatch[1]) > thresholds.maxRetryAttempts) {
            findings.push({
              id: 'excessive_retry_cap',
              severity: 'medium',
              category: 'unsafe_retry_policy',
              file: normalizedPath,
              line: findLineNumber(activeCode, retryMatch.index),
              message: `@retry 設定重試次數上限為 ${attemptMatch[1]} 次（超過建議上限 ${thresholds.maxRetryAttempts} 次）`,
              recommendation: `評估與模型呼叫建議將重試次數限制在 <= ${thresholds.maxRetryAttempts} 次，並搭配有上限指數退避。`
            });
          }
          if (
            /\b(?:429|ResourceExhausted|TooManyRequests)\b/i.test(decoratorArgs) &&
            !BACKOFF_GUARD_REGEX.test(decoratorArgs)
          ) {
            findings.push({
              id: 'unbounded_retry_backoff',
              severity: 'medium',
              category: 'unsafe_retry_policy',
              file: normalizedPath,
              line: findLineNumber(activeCode, retryMatch.index),
              message: '@retry 針對限流／429 進行重試但未偵測到有上限的指數退避（wait_exponential）',
              recommendation: '請補上 wait_exponential(min=1, max=30) 等有上限退避，並確認遇到配額硬上限時直接中止而非持續重試。'
            });
          }
        }
      }
    }

    // 4c) LLM / Eval / API 語境下設定過高重試次數（max_retries > 3 等）
    if (RETRY_CONTEXT_REGEX.test(combinedActive)) {
      EXCESSIVE_RETRY_PARAM_REGEX.lastIndex = 0;
      let paramMatch;
      while ((paramMatch = EXCESSIVE_RETRY_PARAM_REGEX.exec(activeCode)) !== null) {
        const count = Number(paramMatch[2]);
        if (Number.isFinite(count) && count > thresholds.maxRetryAttempts) {
          findings.push({
            id: 'excessive_retry_cap',
            severity: 'medium',
            category: 'unsafe_retry_policy',
            file: normalizedPath,
            line: findLineNumber(activeCode, paramMatch.index),
            message: `重試參數 ${paramMatch[1]}=${count} 超過安全上限 ${thresholds.maxRetryAttempts} 次`,
            recommendation: `請將重試次數上限收斂至 <= ${thresholds.maxRetryAttempts} 次、加入有上限指數退避（bounded exponential backoff），並排除不可重試限制。`
          });
        }
      }
    }

    // 4d) 無上限 while True / while (true) 搭配真實模型或評估 API 呼叫，且整檔無重試／迭代上限護欄
    const whileTrueMatch = activeCode.match(UNBOUNDED_WHILE_TRUE_REGEX);
    const hasLlmOrEvalCall =
      LIVE_LLM_SDK_REGEX.test(combinedActive) ||
      HIGH_COST_AI_API_PATTERNS[0].pattern.test(combinedActive);
    if (whileTrueMatch && hasLlmOrEvalCall && !RETRY_BOUND_GUARD_REGEX.test(combinedActive)) {
      findings.push({
        id: 'unbounded_retry_loop',
        severity: 'high',
        category: 'unsafe_retry_policy',
        file: normalizedPath,
        line: findLineNumber(activeCode, whileTrueMatch.index || 0),
        message: '偵測到無上限 while True 迴圈搭配 LLM／Vertex AI 評估呼叫，且未見最大重試或迭代次數上限常數',
        recommendation: `請改用明確次數上限（<= ${thresholds.maxRetryAttempts} 次重試或明確 max_turns）與有上限指數退避，避免異常時無限燒詞元。`
      });
    }
  }

  return findings;
}

/**
 * 檢查 eval_config.yaml 中過高的重試次數、QPS 或併發設定（不含註解行）
 */
export function extractEvalConfigSafeguardRisks(yamlContent, thresholds = COST_GUARD_THRESHOLDS) {
  const risks = [];
  if (!yamlContent || typeof yamlContent !== 'string') {
    return risks;
  }

  const lines = yamlContent.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const cleaned = lines[i].replace(/#.*$/, '').trim();
    if (!cleaned) continue;

    const retryMatch = cleaned.match(/^(?:max_retries|maxRetries|retries|retry_attempts)\s*:\s*['"]?(\d+(?:\.\d+)?)['"]?$/i);
    if (retryMatch) {
      const val = Number(retryMatch[1]);
      if (Number.isFinite(val) && val > thresholds.maxRetryAttempts) {
        risks.push({
          id: 'eval_config_excessive_retries',
          line: i + 1,
          message: `評估設定檔將重試上限設為 ${val}（超過建議上限 ${thresholds.maxRetryAttempts} 次，異常時易放大帳單）`
        });
      }
      continue;
    }

    const qpsMatch = cleaned.match(/^(?:qps|max_qps|requests_per_second)\s*:\s*['"]?(\d+(?:\.\d+)?)['"]?$/i);
    if (qpsMatch) {
      const val = Number(qpsMatch[1]);
      if (Number.isFinite(val) && val > thresholds.maxEvalQps) {
        risks.push({
          id: 'eval_config_high_qps',
          line: i + 1,
          message: `評估設定檔將 QPS 設為 ${val}（超過建議上限 ${thresholds.maxEvalQps}，短時間易觸發 429 與帳單暴衝）`
        });
      }
      continue;
    }

    const concMatch = cleaned.match(/^(?:concurrency|max_concurrency|max_workers|parallelism)\s*:\s*['"]?(\d+(?:\.\d+)?)['"]?$/i);
    if (concMatch) {
      const val = Number(concMatch[1]);
      if (Number.isFinite(val) && val > thresholds.maxEvalConcurrency) {
        risks.push({
          id: 'eval_config_high_concurrency',
          line: i + 1,
          message: `評估設定檔將併發度設為 ${val}（超過建議上限 ${thresholds.maxEvalConcurrency}，容易瞬時消耗大量詞元）`
        });
      }
    }
  }

  return risks;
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
 * 產生 Google Cloud Console Cloud Billing 費用異常偵測（Anomalies）儀表板直達連結
 */
export function buildBillingAnomaliesConsoleUrl(billingAccountId) {
  if (!billingAccountId || typeof billingAccountId !== 'string' || !billingAccountId.trim()) {
    return 'https://console.cloud.google.com/billing/anomalies';
  }
  const cleanId = billingAccountId.trim().replace(/^billingAccounts\//, '');
  return `https://console.cloud.google.com/billing/${encodeURIComponent(cleanId)}/anomalies`;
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

/**
 * antigravity-agent-platform 單一真相來源費用防呆政策（共用模組）
 * 供 check-env.mjs、cost-guard-hook.mjs 與 skills/cost-audit/scripts/audit-project.mjs 共享。
 */

export const COST_GUARD_THRESHOLDS = Object.freeze({
  maxTraceFileBytes: 100 * 1024, // 100 KB
  maxSingleToolChars: 24_000, // 24,000 chars
  http429CircuitBreakerCount: 3, // >= 3 hits in recent command outputs
  http429WindowMs: 15 * 60 * 1000, // 15 minutes cooldown window
  transcriptTailBytes: 256 * 1024,
  transcriptRecentLines: 20,
  recommendedCloudRunMaxInstances: 5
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
 * 計算同帳單帳戶下「已啟用帳單但尚未納入 90% 熔斷保護」的裸奔專案清單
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

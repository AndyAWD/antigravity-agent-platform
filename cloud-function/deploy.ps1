# 一鍵部署 90% 抵免額自動熔斷 Cloud Run Function (Windows PowerShell)
param(
    [string]$TargetProjectId = "",
    [string]$ControlProjectId = "",
    [string]$Region = "us-central1",
    [string[]]$TargetProjectIds = @()
)

$TopicName = "billing-kill-switch"

if (-not (Get-Command gcloud -ErrorAction SilentlyContinue)) {
    $CandidateBins = @(
        (Join-Path $env:LOCALAPPDATA "Google\Cloud SDK\google-cloud-sdk\bin"),
        (Join-Path $env:ProgramFiles "Google\Cloud SDK\google-cloud-sdk\bin"),
        (Join-Path ${env:ProgramFiles(x86)} "Google\Cloud SDK\google-cloud-sdk\bin"),
        (Join-Path $env:USERPROFILE "AppData\Local\Google\Cloud SDK\google-cloud-sdk\bin"),
        (Join-Path $env:USERPROFILE "google-cloud-sdk\bin"),
        "C:\Program Files\Google\Cloud SDK\google-cloud-sdk\bin",
        "C:\Program Files (x86)\Google\Cloud SDK\google-cloud-sdk\bin"
    )
    foreach ($BinDir in $CandidateBins) {
        if ($BinDir -and (Test-Path (Join-Path $BinDir "gcloud.cmd"))) {
            $env:PATH = "$BinDir;$env:PATH"
            break
        }
    }
}

if (-not (Get-Command gcloud -ErrorAction SilentlyContinue)) {
    Write-Host "❌ 錯誤：未偵測到 gcloud CLI，請先安裝 Google Cloud SDK 後再執行。" -ForegroundColor Red
    exit 1
}

$ResolvedTargets = [System.Collections.Generic.List[string]]::new()
$SeenTargets = [System.Collections.Generic.HashSet[string]]::new()

function Add-TargetIds($RawValues) {
    foreach ($Raw in $RawValues) {
        if ([string]::IsNullOrWhiteSpace($Raw)) { continue }
        foreach ($Part in ($Raw -split '[,;+\s]+')) {
            $Trimmed = $Part.Trim()
            if (-not [string]::IsNullOrWhiteSpace($Trimmed) -and $SeenTargets.Add($Trimmed)) {
                $ResolvedTargets.Add($Trimmed)
            }
        }
    }
}

Add-TargetIds $TargetProjectIds
if (-not [string]::IsNullOrWhiteSpace($TargetProjectId)) {
    Add-TargetIds @($TargetProjectId)
}

if ($ResolvedTargets.Count -eq 0) {
    $ProjOut = (& gcloud config get-value project 2>&1) | Out-String
    if ($LASTEXITCODE -ne 0) {
        if ($ProjOut -match "Operation not permitted|PermissionError|NamedConfigFileAccessError|Access is denied|UnauthorizedAccessException") {
            Write-Host "❌ 錯誤：無法讀取 gcloud 設定目錄（可能受限於權限或沙盒限制），請檢查權限或於本機終端機執行。" -ForegroundColor Red
            Write-Host $ProjOut.Trim() -ForegroundColor Yellow
            exit 1
        }
    } elseif ($ProjOut -and $ProjOut.Trim() -ne "(unset)") {
        Add-TargetIds @($ProjOut.Trim())
    }
}

if ($ResolvedTargets.Count -eq 0) {
    Write-Host "❌ 錯誤：未指定目標專案 ID，且 gcloud 尚未設定預設專案。" -ForegroundColor Red
    Write-Host "💡 請先執行 gcloud config set project <PROJECT_ID> 或傳入 -TargetProjectId `"<PROJECT_1>,<PROJECT_2>`"" -ForegroundColor Yellow
    exit 1
}

$PrimaryTargetProjectId = $ResolvedTargets[0]
if ([string]::IsNullOrWhiteSpace($ControlProjectId)) {
    $ControlProjectId = $PrimaryTargetProjectId
}

# 使用 + 串接，避免與 gcloud --set-env-vars 逗號分隔符及 Windows cmd 分號分割衝突
$TargetProjectIdsEnv = $ResolvedTargets -join "+"
$TargetProjectIdsDisplay = $ResolvedTargets -join ","

Write-Host "🔧 [1/4] 正在為專案 ($ControlProjectId) 啟用自動熔斷必要之雲端 API..." -ForegroundColor Cyan
gcloud services enable `
  cloudresourcemanager.googleapis.com `
  cloudbilling.googleapis.com `
  billingbudgets.googleapis.com `
  pubsub.googleapis.com `
  cloudfunctions.googleapis.com `
  run.googleapis.com `
  cloudbuild.googleapis.com `
  artifactregistry.googleapis.com `
  eventarc.googleapis.com `
  --project=$ControlProjectId `
  --quiet
if ($LASTEXITCODE -ne 0) {
    Write-Host "❌ 無法為控制專案 ($ControlProjectId) 啟用必要之雲端 API。" -ForegroundColor Red
    exit 1
}

foreach ($PidItem in $ResolvedTargets) {
    if ($PidItem -ne $ControlProjectId) {
        gcloud services enable cloudresourcemanager.googleapis.com cloudbilling.googleapis.com --project=$PidItem --quiet
        if ($LASTEXITCODE -ne 0) {
            Write-Host "❌ 無法為目標專案 ($PidItem) 啟用 cloudbilling / cloudresourcemanager API。" -ForegroundColor Red
            exit 1
        }
    }
}

Write-Host "🔎 [1.5/4] 正在驗證目標專案帳單狀態與單一帳單帳戶一致性..." -ForegroundColor Cyan
$BillingAccounts = [System.Collections.Generic.List[string]]::new()
$SeenBillingAccounts = [System.Collections.Generic.HashSet[string]]::new()

foreach ($PidItem in $ResolvedTargets) {
    $ProjBillingRaw = (& gcloud billing projects describe $PidItem --format=json 2>&1) | Out-String
    if ($LASTEXITCODE -ne 0) {
        Write-Host "❌ 查詢目標專案 ($PidItem) 帳單狀態失敗。" -ForegroundColor Red
        Write-Host $ProjBillingRaw.Trim() -ForegroundColor Yellow
        exit 1
    }
    try {
        $ProjBilling = $ProjBillingRaw | ConvertFrom-Json
    } catch {
        Write-Host "❌ 解析目標專案 ($PidItem) 帳單回應失敗。" -ForegroundColor Red
        exit 1
    }
    if (-not $ProjBilling.billingEnabled -or [string]::IsNullOrWhiteSpace($ProjBilling.billingAccountName)) {
        Write-Host "❌ 目標專案 ($PidItem) 尚未綁定或未啟用有效帳單帳戶，無法加入共用 90% 熔斷保護。" -ForegroundColor Red
        exit 1
    }
    $BillingAccId = $ProjBilling.billingAccountName.Trim().Replace("billingAccounts/", "")
    if ($SeenBillingAccounts.Add($BillingAccId)) {
        $BillingAccounts.Add($BillingAccId)
    }
}

if ($BillingAccounts.Count -gt 1) {
    Write-Host "❌ 所選目標專案分屬多個帳單帳戶 ($($BillingAccounts -join ', '))；單一共用 90% 熔斷僅能涵蓋同一帳單帳戶下之專案，請分組並使用不同的控制專案部署。" -ForegroundColor Red
    exit 1
}

Write-Host "📨 [2/4] 正在確認 Cloud Pub/Sub 主題 ($TopicName)..." -ForegroundColor Cyan
gcloud pubsub topics describe $TopicName --project=$ControlProjectId *> $null
if ($LASTEXITCODE -ne 0) {
    gcloud pubsub topics create $TopicName --project=$ControlProjectId --quiet
    if ($LASTEXITCODE -ne 0) {
        Write-Host "❌ 建立 Pub/Sub 主題 ($TopicName) 失敗。" -ForegroundColor Red
        exit 1
    }
    Write-Host "✅ 已建立 Pub/Sub 主題: projects/$ControlProjectId/topics/$TopicName" -ForegroundColor Green
} else {
    Write-Host "✅ Pub/Sub 主題已存在: projects/$ControlProjectId/topics/$TopicName" -ForegroundColor Green
}
gcloud pubsub topics add-iam-policy-binding $TopicName `
  --project=$ControlProjectId `
  --member="serviceAccount:billing-budget-alert@system.gserviceaccount.com" `
  --role="roles/pubsub.publisher" `
  --quiet > $null
# 預算通知服務代理必須能發布至主題，否則預算觸發時熔斷函式永遠不會執行
if ($LASTEXITCODE -ne 0) {
    Write-Host "❌ 無法授予 billing-budget-alert@system.gserviceaccount.com 主題發布權限，預算通知將無法觸發熔斷。" -ForegroundColor Red
    Write-Host "💡 請確認您具備控制專案 Owner (或 Pub/Sub Admin) 權限後重新執行。" -ForegroundColor Yellow
    exit 1
}
Write-Host "✅ 已授予預算通知服務代理主題 ($TopicName) roles/pubsub.publisher" -ForegroundColor Green

# 原始碼雜湊 (SHA-256 前 12 碼，檔案順序須與 setup-killswitch.mjs 的 SOURCE_HASH_FILES 一致)
$HashBytes = [System.Collections.Generic.List[byte]]::new()
foreach ($f in @("index.js", "package.json")) {
    $HashBytes.AddRange([System.IO.File]::ReadAllBytes((Join-Path $PSScriptRoot $f)))
}
$Sha = [System.Security.Cryptography.SHA256]::Create()
$SourceHash = (($Sha.ComputeHash($HashBytes.ToArray()) | ForEach-Object { $_.ToString("x2") }) -join "").Substring(0, 12)

Write-Host "🚀 [3/4] 正在部署自動熔斷 Cloud Run Function 至專案: $ControlProjectId (保護目標: $TargetProjectIdsDisplay, SOURCE_HASH=$SourceHash)..." -ForegroundColor Cyan
gcloud functions deploy billing-kill-switch-fn `
  --gen2 `
  --runtime=nodejs22 `
  --region=$Region `
  --source=$PSScriptRoot `
  --entry-point=stopBilling `
  --trigger-topic=$TopicName `
  --project=$ControlProjectId `
  --set-env-vars="TARGET_PROJECT_IDS=$TargetProjectIdsEnv,TARGET_PROJECT_ID=$PrimaryTargetProjectId,CONTROL_PROJECT_ID=$ControlProjectId,KILL_SWITCH_THRESHOLD=0.9,SOURCE_HASH=$SourceHash" `
  --quiet

if ($LASTEXITCODE -ne 0) {
    Write-Host "❌ 部署失敗，請檢查權限與錯誤訊息。" -ForegroundColor Red
    exit 1
}

Write-Host "🔐 [4/4] 正在為 Cloud Run 函式執行身分設定解除帳單關聯 (IAM) 權限..." -ForegroundColor Cyan
$RuntimeSa = (gcloud functions describe billing-kill-switch-fn --gen2 --region=$Region --project=$ControlProjectId --format="value(serviceConfig.serviceAccountEmail)" 2>$null)
if ([string]::IsNullOrWhiteSpace($RuntimeSa)) {
    $ProjectNumber = (gcloud projects describe $ControlProjectId --format="value(projectNumber)").Trim()
    $RuntimeSa = "$ProjectNumber-compute@developer.gserviceaccount.com"
} else {
    $RuntimeSa = $RuntimeSa.Trim()
}

# 依 Cloud Billing 文件，解除帳單需同時具備：
#   目標專案：Project Billing Manager + Project Browser
#   帳單帳戶：Billing Account Viewer (或 Administrator)
# 任一項失敗即中止並顯示 gcloud 錯誤，不得靜默忽略
$IamFailed = $false

foreach ($PidItem in $ResolvedTargets) {
    gcloud projects add-iam-policy-binding $PidItem --member="serviceAccount:$RuntimeSa" --role="roles/billing.projectManager" --condition=None --quiet > $null
    if ($LASTEXITCODE -eq 0) { Write-Host "  ✅ 目標專案 ($PidItem) roles/billing.projectManager" -ForegroundColor Green }
    else { Write-Host "  ❌ 失敗：目標專案 ($PidItem) roles/billing.projectManager" -ForegroundColor Red; $IamFailed = $true }

    gcloud projects add-iam-policy-binding $PidItem --member="serviceAccount:$RuntimeSa" --role="roles/browser" --condition=None --quiet > $null
    if ($LASTEXITCODE -eq 0) { Write-Host "  ✅ 目標專案 ($PidItem) roles/browser" -ForegroundColor Green }
    else { Write-Host "  ❌ 失敗：目標專案 ($PidItem) roles/browser" -ForegroundColor Red; $IamFailed = $true }
}

foreach ($BillingAccId in $BillingAccounts) {
    gcloud billing accounts add-iam-policy-binding $BillingAccId --billing-project=$ControlProjectId --member="serviceAccount:$RuntimeSa" --role="roles/billing.viewer" --quiet > $null
    if ($LASTEXITCODE -eq 0) { Write-Host "  ✅ 帳單帳戶 ($BillingAccId) roles/billing.viewer" -ForegroundColor Green }
    else { Write-Host "  ❌ 失敗：帳單帳戶 ($BillingAccId) roles/billing.viewer" -ForegroundColor Red; $IamFailed = $true }
}

if ($IamFailed) {
    Write-Host "❌ 服務帳戶 ($RuntimeSa) 權限設定未完成，熔斷函式將無法拔除帳單 (PERMISSION_DENIED)。" -ForegroundColor Red
    Write-Host "💡 請確認您具備目標專案 Owner (或 Project IAM Admin) 及帳單帳戶 Billing Account Administrator 權限後重新執行。" -ForegroundColor Yellow
    exit 1
}

Write-Host "✅ Cloud Run Function (billing-kill-switch-fn) 部署完成，並已授權服務帳戶 ($RuntimeSa) 保護目標專案 [$TargetProjectIdsDisplay]！" -ForegroundColor Green

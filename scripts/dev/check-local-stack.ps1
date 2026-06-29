#Requires -Version 5.1
<#
.SYNOPSIS
    Diagnose local MongoDB + OpenRouter + SillyTavern stack readiness.
#>
param(
    [string]$EnvFile = '.env.local'
)

$ErrorActionPreference = 'Continue'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $scriptDir '_local-dev-common.ps1')

$repoRoot = Get-LocalDevRepoRoot -ScriptRoot $scriptDir
Set-Location -LiteralPath $repoRoot

$failures = 0

function Write-CheckResult {
    param(
        [string]$Label,
        [bool]$Ok,
        [string]$Detail = ''
    )

    if ($Ok) {
        Write-Host "[OK] $Label" -ForegroundColor Green
        if ($Detail) {
            Write-Host "     $Detail" -ForegroundColor DarkGray
        }
    } else {
        Write-Host "[FAIL] $Label" -ForegroundColor Red
        if ($Detail) {
            Write-Host "       $Detail" -ForegroundColor Yellow
        }
        $script:failures++
    }
}

Write-Host 'Local stack diagnostics' -ForegroundColor Cyan
Write-Host ''

$dockerOk = Test-DockerAvailable
Write-CheckResult -Label 'Docker available' -Ok $dockerOk -Detail $(if (-not $dockerOk) { 'Start Docker Desktop' } else { '' })

$container = Get-MongoContainerState
$containerRunning = $dockerOk -and $container.Exists -and $container.Running
Write-CheckResult -Label "Container $($script:LocalDevMongoContainerName) running" -Ok $containerRunning

if ($container.Exists) {
    $configIssues = Test-MongoContainerConfig -ContainerState $container
    Write-CheckResult -Label 'Container configuration' -Ok ($configIssues.Count -eq 0) -Detail ($configIssues -join '; ')
}

$primaryOk = $false
if ($containerRunning) {
    $primaryState = docker exec $script:LocalDevMongoContainerName mongosh --quiet --eval "try { rs.status().members.find(m => m.stateStr === 'PRIMARY') ? 'PRIMARY' : 'NOT_PRIMARY' } catch (e) { 'NO_RS' }" 2>$null
    $primaryOk = ($LASTEXITCODE -eq 0 -and "$primaryState".Trim() -eq 'PRIMARY')
}
Write-CheckResult -Label "Replica set $($script:LocalDevReplicaSet) PRIMARY" -Ok $primaryOk

$mongoUrl = $script:LocalDevDefaultMongoUrl
$envPath = Join-Path $repoRoot $EnvFile
if (Test-Path -LiteralPath $envPath) {
    $envVars = Read-DotEnvFile -Path $envPath
    if ($envVars['MONGODB_URL']) {
        $mongoUrl = [string]$envVars['MONGODB_URL']
    }
}

$pingOk = $false
if ($primaryOk) {
    try {
        $pingOk = Test-LocalDevMongoPing -MongoUrl $mongoUrl -RepoRoot $repoRoot
    } catch {
        $pingOk = $false
    }
}
Write-CheckResult -Label 'Mongo host ping' -Ok $pingOk

$txnOk = $false
if ($pingOk) {
    try {
        $txnOk = Test-LocalDevMongoTransaction -MongoUrl $mongoUrl -RepoRoot $repoRoot
    } catch {
        $txnOk = $false
    }
}
Write-CheckResult -Label 'Mongo transaction support' -Ok $txnOk

$envExists = Test-Path -LiteralPath $envPath
Write-CheckResult -Label "$EnvFile exists" -Ok $envExists -Detail $(if (-not $envExists) { 'Copy .env.example to .env.local' } else { '' })

$openRouterConfigured = $false
$maskedKey = ''
if ($envExists) {
    try {
        $envVars = Read-DotEnvFile -Path $envPath
        $envKey = [string]$envVars['OPENROUTER_API_KEY']
        $openRouterConfigured = -not (Test-OpenRouterKeyPlaceholder -ApiKey $envKey)
        if ($openRouterConfigured) {
            $maskedKey = Get-MaskedApiKey -ApiKey $envKey
        }
    } catch {
        $openRouterConfigured = $false
    }
}
Write-CheckResult -Label 'OPENROUTER_API_KEY in .env.local' -Ok $openRouterConfigured -Detail $(if ($openRouterConfigured) { $maskedKey } else { 'Set a real key (not placeholder)' })

$secretsPath = Join-Path $repoRoot 'data\default-user\secrets.json'
$secretValue = Get-OpenRouterSecretFromFile -SecretsPath $secretsPath
$secretOk = -not [string]::IsNullOrWhiteSpace($secretValue)
Write-CheckResult -Label 'OpenRouter secret in secrets.json' -Ok $secretOk -Detail $(if ($secretOk) { (Get-MaskedApiKey -ApiKey $secretValue) } else { 'Run write-openrouter-secret.ps1' })

$baseUrl = $script:LocalDevDefaultBaseUrl
if ($envExists) {
    try {
        $envVars = Read-DotEnvFile -Path $envPath
        if ($envVars['SILLYTAVERN_BASE_URL']) {
            $baseUrl = [string]$envVars['SILLYTAVERN_BASE_URL']
        }
    } catch {
        # ignore
    }
}

$portListening = Test-LocalPortListening -Port 8000
Write-CheckResult -Label 'Port 8000 listening' -Ok $portListening -Detail $(if (-not $portListening) { 'Tavern is not running yet (optional until startup)' } else { '' })

$headlessOk = $false
if ($portListening) {
    $headlessOk = Test-HeadlessCharactersEndpoint -BaseUrl $baseUrl
}
Write-CheckResult -Label 'Headless API /api/headless/characters' -Ok $headlessOk -Detail $(if (-not $portListening) { 'Skipped (server not listening)' } elseif (-not $headlessOk) { 'Endpoint did not return success' } else { '' })

Write-Host ''
if ($failures -eq 0) {
    Write-Host 'All checks passed.' -ForegroundColor Green
    exit 0
}

Write-Host "$failures check(s) failed." -ForegroundColor Red
exit 1

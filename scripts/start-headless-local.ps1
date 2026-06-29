#Requires -Version 5.1
<#
.SYNOPSIS
    Start SillyTavern with HEADLESS_PROVIDER_* env vars for local headless testing.

.DESCRIPTION
    Local-only helper. Sets provider env in this process, then runs npm (default: start:no-csrf).
    Intended for curl and scripts/headless-smoke-test.ps1 without manual set commands.

    Uses start:no-csrf on purpose for unattended POST testing. Production must adopt
    HEADLESS_API_KEY and CSRF policy later (see docs/headless/TODO.md).
#>
param(
    [string]$ProviderType = 'openai-compatible',
    [string]$ProviderBaseUrl = 'http://127.0.0.1:1234/v1',
    [string]$ProviderModel = 'local-model',
    [string]$ProviderApiKey = '',
    [string]$NpmScript = 'start:no-csrf'
)

$ErrorActionPreference = 'Stop'

# Local-only. Do not use start:no-csrf in production; implement HEADLESS_API_KEY + CSRF first.

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir '..')).Path
Set-Location -LiteralPath $repoRoot

$env:HEADLESS_PROVIDER_TYPE = $ProviderType
$env:HEADLESS_PROVIDER_BASE_URL = $ProviderBaseUrl
$env:HEADLESS_PROVIDER_MODEL = $ProviderModel
# Explicitly set API key to empty string (not printed) for local testing - never log it!
$env:HEADLESS_PROVIDER_API_KEY = ''
$hasApiKey = -not [string]::IsNullOrEmpty($ProviderApiKey)

Write-Host 'Starting SillyTavern for local headless testing' -ForegroundColor Yellow
Write-Host "  provider type: $ProviderType"
Write-Host "  base URL: $ProviderBaseUrl"
Write-Host "  model: $ProviderModel"
Write-Host "  hasApiKey: $hasApiKey"
Write-Host "  npm script: $NpmScript"
Write-Host ''

Write-Host 'WARNING: This is LOCAL-ONLY. Do not expose start:no-csrf server publicly.' -ForegroundColor Cyan

Write-Host 'Press Ctrl+C to stop the server.' -ForegroundColor DarkGray

npm run $NpmScript

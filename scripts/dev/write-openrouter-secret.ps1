#Requires -Version 5.1
<#
.SYNOPSIS
    Write OpenRouter API key from .env.local into data/default-user/secrets.json.

.DESCRIPTION
    Reads OPENROUTER_API_KEY from .env.local and stores it in the SillyTavern secret slot
    api_key_openrouter (array format with one active entry). Preserves other secrets.
    Never prints the full key; only a masked suffix is shown.
#>
param(
    [string]$EnvFile = '.env.local',
    [string]$UserHandle = 'default-user'
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $scriptDir '_local-dev-common.ps1')

$repoRoot = Get-LocalDevRepoRoot -ScriptRoot $scriptDir
Set-Location -LiteralPath $repoRoot

$envPath = Join-Path $repoRoot $EnvFile
if (-not (Test-Path -LiteralPath $envPath)) {
    Write-Error "Copy .env.example to .env.local and set OPENROUTER_API_KEY"
    exit 1
}

$envVars = Read-DotEnvFile -Path $envPath
$apiKey = [string]$envVars['OPENROUTER_API_KEY']

if (Test-OpenRouterKeyPlaceholder -ApiKey $apiKey) {
    Write-Error "OPENROUTER_API_KEY is missing or still a placeholder in $EnvFile. Copy .env.example to .env.local and set OPENROUTER_API_KEY"
    exit 1
}

$userDir = Join-Path $repoRoot "data\$UserHandle"
$secretsPath = Join-Path $userDir 'secrets.json'

if (-not (Test-Path -LiteralPath $userDir)) {
    New-Item -ItemType Directory -Path $userDir -Force | Out-Null
}

$secrets = @{}
if (Test-Path -LiteralPath $secretsPath) {
    $raw = Get-Content -LiteralPath $secretsPath -Raw -Encoding UTF8
    if (-not [string]::IsNullOrWhiteSpace($raw)) {
        $parsed = $raw | ConvertFrom-Json
        $parsed.PSObject.Properties | ForEach-Object {
            $secrets[$_.Name] = $_.Value
        }
    }
}

$secretKey = $script:LocalDevOpenRouterSecretKey
$existingEntries = @()
if ($secrets.ContainsKey($secretKey) -and $secrets[$secretKey]) {
    $existingEntries = @($secrets[$secretKey])
}

$updatedEntries = @()
foreach ($entry in $existingEntries) {
    $clone = @{
        id = [string]$entry.id
        value = [string]$entry.value
        label = [string]$entry.label
        active = $false
    }
    if ([string]::IsNullOrWhiteSpace($clone.id)) {
        $clone.id = [guid]::NewGuid().ToString()
    }
    if ([string]::IsNullOrWhiteSpace($clone.label)) {
        $clone.label = 'Unlabeled'
    }
    $updatedEntries += [PSCustomObject]$clone
}

$newEntry = [PSCustomObject]@{
    id = [guid]::NewGuid().ToString()
    value = $apiKey
    label = 'Local dev bootstrap'
    active = $true
}
$updatedEntries += $newEntry
$secrets[$secretKey] = $updatedEntries

$json = ($secrets | ConvertTo-Json -Depth 8)
$tempPath = "$secretsPath.tmp"
Set-Content -LiteralPath $tempPath -Value $json -Encoding UTF8 -NoNewline
Move-Item -LiteralPath $tempPath -Destination $secretsPath -Force

Write-Host "OpenRouter secret written to data/$UserHandle/secrets.json (field: $secretKey)"
Write-Host ("OpenRouter key: " + (Get-MaskedApiKey -ApiKey $apiKey))

#Requires -Version 5.1
<#
.SYNOPSIS
    Start local MongoDB (Docker), configure secrets, and run SillyTavern with mongo chat storage.

.DESCRIPTION
    One-command local dev bootstrap for Windows/PowerShell:
    - validates .env.local
    - starts or reuses sillytavern-mongo-test (mongo:7 replica set on 127.0.0.1:27018)
    - writes OpenRouter key into data/default-user/secrets.json
    - exports chat storage env vars and runs npm start
#>
param(
    [string]$EnvFile = '.env.local'
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $scriptDir '_local-dev-common.ps1')

$repoRoot = Get-LocalDevRepoRoot -ScriptRoot $scriptDir
Set-Location -LiteralPath $repoRoot

$envPath = Join-Path $repoRoot $EnvFile
if (-not (Test-Path -LiteralPath $envPath)) {
    Write-Error "Missing $EnvFile. Copy .env.example to .env.local and set OPENROUTER_API_KEY"
    exit 1
}

$envVars = Read-DotEnvFile -Path $envPath

if (-not (Test-DockerAvailable)) {
    Write-Error 'Docker is not available. Start Docker Desktop and try again.'
    exit 1
}

Start-LocalDevMongoContainer
Initialize-LocalDevReplicaSet
Wait-LocalDevMongoPrimary

$mongoUrl = if ($envVars['MONGODB_URL']) { [string]$envVars['MONGODB_URL'] } else { $script:LocalDevDefaultMongoUrl }
$databaseName = if ($envVars['SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME']) {
    [string]$envVars['SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME']
} else {
    $script:LocalDevDefaultDatabaseName
}
$chatDriver = if ($envVars['SILLYTAVERN_CHATSTORAGE_DRIVER']) {
    [string]$envVars['SILLYTAVERN_CHATSTORAGE_DRIVER']
} else {
    'mongo'
}
$baseUrl = if ($envVars['SILLYTAVERN_BASE_URL']) { [string]$envVars['SILLYTAVERN_BASE_URL'] } else { $script:LocalDevDefaultBaseUrl }

Test-LocalDevMongoPing -MongoUrl $mongoUrl -RepoRoot $repoRoot | Out-Null
Test-LocalDevMongoTransaction -MongoUrl $mongoUrl -RepoRoot $repoRoot | Out-Null

& (Join-Path $scriptDir 'write-openrouter-secret.ps1') -EnvFile $EnvFile
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}

$env:SILLYTAVERN_CHATSTORAGE_DRIVER = $chatDriver
$env:MONGODB_URL = $mongoUrl
$env:SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME = $databaseName

Write-Host ''
Write-Host 'MongoDB: OK' -ForegroundColor Green
Write-Host "Replica set: $($script:LocalDevReplicaSet) PRIMARY" -ForegroundColor Green
Write-Host "Chat storage driver: $chatDriver" -ForegroundColor Green
Write-Host "Database: $databaseName" -ForegroundColor Green
Write-Host 'OpenRouter key: configured' -ForegroundColor Green
Write-Host "Tavern: $baseUrl" -ForegroundColor Green
Write-Host 'Console client:' -ForegroundColor Green
Write-Host "node .\scripts\headless-demo-chat.mjs --base-url $baseUrl" -ForegroundColor Cyan
Write-Host ''
Write-Host 'Press Ctrl+C to stop the server.' -ForegroundColor DarkGray
Write-Host ''

npm start

#Requires -Version 5.1
# Compatibility wrapper — source of truth is scripts/dev/start-local-mongo-openrouter.mjs
$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
Set-Location -LiteralPath $repoRoot
node (Join-Path $scriptDir 'start-local-mongo-openrouter.mjs') @args
exit $LASTEXITCODE

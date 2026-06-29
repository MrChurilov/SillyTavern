#Requires -Version 5.1
# Compatibility wrapper — source of truth is scripts/dev/write-openrouter-secret.mjs
$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
Set-Location -LiteralPath $repoRoot
node (Join-Path $scriptDir 'write-openrouter-secret.mjs') @args
exit $LASTEXITCODE

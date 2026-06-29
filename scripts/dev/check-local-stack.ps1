#Requires -Version 5.1
# Compatibility wrapper — source of truth is scripts/dev/check-local-stack.mjs
$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
Set-Location -LiteralPath $repoRoot
node (Join-Path $scriptDir 'check-local-stack.mjs') @args
exit $LASTEXITCODE

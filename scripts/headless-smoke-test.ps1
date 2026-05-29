#Requires -Version 5.1
<#
.SYNOPSIS
    End-to-end smoke test for the local headless API.

.DESCRIPTION
    Assumes SillyTavern is already running with npm run start:no-csrf and
    HEADLESS_PROVIDER_* env vars set on the server process.
    Creates a real test chat; does not delete it afterward.
#>
param(
    [string]$BaseUrl = 'http://127.0.0.1:8000',
    [string]$CharacterId,
    [string]$ChatTitle = 'Smoke test',
    [string]$Message = 'Smoke test message.',
    [int]$MaxTokens = 64,
    [switch]$SkipLlm,
    [switch]$SkipPersistent,
    [switch]$SkipStream
)

$ErrorActionPreference = 'Stop'

function Write-Step {
    param([string]$Text)
    Write-Host ""
    Write-Host "==> $Text" -ForegroundColor Cyan
}

function Write-Pass {
    param([string]$Text)
    Write-Host "PASS: $Text" -ForegroundColor Green
}

function Write-Fail {
    param([string]$Text)
    Write-Host "FAIL: $Text" -ForegroundColor Red
    throw $Text
}

function Get-Preview {
    param(
        [string]$Text,
        [int]$MaxLen = 120
    )
    if ([string]::IsNullOrEmpty($Text)) {
        return ''
    }
    $oneLine = ($Text -replace '[\r\n]+', ' ').Trim()
    if ($oneLine.Length -le $MaxLen) {
        return $oneLine
    }
    return $oneLine.Substring(0, $MaxLen) + '...'
}

function Encode-UrlPathSegment {
    param([string]$Segment)
    return [uri]::EscapeDataString($Segment)
}

function Invoke-HeadlessGet {
    param([string]$Path)
    $uri = "$BaseUrl$Path"
    try {
        return Invoke-RestMethod -Uri $uri -Method Get
    }
    catch {
        $detail = $_.ErrorDetails.Message
        if ($detail) {
            Write-Fail "GET $Path failed: $detail"
        }
        Write-Fail "GET $Path failed: $($_.Exception.Message)"
    }
}

function Invoke-HeadlessPost {
    param(
        [string]$Path,
        [hashtable]$Body
    )
    $uri = "$BaseUrl$Path"
    $json = $Body | ConvertTo-Json -Compress -Depth 10
    try {
        return Invoke-RestMethod -Uri $uri -Method Post -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($json))
    }
    catch {
        $detail = $_.ErrorDetails.Message
        if ($detail) {
            Write-Fail "POST $Path failed: $detail"
        }
        Write-Fail "POST $Path failed: $($_.Exception.Message)"
    }
}

function Assert-Ok {
    param(
        $Response,
        [string]$Step
    )
    if (-not $Response) {
        Write-Fail "$Step - empty response"
    }
    if ($Response.ok -ne $true) {
        $err = $Response.error
        if (-not $err) {
            $err = ($Response | ConvertTo-Json -Compress -Depth 4)
        }
        Write-Fail "$Step - ok is not true: $err"
    }
}

function Invoke-HeadlessGenerateStream {
    param(
        [string]$ChatId,
        [hashtable]$Body
    )
    $encodedChatId = Encode-UrlPathSegment $ChatId
    $url = "$BaseUrl/api/headless/chats/$encodedChatId/generate-stream"
    $json = $Body | ConvertTo-Json -Compress -Depth 10
    $bodyFile = [System.IO.Path]::GetTempFileName()
    try {
        [System.IO.File]::WriteAllText($bodyFile, $json, [System.Text.UTF8Encoding]::new($false))
        $output = & curl.exe -s -N -X POST $url -H 'Content-Type: application/json' --data-binary "@$bodyFile" 2>&1
        if ($LASTEXITCODE -ne 0) {
            $msg = ($output | Out-String).Trim()
            Write-Fail "generate-stream curl failed (exit $LASTEXITCODE): $msg"
        }
        return ($output | Out-String)
    }
    finally {
        Remove-Item -LiteralPath $bodyFile -Force -ErrorAction SilentlyContinue
    }
}

Write-Host "Headless API smoke test" -ForegroundColor Yellow
Write-Host "BaseUrl: $BaseUrl"

# 1. Health
Write-Step 'GET /api/headless/health'
$health = Invoke-HeadlessGet '/api/headless/health'
Assert-Ok $health 'health'
if ($health.mode -ne 'headless') {
    Write-Fail "health mode expected 'headless', got '$($health.mode)'"
}
Write-Pass 'health'

# 2. Provider status
Write-Step 'GET /api/headless/provider/status'
$providerStatus = Invoke-HeadlessGet '/api/headless/provider/status'
Assert-Ok $providerStatus 'provider/status'
$configured = [bool]$providerStatus.configured
Write-Host "Provider configured: $configured"
if ($providerStatus.provider) {
    $model = $providerStatus.provider.model
    $base = $providerStatus.provider.baseUrl
    if ($model) { Write-Host "  model: $model" }
    if ($base) { Write-Host "  baseUrl: $base" }
}
if (-not $configured) {
    Write-Fail 'HEADLESS_PROVIDER_* env is not configured in the server process.'
}
Write-Pass 'provider/status'

# 3. Characters
Write-Step 'GET /api/headless/characters'
$charList = Invoke-HeadlessGet '/api/headless/characters'
Assert-Ok $charList 'characters'
if (-not $CharacterId) {
    if (-not $charList.characters -or @($charList.characters).Count -eq 0) {
        Write-Fail 'No characters found; pass -CharacterId explicitly'
    }
    $first = $charList.characters[0]
    if ($first.id) {
        $CharacterId = $first.id
    }
    elseif ($first.avatar) {
        $CharacterId = $first.avatar
    }
    else {
        Write-Fail 'First character has no id or avatar field'
    }
}
Write-Host "Using characterId: $CharacterId"
Write-Pass 'characters'

# 4. Single character
Write-Step 'GET /api/headless/characters/:characterId'
$encodedCharacterId = Encode-UrlPathSegment $CharacterId
$characterResp = Invoke-HeadlessGet "/api/headless/characters/$encodedCharacterId"
Assert-Ok $characterResp 'character'
if (-not $characterResp.character) {
    Write-Fail 'character response missing character object'
}
Write-Host "Character name: $($characterResp.character.name)"
Write-Pass 'character'

# 5. Create chat
Write-Step 'POST /api/headless/characters/:characterId/chats'
$createChat = Invoke-HeadlessPost "/api/headless/characters/$encodedCharacterId/chats" @{
    title = $ChatTitle
}
Assert-Ok $createChat 'create chat'
if (-not $createChat.chat -or -not $createChat.chat.id) {
    Write-Fail 'create chat response missing chat.id'
}
$chatId = $createChat.chat.id
Write-Host "chat.id: $chatId"
if ($createChat.chat.fileName) { Write-Host "chat.fileName: $($createChat.chat.fileName)" }
if ($createChat.chat.title) { Write-Host "chat.title: $($createChat.chat.title)" }
Write-Pass 'create chat'

$encodedChatId = Encode-UrlPathSegment $chatId

# 6. Append message
Write-Step 'POST /api/headless/chats/:chatId/messages'
$appendMsg = Invoke-HeadlessPost "/api/headless/chats/$encodedChatId/messages" @{
    message = $Message
}
Assert-Ok $appendMsg 'append message'
if (-not $appendMsg.message) {
    Write-Fail 'append message response missing message'
}
Write-Host "message preview: $(Get-Preview $appendMsg.message.content)"
Write-Pass 'append message'

# 7. Debug prompt
Write-Step 'POST /api/headless/chats/:chatId/debug-prompt'
$debugPrompt = Invoke-HeadlessPost "/api/headless/chats/$encodedChatId/debug-prompt" @{
    message = 'Unsaved debug prompt message.'
}
Assert-Ok $debugPrompt 'debug-prompt'
if ($debugPrompt.debug.hasUnsavedLatestMessage -ne $true) {
    Write-Fail 'debug-prompt expected debug.hasUnsavedLatestMessage === true'
}
$promptCount = $debugPrompt.debug.messageCount
if (-not $promptCount -and $debugPrompt.prompt.messages) {
    $promptCount = @($debugPrompt.prompt.messages).Count
}
Write-Host "prompt message count: $promptCount"
Write-Pass 'debug-prompt'

# 8. Dry-run generate
if (-not $SkipLlm) {
    Write-Step 'POST /api/headless/chats/:chatId/generate-dry-run'
    $dryRun = Invoke-HeadlessPost "/api/headless/chats/$encodedChatId/generate-dry-run" @{
        message = 'Dry-run question.'
        settings = @{
            max_tokens = $MaxTokens
        }
    }
    Assert-Ok $dryRun 'generate-dry-run'
    if (-not $dryRun.reply -or -not $dryRun.reply.content) {
        Write-Fail 'generate-dry-run missing reply.content'
    }
    Write-Host "dry-run preview: $(Get-Preview $dryRun.reply.content)"
    Write-Pass 'generate-dry-run'
}
else {
    Write-Host 'SKIP: generate-dry-run (-SkipLlm)' -ForegroundColor DarkYellow
}

# 9. Persistent generate
if (-not $SkipPersistent -and -not $SkipLlm) {
    Write-Step 'POST /api/headless/chats/:chatId/generate'
    $generate = Invoke-HeadlessPost "/api/headless/chats/$encodedChatId/generate" @{
        message = 'Persistent generation question.'
        settings = @{
            max_tokens = $MaxTokens
        }
    }
    Assert-Ok $generate 'generate'
    if ($generate.debug.saved -ne $true) {
        Write-Fail 'generate expected debug.saved === true'
    }
    $assistantContent = $generate.assistantMessage.content
    if (-not $assistantContent) {
        Write-Fail 'generate missing assistantMessage.content'
    }
    Write-Host "assistant preview: $(Get-Preview $assistantContent)"
    Write-Pass 'generate'
}
elseif ($SkipLlm) {
    Write-Host 'SKIP: persistent generate (-SkipLlm)' -ForegroundColor DarkYellow
}
else {
    Write-Host 'SKIP: persistent generate (-SkipPersistent)' -ForegroundColor DarkYellow
}

# 10. Streaming generate
if (-not $SkipStream -and -not $SkipLlm) {
    Write-Step 'POST /api/headless/chats/:chatId/generate-stream'
    $sseText = Invoke-HeadlessGenerateStream -ChatId $chatId -Body @{
        message = 'Streaming generation question.'
        settings = @{
            max_tokens = $MaxTokens
        }
    }
    foreach ($required in @('event: meta', 'event: token', 'event: done')) {
        if ($sseText -notmatch [regex]::Escape($required)) {
            Write-Fail "generate-stream output missing '$required'"
        }
    }
    Write-Host 'generate-stream SSE: meta, token, and done events received'
    Write-Pass 'generate-stream'
}
elseif ($SkipLlm) {
    Write-Host 'SKIP: streaming generate (-SkipLlm)' -ForegroundColor DarkYellow
}
else {
    Write-Host 'SKIP: streaming generate (-SkipStream)' -ForegroundColor DarkYellow
}

# 11. Final chat load
Write-Step 'GET /api/headless/chats/:chatId'
$finalChat = Invoke-HeadlessGet "/api/headless/chats/$encodedChatId"
Assert-Ok $finalChat 'load chat'
$messageCount = 0
if ($finalChat.chat.messages) {
    $messageCount = @($finalChat.chat.messages).Count
}
Write-Host "final message count: $messageCount"
Write-Pass 'load chat'

Write-Host ""
Write-Host "ALL STEPS PASSED" -ForegroundColor Green
Write-Host "chatId: $chatId (left on disk for inspection)"

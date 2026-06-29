#Requires -Version 5.1
# Shared helpers for local dev bootstrap scripts. Dot-source from scripts/dev/*.ps1.

$script:LocalDevMongoContainerName = 'sillytavern-mongo-test'
$script:LocalDevMongoImage = 'mongo:7'
$script:LocalDevMongoHostPort = '27018'
$script:LocalDevMongoVolume = 'sillytavern-mongo-test-data'
$script:LocalDevReplicaSet = 'rs0'
$script:LocalDevOpenRouterSecretKey = 'api_key_openrouter'
$script:LocalDevDefaultMongoUrl = 'mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true'
$script:LocalDevDefaultDatabaseName = 'sillytavern_dev'
$script:LocalDevDefaultBaseUrl = 'http://127.0.0.1:8000'

function Get-LocalDevRepoRoot {
    param(
        [string]$ScriptRoot
    )

    return (Resolve-Path (Join-Path $ScriptRoot '..\..')).Path
}

function Read-DotEnvFile {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    if (-not (Test-Path -LiteralPath $Path)) {
        throw "Env file not found: $Path"
    }

    $vars = @{}
    Get-Content -LiteralPath $Path | ForEach-Object {
        $line = $_.Trim()
        if (-not $line -or $line.StartsWith('#')) {
            return
        }

        $eqIndex = $line.IndexOf('=')
        if ($eqIndex -lt 1) {
            return
        }

        $key = $line.Substring(0, $eqIndex).Trim()
        $value = $line.Substring($eqIndex + 1).Trim()

        if (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'"))) {
            $value = $value.Substring(1, $value.Length - 2)
        }

        $vars[$key] = $value
    }

    return $vars
}

function Get-MaskedApiKey {
    param(
        [Parameter(Mandatory = $true)]
        [string]$ApiKey
    )

    if ([string]::IsNullOrWhiteSpace($ApiKey)) {
        return '(empty)'
    }

    if ($ApiKey.Length -le 12) {
        return '***'
    }

    return ($ApiKey.Substring(0, 8) + '...' + $ApiKey.Substring($ApiKey.Length - 4))
}

function Test-OpenRouterKeyPlaceholder {
    param(
        [Parameter(Mandatory = $true)]
        [string]$ApiKey
    )

    if ([string]::IsNullOrWhiteSpace($ApiKey)) {
        return $true
    }

    $normalized = $ApiKey.Trim()
    $placeholders = @(
        'sk-or-v1-PASTE_YOUR_KEY_HERE',
        'PASTE_YOUR_KEY_HERE',
        'YOUR_KEY_HERE',
        'CHANGE_ME',
        'changeme',
        'replace-me',
        'REPLACE_ME'
    )

    foreach ($placeholder in $placeholders) {
        if ($normalized -ieq $placeholder) {
            return $true
        }
    }

    return $false
}

function Test-DockerAvailable {
    try {
        $null = docker version 2>&1
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

function Get-MongoContainerState {
    param(
        [string]$ContainerName = $script:LocalDevMongoContainerName
    )

    $state = @{
        Exists = $false
        Running = $false
        Image = $null
        HostPort = $null
        HasReplicaSetArg = $false
        VolumeName = $null
    }

    $inspectJson = docker inspect $ContainerName --format '{{json .}}' 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($inspectJson)) {
        return $state
    }

    $inspect = $inspectJson | ConvertFrom-Json
    $state.Exists = $true
    $state.Running = [string]::Equals($inspect.State.Status, 'running', [System.StringComparison]::OrdinalIgnoreCase)
    $state.Image = [string]$inspect.Config.Image

    if ($inspect.HostConfig.PortBindings.'27017/tcp') {
        $binding = $inspect.HostConfig.PortBindings.'27017/tcp' | Select-Object -First 1
        $state.HostPort = [string]$binding.HostPort
    }

    $cmdParts = @()
    if ($inspect.Config.Cmd) {
        $cmdParts += $inspect.Config.Cmd
    }
    if ($inspect.Config.Entrypoint) {
        $cmdParts = @($inspect.Config.Entrypoint) + $cmdParts
    }
    $cmdText = ($cmdParts -join ' ')
    $state.HasReplicaSetArg = ($cmdText -match '--replSet') -and ($cmdText -match $script:LocalDevReplicaSet)

    if ($inspect.Mounts) {
        foreach ($mount in $inspect.Mounts) {
            if ($mount.Destination -eq '/data/db' -and $mount.Name) {
                $state.VolumeName = [string]$mount.Name
                break
            }
        }
    }

    return $state
}

function Test-MongoContainerConfig {
    param(
        [hashtable]$ContainerState
    )

    $issues = @()

    if (-not $ContainerState.Exists) {
        return ,@('Container does not exist')
    }

    if ($ContainerState.Image -notmatch 'mongo:7') {
        $issues += "Image must be mongo:7 (found: $($ContainerState.Image))"
    }

    if ($ContainerState.HostPort -ne $script:LocalDevMongoHostPort) {
        $issues += "Host port must be $($script:LocalDevMongoHostPort) (found: $($ContainerState.HostPort))"
    }

    if (-not $ContainerState.HasReplicaSetArg) {
        $issues += "Container command must include --replSet $($script:LocalDevReplicaSet)"
    }

    if ($ContainerState.VolumeName -and $ContainerState.VolumeName -ne $script:LocalDevMongoVolume) {
        $issues += "Volume must be $($script:LocalDevMongoVolume) (found: $($ContainerState.VolumeName))"
    }

    return ,$issues
}

function Start-LocalDevMongoContainer {
    param(
        [string]$ContainerName = $script:LocalDevMongoContainerName
    )

    $existing = Get-MongoContainerState -ContainerName $ContainerName
    if ($existing.Exists) {
        $issues = Test-MongoContainerConfig -ContainerState $existing
        if ($issues.Count -gt 0) {
            throw @(
                "Container '$ContainerName' exists but has unexpected configuration:",
                ($issues -join '; '),
                "Stop and remove it manually, then re-run this script:",
                "  docker rm -f $ContainerName"
            ) -join ' '
        }

        if (-not $existing.Running) {
            Write-Host "Starting existing container $ContainerName..." -ForegroundColor Yellow
            docker start $ContainerName | Out-Null
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to start container $ContainerName"
            }
        }

        return
    }

    Write-Host "Creating MongoDB container $ContainerName..." -ForegroundColor Yellow
    docker run -d `
        --name $ContainerName `
        -p "127.0.0.1:$($script:LocalDevMongoHostPort):27017" `
        -v "$($script:LocalDevMongoVolume):/data/db" `
        $script:LocalDevMongoImage `
        --replSet $script:LocalDevReplicaSet `
        --bind_ip_all | Out-Null

    if ($LASTEXITCODE -ne 0) {
        throw "Failed to create MongoDB container $ContainerName"
    }
}

function Initialize-LocalDevReplicaSet {
    param(
        [string]$ContainerName = $script:LocalDevMongoContainerName
    )

    $statusProbe = docker exec $ContainerName mongosh --quiet --eval "try { rs.status().ok } catch (e) { 0 }" 2>$null
    if ($LASTEXITCODE -eq 0 -and "$statusProbe".Trim() -eq '1') {
        return
    }

    Write-Host "Initializing replica set $($script:LocalDevReplicaSet)..." -ForegroundColor Yellow
    $initOutput = docker exec $ContainerName mongosh --quiet --eval "rs.initiate({_id:'$($script:LocalDevReplicaSet)',members:[{_id:0,host:'localhost:27017'}]})" 2>&1
    if ($LASTEXITCODE -ne 0) {
        $initText = "$initOutput"
        if ($initText -match 'already initialized') {
            return
        }
        throw "Failed to initialize MongoDB replica set: $initText"
    }
}

function Wait-LocalDevMongoPrimary {
    param(
        [string]$ContainerName = $script:LocalDevMongoContainerName,
        [int]$TimeoutSeconds = 60
    )

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        $state = docker exec $ContainerName mongosh --quiet --eval "try { rs.status().members.find(m => m.stateStr === 'PRIMARY') ? 'PRIMARY' : 'NOT_PRIMARY' } catch (e) { 'NO_RS' }" 2>$null
        if ($LASTEXITCODE -eq 0 -and "$state".Trim() -eq 'PRIMARY') {
            return
        }
        Start-Sleep -Seconds 2
    }

    throw "Replica set $($script:LocalDevReplicaSet) did not reach PRIMARY within $TimeoutSeconds seconds"
}

function Test-LocalDevMongoPing {
    param(
        [string]$MongoUrl = $script:LocalDevDefaultMongoUrl,
        [string]$RepoRoot
    )

    $scriptPath = Join-Path $RepoRoot 'scripts\dev\check-mongo-ping.mjs'
    if (-not (Test-Path -LiteralPath $scriptPath)) {
        throw "Mongo ping helper not found: $scriptPath"
    }

    $env:MONGODB_URL = $MongoUrl
    $output = node $scriptPath 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "MongoDB ping failed: $output"
    }

    return ($output -match 'PING_OK')
}

function Test-LocalDevMongoTransaction {
    param(
        [string]$MongoUrl = $script:LocalDevDefaultMongoUrl,
        [string]$RepoRoot
    )

    $scriptPath = Join-Path $RepoRoot 'scripts\dev\check-mongo-transaction.mjs'
    if (-not (Test-Path -LiteralPath $scriptPath)) {
        throw "Mongo transaction helper not found: $scriptPath"
    }

    $env:MONGODB_URL = $MongoUrl
    $output = node $scriptPath 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "MongoDB transaction check failed: $output"
    }

    return ($output -match 'TRANSACTION_OK')
}

function Get-OpenRouterSecretFromFile {
    param(
        [Parameter(Mandatory = $true)]
        [string]$SecretsPath
    )

    if (-not (Test-Path -LiteralPath $SecretsPath)) {
        return $null
    }

    try {
        $raw = Get-Content -LiteralPath $SecretsPath -Raw -Encoding UTF8
        if ([string]::IsNullOrWhiteSpace($raw)) {
            return $null
        }

        $secrets = $raw | ConvertFrom-Json
        $entries = $secrets.$($script:LocalDevOpenRouterSecretKey)
        if (-not $entries) {
            return $null
        }

        foreach ($entry in $entries) {
            if ($entry.active -and -not [string]::IsNullOrWhiteSpace([string]$entry.value)) {
                return [string]$entry.value
            }
        }

        foreach ($entry in $entries) {
            if (-not [string]::IsNullOrWhiteSpace([string]$entry.value)) {
                return [string]$entry.value
            }
        }
    } catch {
        return $null
    }

    return $null
}

function Test-LocalPortListening {
    param(
        [int]$Port = 8000
    )

    try {
        $connection = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        return ($null -ne $connection)
    } catch {
        return $false
    }
}

function Test-HeadlessCharactersEndpoint {
    param(
        [string]$BaseUrl = $script:LocalDevDefaultBaseUrl
    )

    try {
        $response = Invoke-WebRequest -Uri "$BaseUrl/api/headless/characters" -UseBasicParsing -TimeoutSec 5
        return ($response.StatusCode -ge 200 -and $response.StatusCode -lt 300)
    } catch {
        return $false
    }
}

param(
    [Parameter(Mandatory)]
    [string] $PackagePath,
    [ValidateSet('full', 'chat')]
    [string] $Edition = 'full',
    [string] $BaselinePackagePath = ''
)

$ErrorActionPreference = 'Stop'
$package = (Resolve-Path -LiteralPath $PackagePath).Path
$source = Join-Path $package 'tela.exe'
$baseline = $null
if ($Edition -eq 'full') {
    if ([string]::IsNullOrWhiteSpace($BaselinePackagePath)) {
        throw 'Full edition acceptance requires -BaselinePackagePath.'
    }
    $baseline = Join-Path (Resolve-Path -LiteralPath $BaselinePackagePath).Path 'tela.exe'
} elseif (-not [string]::IsNullOrWhiteSpace($BaselinePackagePath)) {
    throw 'Chat edition acceptance does not accept -BaselinePackagePath.'
}
$localRoot = Join-Path $env:LOCALAPPDATA 'Tela'
$roamingRoot = Join-Path $env:APPDATA 'Tela'
$installed = Join-Path $localRoot 'bin\tela.exe'
$config = Join-Path $roamingRoot 'product-v1.json'
$approvedRoots = Join-Path $roamingRoot 'chat\approved-roots-v1.json'
$ownership = Join-Path $localRoot 'state\install\ownership-v1.json'
$taskNames = @('TelaGateway', 'TelaChat')

function Get-TelaTask([string] $Name) {
    Get-ScheduledTask -TaskPath '\' -TaskName $Name -ErrorAction SilentlyContinue
}

if (-not (Test-Path -LiteralPath $source -PathType Leaf) -or
    ($baseline -and -not (Test-Path -LiteralPath $baseline -PathType Leaf)) -or
    (Test-Path -LiteralPath $localRoot) -or (Test-Path -LiteralPath $roamingRoot)) {
    throw 'Use the extracted package in a disposable Windows profile without an existing Tela installation.'
}
foreach ($name in $taskNames) {
    if (Get-TelaTask $name) { throw "Reserved task already exists: $name" }
}

function Invoke-Tela([string] $Launcher, [string[]] $CommandArguments) {
    $lines = & $Launcher @CommandArguments
    if ($LASTEXITCODE -ne 0) { throw "Tela command failed: $($CommandArguments -join ' ')" }
    return ($lines -join "`n") | ConvertFrom-Json
}

function Install-TelaPackage([string] $Launcher) {
    $result = Invoke-Tela $Launcher @('install', '--apply')
    if (-not $result.verify.ready) { throw 'The package did not verify after installation.' }
    foreach ($name in $taskNames) {
        $task = Get-TelaTask $name
        if (-not $task -or $task.State.ToString() -ne 'Ready' -or
            $task.Actions.Execute -ine $installed -or $task.Triggers -or
            $task.Principal.LogonType.ToString() -ne 'Interactive' -or
            $task.Settings.ExecutionTimeLimit -ne 'PT0S' -or
            $task.Settings.DisallowStartIfOnBatteries -or $task.Settings.StopIfGoingOnBatteries) {
            throw "Scheduled task differs from its package definition: $name"
        }
    }
    return $result
}

function Assert-UserFilesPreserved {
    if ((Get-Content -LiteralPath $sentinel -Raw) -cne 'outside Tela' -or
        (Get-Content -LiteralPath $workspaceFile -Raw) -cne $workspaceMarker) {
        throw 'Unrelated user files were not preserved.'
    }
}

function Assert-TelaRemoved {
    if (Test-Path -LiteralPath $installed) {
        throw 'Tela binary removal or unrelated-file preservation failed.'
    }
    Assert-UserFilesPreserved
    foreach ($name in $taskNames) {
        if (Get-TelaTask $name) { throw "Scheduled task remains after removal: $name" }
    }
}

function Assert-TelaDataRemoved([string] $Stage) {
    $leftovers = @()
    foreach ($root in @($localRoot, $roamingRoot)) {
        if (Test-Path -LiteralPath $root) {
            $children = @(Get-ChildItem -LiteralPath $root -Force -Recurse -ErrorAction SilentlyContinue |
                Select-Object -ExpandProperty FullName)
            $leftovers += if ($children.Count -gt 0) { $children } else { @($root) }
        }
    }
    if ($leftovers.Count -gt 0) {
        throw "${Stage} left Tela data directories or files behind: $($leftovers -join ', ')"
    }
}

function Test-TelaServiceTransition([string] $Action, [string] $ResultState, [string] $TaskState) {
    $result = Invoke-Tela $installed @('services', $Action)
    $serviceNames = ($result.services.service | Sort-Object) -join ','
    $unexpected = $result.services | Where-Object { $_.state -ne $ResultState }
    if (-not $result.success -or $serviceNames -ne 'chat,gateway' -or $unexpected) {
        throw "Tela service transition failed: $Action"
    }
    foreach ($name in $taskNames) {
        $task = Get-TelaTask $name
        if (-not $task -or $task.State.ToString() -ne $TaskState) {
            throw "Scheduled task did not reach ${TaskState}: $name"
        }
    }
}

$sentinel = (New-TemporaryFile).FullName
$workspaceLeaf = 'tela-win-first-use-' + [guid]::NewGuid().ToString('N')
$workspaceDir = Join-Path ([IO.Path]::GetTempPath()) $workspaceLeaf
$workspaceFile = Join-Path $workspaceDir 'note.txt'
$workspaceMarker = "user workspace file:$workspaceLeaf"
try {
    Set-Content -LiteralPath $sentinel -Value 'outside Tela' -NoNewline
    New-Item -ItemType Directory -Path $workspaceDir -ErrorAction Stop | Out-Null
    Set-Content -LiteralPath $workspaceFile -Value $workspaceMarker -NoNewline

    $null = Install-TelaPackage $source
    $bootstrap = Invoke-Tela $installed @('bootstrap-status')
    if ((Test-Path -LiteralPath $config) -or $bootstrap.configuration -cne 'missing') {
        throw 'Fresh installation unexpectedly reported existing remote configuration.'
    }
    if ($Edition -eq 'chat' -and $bootstrap.edition -cne 'chat') {
        throw 'Chat edition bootstrap-status did not report chat edition.'
    }
    if ($Edition -eq 'full' -and $bootstrap.PSObject.Properties['edition']) {
        throw 'Full edition bootstrap-status unexpectedly reported an edition override.'
    }

    $startChat = Invoke-Tela $installed @('services', 'start', 'chat')
    $startedServices = @($startChat.services)
    if (-not $startChat.success -or $startedServices.Count -ne 1 -or
        $startedServices[0].service -cne 'chat' -or $startedServices[0].state -cne 'running' -or
        (Get-TelaTask 'TelaChat').State.ToString() -ne 'Running' -or
        (Get-TelaTask 'TelaGateway').State.ToString() -ne 'Ready') {
        throw 'Could not start only Chat before remote configuration.'
    }

    $doctorBefore = Invoke-Tela $installed @('local-mcp', 'doctor')
    if ($doctorBefore.contractVersion -ne 1 -or
        $doctorBefore.installation -cne 'verified' -or
        $doctorBefore.edition -cne $Edition -or
        $doctorBefore.service -cne 'ready' -or
        $doctorBefore.folders -cne 'none' -or
        $doctorBefore.approvedRootCount -ne 0 -or
        $doctorBefore.folderPolicy -cne 'matched' -or
        $doctorBefore.catalog -cne 'available' -or
        $doctorBefore.capabilityCount -ne 0 -or
        $doctorBefore.next -cne 'approve-folder' -or
        $doctorBefore.hostConnection -cne 'not-tested') {
        throw 'local-mcp doctor did not report ready Chat awaiting folder approval.'
    }

    $allowRoot = Invoke-Tela $installed @('chat', 'allow-root', '--path', $workspaceDir)
    $allowedRoots = @($allowRoot.roots)
    if ($allowRoot.applied -ne $false -or $allowedRoots.Count -ne 1 -or
        (Split-Path -Leaf ([string]$allowedRoots[0])) -ine $workspaceLeaf -or
        (Get-Content -LiteralPath (Join-Path ([string]$allowedRoots[0]) 'note.txt') -Raw) -cne $workspaceMarker) {
        throw 'chat allow-root did not record the temporary folder as pending.'
    }

    $applyRoots = Invoke-Tela $installed @('chat', 'apply-roots')
    $appliedRoots = @($applyRoots.roots)
    if ($applyRoots.applied -ne $true -or $appliedRoots.Count -ne 1 -or
        (Split-Path -Leaf ([string]$appliedRoots[0])) -ine $workspaceLeaf -or
        (Get-Content -LiteralPath (Join-Path ([string]$appliedRoots[0]) 'note.txt') -Raw) -cne $workspaceMarker) {
        throw 'chat apply-roots did not apply the approved temporary folder.'
    }

    $mcpConfig = Invoke-Tela $installed @('local-mcp', 'config')
    $mcpEntry = $mcpConfig.mcpServers.'tela-local'
    $mcpArgs = @($mcpEntry.args)
    if (-not $mcpEntry -or $mcpEntry.command -ine $installed -or
        $mcpArgs.Count -ne 1 -or $mcpArgs[0] -cne 'local-mcp') {
        throw 'local-mcp config did not return the installed launcher contract.'
    }

    $doctorAfter = Invoke-Tela $installed @('local-mcp', 'doctor')
    if ($doctorAfter.contractVersion -ne 1 -or
        $doctorAfter.permissionMode -cne 'full' -or
        $doctorAfter.installation -cne 'verified' -or
        $doctorAfter.edition -cne $Edition -or
        $doctorAfter.service -cne 'ready' -or
        $doctorAfter.folders -cne 'configured' -or
        $doctorAfter.approvedRootCount -ne 1 -or
        $doctorAfter.folderPolicy -cne 'matched' -or
        $doctorAfter.catalog -cne 'available' -or
        $doctorAfter.capabilityCount -le 0 -or
        $doctorAfter.next -cne 'connect-client' -or
        $doctorAfter.hostConnection -cne 'not-tested' -or
        $doctorAfter.PSObject.Properties['nextAction']) {
        throw 'local-mcp doctor did not report ready local MCP after applying the folder.'
    }

    $probe = Invoke-Tela $installed @('local-mcp', 'probe')
    if ($probe.contractVersion -ne 1 -or
        $probe.transport -cne 'stdio' -or
        $probe.permissionMode -cne 'full' -or
        $probe.connection -cne 'connected' -or
        $probe.discovery -cne 'available' -or
        $probe.stage -cne 'verified' -or
        $probe.toolCount -le 0 -or
        $probe.directToolCount -ne $probe.toolCount -or
        $probe.capabilityCount -ne $probe.toolCount -or
        $probe.readiness.installation -cne 'verified' -or
        $probe.readiness.edition -cne $Edition -or
        $probe.readiness.service -cne 'ready' -or
        $probe.readiness.folderPolicy -cne 'matched' -or
        $probe.readiness.next -cne 'connect-client' -or
        $probe.hostConnection -cne 'not-tested' -or
        $probe.PSObject.Properties['nextAction']) {
        throw 'local-mcp probe did not verify standard stdio MCP discovery.'
    }

    $stopFirstUse = Invoke-Tela $installed @('services', 'stop', 'chat')
    if (-not $stopFirstUse.success -or
        (Get-TelaTask 'TelaChat').State.ToString() -ne 'Ready' -or
        (Get-TelaTask 'TelaGateway').State.ToString() -ne 'Ready') {
        throw 'Could not stop Chat after first-use verification.'
    }

    $firstRemove = Invoke-Tela $source @('uninstall', '--apply', '--remove-data')
    if (-not $firstRemove.applied -or $firstRemove.failedCount -ne 0 -or -not $firstRemove.manifestRemoved) {
        throw 'First-use removal failed.'
    }
    Assert-TelaRemoved
    if ((Test-Path -LiteralPath $ownership) -or (Test-Path -LiteralPath $approvedRoots) -or (Test-Path -LiteralPath $config)) {
        throw 'First-use removal left Tela ownership or configuration files behind.'
    }
    Assert-TelaDataRemoved 'First-use removal'

    if ($Edition -ne 'full') {
        return
    }

    $initial = Install-TelaPackage $baseline
    '{"version":1,"exposure":{"kind":"existing-https","publicUrl":"https://example.test/mcp","localPort":18743,"authentication":"none","allowUnauthenticatedPublicEndpoint":true}}' |
        & $installed configure --stdin --if-missing
    if ($LASTEXITCODE -ne 0) { throw 'Tela setup failed.' }
    $configHash = (Get-FileHash -LiteralPath $config).Hash

    Test-TelaServiceTransition start running Running
    $stopChat = Invoke-Tela $installed @('services', 'stop', 'chat')
    if (-not $stopChat.success -or (Get-TelaTask 'TelaChat').State.ToString() -ne 'Ready') {
        throw 'Could not stop only Chat before upgrading.'
    }
    $beforeTasks = @{}
    foreach ($name in $taskNames) {
        $beforeTasks[$name] = Export-ScheduledTask -TaskPath '\' -TaskName $name
    }
    $plan = Invoke-Tela $source @('upgrade', '--dry-run', '--payload', $package)
    if (-not $plan.recoveryVerified -or $plan.shutdownBlockers -or
        $plan.installId -ne $initial.installId -or $plan.fromVersion -ne $initial.productVersion -or
        $plan.toVersion -eq $plan.fromVersion) {
        throw 'Upgrade review did not identify a recoverable version change.'
    }
    $upgrade = Invoke-Tela $source @('upgrade', '--apply', '--payload', $package)
    $manifest = Get-Content -LiteralPath $ownership -Raw | ConvertFrom-Json
    $resumed = ($upgrade.resumedServices | Sort-Object) -join ','
    if ($upgrade.toVersion -ne $plan.toVersion -or $resumed -ne 'gateway' -or
        $manifest.installId -ne $initial.installId -or $manifest.productVersion -ne $plan.toVersion -or
        (Get-FileHash -LiteralPath $config).Hash -ne $configHash) {
        throw 'Upgrade changed installation identity or configuration, or restored the wrong services.'
    }
    foreach ($name in $taskNames) {
        $expectedState = if ($name -eq 'TelaChat') { 'Ready' } else { 'Running' }
        $task = Get-TelaTask $name
        if (-not $task -or $task.State.ToString() -ne $expectedState -or
            (Export-ScheduledTask -TaskPath '\' -TaskName $name) -cne $beforeTasks[$name]) {
            throw "Upgrade did not preserve the task definition and selected state: $name"
        }
    }
    Test-TelaServiceTransition stop stopped Ready

    Remove-Item -LiteralPath $installed
    $repair = Invoke-Tela $source @('repair', '--apply')
    if ($repair.payload -ne 'repaired' -or
        (Get-FileHash -LiteralPath $source).Hash -ne (Get-FileHash -LiteralPath $installed).Hash) {
        throw 'Package repair did not restore the missing launcher.'
    }

    Test-TelaServiceTransition start running Running
    $remove = Invoke-Tela $source @('uninstall', '--apply')
    if (-not $remove.applied -or $remove.failedCount -ne 0) { throw 'Keep-data removal failed.' }
    Assert-TelaRemoved
    $null = Install-TelaPackage $source
    if ((Get-FileHash -LiteralPath $config).Hash -ne $configHash) { throw 'Reinstall changed the retained configuration.' }

    $remove = Invoke-Tela $source @('uninstall', '--apply', '--remove-data')
    if (-not $remove.applied -or $remove.failedCount -ne 0 -or -not $remove.manifestRemoved) {
        throw 'Full removal failed.'
    }
    Assert-TelaRemoved
    if (Test-Path -LiteralPath $config) { throw 'Full removal kept the Tela configuration.' }
    Assert-TelaDataRemoved 'Full removal'
} finally {
    if (Test-Path -LiteralPath $sentinel) {
        Remove-Item -LiteralPath $sentinel -Force
    }
    if (Test-Path -LiteralPath $workspaceDir) {
        Remove-Item -LiteralPath $workspaceDir -Recurse -Force
    }
}

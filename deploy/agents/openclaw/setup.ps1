<#
.SYNOPSIS
  Builds the OpenClaw workspace for Commons. Safe to run again: each step runs only if its target is missing,
  and nothing the agent wrote is installed or run.

.DESCRIPTION
  Layout under $env:OPENCLAW_AGENT_SPACE (mounted at /workspace in the sandbox):
    commons\     a fresh clone of this repo (branch main); no .env, commons.yaml or .commons\ (they are gitignored)
    ro\<name>\   clones of projects added with -Add
    out\         bundles written by export-branch.ps1
  and beside it, $env:OPENCLAW_AGENT_SPACE-read\ (Stage B): the read agent's own workspace, with read-agent.md as its AGENTS.md

  Trust rule (README "Never on the host"): once the agent has run, everything in the workspace is agent-controlled.
  So this script runs git on the host only on clones it has just created (projects in a staging folder outside the workspace), deletes agent-touched folders from inside
  a container (rm there never follows a link out of the mount), and keeps the project source list outside the
  workspace, in ~/.openclaw, where the agent cannot rewrite it.

.EXAMPLE
  .\setup.ps1                  # create the workspace, the Commons clone, node_modules, the live config
  .\setup.ps1 -Add C:\path\to\repo
  .\setup.ps1 -Refresh repo
  .\setup.ps1 -WhatIf          # print each action, change nothing
#>
[CmdletBinding(SupportsShouldProcess = $true, DefaultParameterSetName = 'Setup')]
param(
    [Parameter(ParameterSetName = 'Add', Mandatory = $true)] [string] $Add,
    [Parameter(ParameterSetName = 'Refresh', Mandatory = $true)] [string] $Refresh
)

$ErrorActionPreference = 'Stop'
$Image = 'commons-openclaw-sandbox:1'
$Origin = 'https://github.com/eyalshub/Foundry.git'

function Stop-Setup([string] $Message) { Write-Host "setup: $Message"; exit 1 }

# Runs a native command; only its exit code decides. PowerShell 5.1 turns any stderr line (an npm or git notice)
# into a terminating error under 'Stop', so stderr is merged into the output with 'Continue' for the call.
function Invoke-Native([string] $File, [string[]] $Arguments) {
    $ErrorActionPreference = 'Continue'
    & $File @Arguments 2>&1 | ForEach-Object { Write-Host "  $_" }
    if ($LASTEXITCODE -ne 0) { Stop-Setup "$File $($Arguments -join ' ') failed with exit $LASTEXITCODE" }
}

if (-not $env:OPENCLAW_AGENT_SPACE) { Stop-Setup 'OPENCLAW_AGENT_SPACE is not set (README "Left for the user", step 3)' }
$Space = $env:OPENCLAW_AGENT_SPACE
$Repo = (& git -C $PSScriptRoot rev-parse --show-toplevel)
if ($LASTEXITCODE -ne 0) { Stop-Setup 'this script must run from inside the Commons repo' }
$Clone = Join-Path $Space 'commons'
$Ro = Join-Path $Space 'ro'
$OpenClawHome = Join-Path $env:USERPROFILE '.openclaw'
$Sources = Join-Path $OpenClawHome 'commons-projects.json'   # name -> source path; outside the workspace on purpose

function Read-Sources {
    if (Test-Path $Sources) { return (Get-Content $Sources -Raw | ConvertFrom-Json) }
    return New-Object PSObject
}

# A fresh copy: --no-local copies objects instead of hardlinking them to the source repo,
# so nothing the agent does to its copy can reach the original.
# core.autocrlf=false: the agent's git runs on Linux; a CRLF checkout (Windows' default) shows it every file as modified.
function New-Clone([string] $Source, [string] $Target, [string[]] $Extra) {
    Invoke-Native 'git' (@('clone', '--quiet', '--no-local', '-c', 'core.autocrlf=false') + $Extra + @($Source, $Target))
}

# Deletes an agent-touched folder from inside a container that sees only the workspace.
function Remove-InWorkspace([string] $Relative) {
    Invoke-Native 'docker' @('run', '--rm', '--network', 'none', '-v', "${Space}:/workspace", $Image, 'rm', '-rf', "/workspace/$Relative")
}

# Clones a project outside the workspace, removes its origin there, then moves it in. Host git never runs in a
# folder the live sandbox can reach, and the move fails if the agent recreated the target in between.
function Copy-ProjectIn([string] $Source, [string] $Name) {
    $staging = Join-Path $OpenClawHome "staging-$Name"
    if (Test-Path $staging) { Stop-Setup "$staging exists from an earlier failed run; delete it and run again" }
    New-Item -ItemType Directory -Force -Path $OpenClawHome | Out-Null
    New-Clone $Source $staging @()
    Invoke-Native 'git' @('-C', $staging, 'remote', 'remove', 'origin')
    $target = Join-Path $Ro $Name
    if (Test-Path $target) { Stop-Setup "$target reappeared before the move (is the sandbox running?); $staging is kept" }
    Move-Item -LiteralPath $staging -Destination $target
}

function Initialize-Workspace {
    foreach ($dir in @($Space, $Ro, (Join-Path $Space 'out'), "$Space-read")) {
        if (Test-Path $dir) { Write-Host "exists: $dir" }
        elseif ($PSCmdlet.ShouldProcess($dir, 'create folder')) { New-Item -ItemType Directory -Path $dir | Out-Null }
    }
    # Stage B: the read agent's instructions; written once, never over what is there (the agent may have changed it)
    $readAgents = Join-Path "$Space-read" 'AGENTS.md'
    if (Test-Path $readAgents) { Write-Host "exists: $readAgents" }
    elseif ($PSCmdlet.ShouldProcess($readAgents, 'copy read-agent.md')) { Copy-Item (Join-Path $PSScriptRoot 'read-agent.md') $readAgents }

    if (Test-Path $Clone) {
        # After an agent run, package.json is the agent's: npm ci with network would run its scripts. So no re-install.
        if (-not (Test-Path (Join-Path $Clone 'node_modules'))) { Stop-Setup "$Clone has no node_modules; delete the clone (in a container) and run setup.ps1 again" }
        Write-Host "exists: $Clone"
    }
    elseif ($PSCmdlet.ShouldProcess($Clone, "clone $Repo (branch main), set origin to GitHub, npm ci in a $Image container")) {
        New-Clone $Repo $Clone @('--branch', 'main')
        Invoke-Native 'git' @('-C', $Clone, 'remote', 'set-url', 'origin', $Origin)
        # npm ci needs the network, so it runs here only, on the clone just made from main; the agent's sandbox never has it.
        Invoke-Native 'docker' @('run', '--rm', '--cap-drop', 'ALL', '-v', "${Clone}:/workspace/commons", '-w', '/workspace/commons', $Image, 'npm', 'ci', '--no-audit', '--no-fund')
    }

    $Live = Join-Path $OpenClawHome 'openclaw.json'
    if (Test-Path $Live) { Write-Host "exists: $Live (live config exists, not touched; compare with deploy/agents/openclaw/openclaw.json)" }
    elseif ($PSCmdlet.ShouldProcess($Live, 'copy the config template')) {
        New-Item -ItemType Directory -Force -Path $OpenClawHome | Out-Null
        Copy-Item (Join-Path $PSScriptRoot 'openclaw.json') $Live
    }
}

function Add-Project([string] $Path) {
    $source = (Resolve-Path $Path).Path
    $top = (& git -C $source rev-parse --show-toplevel 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $top) { Stop-Setup "$source is not a git repo; only git repos can be added (README ""Projects"")" }
    if ((Resolve-Path $top).Path -ne $source) { Stop-Setup "$source is inside a repo, not its top; add $top instead" }
    $name = Split-Path $source -Leaf
    $target = Join-Path $Ro $name
    if (Test-Path $target) { Stop-Setup "$target exists; use -Refresh $name" }
    if ($PSCmdlet.ShouldProcess($target, "clone $source, remove its origin")) {
        Copy-ProjectIn $source $name
        $list = Read-Sources
        $list | Add-Member -NotePropertyName $name -NotePropertyValue $source -Force
        New-Item -ItemType Directory -Force -Path $OpenClawHome | Out-Null
        $list | ConvertTo-Json | Set-Content -Encoding utf8 $Sources
        Write-Host "added: ro/$name. Run: openclaw sandbox recreate --agent main"
    }
}

function Update-Project([string] $Name) {
    $source = (Read-Sources).$Name
    if (-not $source) { Stop-Setup "no project named $Name in $Sources; add it with -Add <path>" }
    $target = Join-Path $Ro $Name
    if ($PSCmdlet.ShouldProcess($target, "delete in a container, clone $source again")) {
        Remove-InWorkspace "ro/$Name"
        Copy-ProjectIn $source $Name
        Write-Host "refreshed: ro/$Name. Run: openclaw sandbox recreate --agent main"
    }
}

switch ($PSCmdlet.ParameterSetName) {
    'Add'     { Add-Project $Add }
    'Refresh' { Update-Project $Refresh }
    default   { Initialize-Workspace }
}

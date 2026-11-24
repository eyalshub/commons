<#
.SYNOPSIS
  Returns an agent branch (agent/openclaw/<topic>) to a Commons checkout as a git bundle, then prints the review checklist.

.DESCRIPTION
  1. Inside a sandbox-image container (network none, read-only root), git bundles the branch from the agent's clone
     into <workspace>\out\. Only that container reads the agent-controlled repo.
  2. On the host, git reads the bundle file only: `bundle verify`, then `fetch` into the target checkout.
     No git process runs inside the agent's clone, so its hooks and config never run on the host.
  3. Prints the diff stat, flags files that can run code on the host (package.json, scripts, test setup),
     and the checklist from README "Taking an agent branch".

.EXAMPLE
  .\export-branch.ps1 fix-typo                 # into the checkout this script lives in
  .\export-branch.ps1 fix-typo -Target D:\scratch\commons
#>
param(
    [Parameter(Mandatory = $true)] [string] $Topic,
    [string] $Target
)

$ErrorActionPreference = 'Stop'
$Image = 'commons-openclaw-sandbox:1'

function Stop-Export([string] $Message) { Write-Host "export: $Message"; exit 1 }

function Invoke-Native([string] $File, [string[]] $Arguments) {
    $ErrorActionPreference = 'Continue'
    & $File @Arguments 2>&1 | ForEach-Object { Write-Host "  $_" }
    if ($LASTEXITCODE -ne 0) { Stop-Export "$File $($Arguments -join ' ') failed with exit $LASTEXITCODE" }
}

if (-not $env:OPENCLAW_AGENT_SPACE) { Stop-Export 'OPENCLAW_AGENT_SPACE is not set' }
if ($Topic -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { Stop-Export "topic '$Topic' must be letters, digits, '.', '_' or '-'" }
if (-not $Target) { $Target = (& git -C $PSScriptRoot rev-parse --show-toplevel) }
$Space = $env:OPENCLAW_AGENT_SPACE
$Branch = "agent/openclaw/$Topic"
$Bundle = Join-Path (Join-Path $Space 'out') "$Topic.bundle"

# 1. Bundle inside the sandbox image, with the same flags as check.ps1's proxy container. safe.directory names the one
#    repo (its owner differs from the container user), not '*'.
Invoke-Native 'docker' @('run', '--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--memory', '1g',
    '-v', "${Space}:/workspace", $Image,
    'git', '-c', 'safe.directory=/workspace/commons', '-C', '/workspace/commons', 'bundle', 'create', "/workspace/out/$Topic.bundle", $Branch)

# 2. On the host, git reads only the bundle file.
Invoke-Native 'git' @('-C', $Target, 'bundle', 'verify', '--quiet', $Bundle)
# fsck rejects malformed agent-made objects (.git / .gitmodules name tricks); '+' lets a rewritten branch replace the last export.
Invoke-Native 'git' @('-C', $Target, '-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', $Bundle, "+${Branch}:${Branch}")

# 3. What changed, and what to read before anything runs.
Write-Host "`nfetched $Branch into $Target`n"
Invoke-Native 'git' @('-C', $Target, 'diff', '--stat', "main...$Branch")
$changed = & git -C $Target diff --name-only "main...$Branch"
$risky = $changed | Where-Object { $_ -match '^(package(-lock)?\.json|\.npmrc|scripts/|\.github/|vitest\.config\.|test/helpers/|tsconfig\.json|deploy/|evals/|\.claude/|\.vscode/|\.husky/|\.gitattributes|\.gitmodules|(.*/)?(CLAUDE|AGENTS)\.md$)' }
foreach ($file in $risky) { Write-Host "FLAG (can run code on the host, or instruct a host agent): $file" }

Write-Host @"

Before anything runs on the host (README "Taking an agent branch"):
  1. Read the whole diff: git diff main...$Branch
  2. Every FLAG line above needs its own reason before step 3.
  3. Only then: npm test, npm run typecheck, npm run check, and the normal review. Nothing merges on the agent's word.
"@

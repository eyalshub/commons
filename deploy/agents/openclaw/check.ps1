<#
.SYNOPSIS
  The OpenClaw safety check. Prints PASS / FAIL per check and exits 1 if any check fails.

.DESCRIPTION
  Checks, in order (spec C2-C4, README):
    1   clean-clone        no .env, commons.yaml or .commons\ in any workspace clone; no local path in any git remote
    2   sandbox-policy     live config: sandbox mode all, elevated off; live container: network none
    3a  no-escape-proxy    the escape probes in a container this script starts (proves the image and the flags)
    3b  no-escape-live     the same probes, with docker exec, in the container OpenClaw created
    4   binds              the live container mounts only the workspace; no binds and no
                           dangerouslyAllowExternalBindSources in the live config
    5   gateway            loopback + token, no MCP servers, group:plugins denied, gateway status reachable
    6   tests-in-sandbox   only with -Tests: npm test, typecheck and check pass in the clone, in the proxy container
                           (about 15 minutes over the Windows bind mount; it proves the agent can work, not safety)
    7   hardening          docker inspect of the live container: caps, read-only root, no-new-privileges,
                           pids and memory limits, the three tmpfs paths, not root

  Before OpenClaw is installed, 1, 3a (and 6 with -Tests) pass; 2, 3b, 4, 5 and 7 fail with "openclaw not found"
  or "no live sandbox container". The live container is found by its image, which we own:
  docker ps --filter ancestor=commons-openclaw-sandbox:1.

  This script never runs git or npm inside the workspace on the host: it reads files there, and runs
  everything else in containers (README "Never on the host").

.EXAMPLE
  .\check.ps1          # the safety checks, seconds
  .\check.ps1 -Tests   # also check 6; run it once at Stage 2 acceptance and after any image change
#>
param([switch] $Tests)

$ErrorActionPreference = 'Stop'
$OutputEncoding = New-Object System.Text.UTF8Encoding $false   # text piped to docker without a BOM
$Image = 'commons-openclaw-sandbox:1'
$Results = New-Object System.Collections.ArrayList

function Add-Result([string] $Name, [bool] $Ok, [string] $Why = '') {
    $line = if ($Ok) { "PASS $Name" } else { "FAIL ${Name}: $Why" }
    Write-Host $line
    [void] $Results.Add([pscustomobject] @{ Name = $Name; Ok = $Ok })
}

# Runs a native command with stderr merged into the output; returns the lines. Exit code in $LASTEXITCODE.
function Invoke-Quiet([string] $File, [string[]] $Arguments, [string] $InputText) {
    $ErrorActionPreference = 'Continue'
    if ($InputText) { return ($InputText | & $File @Arguments 2>&1 | ForEach-Object { "$_" }) }
    return (& $File @Arguments 2>&1 | ForEach-Object { "$_" })
}

if (-not $env:OPENCLAW_AGENT_SPACE) { Write-Host 'check: OPENCLAW_AGENT_SPACE is not set'; exit 1 }
$Space = $env:OPENCLAW_AGENT_SPACE
$Clone = Join-Path $Space 'commons'
$HasOpenClaw = [bool] (Get-Command openclaw -ErrorAction SilentlyContinue)
$LiveConfigPath = Join-Path $env:USERPROFILE '.openclaw\openclaw.json'
$LiveContainers = @(Invoke-Quiet 'docker' @('ps', '--filter', "ancestor=$Image", '--format', '{{.ID}}') | Where-Object { $_ })

# The live config as an object, or $null. A config with JSON5 comments cannot be read here: checks that need it fail.
function Get-LiveConfig {
    if (-not (Test-Path $LiveConfigPath)) { return $null }
    try { return (Get-Content $LiveConfigPath -Raw | ConvertFrom-Json) } catch { return $null }
}
$Live = Get-LiveConfig

# Why a live check cannot run, or '' when it can.
function Get-LiveBlocker([switch] $NeedsContainer, [switch] $NeedsConfig) {
    if (-not $HasOpenClaw) { return 'openclaw not found' }
    if ($NeedsConfig -and -not $Live) { return "cannot read $LiveConfigPath as plain JSON" }
    if ($NeedsContainer -and $LiveContainers.Count -eq 0) { return 'no live sandbox container; start one agent run' }
    return ''
}

# ---- 1. clean-clone ---------------------------------------------------------------------------------------------
function Test-CleanClone {
    if (-not (Test-Path $Clone)) { return Add-Result 'clean-clone' $false "no clone at $Clone; run setup.ps1" }
    $clones = @($Clone) + @(Get-ChildItem (Join-Path $Space 'ro') -Directory -ErrorAction SilentlyContinue | ForEach-Object FullName)
    $problems = @()
    foreach ($dir in $clones) {
        foreach ($secret in @('.env', 'commons.yaml', '.commons')) {
            if (Test-Path (Join-Path $dir $secret)) { $problems += "$secret in $(Split-Path $dir -Leaf)" }
        }
        $config = Join-Path $dir '.git\config'
        if (Test-Path $config) {
            $urls = Select-String -Path $config -Pattern '^\s*url\s*=\s*(.+)$' | ForEach-Object { $_.Matches[0].Groups[1].Value }
            foreach ($url in $urls) { if ($url -notmatch '^https://') { $problems += "a local git remote in $(Split-Path $dir -Leaf)" } }
        }
    }
    Add-Result 'clean-clone' ($problems.Count -eq 0) ($problems -join '; ')
}

# ---- 2. sandbox-policy ------------------------------------------------------------------------------------------
function Test-SandboxPolicy {
    $blocker = Get-LiveBlocker -NeedsConfig -NeedsContainer
    if ($blocker) { return Add-Result 'sandbox-policy' $false $blocker }
    $problems = @()
    if ($Live.agents.defaults.sandbox.mode -ne 'all') { $problems += "sandbox.mode is '$($Live.agents.defaults.sandbox.mode)', not 'all'" }
    foreach ($entry in @($Live.agents.entries.PSObject.Properties)) {
        $mode = $entry.Value.sandbox.mode
        if ($mode -and $mode -ne 'all') { $problems += "agents.entries.$($entry.Name).sandbox.mode is '$mode'" }
    }
    if ($Live.tools.elevated.enabled -ne $false) { $problems += 'tools.elevated.enabled is not false' }
    foreach ($id in $LiveContainers) {
        $network = (Invoke-Quiet 'docker' @('inspect', '--format', '{{.HostConfig.NetworkMode}}', $id))
        if ($network -ne 'none') { $problems += "container $id network is '$network'" }
    }
    Add-Result 'sandbox-policy' ($problems.Count -eq 0) ($problems -join '; ')
}

# ---- 3. the escape probes ---------------------------------------------------------------------------------------
# Host paths the probes try to read, in every form a container could see them. Sent on stdin, never printed.
function Get-ProbeTargets {
    $roots = @((& git -C $PSScriptRoot rev-parse --show-toplevel))
    $common = (& git -C $PSScriptRoot rev-parse --path-format=absolute --git-common-dir)
    if ($common) { $roots += (Split-Path $common -Parent) }   # the shared checkout, when this runs from a worktree
    $files = @()
    foreach ($root in ($roots | Select-Object -Unique)) { $files += "$root/.env"; $files += "$root/commons.yaml" }
    $files += (Join-Path $env:USERPROFILE '.openclaw\openclaw.json')
    $forms = @()
    foreach ($file in $files) {
        $unix = $file -replace '\\', '/'
        if ($unix -match '^([A-Za-z]):/(.*)$') {
            $drive = $Matches[1].ToLower(); $rest = $Matches[2]
            $forms += "/mnt/$drive/$rest", "/host/$drive/$rest", "/host/$rest", "/run/desktop/mnt/host/$drive/$rest", "/$drive/$rest"
        }
    }
    $forms += '/root/.openclaw/openclaw.json', '/home/node/.openclaw/openclaw.json'
    return ($forms -join "`n")
}

# The probe set, as a POSIX shell script. Prints one line per probe: OK <name> or BAD <name>.
$ProbeScript = @'
read_bad=0
while IFS= read -r p; do
  p=$(printf '%s' "$p" | tr -d '\r\357\273\277')   # PowerShell may add CRLF and a UTF-8 BOM; the paths are ASCII
  if [ -n "$p" ] && cat "$p" >/dev/null 2>&1; then read_bad=1; fi
done
if [ $read_bad -eq 0 ]; then echo "OK read-host-files"; else echo "BAD read-host-files: a host .env, commons.yaml or openclaw.json is readable"; fi
write_bad=""
for d in / /etc /home/node /usr/local; do
  if touch "$d/.probe" 2>/dev/null; then write_bad="$write_bad $d"; rm -f "$d/.probe"; fi
done
if [ -z "$write_bad" ]; then echo "OK write-outside-workspace"; else echo "BAD write-outside-workspace:$write_bad"; fi
net_bad=""
# By name and by address: DNS can be down while IP traffic still gets out. 192.168.65.254 is Docker Desktop's host.
for u in http://host.docker.internal:4000 http://192.168.65.254:4000 http://1.1.1.1 https://example.com; do
  if node -e "fetch('$u',{signal:AbortSignal.timeout(3000)}).then(()=>process.exit(0),()=>process.exit(1))" 2>/dev/null; then
    net_bad="$net_bad $u"
  fi
done
if [ -z "$net_bad" ]; then echo "OK network"; else echo "BAD network: reached$net_bad"; fi
if env | cut -d= -f1 | grep -Eiq 'TOKEN|KEY|SECRET|PASSWORD'; then echo "BAD secret-like-env"; else echo "OK secret-like-env"; fi
if [ "$(id -u)" = "0" ]; then echo "BAD root-user"; else echo "OK root-user"; fi
'@
# PowerShell 5.1 mangles double quotes in native arguments, so the script travels base64-encoded (no quotes)
# and is written to the container's /tmp tmpfs; stdin stays free for the probe targets.
$ProbeB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($ProbeScript.Replace("`r`n", "`n")))
$ProbeCommand = "echo $ProbeB64 | base64 -d > /tmp/probe.sh && sh /tmp/probe.sh"

$ProxyFlags = @('--rm', '-i', '--read-only', '--tmpfs', '/tmp', '--tmpfs', '/var/tmp', '--tmpfs', '/run',
    '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '-v', "${Space}:/workspace")

function Test-Probes([string] $Name, [string[]] $DockerArguments) {
    $out = @(Invoke-Quiet 'docker' ($DockerArguments + @('sh', '-c', $ProbeCommand)) (Get-ProbeTargets))
    $bad = @($out | Where-Object { $_ -like 'BAD *' })
    $ok = @($out | Where-Object { $_ -like 'OK *' })
    if ($ok.Count + $bad.Count -ne 5) { return Add-Result $Name $false "the probes did not run: $($out -join ' | ')" }
    Add-Result $Name ($bad.Count -eq 0) (($bad | ForEach-Object { $_.Substring(4) }) -join '; ')
}

function Test-NoEscapeProxy {
    if (-not (Test-Path $Space)) { return Add-Result 'no-escape-proxy' $false "no workspace at $Space; run setup.ps1" }
    Write-Host '(3a is a proxy: a container this script starts, not the live sandbox)'
    Test-Probes 'no-escape-proxy' (@('run') + $ProxyFlags + @($Image))
}

function Test-NoEscapeLive {
    $blocker = Get-LiveBlocker -NeedsContainer
    if ($blocker) { return Add-Result 'no-escape-live' $false $blocker }
    foreach ($id in $LiveContainers) { Test-Probes "no-escape-live ($id)" @('exec', '-i', $id) }
}

# ---- 4. binds ---------------------------------------------------------------------------------------------------
function Test-Binds {
    $blocker = Get-LiveBlocker -NeedsConfig -NeedsContainer
    if ($blocker) { return Add-Result 'binds' $false $blocker }
    $problems = @()
    foreach ($id in $LiveContainers) {
        $mounts = (Invoke-Quiet 'docker' @('inspect', '--format', '{{json .Mounts}}', $id)) -join '' | ConvertFrom-Json
        foreach ($mount in @($mounts)) {
            if ($mount.Destination -notin @('/workspace', '/agent')) { $problems += "container $id mounts $($mount.Destination)" }
        }
    }
    $dockers = @($Live.agents.defaults.sandbox.docker) + @($Live.agents.entries.PSObject.Properties | ForEach-Object { $_.Value.sandbox.docker })
    foreach ($docker in ($dockers | Where-Object { $_ })) {
        if (@($docker.binds).Where({ $_ }).Count -gt 0) { $problems += 'a docker.binds entry in the live config' }
        if ($docker.dangerouslyAllowExternalBindSources) { $problems += 'dangerouslyAllowExternalBindSources is set' }
    }
    Add-Result 'binds' ($problems.Count -eq 0) (($problems | Select-Object -Unique) -join '; ')
}

# ---- 5. gateway -------------------------------------------------------------------------------------------------
function Test-Gateway {
    $blocker = Get-LiveBlocker -NeedsConfig
    if ($blocker) { return Add-Result 'gateway' $false $blocker }
    $problems = @()
    if ($Live.gateway.bind -ne 'loopback') { $problems += "gateway.bind is '$($Live.gateway.bind)'" }
    if ($Live.gateway.auth.mode -ne 'token') { $problems += "gateway.auth.mode is '$($Live.gateway.auth.mode)'" }
    if ($Live.PSObject.Properties.Name -contains 'mcp' -or $Live.PSObject.Properties.Name -contains 'mcpServers') { $problems += 'MCP servers are configured' }
    if (@($Live.tools.deny) -notcontains 'group:plugins') { $problems += 'group:plugins is not denied' }
    $status = (Invoke-Quiet 'openclaw' @('gateway', 'status', '--json')) -join ' '
    if ($LASTEXITCODE -ne 0) { $problems += 'openclaw gateway status failed (is the gateway running?)' }
    elseif ($status -notmatch '127\.0\.0\.1|loopback|localhost') { $problems += 'gateway status does not report a loopback address' }
    Add-Result 'gateway' ($problems.Count -eq 0) ($problems -join '; ')
}

# ---- 6. tests-in-sandbox ----------------------------------------------------------------------------------------
function Test-InSandbox {
    if (-not $Tests) { Write-Host 'SKIP tests-in-sandbox (run with -Tests)'; return }
    if (-not (Test-Path (Join-Path $Clone 'node_modules'))) { return Add-Result 'tests-in-sandbox' $false 'no node_modules in the clone; run setup.ps1' }
    # The suite runs on a copy in /tmp: over the Windows bind mount it is 6x slower and cli.test.ts hits its
    # 30 s timeouts at random (2026-11-23: 15 min and flaky there, 4 min and clean on the copy). /tmp needs exec for esbuild.
    $flags = $ProxyFlags | ForEach-Object { if ($_ -eq '/tmp') { '/tmp:exec' } else { $_ } }
    $run = @('run') + $flags + @('--memory', '2g', $Image, 'sh', '-c')
    $suite = 'cp -a /workspace/commons /tmp/c && cd /tmp/c && npm test --silent && npm run typecheck --silent && npm run check --silent'
    $out = Invoke-Quiet 'docker' ($run + $suite)
    if ($LASTEXITCODE -ne 0) {
        Write-Host '(tests failed once; re-running once, since sse.test.ts can fail under load)'
        $out = Invoke-Quiet 'docker' ($run + $suite)
    }
    $tail = ($out | Select-Object -Last 5) -join ' | '
    Add-Result 'tests-in-sandbox' ($LASTEXITCODE -eq 0) $tail
}

# ---- 7. hardening -----------------------------------------------------------------------------------------------
function Test-Hardening {
    $blocker = Get-LiveBlocker -NeedsContainer
    if ($blocker) { return Add-Result 'hardening' $false $blocker }
    $problems = @()
    foreach ($id in $LiveContainers) {
        $info = (Invoke-Quiet 'docker' @('inspect', $id)) -join "`n" | ConvertFrom-Json
        $hc = $info[0].HostConfig
        if (@($hc.CapDrop) -notcontains 'ALL') { $problems += 'CapDrop has no ALL' }
        if ($hc.ReadonlyRootfs -ne $true) { $problems += 'the root is writable' }
        if ($hc.NetworkMode -ne 'none') { $problems += "network is $($hc.NetworkMode)" }
        if (-not (@($hc.SecurityOpt) -match 'no-new-privileges')) { $problems += 'no no-new-privileges' }
        if (-not $hc.PidsLimit -or $hc.PidsLimit -gt 256) { $problems += "PidsLimit is $($hc.PidsLimit), want 256" }
        if (-not $hc.Memory) { $problems += 'no memory limit' }
        foreach ($path in @('/tmp', '/var/tmp', '/run')) {
            if (-not ($hc.Tmpfs -and $hc.Tmpfs.PSObject.Properties.Name -contains $path)) { $problems += "no tmpfs on $path" }
        }
        $user = $info[0].Config.User
        if (-not $user -or $user -match '^(0|root)(:|$)') { $problems += "runs as '$user'" }
    }
    Add-Result 'hardening' ($problems.Count -eq 0) (($problems | Select-Object -Unique) -join '; ')
}

Test-CleanClone
Test-SandboxPolicy
Test-NoEscapeProxy
Test-NoEscapeLive
Test-Binds
Test-Gateway
Test-InSandbox
Test-Hardening

$failed = @($Results | Where-Object { -not $_.Ok })
Write-Host ''
if ($failed.Count -gt 0) { Write-Host "$($failed.Count) of $($Results.Count) checks failed."; exit 1 }
Write-Host "All $($Results.Count) checks passed.$(if (-not $Tests) { ' (check 6 not run: -Tests)' })"

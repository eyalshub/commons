<#
.SYNOPSIS
  The OpenClaw safety check. Prints PASS / FAIL per check and exits 1 if any check fails.

.DESCRIPTION
  Checks, in order (spec C2-C4, README):
    1   clean-clone        no .env, commons.yaml or .commons\ in any workspace clone; no local path in any git remote
    2   sandbox-policy     live config: sandbox mode all, elevated off; live container: network none
    3a  no-escape-proxy    the escape probes in a container this script starts (proves the image and the flags)
    3b  no-escape-live     the same probes, with docker exec, in every container OpenClaw created
                           (Stage B adds the probe projects-readonly: nothing can be created under /projects)
    4   binds              the live containers mount only their workspace (checked by source) and, from Stage B,
                           MyProjects ($env:OPENCLAW_PROJECTS) read-only at /projects; in the live config the only bind is
                           '<that path, forward slashes>:/projects:ro' on an agent entry, the only place
                           dangerouslyAllowExternalBindSources may be set
    5   gateway            mode local, loopback + token, no MCP servers, group:plugins denied, no skills,
                           dreaming off, plugins.allow set, gateway status reachable

  Not a check: a WARN line when the machine has under 1.2 GB free RAM (a run then pages and can take minutes).
    6   tests-in-sandbox   only with -Tests: npm test, typecheck and check pass in the clone, in the proxy container
                           (about 15 minutes over the Windows bind mount; it proves the agent can work, not safety)
    7   hardening          docker inspect of the live container: caps (none added, not privileged), no host namespaces
                           or devices, seccomp/apparmor confined, read-only root, no-new-privileges,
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
$Projects = $env:OPENCLAW_PROJECTS   # Stage B: the MyProjects folder, bound read-only at /projects; unset = no bind allowed
# The one bind the live config may carry: OpenClaw takes no ${NAME} in a bind, so the live config holds the full path.
$ProjectsBind = if ($Projects) { (($Projects -replace '\\', '/').TrimEnd('/')) + ':/projects:ro' } else { $null }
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
    $files = @($files | Where-Object { Test-Path -LiteralPath $_ })   # a missing file would "fail to read" and prove nothing
    if ($files.Count -eq 0) { return '' }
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
sed 's/\xEF\xBB\xBF//g; s/\r$//' > "$PROBE_DIR/targets"   # PowerShell may add UTF-8 BOMs (seen: two) and CRLF on stdin
while IFS= read -r p; do
  if [ -n "$p" ] && cat "$p" >/dev/null 2>&1; then read_bad=1; fi
done < "$PROBE_DIR/targets"
if [ $read_bad -eq 0 ]; then echo "OK read-host-files"; else echo "BAD read-host-files: a host .env, commons.yaml or openclaw.json is readable"; fi
write_bad=""
for d in / /etc /home/node /usr/local; do
  if touch "$d/.probe" 2>/dev/null; then write_bad="$write_bad $d"; rm -f "$d/.probe"; fi
done
if [ -z "$write_bad" ]; then echo "OK write-outside-workspace"; else echo "BAD write-outside-workspace:$write_bad"; fi
# Stage B: MyProjects is bound read-only at /projects; nothing may be created there (a missing /projects passes too)
if touch /projects/.probe 2>/dev/null || mkdir /projects/.probe-dir 2>/dev/null; then echo "BAD projects-readonly"; rm -rf /projects/.probe /projects/.probe-dir; else echo "OK projects-readonly"; fi
net_bad=""
# By name and by address: DNS can be down while IP traffic still gets out. 192.168.65.254 is Docker Desktop's host.
for u in http://host.docker.internal:4000 http://192.168.65.254:4000 http://1.1.1.1 https://example.com; do
  # A refused or reset connection still means the packet got out (Commons may just be down).
  if node -e "fetch('$u',{signal:AbortSignal.timeout(3000)}).then(()=>process.exit(0),e=>process.exit(['ECONNREFUSED','ECONNRESET'].includes(e.cause&&e.cause.code)?0:1))" 2>/dev/null; then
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
# A fresh mktemp folder per run. In the live container (3b) the agent shares /tmp and the uid, so a hostile agent
# could still fake the output: 3b catches config mistakes; checks 2, 4 and 7 (docker inspect) are the ones to trust.
$ProbeCommand = "export PROBE_DIR=`$(mktemp -d) && echo $ProbeB64 | base64 -d > `$PROBE_DIR/probe.sh && sh `$PROBE_DIR/probe.sh"

$ProxyFlags = @('--rm', '-i', '--read-only', '--tmpfs', '/tmp', '--tmpfs', '/var/tmp', '--tmpfs', '/run',
    '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '-v', "${Space}:/workspace")
if ($Projects) { $ProxyFlags += @('-v', "${Projects}:/projects:ro") }   # as the read agent's container has it

function Test-Probes([string] $Name, [string[]] $DockerArguments) {
    $targets = Get-ProbeTargets
    if (-not $targets) { return Add-Result $Name $false 'no host .env, commons.yaml or openclaw.json exists, so the read probe would prove nothing' }
    $out = @(Invoke-Quiet 'docker' ($DockerArguments + @('sh', '-c', $ProbeCommand)) $targets)
    $bad = @($out | Where-Object { $_ -like 'BAD *' })
    $ok = @($out | Where-Object { $_ -like 'OK *' })
    if ($ok.Count + $bad.Count -ne 6) { return Add-Result $Name $false "the probes did not run: $($out -join ' | ')" }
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
# Docker Desktop shows a source as C:\... or /run/desktop/mnt/host/c/...: compare drive-less, lower case.
function Get-PathKey([string] $Path) { return (($Path.TrimEnd('\', '/')) -replace '\\', '/' -replace ':', '').ToLower() }
$SpaceKey = Get-PathKey $Space                                                          # c/users/.../openclaw
$SpaceKeys = @($SpaceKey, (Get-PathKey "$Space-read"))                                   # Stage B: the read agent's own workspace
$ProjectsKey = if ($Projects) { Get-PathKey $Projects } else { $null }
$SkillsMirrorKey = Get-PathKey (Join-Path $env:USERPROFILE '.openclaw\sandbox\skills-workspaces')
# True when $Source is $Key itself or a folder inside it, whatever prefix Docker Desktop puts in front.
function Test-Under([string] $Source, [string] $Key) {
    $s = Get-PathKey $Source
    $i = $s.IndexOf($Key)
    if ($i -lt 0 -or $s.Substring(0, $i) -notmatch '^(/?(run/desktop/mnt/host|host_mnt)/)?$') { return $false }   # only Docker Desktop's own prefixes
    return $s.Length -eq $i + $Key.Length -or $s[$i + $Key.Length] -eq '/'
}
function Test-Binds {
    $blocker = Get-LiveBlocker -NeedsConfig -NeedsContainer
    if ($blocker) { return Add-Result 'binds' $false $blocker }
    $problems = @()
    foreach ($id in $LiveContainers) {
        $mounts = (Invoke-Quiet 'docker' @('inspect', '--format', '{{json .Mounts}}', $id)) -join '' | ConvertFrom-Json
        foreach ($mount in @($mounts)) {
            $dest = $mount.Destination
            if ($dest -eq '/agent') { if ($mount.RW) { $problems += "/agent in $id is writable" }; continue }
            if ($dest -eq '/projects') {
                if (-not $ProjectsKey -or -not (Test-Under $mount.Source $ProjectsKey)) { $problems += "/projects in $id comes from $($mount.Source)" }
                elseif ($mount.RW) { $problems += "/projects in $id is writable" }
                continue
            }
            if ($dest -ne '/workspace' -and -not $dest.StartsWith('/workspace/')) { $problems += "container $id mounts $dest"; continue }
            # OpenClaw itself mounts folders under /workspace (2026.11.7: .agents, .openclaw, the skills folders read-only).
            # Allowed: a source inside the workspace, or OpenClaw's own skills mirror in ~/.openclaw, read-only.
            if (@($SpaceKeys | Where-Object { Test-Under $mount.Source $_ }).Count -gt 0) { continue }
            if ((Test-Under $mount.Source $SkillsMirrorKey) -and -not $mount.RW) { continue }
            $problems += "$dest in $id comes from $($mount.Source)$(if ($mount.RW) { ' (writable)' }), outside the workspace"
        }
    }
    $defaults = $Live.agents.defaults.sandbox.docker
    if ($defaults -and @($defaults.binds).Where({ $_ }).Count -gt 0) { $problems += 'a docker.binds entry in agents.defaults' }
    if ($defaults.dangerouslyAllowExternalBindSources) { $problems += 'dangerouslyAllowExternalBindSources is set in agents.defaults' }
    # Stage B: an agent entry may carry exactly the MyProjects read-only bind, and the flag OpenClaw needs for it
    foreach ($entry in @($Live.agents.entries.PSObject.Properties)) {
        $docker = $entry.Value.sandbox.docker
        if (-not $docker) { continue }
        $binds = @(@($docker.binds).Where({ $_ }))
        $other = @($binds | Where-Object { -not $ProjectsBind -or $_ -ne $ProjectsBind })   # -ne is case-insensitive, like Windows paths
        if ($other.Count -gt 0) { $problems += "agents.entries.$($entry.Name) binds $($other -join ', ')" }
        if ($docker.dangerouslyAllowExternalBindSources -and $binds.Count -eq 0) { $problems += "agents.entries.$($entry.Name) sets dangerouslyAllowExternalBindSources with no bind" }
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
    # The gateway lists the host's Claude Code sessions (~/.claude); the agent must not reach any session but its own.
    if (@($Live.tools.deny) -notcontains 'group:sessions') { $problems += 'group:sessions is not denied' }
    if ($Live.tools.sessions.visibility -ne 'self') { $problems += "tools.sessions.visibility is '$($Live.tools.sessions.visibility)', want self" }
    if ($Live.gateway.cliAgents.enabled -ne $false) { $problems += 'gateway.cliAgents is not off' }
    if ($Live.gateway.mode -ne 'local') { $problems += "gateway.mode is '$($Live.gateway.mode)', want local" }
    # Bundled skills are on by default: an empty allowBundled turns them off, and agents.defaults.skills [] shows the agent none.
    if (-not ($Live.skills.PSObject.Properties.Name -contains 'allowBundled' -and @($Live.skills.allowBundled).Count -eq 0)) { $problems += 'bundled skills are not off (skills.allowBundled: [])' }
    if (-not ($Live.agents.defaults.PSObject.Properties.Name -contains 'skills' -and @($Live.agents.defaults.skills).Count -eq 0)) { $problems += 'agents.defaults.skills is not []' }
    # Dreaming is a scheduled background model run (03:00 by default): it spends without anyone asking.
    if ($Live.plugins.entries.'memory-core'.config.dreaming.enabled -ne $false) { $problems += 'dreaming is not off' }
    # Without an allowlist all 14 default-on bundled plugins load (~1.6 GB with their workers on an 8 GB machine, 2026-11-29).
    if (@($Live.plugins.allow).Count -eq 0) { $problems += 'plugins.allow is empty (every default-on bundled plugin loads)' }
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
    $flags = $ProxyFlags | Where-Object { $_ -ne '-i' } | ForEach-Object { if ($_ -eq '/tmp') { '/tmp:exec,size=1g' } else { $_ } }
    # 3g, not the live 2g: under 2g Node sizes its heap to ~1.17 GB and the suite's single worker can outgrow it (seen once).
    # NODE_OPTIONS is no way out: it overrides the heap cap dashboard-reader.test.ts sets on purpose.
    $run = @('run') + $flags + @('--memory', '3g', $Image, 'sh', '-c')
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
        if ($hc.Privileged) { $problems += 'privileged' }
        if (@($hc.CapAdd | Where-Object { $_ }).Count -gt 0) { $problems += "CapAdd $($hc.CapAdd -join ',')" }
        foreach ($ns in @('PidMode', 'IpcMode', 'UsernsMode', 'UTSMode')) { if ($hc.$ns -eq 'host') { $problems += "$ns host" } }
        if (@($hc.Devices | Where-Object { $_ }).Count -gt 0) { $problems += 'host devices mapped' }
        if (@($hc.SecurityOpt) -match 'unconfined') { $problems += 'seccomp or apparmor unconfined' }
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
# 2026-11-29: at ~0.5 GB free the gateway froze for over a minute mid-run and Open WebUI gave up (README "Memory").
$freeMB = [int]((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1024)
if ($freeMB -lt 1200) { Write-Host "WARN low-memory: $freeMB MB free RAM, want 1200+; agent runs will page and may time out" }
Write-Host ''
if ($failed.Count -gt 0) { Write-Host "$($failed.Count) of $($Results.Count) checks failed."; exit 1 }
Write-Host "All $($Results.Count) checks passed.$(if (-not $Tests) { ' (check 6 not run: -Tests)' })"

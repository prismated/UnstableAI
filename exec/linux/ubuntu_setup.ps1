# Creates the "UnstableAI-Ubuntu" Linux (WSL 2) that lives only in exec\linux\ubuntu\ - started by ubuntu_setup.bat.
#  - Ubuntu 24.04, the official WSL image from releases.ubuntu.com, imported into exec\linux\ubuntu\ext4.vhdx
#  - user "uai" (no password needed for sudo), Windows' PATH kept out, systemd off (starts faster)
#  - the libraries the Linux UnstableAI and its build need
#  - a brand-new ComfyUI in /home/uai/ComfyUI with its own venv and PyTorch for your GPU (CUDA from the
#    Windows NVIDIA driver - WSL passes the GPU through; nothing is installed for it in Linux)
# Running it again only adds what is missing. ubuntu_remove.bat deletes the whole Linux again.
param([switch]$NoComfyUI)
$ErrorActionPreference = 'Continue'      # native wsl.exe calls are checked through $LASTEXITCODE
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$env:WSL_UTF8 = '1'          # wsl.exe messages in readable UTF-8 instead of UTF-16
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Name = 'UnstableAI-Ubuntu'
$Dir  = Join-Path $Here 'ubuntu'
function Say($m)  { Write-Host "[ubuntu] $m" -ForegroundColor Cyan }
function Fail($m) { Write-Host "[ubuntu] $m" -ForegroundColor Red; exit 1 }

# --- WSL itself ---------------------------------------------------------------------------------------------
& wsl.exe --status *> $null
if ($LASTEXITCODE -ne 0) {
    Say 'WSL is not installed. Installing it (Windows asks for administrator rights) ...'
    Start-Process wsl.exe -ArgumentList '--install', '--no-distribution' -Verb RunAs -Wait
    Say 'WSL installed. Restart Windows, then run ubuntu_setup.bat again.'
    exit 2
}

# --- the distro -----------------------------------------------------------------------------------------------
& wsl.exe -d $Name -u root -- true *> $null
if ($LASTEXITCODE -ne 0) {
    Say "creating $Name in $Dir ..."
    New-Item -ItemType Directory -Force -Path $Dir | Out-Null
    # the official WSL image of the newest Ubuntu 24.04 point release (ubuntu-24.04.x-wsl-amd64.wsl, a packed root file system)
    $base = 'https://releases.ubuntu.com/noble'
    try { $sums = (Invoke-WebRequest "$base/SHA256SUMS" -UseBasicParsing -ErrorAction Stop).Content }
    catch { $sums = '' }
    if ($sums -is [byte[]]) { $sums = [Text.Encoding]::ASCII.GetString($sums) }
    $cands = foreach ($line in ($sums -split "`n")) {
        if ($line.Trim() -match '^([0-9a-fA-F]{64})\s+\*?(ubuntu-([0-9.]+)-wsl-amd64\.wsl)$') {
            [pscustomobject]@{ Hash = $Matches[1]; File = $Matches[2]; Ver = [version]$Matches[3] }
        }
    }
    $pick = $cands | Sort-Object Ver -Descending | Select-Object -First 1
    if (-not $pick) {      # not in the checksum list: take the name from the folder's page (then no checksum check)
        try { $page = (Invoke-WebRequest "$base/" -UseBasicParsing -ErrorAction Stop).Content } catch { $page = '' }
        $names = [regex]::Matches($page, 'ubuntu-([0-9.]+)-wsl-amd64\.wsl') | ForEach-Object {
            [pscustomobject]@{ Hash = $null; File = $_.Value; Ver = [version]$_.Groups[1].Value } }
        $pick = $names | Sort-Object Ver -Descending | Select-Object -First 1
    }
    if (-not $pick) { Fail "no Ubuntu WSL image found at $base" }
    $tar = Join-Path $Dir $pick.File
    $good = { (Test-Path $tar) -and (-not $pick.Hash -or (Get-FileHash $tar -Algorithm SHA256).Hash -eq $pick.Hash.ToUpper()) }
    if (-not (& $good)) {
        Say "downloading $($pick.File) (about 370 MB) ..."
        & curl.exe -L --fail -o $tar "$base/$($pick.File)"
        if ($LASTEXITCODE -ne 0) { Fail 'download failed' }
        if (-not (& $good)) { Remove-Item $tar -Force; Fail 'the download is damaged (checksum) - run again' }
    }
    $import = {
        param($file)
        $out = & wsl.exe --import $Name $Dir $file --version 2 2>&1 | Out-String
        $script:importOut = $out.Trim()
        if ($script:importOut) { Write-Host $script:importOut }
        return ($LASTEXITCODE -eq 0)
    }
    Say 'importing ...'
    $ok = & $import $tar
    if (-not $ok -and $importOut -match 'Virtual Machine Platform|virtuali[sz]ation|HCS_E_|0x80370102|0x8004032d') {
        Say 'WSL 2 needs the Virtual Machine Platform. Turning it on (Windows asks for administrator rights) ...'
        Start-Process wsl.exe -ArgumentList '--install', '--no-distribution' -Verb RunAs -Wait
        Say 'Restart Windows, then run ubuntu_setup.bat again. (If it still fails: turn on virtualization (VT-x / SVM) in the BIOS.)'
        exit 2
    }
    if (-not $ok) {
        Say 'updating WSL (Windows asks for administrator rights) ...'
        Start-Process wsl.exe -ArgumentList '--update' -Verb RunAs -Wait
        & wsl.exe --shutdown *> $null
        $ok = & $import $tar
    }
    if (-not $ok) {   # an older WSL reads only a plain .tar: unpack the gzip layer and try once more
        Say 'trying again with a plain .tar ...'
        $plain = [IO.Path]::ChangeExtension($tar, '.tar')
        try {
            $in = [IO.File]::OpenRead($tar); $gz = New-Object IO.Compression.GZipStream($in, [IO.Compression.CompressionMode]::Decompress)
            $outf = [IO.File]::Create($plain); $gz.CopyTo($outf); $outf.Close(); $gz.Close(); $in.Close()
            $ok = & $import $plain
        } catch { Write-Host $_.Exception.Message }
        Remove-Item $plain -Force -ErrorAction SilentlyContinue
    }
    if (-not $ok) { Fail 'wsl --import failed - the lines above say why. Send them to me, or try: wsl --update (as administrator)' }
    Remove-Item $tar -Force
    # a disk file that shrinks again when files (models) are deleted - newer WSL only
    & wsl.exe --manage $Name --set-sparse true *> $null
}

# --- inside: user, libraries, ComfyUI ------------------------------------------------------------------------
Say 'setting up Linux (user, libraries) ...'
& wsl.exe -d $Name -u root --cd $Here -- bash ./ubuntu_provision.sh
if ($LASTEXITCODE -ne 0) { Fail 'the Linux setup failed - see above' }
& wsl.exe --terminate $Name *> $null          # so the default user from /etc/wsl.conf applies

if (-not $NoComfyUI) {
    Say 'installing ComfyUI in Linux (PyTorch is a few GB) ...'
    & wsl.exe -d $Name -u uai --cd $Here -- bash ./ubuntu_comfyui.sh
    if ($LASTEXITCODE -ne 0) { Fail 'the ComfyUI install failed - see above (run ubuntu_setup.bat again to retry)' }
}

Say 'done.'
Say '  build_linux_wsl.bat  builds the Linux UnstableAI in it'
Say '  ubuntu_run.bat       starts the newest Linux build there (its window opens on this desktop)'
Say '  ubuntu_shell.bat     a Linux terminal;   ubuntu_remove.bat  deletes the whole Linux again'

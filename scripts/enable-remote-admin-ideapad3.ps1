# Askar Supermarket ERP - Lenovo IdeaPad 3 Remote Admin Setup (OpenSSH + Tailscale)
# Run as Administrator on the Lenovo IdeaPad 3 Master Server.

param(
    [string]$AuthorizedKey = "",
    [switch]$SkipServerRestart
)

$ErrorActionPreference = "Stop"

Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "  ASKAR POS - REMOTE ADMIN SETUP (TAILSCALE + SSH)   " -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host ""

$repoRoot = Split-Path -Parent $PSScriptRoot

# 1. Verify Administrator privileges
$currentPrincipal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isAdmin = $currentPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "[ERROR] Administrator privileges are required to install OpenSSH Server and configure Firewall." -ForegroundColor Red
    Write-Host "        Right-click ENABLE_REMOTE_ADMIN.bat and choose 'Run as administrator'." -ForegroundColor Yellow
    exit 1
}

# 2. Ensure Windows OpenSSH Server (sshd) is installed (skip slow DISM if already installed via Win64 zip/MSI)
Write-Host "[*] Checking OpenSSH Server (sshd)..." -ForegroundColor Yellow
$existingSshd = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
if ($existingSshd) {
    Write-Host "[OK] OpenSSH Server (sshd) service is already installed -- skipping Windows Update download." -ForegroundColor Green
} else {
    try {
        $sshCap = Get-WindowsCapability -Online | Where-Object { $_.Name -like "OpenSSH.Server*" } | Select-Object -First 1
        if ($null -eq $sshCap) {
            Write-Host "[WARN] OpenSSH.Server capability not listed in this Windows image." -ForegroundColor Yellow
        } elseif ($sshCap.State -ne "Installed") {
            Write-Host "[*] Installing $($sshCap.Name) (this may take 1-2 minutes)..." -ForegroundColor Yellow
            Add-WindowsCapability -Online -Name $sshCap.Name | Out-Null
            Write-Host "[OK] OpenSSH Server installed." -ForegroundColor Green
        } else {
            Write-Host "[OK] OpenSSH Server is already installed." -ForegroundColor Green
        }
    } catch {
        Write-Host "[WARN] Could not install OpenSSH Server automatically: $_" -ForegroundColor Yellow
        Write-Host "       Check internet connection or install OpenSSH-Win64 manually (install-sshd.ps1)." -ForegroundColor Yellow
    }
}

# 3. Enable & start sshd and ssh-agent services
Write-Host "[*] Configuring sshd service..." -ForegroundColor Yellow
try {
    $sshdSvc = Get-Service -Name "sshd" -ErrorAction Stop
    Set-Service -Name "sshd" -StartupType Automatic
    if ($sshdSvc.Status -ne "Running") {
        Start-Service -Name "sshd"
    }
    $sshdSvc.Refresh()
    Write-Host "[OK] sshd service is $($sshdSvc.Status) (Startup: Automatic)." -ForegroundColor Green

    $agentSvc = Get-Service -Name "ssh-agent" -ErrorAction SilentlyContinue
    if ($agentSvc) {
        Set-Service -Name "ssh-agent" -StartupType Automatic -ErrorAction SilentlyContinue
        if ($agentSvc.Status -ne "Running") {
            Start-Service -Name "ssh-agent" -ErrorAction SilentlyContinue
        }
    }
} catch {
    Write-Host "[ERROR] sshd service unavailable: $_" -ForegroundColor Red
}

# 4. Optional: install authorized SSH public key if provided or present in scripts/authorized_keys.pub
$keyFile = Join-Path $PSScriptRoot "authorized_keys.pub"
$keyContent = $AuthorizedKey.Trim()
if (-not $keyContent -and (Test-Path $keyFile)) {
    $keyContent = (Get-Content -Path $keyFile -Raw).Trim()
}
if ($keyContent) {
    try {
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        $sshProgramData = "C:\ProgramData\ssh"
        if (-not (Test-Path $sshProgramData)) {
            New-Item -ItemType Directory -Path $sshProgramData -Force | Out-Null
        }
        $adminKeysPath = Join-Path $sshProgramData "administrators_authorized_keys"
        $existingKeys = if (Test-Path $adminKeysPath) { [System.IO.File]::ReadAllText($adminKeysPath) } else { "" }
        if ($existingKeys -notlike "*$keyContent*") {
            $newContent = if ($existingKeys -and -not $existingKeys.EndsWith("`n")) { "$existingKeys`r`n$keyContent`r`n" } else { "$existingKeys$keyContent`r`n" }
            [System.IO.File]::WriteAllText($adminKeysPath, $newContent, $utf8NoBom)
        }
        # Windows OpenSSH requires strict ACLs and NO UTF-8 BOM on administrators_authorized_keys
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        & icacls.exe $adminKeysPath /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F" 2>&1 | Out-Null
        $ErrorActionPreference = $prevEap
        Write-Host "[OK] Installed SSH public key in $adminKeysPath." -ForegroundColor Green

        # Belt-and-suspenders: also add to current user's ~/.ssh/authorized_keys in case sshd_config overrides Match Group administrators
        $userSshDir = Join-Path $env:USERPROFILE ".ssh"
        if (-not (Test-Path $userSshDir)) {
            New-Item -ItemType Directory -Path $userSshDir -Force | Out-Null
        }
        $userKeysPath = Join-Path $userSshDir "authorized_keys"
        $existingUserKeys = if (Test-Path $userKeysPath) { [System.IO.File]::ReadAllText($userKeysPath) } else { "" }
        if ($existingUserKeys -notlike "*$keyContent*") {
            $newUserContent = if ($existingUserKeys -and -not $existingUserKeys.EndsWith("`n")) { "$existingUserKeys`r`n$keyContent`r`n" } else { "$existingUserKeys$keyContent`r`n" }
            [System.IO.File]::WriteAllText($userKeysPath, $newUserContent, $utf8NoBom)
        }
        $ErrorActionPreference = "Continue"
        & icacls.exe $userKeysPath /inheritance:r /grant "${env:USERNAME}:F" /grant "SYSTEM:F" 2>&1 | Out-Null
        $ErrorActionPreference = $prevEap
    } catch {
        Write-Host "[WARN] Failed to configure authorized_keys: $_" -ForegroundColor Yellow
    }
}

# 5. Open Windows Firewall for OpenSSH (TCP 22) & POS Master (TCP 3000) scoped to Tailscale + LAN
Write-Host "[*] Configuring Windows Firewall rules (Tailscale 100.64.0.0/10 + LAN)..." -ForegroundColor Yellow
$trustedSubnets = @("100.64.0.0/10", "192.168.0.0/16", "10.0.0.0/8", "172.16.0.0/12", "LocalSubnet")

try {
    $sshRuleName = "Askar-OpenSSH-Tailscale-LAN"
    if (Get-NetFirewallRule -Name $sshRuleName -ErrorAction SilentlyContinue) {
        Remove-NetFirewallRule -Name $sshRuleName -ErrorAction SilentlyContinue
    }
    New-NetFirewallRule -Name $sshRuleName `
        -DisplayName "Askar OpenSSH Server (Tailscale + LAN)" `
        -Enabled True `
        -Direction Inbound `
        -Protocol TCP `
        -LocalPort 22 `
        -Profile Any `
        -RemoteAddress $trustedSubnets `
        -Action Allow | Out-Null
    Write-Host "[OK] Firewall allows TCP 22 (SSH) from Tailscale & LAN." -ForegroundColor Green

    $posRuleName = "Askar-POS-3000-Tailscale-LAN"
    if (Get-NetFirewallRule -Name $posRuleName -ErrorAction SilentlyContinue) {
        Remove-NetFirewallRule -Name $posRuleName -ErrorAction SilentlyContinue
    }
    New-NetFirewallRule -Name $posRuleName `
        -DisplayName "Askar POS Master 3000 (Tailscale + LAN)" `
        -Enabled True `
        -Direction Inbound `
        -Protocol TCP `
        -LocalPort 3000 `
        -Profile Any `
        -RemoteAddress $trustedSubnets `
        -Action Allow | Out-Null
    Write-Host "[OK] Firewall allows TCP 3000 (POS API) from Tailscale & LAN." -ForegroundColor Green
} catch {
    Write-Host "[WARN] Firewall rule setup failed: $_" -ForegroundColor Yellow
}

# 6. Check Tailscale installation and IPv4 address
Write-Host "[*] Checking Tailscale status..." -ForegroundColor Yellow
$tailscaleExe = $null
$tsCmd = Get-Command tailscale -ErrorAction SilentlyContinue
if ($tsCmd) {
    $tailscaleExe = $tsCmd.Source
} elseif (Test-Path "C:\Program Files\Tailscale\tailscale.exe") {
    $tailscaleExe = "C:\Program Files\Tailscale\tailscale.exe"
}

$tailscaleIp = $null
if ($tailscaleExe) {
    try {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        $rawIp = & $tailscaleExe ip -4 2>$null | Select-Object -First 1
        $ErrorActionPreference = $prevEap
        if ($rawIp) {
            $tailscaleIp = "$rawIp".Trim()
        }
        if ($tailscaleIp) {
            Write-Host "[OK] Tailscale IPv4: $tailscaleIp (Computer: $env:COMPUTERNAME, User: $env:USERNAME)" -ForegroundColor Green
        } else {
            Write-Host "[WARN] Tailscale is installed but not signed in / no IPv4 yet." -ForegroundColor Yellow
        }
    } catch {
        Write-Host "[WARN] Could not query Tailscale IP: $_" -ForegroundColor Yellow
    }
} else {
    Write-Host "[WARN] Tailscale CLI not found. Ensure Tailscale for Windows is installed and signed in." -ForegroundColor Yellow
}

# 7. Restart POS Watchdog / Server cleanly so new routes (/api/system/logs) take effect
if (-not $SkipServerRestart) {
    Write-Host "[*] Restarting Askar POS Server/Watchdog to load latest routes..." -ForegroundColor Yellow
    try {
        $posProcs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -match "watchdogDaemon\.js|pos-mvp\\server\.js|pos-mvp/server\.js" }
        foreach ($p in $posProcs) {
            Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
        }

        Start-Sleep -Seconds 1

        $vbsPath = Join-Path $PSScriptRoot "launch_watchdog_hidden.vbs"
        $watchdogPath = Join-Path $repoRoot "pos-mvp\services\watchdogDaemon.js"
        if (-not (Test-Path $vbsPath) -and (Test-Path $watchdogPath)) {
            $vbsContent = "Set WshShell = CreateObject(`"WScript.Shell`")`r`nWshShell.CurrentDirectory = `"$repoRoot`"`r`nWshShell.Run `"node `"`"$watchdogPath`"`"`", 0, False`r`n"
            Set-Content -Path $vbsPath -Value $vbsContent -Encoding ASCII
        }

        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        & schtasks /run /tn "AskarPOS_Watchdog" 2>$null | Out-Null
        $schExit = $LASTEXITCODE
        $ErrorActionPreference = $prevEap
        if ($schExit -ne 0 -and (Test-Path $vbsPath)) {
            Start-Process -FilePath "wscript.exe" -ArgumentList "//B //Nologo `"$vbsPath`""
        }

        $healthy = $false
        for ($i = 0; $i -lt 15; $i++) {
            Start-Sleep -Seconds 1
            try {
                $health = Invoke-RestMethod -Uri "http://127.0.0.1:3000/api/health" -TimeoutSec 2
                if ($health.status -eq "ok") {
                    $healthy = $true
                    break
                }
            } catch {
                # wait for boot
            }
        }

        if ($healthy) {
            Write-Host "[OK] Askar POS Master Server is UP and healthy on port 3000." -ForegroundColor Green
        } else {
            Write-Host "[WARN] Server did not respond to /api/health within 15s; check pos-mvp\logs\watchdog.log." -ForegroundColor Yellow
        }
    } catch {
        Write-Host "[WARN] Could not restart POS Watchdog cleanly: $_" -ForegroundColor Yellow
    }
}

Write-Host ""
Write-Host "=== REMOTE ACCESS SUMMARY ===" -ForegroundColor Cyan
if ($tailscaleIp) {
    Write-Host "  SSH Command (from dev laptop) : ssh $env:USERNAME@$tailscaleIp" -ForegroundColor White
    Write-Host "  POS Health over Tailscale     : http://${tailscaleIp}:3000/api/health" -ForegroundColor White
    Write-Host "  Remote Logs over Tailscale    : http://${tailscaleIp}:3000/api/system/logs?file=watchdog.log" -ForegroundColor White
} else {
    Write-Host "  Windows User for SSH          : $env:USERNAME" -ForegroundColor White
    Write-Host "  Once Tailscale is signed in, connect using: ssh $env:USERNAME@<tailscale-ip>" -ForegroundColor White
}
Write-Host "  Manager PIN header for logs   : x-manager-pin: 1234" -ForegroundColor White
Write-Host ""

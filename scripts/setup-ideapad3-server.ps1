<#
.SYNOPSIS
  Configures a Windows 10/11 Lenovo IdeaPad 3 laptop as the 24/7 Askar Supermarket POS Master Server.
.DESCRIPTION
  1. Verifies Node.js, pos-mvp/.env, local.db, and installs dependencies if missing.
  2. Sets 24/7 Retail Power Profile (Sleep=NEVER, Hibernate=NEVER, LidClose=Do Nothing).
  3. Disables Windows Console QuickEdit Mode globally for the user to prevent stdout hangs.
  4. Opens TCP Port 3000 in Windows Defender Firewall (Private profile).
  5. Registers the AskarPOS_Watchdog scheduled task for auto-start on boot/logon.
  6. Reports active Ethernet/Wi-Fi IPv4 addresses and Lenovo Conservation Mode checklist.
#>

$ErrorActionPreference = "Continue"
$repoRoot = Split-Path -Parent $PSScriptRoot
$posDir = Join-Path $repoRoot "pos-mvp"
$watchdogPath = Join-Path $posDir "services\watchdogDaemon.js"

Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host "  ASKAR SUPERMARKET ERP - LENOVO IDEAPAD 3 SERVER SETUP             " -ForegroundColor Cyan
Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Verify Node.js
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Host "[ERROR] Node.js is not installed! Install Node.js 22 LTS from https://nodejs.org and re-run." -ForegroundColor Red
    exit 1
}
$nodeVer = & node -v
Write-Host "[OK] Node.js detected: $nodeVer" -ForegroundColor Green

# 2. Verify .env and local.db
$envFile = Join-Path $posDir ".env"
$dbFile = Join-Path $posDir "local.db"
if (-not (Test-Path $envFile)) {
    Write-Host "[WARN] Missing pos-mvp\.env! Copy pos-mvp\.env from your previous laptop before starting the server." -ForegroundColor Yellow
} else {
    Write-Host "[OK] Found pos-mvp\.env" -ForegroundColor Green
}

if (-not (Test-Path $dbFile)) {
    Write-Host "[WARN] Missing pos-mvp\local.db! Copy local.db from your previous laptop (or CloudSync will hydrate from Turso)." -ForegroundColor Yellow
} else {
    $dbSizeMb = [Math]::Round((Get-Item $dbFile).Length / 1MB, 2)
    Write-Host "[OK] Found pos-mvp\local.db ($dbSizeMb MB)" -ForegroundColor Green
}

# 3. Install npm packages if missing
if (-not (Test-Path (Join-Path $repoRoot "node_modules")) -and (Test-Path (Join-Path $repoRoot "package.json"))) {
    Write-Host "[*] Installing root dependencies..." -ForegroundColor Yellow
    Push-Location $repoRoot
    & npm install --omit=dev
    Pop-Location
}
if (-not (Test-Path (Join-Path $posDir "node_modules")) -and (Test-Path (Join-Path $posDir "package.json"))) {
    Write-Host "[*] Installing pos-mvp dependencies..." -ForegroundColor Yellow
    Push-Location $posDir
    & npm install --omit=dev
    Pop-Location
}

# 4. Configure 24/7 Power Settings (Sleep=NEVER, LidClose=Do Nothing on AC)
Write-Host ""
Write-Host "[*] Applying 24/7 Retail Power Profile (Sleep=NEVER, LidClose=RUNNING)..." -ForegroundColor Yellow
& powercfg /change standby-timeout-ac 0 | Out-Null
& powercfg /change hibernate-timeout-ac 0 | Out-Null
& powercfg /change disk-timeout-ac 0 | Out-Null
& powercfg /change monitor-timeout-ac 5 | Out-Null
# SUB_BUTTONS (4f971e89-eebd-4455-a8de-9e59040e7347), LIDACTION (5ca83367-6e45-459f-a27b-476b1d01c936) = 0 (Do Nothing)
& powercfg /setacvalueindex SCHEME_CURRENT 4f971e89-eebd-4455-a8de-9e59040e7347 5ca83367-6e45-459f-a27b-476b1d01c936 0 | Out-Null
& powercfg /setactive SCHEME_CURRENT | Out-Null
Write-Host "[OK] Power settings configured (AC Sleep=Never, Lid Close=Do Nothing)." -ForegroundColor Green

# 5. Disable Windows Console QuickEdit Mode globally for current user
try {
    $consoleReg = "HKCU:\Console"
    if (Test-Path $consoleReg) {
        Set-ItemProperty -Path $consoleReg -Name "QuickEdit" -Value 0 -Type DWord -ErrorAction SilentlyContinue
        Write-Host "[OK] Disabled Windows Console QuickEdit Mode (prevents stdout freeze)." -ForegroundColor Green
    }
} catch {
    Write-Host "[WARN] Could not update Console QuickEdit registry setting: $_" -ForegroundColor Yellow
}

# 6. Open TCP Port 3000 in Windows Defender Firewall (Private, Domain, plus Tailscale/LAN)
Write-Host "[*] Checking Windows Firewall rule for TCP Port 3000..." -ForegroundColor Yellow
try {
    $existingRule = Get-NetFirewallRule -DisplayName "Askar POS Master 3000" -ErrorAction SilentlyContinue
    if (-not $existingRule) {
        New-NetFirewallRule -DisplayName "Askar POS Master 3000" -Direction Inbound -Protocol TCP -LocalPort 3000 -Profile Private,Domain -Action Allow | Out-Null
        Write-Host "[OK] Added Windows Firewall inbound allow rule for TCP 3000 (Private/Domain)." -ForegroundColor Green
    } else {
        Write-Host "[OK] Windows Firewall rule for TCP 3000 already exists." -ForegroundColor Green
    }
} catch {
    Write-Host "[WARN] Firewall rule requires Administrator privileges. Run this script as Administrator to open port 3000 automatically." -ForegroundColor Yellow
}

# 7. Configure OpenSSH Server + Tailscale remote admin rules (when running as Admin)
$remoteAdminScript = Join-Path $PSScriptRoot "enable-remote-admin-ideapad3.ps1"
if (Test-Path $remoteAdminScript) {
    $currentPrincipal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($currentPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        & $remoteAdminScript -SkipServerRestart
    } else {
        Write-Host "[INFO] Skipping OpenSSH Remote Admin setup (not Administrator). Run ENABLE_REMOTE_ADMIN.bat later to enable SSH over Tailscale." -ForegroundColor Yellow
    }
}

# 8. Register Watchdog Auto-Start Task (AskarPOS_Watchdog)
Write-Host "[*] Registering AskarPOS_Watchdog startup task..." -ForegroundColor Yellow
$taskCmd = "wscript.exe //B //Nologo `"$repoRoot\scripts\launch_watchdog_hidden.vbs`""
$vbsPath = Join-Path $PSScriptRoot "launch_watchdog_hidden.vbs"
$vbsContent = "Set WshShell = CreateObject(`"WScript.Shell`")`r`nWshShell.CurrentDirectory = `"$repoRoot`"`r`nWshShell.Run `"node `"`"$watchdogPath`"`"`", 0, False`r`n"
Set-Content -Path $vbsPath -Value $vbsContent -Encoding ASCII

& schtasks /create /tn "AskarPOS_Watchdog" /tr $taskCmd /sc onstart /ru SYSTEM /f 2>$null
if ($LASTEXITCODE -ne 0) {
    & schtasks /create /tn "AskarPOS_Watchdog" /tr $taskCmd /sc onlogon /f | Out-Null
    if ($LASTEXITCODE -eq 0) {
        Write-Host "[OK] Registered 'AskarPOS_Watchdog' scheduled task (runs hidden on user logon)." -ForegroundColor Green
    } else {
        Write-Host "[WARN] Could not register scheduled task automatically. Run as Administrator." -ForegroundColor Yellow
    }
} else {
    Write-Host "[OK] Registered 'AskarPOS_Watchdog' scheduled task (runs hidden on Windows boot)." -ForegroundColor Green
}

# 8. Show Network Interface Summary
Write-Host ""
Write-Host "=== NETWORK INTERFACES (Reserve Static IP on Shop Router) ===" -ForegroundColor Cyan
Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.InterfaceAlias -notmatch "Loopback|vEthernet" -and $_.IPAddress -notlike "169.254.*" } |
    Select-Object InterfaceAlias, IPAddress |
    Format-Table -AutoSize

Write-Host "=== IMPORTANT HARDWARE REMINDERS FOR LENOVO IDEAPAD 3 ===" -ForegroundColor Yellow
Write-Host "  1. Open 'Lenovo Vantage' -> Device -> Power -> Enable 'Conservation Mode' (caps battery at 55-60% to prevent swelling)."
Write-Host "  2. Connect IdeaPad 3 to your router via Ethernet (or USB 3.0 to Gigabit Ethernet adapter) and reserve its IP (e.g. 192.168.8.7)."
Write-Host "  3. Elevate the laptop bottom slightly on a flat stand for airflow; keep screen off after 5 mins."
Write-Host "  4. Stop the POS Watchdog on your old personal laptop so only ONE local master server runs on the network."
Write-Host ""
Write-Host "Setup complete! You can now start the server immediately with START_STORE_SYSTEM.bat." -ForegroundColor Green

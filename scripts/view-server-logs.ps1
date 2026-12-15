# Askar Supermarket ERP - Safe Live Server Log Viewer
# Tails logs read-only; closing this window does NOT affect the running POS server.

$repoRoot = Split-Path -Parent $PSScriptRoot
$logsDir = Join-Path $repoRoot "pos-mvp\logs"

$logFiles = @(
    @{ Key = "1"; Name = "server.log";     Tag = "SERVER";     Color = "Gray" },
    @{ Key = "2"; Name = "watchdog.log";   Tag = "WATCHDOG";   Color = "Cyan" },
    @{ Key = "3"; Name = "reconciler.log"; Tag = "RECONCILER"; Color = "Green" },
    @{ Key = "4"; Name = "alerts.log";     Tag = "ALERTS";     Color = "Yellow" }
)

if (-not (Test-Path $logsDir)) {
    Write-Host "[ERROR] Logs directory not found: $logsDir" -ForegroundColor Red
    exit 1
}

Clear-Host
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "       ASKAR POS MASTER - LIVE SERVER LOG VIEWER     " -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "  Logs Folder: $logsDir" -ForegroundColor DarkGray
Write-Host ""
foreach ($item in $logFiles) {
    $p = Join-Path $logsDir $item.Name
    $info = if (Test-Path $p) {
        $f = Get-Item $p
        "$([math]::Round($f.Length / 1KB, 1)) KB | updated $($f.LastWriteTime.ToString('HH:mm:ss'))"
    } else {
        "not created yet"
    }
    Write-Host ("  [{0}] {1,-16} ({2})" -f $item.Key, $item.Name, $info) -ForegroundColor $item.Color
}
Write-Host "  [5] ALL LOGS LIVE    (combined stream)" -ForegroundColor Magenta
Write-Host "  [Q] Quit" -ForegroundColor DarkGray
Write-Host ""
$choice = (Read-Host "Choose log to watch (1-5, default 5)").Trim()
if ([string]::IsNullOrWhiteSpace($choice)) { $choice = "5" }
if ($choice -match "^[qQ]$") { exit 0 }

$selected = $logFiles | Where-Object { $_.Key -eq $choice } | Select-Object -First 1
if ($selected) {
    $target = Join-Path $logsDir $selected.Name
    if (-not (Test-Path $target)) {
        New-Item -ItemType File -Path $target -Force | Out-Null
    }
    Clear-Host
    Write-Host "=== LIVE TAIL: $($selected.Name) (Press Ctrl+C or close window to exit; server keeps running) ===" -ForegroundColor $selected.Color
    Get-Content -Path $target -Wait -Tail 40 -Encoding UTF8
    exit 0
}

if ($choice -eq "5") {
    Clear-Host
    Write-Host "=== LIVE COMBINED LOG STREAM (Press Ctrl+C or close window to exit; server keeps running) ===" -ForegroundColor Magenta
    $offsets = @{}
    foreach ($item in $logFiles) {
        $p = Join-Path $logsDir $item.Name
        if (Test-Path $p) {
            $tail = Get-Content -Path $p -Tail 8 -Encoding UTF8 -ErrorAction SilentlyContinue
            foreach ($line in $tail) {
                if ($line.Trim()) {
                    Write-Host ("[{0}] {1}" -f $item.Tag, $line) -ForegroundColor $item.Color
                }
            }
            $offsets[$item.Name] = (Get-Item $p).Length
        } else {
            $offsets[$item.Name] = 0
        }
    }

    while ($true) {
        foreach ($item in $logFiles) {
            $p = Join-Path $logsDir $item.Name
            if (-not (Test-Path $p)) { continue }
            $len = (Get-Item $p).Length
            $prev = $offsets[$item.Name]
            if ($len -lt $prev) {
                # Log rotated
                $prev = 0
            }
            if ($len -gt $prev) {
                try {
                    $fs = [System.IO.File]::Open($p, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                    $fs.Seek($prev, [System.IO.SeekOrigin]::Begin) | Out-Null
                    $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)
                    $chunk = $sr.ReadToEnd()
                    $offsets[$item.Name] = $fs.Position
                    $sr.Close()
                    $fs.Close()
                    foreach ($line in ($chunk -split "\r?\n")) {
                        if ($line.Trim()) {
                            Write-Host ("[{0}] {1}" -f $item.Tag, $line) -ForegroundColor $item.Color
                        }
                    }
                } catch {
                    # Ignore transient file lock during rotation
                }
            }
        }
        Start-Sleep -Milliseconds 500
    }
}

Write-Host "Invalid selection: $choice" -ForegroundColor Red

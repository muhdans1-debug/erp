# Askar Supermarket ERP - Launch HDMI Customer Display on Secondary Monitor
# Runs on Lenovo IdeaPad 3 (127.0.0.1:3000) with ZERO extra load on Sunmi.

param(
    [string]$Url = "http://127.0.0.1:3000/customer-display?terminal=T1"
)

Add-Type -AssemblyName System.Windows.Forms
$screens = [System.Windows.Forms.Screen]::AllScreens
$targetScreen = $screens | Where-Object { -not $_.Primary } | Select-Object -First 1
if (-not $targetScreen) {
    $targetScreen = [System.Windows.Forms.Screen]::PrimaryScreen
}

$x = $targetScreen.Bounds.X
$y = $targetScreen.Bounds.Y
$w = $targetScreen.Bounds.Width
$h = $targetScreen.Bounds.Height

$browserCandidates = @(
    "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    "C:\Program Files\Google\Chrome\Application\chrome.exe",
    "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
)
$browser = $browserCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $browser) {
    Start-Process $Url
    exit 0
}

$profileDir = Join-Path $env:TEMP "askar-hdmi-display-profile"
$args = @(
    "--app=$Url",
    "--user-data-dir=`"$profileDir`"",
    "--window-position=$x,$y",
    "--window-size=$w,$h",
    "--start-fullscreen",
    "--no-first-run"
)

Start-Process -FilePath $browser -ArgumentList ($args -join " ")
Write-Host "[OK] Launched Customer Display on screen ($($w)x$($h) at $x,$y): $Url" -ForegroundColor Green

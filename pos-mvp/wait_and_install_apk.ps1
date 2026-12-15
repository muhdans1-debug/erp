$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
$targetApk = "C:\Users\ACER\Desktop\erp\pos-mvp\updated-sunmi.apk"
$targetScreen = "C:\Users\ACER\.gemini\antigravity\brain\1241dc0c-7408-4fd9-a703-c7c0d9706ebf\sunmi_screen_all_txns.png"

Write-Host "Checking for connected Android / Sunmi device..."
$device = (& $adb devices | Where-Object { $_ -match "\bdevice\b" -and $_ -notmatch "devices" } | ForEach-Object { ($_ -split "\s+")[0] } | Select-Object -First 1)

if (-not $device) {
    Write-Host "No active ADB device detected. Waiting 10 seconds..."
    for ($i = 0; $i -lt 10; $i++) {
        Start-Sleep -Seconds 1
        $device = (& $adb devices | Where-Object { $_ -match "\bdevice\b" -and $_ -notmatch "devices" } | ForEach-Object { ($_ -split "\s+")[0] } | Select-Object -First 1)
        if ($device) { break }
    }
}

if ($device) {
    Write-Host "Found device: $device"
    Write-Host "Installing $targetApk..."
    & $adb -s $device install -r $targetApk
    Write-Host "Launching com.retail.pos/.MainActivity..."
    & $adb -s $device shell am start -n com.retail.pos/.MainActivity
    Start-Sleep -Seconds 3
    Write-Host "Capturing screenshot..."
    & $adb -s $device shell screencap -p /sdcard/screen.png
    & $adb -s $device pull /sdcard/screen.png $targetScreen
    Write-Host "SUCCESS: Installed and captured screen to $targetScreen"
} else {
    Write-Host "DEVICE_NOT_FOUND"
}

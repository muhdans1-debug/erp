$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
$device = "DM07221L40379"

Write-Host "=========================================================="
Write-Host "⚡ SUNMI D2 MINI ULTRA-COMPLEX STRESS & PERFORMANCE PROFILER"
Write-Host "=========================================================="

# 1. Reset frame statistics
Write-Host "1. Resetting frame rendering stats (gfxinfo)..."
& $adb -s $device shell dumpsys gfxinfo com.retail.pos reset | Out-Null

# 2. Capture Baseline Memory & CPU
Write-Host "2. Capturing baseline memory & CPU metrics..."
$baselineMem = & $adb -s $device shell dumpsys meminfo com.retail.pos
$baselineCpu = & $adb -s $device shell dumpsys cpuinfo | Select-String "com.retail.pos"

# 3. Ensure app is in foreground and cashier logged in
Write-Host "3. Ensuring POS is loaded in foreground..."
& $adb -s $device shell am start -n com.retail.pos/.MainActivity | Out-Null
Start-Sleep -Milliseconds 800

# 4. Stress Test 1: Rapid 15-Item Visual Speed Grid Taps (Cart Flooding)
Write-Host "4. STRESS PHASE 1: Rapid Cart Flooding (Tapping 15 items in burst)..."
$tapCoords = @(
    "450 200",  # Tea
    "600 200",  # Cake
    "750 200",  # Biscuits
    "920 200",  # Sweet
    "450 320",  # Ladu
    "600 320",  # Pups
    "750 320",  # Cheese cake
    "920 320",  # Croissant
    "450 440",  # Cigarette
    "600 440",  # Cigeret 250
    "750 440",  # Apple
    "920 440",  # Banana
    "450 200",  # Tea (x2)
    "600 200",  # Cake (x2)
    "750 200"   # Biscuits (x2)
)

$swFlood = [System.Diagnostics.Stopwatch]::StartNew()
foreach ($coord in $tapCoords) {
    & $adb -s $device shell input tap $coord
    Start-Sleep -Milliseconds 120
}
$swFlood.Stop()
Write-Host "   -> 15 items added to cart in $($swFlood.ElapsedMilliseconds) ms ($([Math]::Round($swFlood.ElapsedMilliseconds/15, 1)) ms/item)"

# 5. Stress Test 2: F12 Full Inventory Fuzzy Search Under Heavy Cart Load
Write-Host "5. STRESS PHASE 2: F12 Full Inventory Live Fuzzy Search..."
# Tap "F12 for Full Search" shortcut button at bottom right (x=590, y=785)
& $adb -s $device shell input tap 590 785
Start-Sleep -Milliseconds 600

# Type "Almarai" into search input
Write-Host "   -> Typing 'Almarai' into search overlay..."
& $adb -s $device shell input text "Almarai"
Start-Sleep -Milliseconds 600

# Select first search result card (approx center x=640, y=300)
Write-Host "   -> Selecting product from live search results..."
& $adb -s $device shell input tap 640 300
Start-Sleep -Milliseconds 500

# 6. Stress Test 3: Complex Checkout & NBR Simplified VAT Generation
Write-Host "6. STRESS PHASE 3: High-Stress Checkout & Bahrain NBR VAT Calculation..."
# Tap "[F1] Tender PAY CASH" button at bottom left (x=70, y=730)
& $adb -s $device shell input tap 70 730
Start-Sleep -Milliseconds 800

# In PaymentModal: Click "Complete Sale" / "Confirm Cash" button (approx x=500, y=650)
Write-Host "   -> Confirming payment in modal..."
& $adb -s $device shell input tap 500 650
Start-Sleep -Milliseconds 1200

# 7. Collect Peak Stress Metrics
Write-Host "7. Collecting peak stress metrics..."
$stressMem = & $adb -s $device shell dumpsys meminfo com.retail.pos
$stressCpu = & $adb -s $device shell dumpsys cpuinfo | Select-String "com.retail.pos"
$stressGfx = & $adb -s $device shell dumpsys gfxinfo com.retail.pos
$battery = & $adb -s $device shell dumpsys battery | Select-String "level|temperature"

# 8. Pull Screenshot of final state
$screenshotPath = "C:\Users\ACER\.gemini\antigravity\brain\5659bbf6-01eb-46f6-92a7-4a4b22035147\sunmi_stress_benchmark_final.png"
& $adb -s $device shell screencap -p /sdcard/sunmi_stress.png
& $adb -s $device pull /sdcard/sunmi_stress.png $screenshotPath | Out-Null

Write-Host "8. STRESS TEST COMPLETE!"

# Output structured summary
$results = @{
    baselineMem = $baselineMem
    baselineCpu = $baselineCpu
    stressMem = $stressMem
    stressCpu = $stressCpu
    stressGfx = $stressGfx
    battery = $battery
    floodDurationMs = $swFlood.ElapsedMilliseconds
    screenshot = $screenshotPath
}

$results | ConvertTo-Json -Depth 4 > "C:\Users\ACER\.gemini\antigravity\brain\5659bbf6-01eb-46f6-92a7-4a4b22035147\benchmark_raw_output.json"
Write-Host "Saved raw benchmark output to benchmark_raw_output.json"

$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
& $adb -s DM07221L40379 logcat -d | Select-String -Pattern 'Connected to Master|WebSocket|ws://|wss://|Connecting to' | Select-Object -Last 10

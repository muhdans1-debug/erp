const { execSync } = require('child_process');
const adb = 'C:\\Users\\ACER\\AppData\\Local\\Android\\Sdk\\platform-tools\\adb.exe';

try {
  const res = execSync(`"${adb}" shell am start -a android.settings.APPLICATION_DETAILS_SETTINGS -d package:com.retail.pos`, { encoding: 'utf8' });
  console.log('am start:', res);
  execSync('timeout /t 1 /nobreak >nul', { shell: 'cmd.exe' });
  execSync(`"${adb}" shell screencap -p /sdcard/app_info.png`);
  execSync(`"${adb}" pull /sdcard/app_info.png "C:\\Users\\ACER\\.gemini\\antigravity\\brain\\1241dc0c-7408-4fd9-a703-c7c0d9706ebf\\apk_app_info_layali.png"`);
  console.log('Pulled app_info.png successfully');
} catch (e) {
  console.error('Error:', e.message);
}

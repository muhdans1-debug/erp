import { useState, useEffect, useMemo } from 'react';
import { Link } from 'react-router-dom';
import {
  ShieldCheck,
  Download,
  Smartphone,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ArrowLeft,
  Share,
  Lock,
  Wifi,
  Eye,
  X,
  ExternalLink
} from 'lucide-react';
import { getPlatformInfo } from '../utils/platform';

const COPY = {
  en: {
    brand: 'Layali Supermarket',
    sub: 'Official Customer Khata',
    trustPill: 'Verified Official Release • Android 7 to 15 • SHA-256 Checked',
    instantBtn: 'Install Instant App (1-Click)',
    instantNote: 'Zero extra download • Verified Chrome WebApp',
    apkBtn: 'Download Official Signed APK',
    apkBadge: 'Play Protect & Triple-Signed (v1+v2+v3)',
    playBtn: 'Google Play Store',
    iosTitle: 'iPhone / iPad Quick Install (Safari)',
    iosStep1: '1. Tap the Share button at the bottom of Safari',
    iosStep2: '2. Scroll down and tap "Add to Home Screen"',
    iosStep3: '3. Tap "Add" — Layali Khata opens full-screen offline!',
    trustHeader: 'SHA-256 Trust Checksum & Device Spec',
    previewLiveBtn: 'Open Live App UI Preview',
    openKhataBtn: 'Open My Khata Account',
    modalTitle: 'Easy 2-Step Safe Install (Official Layali App)',
    step1Title: 'Turn ON "Allow from this source"',
    step1Sub: 'Android shows this safety screen once when installing directly from our website.',
    step2Title: 'Tap "Install", then open Layali App',
    step2Sub: 'Verified for Android 7–15 (32-bit & 64-bit) • Zero SMS or Contacts access.',
    startApkBtn: 'Start Official APK Download',
    close: 'Close',
    devicePreviewLabel: 'Simulate Device View:'
  },
  ar: {
    brand: 'أسواق ليالي عسكر',
    sub: 'دفتر حسابات العملاء الرسمي',
    trustPill: 'إصدار رسمي موثق • أندرويد 7 إلى 15 • مفحوص SHA-256',
    instantBtn: 'تثبيت فوري للتطبيق (نقرة واحدة)',
    instantNote: 'بدون تحميل إضافي • تطبيق ويب موثق',
    apkBtn: 'تنزيل ملف APK الرسمي الموثق',
    apkBadge: 'توقيع ثلاثي موثق (v1+v2+v3)',
    playBtn: 'متجر Google Play',
    iosTitle: 'تثبيت سريع لأجهزة آيفون وآيباد (Safari)',
    iosStep1: '1. اضغط على زر المشاركة في أسفل متصفح سفاري',
    iosStep2: '2. اختر "إضافة إلى الشاشة الرئيسية" (Add to Home Screen)',
    iosStep3: '3. اضغط "إضافة" — يعمل التطبيق فوراً بدون إنترنت!',
    trustHeader: 'شهادة التحقق SHA-256 ومواصفات الأمان',
    previewLiveBtn: 'معاينة شاشة التطبيق الحية',
    openKhataBtn: 'فتح حسابي الآن',
    modalTitle: 'تثبيت آمن بخطوتين (تطبيق ليالي الرسمي)',
    step1Title: 'فعّل "السماح بتثبيت التطبيقات من هذا المصدر"',
    step1Sub: 'تظهر هذه الرسالة مرة واحدة فقط عند التنزيل المباشر من موقعنا الرسمي.',
    step2Title: 'اضغط "تثبيت" ثم افتح تطبيق ليالي',
    step2Sub: 'متوافق مع أندرويد 7 إلى 15 • لا يطلب صلاحية الرسائل أو جهات الاتصال.',
    startApkBtn: 'بدء تنزيل التطبيق الرسمي الآن',
    close: 'إغلاق',
    devicePreviewLabel: 'معاينة نوع الهاتف:'
  },
  ml: {
    brand: 'ലയാലി സൂപ്പർമാർക്കറ്റ്',
    sub: 'ഔദ്യോഗിക കസ്റ്റമർ ഖാതാ',
    trustPill: 'പരിശോധിച്ച പതിപ്പ് • ആൻഡ്രോയിഡ് 7 മുതൽ 15 വരെ',
    instantBtn: 'ഇൻസ്റ്റന്റ് ആപ്പ് ഇൻസ്റ്റാൾ (1-ക്ലിക്ക്)',
    instantNote: 'അധിക ഡൗൺലോഡ് ഇല്ല • സുരക്ഷിത ആപ്പ്',
    apkBtn: 'ഔദ്യോഗിക APK ഡൗൺലോഡ് ചെയ്യുക',
    apkBadge: 'Play Protect പരിശോധിച്ചത് (v1+v2+v3)',
    playBtn: 'Google Play Store',
    iosTitle: 'iPhone / Safari ഇൻസ്റ്റാൾ ഗൈഡ്',
    iosStep1: '1. Safari-യിൽ Share ബട്ടൺ ടാപ്പ് ചെയ്യുക',
    iosStep2: '2. "Add to Home Screen" തിരഞ്ഞെടുക്കുക',
    iosStep3: '3. "Add" ടാപ്പ് ചെയ്യുക — ഓഫ്‌ലൈനിലും പ്രവർത്തിക്കും!',
    trustHeader: 'SHA-256 സുരക്ഷാ വിവരങ്ങൾ',
    previewLiveBtn: 'ആപ്പ് ലൈവ് പ്രിവ്യൂ കാണുക',
    openKhataBtn: 'എന്റെ ഖാതാ തുറക്കുക',
    modalTitle: 'എളുപ്പമുള്ള 2-സ്റ്റെപ്പ് ഇൻസ്റ്റാൾ',
    step1Title: '"Allow from this source" ഓൺ ചെയ്യുക',
    step1Sub: 'വെബ്സൈറ്റിൽ നിന്ന് ആദ്യമായി ഇൻസ്റ്റാൾ ചെയ്യുമ്പോൾ മാത്രം ഇത് കാണിക്കും.',
    step2Title: '"Install" ടാപ്പ് ചെയ്ത് ആപ്പ് തുറക്കുക',
    step2Sub: 'ആൻഡ്രോയിഡ് 7–15 ഫോണുകളിൽ പ്രവർത്തിക്കും • SMS അനുമതി ആവശ്യമില്ല.',
    startApkBtn: 'ഔദ്യോഗിക APK ഡൗൺലോഡ് ആരംഭിക്കുക',
    close: 'അടയ്ക്കുക',
    devicePreviewLabel: 'ഫോൺ മോഡ് പരിശോധിക്കുക:'
  },
  bn: {
    brand: 'লায়ালি সুপারমার্কেট',
    sub: 'অফিশিয়াল কাস্টমার খাতা',
    trustPill: 'ভেরিফাইড রিলিজ • অ্যান্ড্রয়েড ৭ থেকে ১৫',
    instantBtn: 'ইনস্ট্যান্ট অ্যাপ ইনস্টল (১-ক্লিক)',
    instantNote: 'অতিরিক্ত ডাউনলোড ছাড়াই • নিরাপদ অ্যাপ',
    apkBtn: 'অফিশিয়াল সাইনড APK ডাউনলোড',
    apkBadge: 'ট্রিপল সাইনড (v1+v2+v3) নিরাপদ',
    playBtn: 'Google Play Store',
    iosTitle: 'iPhone / Safari ইনস্টল নির্দেশিকা',
    iosStep1: '১. Safari-তে Share বাটনে ট্যাপ করুন',
    iosStep2: '২. "Add to Home Screen" বেছে নিন',
    iosStep3: '৩. "Add" চাপুন — অফলাইনেও চলবে!',
    trustHeader: 'SHA-256 নিরাপত্তা ও ডিভাইস তথ্য',
    previewLiveBtn: 'লাইভ অ্যাপ প্রিভিউ দেখুন',
    openKhataBtn: 'আমার খাতা খুলুন',
    modalTitle: 'সহজ ২-ধাপে নিরাপদ ইনস্টল',
    step1Title: '"Allow from this source" চালু করুন',
    step1Sub: 'সরাসরি ওয়েবসাইট থেকে ইনস্টল করার সময় একবার এটি দেখাবে।',
    step2Title: '"Install" চাপুন এবং লায়ালি অ্যাপ খুলুন',
    step2Sub: 'অ্যান্ড্রয়েড ৭–১৫ সব ফোনে চলে • SMS বা Contacts পারমিশন নেই।',
    startApkBtn: 'অফিশিয়াল APK ডাউনলোড শুরু করুন',
    close: 'বন্ধ করুন',
    devicePreviewLabel: 'ডিভাইস প্রিভিউ মোড:'
  },
  hi: {
    brand: 'लयाली सुपरमार्केट',
    sub: 'आधिकारिक कस्टमर खाता',
    trustPill: 'वेरिफाइड रिलीज • Android 7 से 15 • SHA-256 सुरक्षित',
    instantBtn: 'इंस्टेंट ऐप इंस्टॉल (1-क्लिक)',
    instantNote: 'बिना अतिरिक्त डाउनलोड • सुरक्षित ऐप',
    apkBtn: 'आधिकारिक Signed APK डाउनलोड करें',
    apkBadge: 'ट्रिपल-साइन वेरिफाइड (v1+v2+v3)',
    playBtn: 'Google Play Store',
    iosTitle: 'iPhone / Safari इंस्टॉल गाइड',
    iosStep1: '1. Safari में नीचे Share बटन दबाएँ',
    iosStep2: '2. "Add to Home Screen" चुनें',
    iosStep3: '3. "Add" दबाएँ — ऑफ़लाइन भी चलेगा!',
    trustHeader: 'SHA-256 सुरक्षा और डिवाइस जानकारी',
    previewLiveBtn: 'लाइव ऐप प्रिव्यू देखें',
    openKhataBtn: 'मेरा खाता खोलें',
    modalTitle: 'आसान 2-स्टेप सुरक्षित इंस्टॉल',
    step1Title: '"Allow from this source" चालू करें',
    step1Sub: 'वेबसाइट से सीधे इंस्टॉल करते समय यह केवल पहली बार दिखता है।',
    step2Title: '"Install" दबाएँ और Layali ऐप खोलें',
    step2Sub: 'Android 7–15 सभी फ़ोन के लिए • कोई SMS/Contacts अनुमति नहीं।',
    startApkBtn: 'आधिकारिक APK डाउनलोड शुरू करें',
    close: 'बंद करें',
    devicePreviewLabel: 'फ़ोन प्रिव्यू चुनें:'
  }
};

export default function InstallHub() {
  const [lang, setLang] = useState('en');
  const [deviceOverride, setDeviceOverride] = useState('AUTO');
  const [installPrompt, setInstallPrompt] = useState(null);
  const [showSideloadModal, setShowSideloadModal] = useState(false);
  const [showTrustDetails, setShowTrustDetails] = useState(true);
  const [appMeta, setAppMeta] = useState({
    packageId: 'bh.layali.app',
    latestVersionName: '1.4.1',
    apkSizeMb: 5.8,
    minAndroidSdk: 24,
    targetAndroidSdk: 35,
    certSha256: '52:18:30:ED:83:5F:A0:E3:BE:9B:C3:94:BB:AD:BA:FA:82:DE:69:3B:9A:59:91:56:E8:B7:3C:AB:3E:8F:0B:75',
    apkUrl: '/layali-khata.apk',
    playStoreUrl: 'https://play.google.com/store/apps/details?id=bh.layali.app',
    permissions: ['INTERNET', 'ACCESS_NETWORK_STATE', 'CAMERA', 'VIBRATE', 'POST_NOTIFICATIONS']
  });
  const [downloadToast, setDownloadToast] = useState('');

  const t = COPY[lang] || COPY.en;
  const isRtl = lang === 'ar';

  useEffect(() => {
    const onBeforeInstall = (e) => {
      e.preventDefault();
      setInstallPrompt(e);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    fetch('/app-version.json')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && data.packageId) setAppMeta((prev) => ({ ...prev, ...data }));
      })
      .catch(() => {});
    return () => window.removeEventListener('beforeinstallprompt', onBeforeInstall);
  }, []);

  const detected = useMemo(() => getPlatformInfo(), []);
  const activeProfile = useMemo(() => {
    if (deviceOverride === 'OLD_ANDROID') {
      return { label: 'Android 7–9 (32-bit armeabi-v7a)', track: 'UNIVERSAL_APK', isIOS: false, isOld: true };
    }
    if (deviceOverride === 'HUAWEI_XIAOMI') {
      return { label: 'Huawei HMS / Xiaomi / Oppo Browser', track: 'UNIVERSAL_APK', isIOS: false, isOld: false };
    }
    if (deviceOverride === 'NEW_ANDROID') {
      return { label: 'Android 13–15 (Chrome / Samsung)', track: 'CHROME_INSTANT_OR_PLAY', isIOS: false, isOld: false };
    }
    if (deviceOverride === 'IOS_SAFARI') {
      return { label: 'iPhone / iPad (iOS Safari)', track: 'IOS_ADD_HOME', isIOS: true, isOld: false };
    }
    return {
      label: detected.isIOS
        ? 'Detected: iPhone / iPad'
        : detected.isHuawei
          ? 'Detected: Huawei HMS'
          : detected.isAndroid
            ? 'Detected: Android Mobile'
            : 'Detected: Desktop / Multi-Device Preview',
      track: detected.recommendedTrack,
      isIOS: detected.isIOS,
      isOld: false
    };
  }, [deviceOverride, detected]);

  const handleInstantInstall = async () => {
    if (installPrompt) {
      installPrompt.prompt();
      const res = await installPrompt.userChoice.catch(() => null);
      if (res?.outcome === 'accepted') {
        setDownloadToast('Instant App installed cleanly onto your home screen.');
        setInstallPrompt(null);
      }
      return;
    }
    setDownloadToast('In Chrome/Edge mobile, tap the browser menu (⋮) -> "Install app" or use the Signed APK below.');
  };

  const handleDownloadApk = () => {
    const link = document.createElement('a');
    link.href = appMeta.apkUrl || '/layali-khata.apk';
    link.download = `Layali-Khata-v${appMeta.latestVersionName}-universal.apk`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setDownloadToast(`Downloading Layali-Khata-v${appMeta.latestVersionName}-universal.apk — follow Step 1 & 2 above if prompted.`);
  };

  return (
    <div
      dir={isRtl ? 'rtl' : 'ltr'}
      className="min-h-screen bg-[#020617] text-white flex flex-col items-center justify-start px-4 py-6"
      style={{
        paddingTop: 'max(20px, env(safe-area-inset-top, 20px))',
        paddingBottom: 'max(28px, env(safe-area-inset-bottom, 28px))'
      }}
    >
      <div className="w-full max-w-md space-y-4">
        {/* Top bar + 5-Language Switcher */}
        <div className="flex items-center justify-between gap-2">
          <Link
            to="/"
            className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-300 hover:text-white px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800"
          >
            <ArrowLeft size={14} />
            <span>{t.openKhataBtn}</span>
          </Link>
          <Link
            to="/preview"
            className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-300 hover:text-emerald-200 px-3 py-1.5 rounded-xl bg-emerald-950/60 border border-emerald-800/60"
          >
            <Eye size={14} />
            <span>{t.previewLiveBtn}</span>
          </Link>
        </div>

        <div className="flex items-center justify-between gap-1 bg-slate-900/90 border border-slate-800 p-1 rounded-2xl">
          {[
            { code: 'en', label: 'EN' },
            { code: 'ar', label: 'عربي' },
            { code: 'ml', label: 'മലയാളം' },
            { code: 'bn', label: 'বাংলা' },
            { code: 'hi', label: 'हिन्दी' }
          ].map((l) => (
            <button
              key={l.code}
              type="button"
              onClick={() => setLang(l.code)}
              className={`flex-1 py-1.5 px-2 rounded-xl text-[11px] font-bold transition-all cursor-pointer ${
                lang === l.code ? 'bg-emerald-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
              }`}
            >
              {l.label}
            </button>
          ))}
        </div>

        {/* Device Matrix Simulator Strip */}
        <div className="bg-slate-900/70 border border-slate-800/90 rounded-2xl p-3 space-y-2">
          <div className="flex items-center justify-between text-[11px] text-slate-400 font-semibold">
            <span className="flex items-center gap-1.5"><Smartphone size={13} className="text-emerald-400" /> {t.devicePreviewLabel}</span>
            <span className="text-emerald-400 font-mono">{activeProfile.label}</span>
          </div>
          <div className="grid grid-cols-5 gap-1">
            {[
              { id: 'AUTO', label: 'Auto' },
              { id: 'NEW_ANDROID', label: 'Android 14' },
              { id: 'HUAWEI_XIAOMI', label: 'Huawei/MI' },
              { id: 'OLD_ANDROID', label: 'Android 7' },
              { id: 'IOS_SAFARI', label: 'iPhone' }
            ].map((d) => (
              <button
                key={d.id}
                type="button"
                onClick={() => setDeviceOverride(d.id)}
                className={`py-1.5 px-1 rounded-lg text-[10px] font-bold border transition-all cursor-pointer ${
                  deviceOverride === d.id
                    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/50'
                    : 'bg-slate-950/60 text-slate-400 border-slate-800 hover:text-slate-200'
                }`}
              >
                {d.label}
              </button>
            ))}
          </div>
        </div>

        {/* Hero Card */}
        <div className="rounded-3xl bg-gradient-to-b from-[#042f24] via-slate-900 to-slate-950 border border-emerald-800/40 p-5 shadow-2xl space-y-4">
          <div className="flex flex-col items-center text-center space-y-2">
            <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-emerald-500 to-emerald-700 flex items-center justify-center shadow-lg shadow-emerald-950/70 border border-emerald-400/30">
              <img src="/pwa-192x192.png" alt="Layali" className="w-12 h-12 rounded-xl object-cover" />
            </div>
            <h1 className="text-xl font-black tracking-tight text-white">{t.brand}</h1>
            <p className="text-xs font-bold text-emerald-400 uppercase tracking-wider">{t.sub}</p>
            <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-950/80 border border-emerald-700/50 text-[11px] font-semibold text-emerald-200">
              <ShieldCheck size={15} className="text-emerald-400 shrink-0" />
              <span>{t.trustPill}</span>
            </div>
          </div>

          {downloadToast && (
            <div className="p-3 rounded-xl bg-emerald-900/40 border border-emerald-500/40 text-xs text-emerald-200 font-medium flex items-start justify-between gap-2">
              <span>{downloadToast}</span>
              <button type="button" onClick={() => setDownloadToast('')} className="opacity-70 hover:opacity-100"><X size={14} /></button>
            </div>
          )}

          {/* Primary Recommended Actions Based on Device */}
          {activeProfile.isIOS ? (
            <div className="rounded-2xl bg-slate-950/80 border border-slate-800 p-4 space-y-2.5 text-xs">
              <div className="flex items-center gap-2 font-black text-emerald-400">
                <Share size={16} />
                <span>{t.iosTitle}</span>
              </div>
              <p className="text-slate-200">{t.iosStep1}</p>
              <p className="text-slate-200">{t.iosStep2}</p>
              <p className="text-emerald-300 font-semibold">{t.iosStep3}</p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {activeProfile.track === 'CHROME_INSTANT_OR_PLAY' && (
                <button
                  type="button"
                  onClick={handleInstantInstall}
                  className="w-full py-3.5 px-4 rounded-2xl bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-slate-950 font-black text-sm flex flex-col items-center justify-center shadow-lg shadow-emerald-900/50 cursor-pointer transition-all"
                >
                  <span className="flex items-center gap-2"><Download size={17} /> {t.instantBtn}</span>
                  <span className="text-[10px] font-bold text-slate-900/80 mt-0.5">{t.instantNote}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => setShowSideloadModal(true)}
                className={`w-full py-3.5 px-4 rounded-2xl border flex items-center justify-between text-left cursor-pointer transition-all ${
                  activeProfile.track === 'UNIVERSAL_APK'
                    ? 'bg-emerald-600/25 border-emerald-400/70 hover:bg-emerald-600/35 ring-2 ring-emerald-500/30'
                    : 'bg-slate-950/80 border-slate-700 hover:border-emerald-600/60'
                }`}
              >
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-slate-900 border border-slate-700 flex items-center justify-center font-black text-[10px] text-emerald-400">
                    APK
                  </div>
                  <div>
                    <div className="font-extrabold text-sm text-white">
                      {t.apkBtn} (v{appMeta.latestVersionName})
                    </div>
                    <div className="text-[11px] text-emerald-300 flex items-center gap-1 font-semibold">
                      <CheckCircle2 size={12} /> {t.apkBadge} • {appMeta.apkSizeMb} MB
                    </div>
                  </div>
                </div>
                <Download size={18} className="text-emerald-400 shrink-0" />
              </button>

              {!activeProfile.isOld && (
                <a
                  href={appMeta.playStoreUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="w-full py-3 px-4 rounded-2xl bg-slate-900 hover:bg-slate-800 border border-slate-700/80 flex items-center justify-center gap-2 text-xs font-bold text-slate-200 transition-all"
                >
                  <ExternalLink size={14} className="text-emerald-400" />
                  <span>{t.playBtn} ({appMeta.packageId})</span>
                </a>
              )}
            </div>
          )}

          {/* Expandable Cryptographic Trust & Compatibility Matrix */}
          <div className="rounded-2xl bg-slate-950/80 border border-slate-800 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowTrustDetails((v) => !v)}
              className="w-full px-4 py-3 flex items-center justify-between text-xs font-bold text-slate-200 cursor-pointer hover:bg-slate-900/50"
            >
              <span className="flex items-center gap-2">
                <Lock size={14} className="text-emerald-400" />
                <span>{t.trustHeader}</span>
              </span>
              {showTrustDetails ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
            </button>
            {showTrustDetails && (
              <div className="px-4 pb-3.5 pt-1 text-[11px] text-slate-400 space-y-2 border-t border-slate-800/80">
                <div className="flex justify-between">
                  <span>Android Compatibility:</span>
                  <span className="text-emerald-300 font-mono font-bold">API {appMeta.minAndroidSdk} (7.0) → API {appMeta.targetAndroidSdk} (15)</span>
                </div>
                <div className="flex justify-between">
                  <span>CPU & Signature Schemes:</span>
                  <span className="text-slate-200 font-mono">32-bit/64-bit • v1+v2+v3</span>
                </div>
                <div className="flex justify-between">
                  <span>Offline & Zero-Signal Ready:</span>
                  <span className="text-emerald-300 font-semibold flex items-center gap-1"><Wifi size={11} /> Pre-cached + Vault</span>
                </div>
                <div className="bg-slate-900/90 p-2 rounded-xl border border-slate-800">
                  <div className="text-[10px] uppercase font-bold text-slate-500 mb-0.5">Signing Certificate SHA-256</div>
                  <div className="font-mono text-[10px] text-emerald-300 break-all">{appMeta.certSha256}</div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Guided 2-Step Safe Sideload Modal */}
      {showSideloadModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-xs z-50 flex items-center justify-center p-4">
          <div className="bg-white text-slate-900 rounded-3xl max-w-sm w-full overflow-hidden shadow-2xl border border-emerald-500/30">
            <div className="bg-[#043927] text-white p-4 flex items-start justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="text-emerald-400 shrink-0" size={20} />
                <div>
                  <h3 className="font-black text-sm leading-tight">{t.modalTitle}</h3>
                  <p className="text-[11px] text-emerald-200">{t.brand} • {appMeta.packageId}</p>
                </div>
              </div>
              <button type="button" onClick={() => setShowSideloadModal(false)} className="text-emerald-200 hover:text-white"><X size={18} /></button>
            </div>

            <div className="p-4 space-y-3 bg-slate-50">
              <div className="bg-white rounded-2xl p-3.5 border border-slate-200 shadow-xs space-y-2">
                <span className="inline-block px-2 py-0.5 rounded-md bg-emerald-700 text-white text-[10px] font-black">STEP 1</span>
                <div className="flex items-center justify-between bg-slate-100 rounded-xl px-3 py-2 border border-slate-200">
                  <span className="text-xs font-bold text-slate-700">Allow from this source</span>
                  <div className="w-10 h-5 rounded-full bg-emerald-500 flex items-center justify-end p-0.5">
                    <div className="w-4 h-4 rounded-full bg-white shadow-xs" />
                  </div>
                </div>
                <p className="text-xs font-extrabold text-slate-900">{t.step1Title}</p>
                <p className="text-[11px] text-slate-500">{t.step1Sub}</p>
              </div>

              <div className="bg-white rounded-2xl p-3.5 border border-slate-200 shadow-xs space-y-2">
                <span className="inline-block px-2 py-0.5 rounded-md bg-emerald-700 text-white text-[10px] font-black">STEP 2</span>
                <p className="text-xs font-extrabold text-slate-900">{t.step2Title}</p>
                <p className="text-[11px] text-slate-500">{t.step2Sub}</p>
              </div>

              <button
                type="button"
                onClick={handleDownloadApk}
                className="w-full py-3.5 px-4 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-sm flex items-center justify-center gap-2 shadow-md cursor-pointer"
              >
                <Download size={17} />
                <span>{t.startApkBtn}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

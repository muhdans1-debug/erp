import { useState, useRef, useEffect } from 'react';
import { 
  Phone, 
  ArrowRight, 
  ShieldCheck, 
  QrCode, 
  PhoneCall, 
  MessageCircle, 
  AlertCircle, 
  Store,
  Sparkles,
  CheckCircle2,
  Clock
} from 'lucide-react';
import { resilientApiFetch } from '../utils/apiConfig';
import {
  persistCustomerSession,
  persistSavedCustomerProfile,
  getSavedCustomerProfile,
  getOrCreateDeviceId,
  getDeviceLabel
} from '../utils/persistentVault';
import { App as CapApp } from '@capacitor/app';

const I18N = {
  en: {
    badge: 'Official Askar Release',
    title: 'Connect Your Khata Account',
    subtitle: 'Enter your 8-digit mobile number once. Your personal account will stay connected to this phone forever without passwords or PINs.',
    phoneLabel: 'Bahrain Mobile Number',
    phonePlaceholder: '3900 0000',
    phoneHint: '8-digit mobile number registered with cashier',
    loginBtn: 'Connect My Khata',
    loggingIn: 'Connecting account...',
    scanReceipt: 'Scan Receipt QR Instead',
    scanHint: 'Have a printed receipt? Scan the QR code at the bottom to connect directly in 1 second.',
    needHelp: 'Need help connecting your account?',
    whatsappSupport: 'WhatsApp Cashier',
    callStore: 'Call Store Hotline',
    errorTitle: 'Connection Failed',
    errPhoneShort: 'Please enter a valid 8-digit Bahrain mobile number',
    errNotFound: 'No Khata account found for this mobile number. Please check with the cashier or scan your receipt QR code.',
    errGeneric: 'Connection failed. Please check mobile data or Wi-Fi.'
  },
  ar: {
    badge: 'تطبيق أسواق ليالي عسكر الرسمي',
    title: 'ربط حساب دفتر الزبائن',
    subtitle: 'أدخل رقم هاتفك لمرة واحدة. سيظل حسابك الشخصي مفتوحاً ومحفوظاً على هذا الهاتف دائماً دون الحاجة لكلمات سر أو رموز.',
    phoneLabel: 'رقم الهاتف النقال في البحرين',
    phonePlaceholder: '٣٩٠٠ ٠٠٠٠',
    phoneHint: 'رقم هاتفك المسجل لدى كاشير ليالي',
    loginBtn: 'ربط وفتح حسابي',
    loggingIn: 'جاري ربط الحساب...',
    scanReceipt: 'أو مسح رمز QR من الإيصال',
    scanHint: 'لديك إيصال شراء؟ امسح الرمز لربط وفتح حسابك فوراً في ثانية واحدة.',
    needHelp: 'تحتاج لمساعدة في فتح حسابك؟',
    whatsappSupport: 'تواصل مع الكاشير واتساب',
    callStore: 'الاتصال بالفرع مباشرة',
    errorTitle: 'تعذر ربط الحساب',
    errPhoneShort: 'يرجى إدخال رقم هاتف بحريني صحيح مكون من ٨ أرقام',
    errNotFound: 'لم يتم العثور على حساب مطابق لهذا الرقم. راجع الكاشير أو امسح إيصالك.',
    errGeneric: 'تعذر الاتصال بالنظام. تحقق من الإنترنت.'
  },
  ml: {
    badge: 'ലയാലി അസ്കർ ആപ്പ്',
    title: 'ഖാത്ത അക്കൗണ്ട് ബന്ധിപ്പിക്കുക',
    subtitle: 'നിങ്ങളുടെ മൊബൈൽ നമ്പർ നൽകുക. പാസ്‌വേഡുകളോ പിന്നുകളോ ഇല്ലാതെ അക്കൗണ്ട് ഈ ഫോണിൽ സ്ഥിരമായി സേവ് ചെയ്യപ്പെടും.',
    phoneLabel: 'ബഹ്‌റൈൻ മൊബൈൽ നമ്പർ',
    phonePlaceholder: '3900 0000',
    phoneHint: 'കടയിൽ നൽകിയ 8-അക്ക മൊബൈൽ നമ്പർ',
    loginBtn: 'അക്കൗണ്ട് തുറക്കുക',
    loggingIn: 'ബന്ധിപ്പിക്കുന്നു...',
    scanReceipt: 'ബില്ലിലെ QR സ്കാൻ ചെയ്യുക',
    scanHint: 'ബില്ലിലെ QR കോഡ് സ്കാൻ ചെയ്തും അക്കൗണ്ട് നേരിട്ട് തുറക്കാം.',
    needHelp: 'സഹായം ആവശ്യമുണ്ടോ?',
    whatsappSupport: 'വാട്ട്സ്ആപ്പ് സഹായം',
    callStore: 'കടയിലേക്ക് വിളിക്കുക',
    errorTitle: 'ബന്ധിപ്പിക്കാൻ കഴിഞ്ഞില്ല',
    errPhoneShort: '8 അക്ക മൊബൈൽ നമ്പർ നൽകുക',
    errNotFound: 'ഈ നമ്പറിൽ അക്കൗണ്ട് കണ്ടെത്താനായില്ല. ക്യാഷറുമായി ബന്ധപ്പെടുക.',
    errGeneric: 'കണക്ഷൻ പിശക്. ഇന്റർനെറ്റ് പരിശോധിക്കുക.'
  },
  bn: {
    badge: 'অফিসিয়াল আসকার অ্যাপ',
    title: 'খাতায় অ্যাকাউন্ট সংযুক্ত করুন',
    subtitle: 'একবার আপনার মোবাইল নম্বর দিন। কোনো পাসওয়ার্ড বা পিন ছাড়াই অ্যাকাউন্টটি এই ফোনে আজীবনের জন্য সংরক্ষিত থাকবে।',
    phoneLabel: 'বাহরাইন মোবাইল নম্বর',
    phonePlaceholder: '3900 0000',
    phoneHint: 'দোকানে রেজিস্টার করা ৮ সংখ্যার নম্বর',
    loginBtn: 'খাতায় প্রবেশ করুন',
    loggingIn: 'সংযুক্ত হচ্ছে...',
    scanReceipt: 'রসিদের QR স্ক্যান করুন',
    scanHint: 'রসিদের QR কোড স্ক্যান করে ১ সেকেন্ডেই সরাসরি দেখতে পারেন।',
    needHelp: 'সহায়তা প্রয়োজন?',
    whatsappSupport: 'হোয়াটসঅ্যাপে সহায়তা',
    callStore: 'দোকানে কল করুন',
    errorTitle: 'সংযুক্ত হতে ব্যর্থ হয়েছে',
    errPhoneShort: 'সঠিক ৮ সংখ্যার মোবাইল নম্বর দিন',
    errNotFound: 'এই নম্বরে কোনো খাতা পাওয়া যায়নি। ক্যাশিয়ারের সাথে যোগাযোগ করুন।',
    errGeneric: 'সংযোগ সমস্যা। ইন্টারনেট চেক করুন।'
  },
  hi: {
    badge: 'आधिकारिक असकर ऐप',
    title: 'ग्राहक खाता कनेक्ट करें',
    subtitle: 'एक बार अपना मोबाइल नंबर दर्ज करें। बिना किसी पासवर्ड या पिन के आपका खाता इस फोन पर हमेशा के लिए जुड़ा रहेगा।',
    phoneLabel: 'बहरीन मोबाइल नंबर',
    phonePlaceholder: '3900 0000',
    phoneHint: 'दुकान में दिया गया 8 अंकों का मोबाइल नंबर',
    loginBtn: 'खाता कनेक्ट करें',
    loggingIn: 'खाता जुड़ रहा है...',
    scanReceipt: 'रसीद का QR कोड स्कैन करें',
    scanHint: 'रसीद पर छपे QR कोड को स्कैन करके भी 1 सेकंड में खाता खोल सकते हैं।',
    needHelp: 'सहायता चाहिए?',
    whatsappSupport: 'व्हाट्सएप सहायता',
    callStore: 'दुकान पर कॉल करें',
    errorTitle: 'कनेक्शन विफल',
    errPhoneShort: 'कृपया 8 अंकों का मोबाइल नंबर दर्ज करें',
    errNotFound: 'इस नंबर पर कोई खाता नहीं मिला। कैशियर से संपर्क करें।',
    errGeneric: 'कनेक्शन त्रुटि। कृपया इंटरनेट जांचें।'
  }
};

const STORE_PHONE = '+97317000000';
const STORE_WHATSAPP = '97333419252'; // Official Layali WhatsApp Cloud API bot number

const QUICK_WA_TEXT = {
  en: 'Connect with WhatsApp (1 Tap)',
  ar: 'ربط تلقائي عبر واتساب (ضغطة واحدة)',
  ml: 'വാട്ട്സ്ആപ്പ് വഴി ബന്ധിപ്പിക്കുക (1 ടാപ്പ്)',
  bn: 'হোয়াটসঅ্যাপে সংযুক্ত করুন (১ ট্যাপ)',
  hi: 'व्हाट्सएप से कनेक्ट करें (1 टैप)'
};

const QUICK_WA_HINT = {
  en: 'Easiest for elders • Opens WhatsApp & sends back your private card link',
  ar: 'الأسهل للجميع • يفتح واتساب ويرسل لك رابط بطاقتك فوراً بدون كتابة',
  ml: 'ടൈപ്പ് ചെയ്യാതെ വാട്ട്സ്ആപ്പ് വഴി നേരിട്ട് കാർഡ് തുറക്കാം',
  bn: 'কোনো কিছু টাইপ না করেই হোয়াটসঅ্যাপ থেকে সরাসরি কার্ড খুলুন',
  hi: 'बिना कुछ टाइप किए व्हाट्सएप से सीधे कार्ड खोलें'
};

export default function CustomerLoginView({ onScanQrClick, onLoginSuccess }) {
  const [lang, setLang] = useState('en');
  const [identifier, setIdentifier] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [successInfo, setSuccessInfo] = useState(null);
  const [pendingReq, setPendingReq] = useState(null);
  const [savedProfile, setSavedProfile] = useState(null);

  const phoneInputRef = useRef(null);
  const t = I18N[lang] || I18N.en;

  useEffect(() => {
    getSavedCustomerProfile().then((prof) => {
      if (prof?.customerId) setSavedProfile(prof);
    }).catch(() => {});
  }, []);

  const completeBind = (realCustomerId, deviceToken, customerName, rawPhone) => {
    setPendingReq(null);
    setSuccessInfo({ customerName: customerName || 'Valued Customer', customerId: realCustomerId });
    try {
      persistCustomerSession(realCustomerId, deviceToken);
      const digits = String(rawPhone || '').replace(/\D/g, '');
      const masked = digits.length >= 4 ? `+*** ***${digits.slice(-4)}` : '';
      persistSavedCustomerProfile({ customerId: realCustomerId, customerName, maskedPhone: masked }).catch(() => {});
      localStorage.setItem('khata_last_customer_id', realCustomerId);
      if (deviceToken) {
        localStorage.setItem('khata_device_token', deviceToken);
      }
    } catch (err) {
      console.warn('Storage warning:', err);
    }
    setTimeout(() => {
      if (typeof onLoginSuccess === 'function') {
        onLoginSuccess(realCustomerId);
      } else {
        window.location.replace(`/tab/${encodeURIComponent(realCustomerId)}`);
      }
    }, 500);
  };

  // Poll backend every 2s + resume immediately on app foreground for POS cashier approval
  useEffect(() => {
    if (!pendingReq?.requestId) return;
    let active = true;
    const deviceId = getOrCreateDeviceId();
    const poll = async () => {
      if (!active) return;
      try {
        const res = await resilientApiFetch(
          `/api/khata/bind-status/${encodeURIComponent(pendingReq.requestId)}?deviceId=${encodeURIComponent(deviceId)}`
        );
        const data = await res.json().catch(() => ({}));
        if (!active) return;
        if (data?.status === 'APPROVED' && data?.customerId && data?.deviceToken) {
          completeBind(data.customerId, data.deviceToken, data.customerName, data.phone);
          return;
        }
        if (data?.status === 'DENIED' || data?.status === 'EXPIRED' || data?.status === 'DEVICE_LIMIT_REACHED') {
          setPendingReq(null);
          setLoading(false);
          setErrorMessage(data.error || 'Verification declined or timed out. Please try again.');
        }
      } catch { }
    };
    const timer = setInterval(poll, 2000);
    let capListener = null;
    try {
      capListener = CapApp.addListener('appStateChange', ({ isActive }) => {
        if (isActive) poll();
      });
    } catch {}
    return () => {
      active = false;
      clearInterval(timer);
      capListener?.then?.((h) => h?.remove?.())?.catch?.(() => {});
    };
  }, [pendingReq]);

  // Normalize Phone (8 digits) OR CPR / Customer ID input cleanly
  const handleIdentifierChange = (e) => {
    setErrorMessage('');
    const normalized = String(e.target.value || '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
    setIdentifier(normalized.slice(0, 32));
  };

  const sendBindRequest = async ({ explicitCustomerId = null, mode = 'COUNTER' } = {}) => {
    if (loading) return;
    const raw = String(identifier || '').trim();
    const cleanDigits = raw.replace(/\D/g, '');
    if (!explicitCustomerId && cleanDigits.length < 6 && raw.length < 4) {
      setErrorMessage(lang === 'ar'
        ? 'أدخل رقم الهاتف (8 أرقام) أو البطاقة الشخصية (CPR) أو رقم الحساب'
        : 'Enter your 8-digit Mobile Number, 9-digit CPR, or Customer ID');
      phoneInputRef.current?.focus();
      return;
    }

    setLoading(true);
    setErrorMessage('');

    try {
      let cachedFcm = null;
      try { cachedFcm = localStorage.getItem('khata_fcm_token') || null; } catch {}

      const payload = {
        mode,
        deviceId: getOrCreateDeviceId(),
        deviceLabel: getDeviceLabel(),
        ...(cachedFcm ? { fcmToken: cachedFcm } : {}),
        ...(explicitCustomerId ? { customerId: explicitCustomerId } : { phone: raw, query: raw, targetId: raw })
      };

      const res = await resilientApiFetch('/api/khata/bind-phone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.success) {
        if (res.status === 404 || data.error?.toLowerCase().includes('not found')) {
          setErrorMessage(t.errNotFound);
        } else {
          setErrorMessage(data.error || t.errGeneric);
        }
        setLoading(false);
        return;
      }

      if (data.pendingVerification && data.requestId) {
        setPendingReq(data);
        setLoading(false);
        return;
      }

      if (data.customerId && data.deviceToken) {
        completeBind(data.customerId, data.deviceToken, data.customerName, data.phone);
      } else {
        setErrorMessage(t.errGeneric);
        setLoading(false);
      }
    } catch (err) {
      console.error('Auto-bind request failed:', err);
      setErrorMessage(t.errGeneric);
      setLoading(false);
    }
  };

  const handleSubmit = async (e) => {
    e?.preventDefault();
    await sendBindRequest({ mode: 'COUNTER' });
  };

  return (
    <div className="min-h-screen bg-slate-950 text-white flex flex-col justify-between selection:bg-emerald-500 selection:text-white">
      {/* Background ambient lighting */}
      <div className="fixed inset-0 pointer-events-none overflow-hidden">
        <div className="absolute -top-32 left-1/2 -translate-x-1/2 w-96 h-96 bg-emerald-500/10 rounded-full blur-3xl" />
        <div className="absolute top-1/3 -right-32 w-64 h-64 bg-teal-500/10 rounded-full blur-3xl" />
      </div>

      {/* Top Bar: Store Header & Language Switcher */}
      <header className="relative z-10 px-4 pt-safe pt-4 pb-2 max-w-md mx-auto w-full flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-9 h-9 rounded-2xl bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center text-emerald-400 shadow-[0_0_15px_rgba(16,185,129,0.2)]">
            <Store className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-sm font-bold tracking-tight text-white flex items-center gap-1.5">
              <span>Layali Supermarket</span>
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 font-medium">
                Khata
              </span>
            </h1>
            <p className="text-[10px] text-slate-400 font-medium">أسواق ليالي عسكر • Askar Coldstore</p>
          </div>
        </div>

        {/* Language selector pills */}
        <div className="flex items-center gap-1 bg-slate-900/90 border border-slate-800 rounded-xl p-1 shadow-inner">
          {[
            { code: 'en', label: 'EN' },
            { code: 'ar', label: 'عربي' },
            { code: 'ml', label: 'മല' },
            { code: 'bn', label: 'বাং' },
            { code: 'hi', label: 'हिं' }
          ].map(item => (
            <button
              key={item.code}
              type="button"
              onClick={() => setLang(item.code)}
              className={`px-2 py-1 text-[11px] font-bold rounded-lg transition-all ${
                lang === item.code
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </header>

      {/* Main Connect Card */}
      <main className="relative z-10 px-4 py-4 max-w-md mx-auto w-full flex-1 flex flex-col justify-center">
        <div className="bg-slate-900/95 border border-slate-800 rounded-3xl p-6 shadow-2xl backdrop-blur-xl">
          {/* Card Top Pill */}
          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/25 text-emerald-400 text-[11px] font-semibold mb-3">
            <Sparkles className="w-3.5 h-3.5" />
            <span>{t.badge}</span>
          </div>

          <h2 className="text-xl font-black text-white tracking-tight mb-1">
            {t.title}
          </h2>
          <p className="text-xs text-slate-400 leading-relaxed mb-6">
            {t.subtitle}
          </p>

          {/* Success Banner */}
          {successInfo && (
            <div className="mb-4 p-3.5 bg-emerald-950/60 border border-emerald-500/40 rounded-2xl flex items-center gap-3 animate-in fade-in">
              <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
              <div className="min-w-0">
                <p className="text-xs font-bold text-white truncate">
                  Welcome, {successInfo.customerName}
                </p>
                <p className="text-[11px] text-emerald-400">Account connected! Opening Khata Tab...</p>
              </div>
            </div>
          )}

          {/* Error Banner */}
          {errorMessage && !successInfo && (
            <div className="mb-4 p-3.5 bg-rose-950/60 border border-rose-800/60 rounded-2xl flex items-start gap-3 animate-in fade-in">
              <AlertCircle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0">
                <p className="text-xs font-bold text-rose-200 mb-0.5">{t.errorTitle}</p>
                <p className="text-[11px] text-rose-300 leading-snug">{errorMessage}</p>
              </div>
            </div>
          )}

          {pendingReq && !successInfo ? (
            <div className="space-y-4">
              <div className="p-5 bg-emerald-950/40 border-2 border-emerald-500/45 rounded-2xl text-center space-y-2.5 shadow-lg">
                <div className="w-12 h-12 rounded-full bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center mx-auto text-emerald-400">
                  <Store className="w-6 h-6 animate-pulse" />
                </div>
                <p className="text-sm font-black text-white">
                  {lang === 'ar' ? `بانتظار موافقة الكاشير • ${pendingReq.customerName}` : `Waiting for Cashier Approval • ${pendingReq.customerName}`}
                </p>
                <p className="text-xs text-slate-300 leading-relaxed">
                  {lang === 'ar'
                    ? 'أخبر أو أظهر هذا الرمز للكاشير عند المحاسب — سيفتح حسابك فوراً في التطبيق:'
                    : 'Show this code at the POS counter — your card will unlock automatically as soon as the cashier taps Approve:'}
                </p>
                <div className="inline-block px-6 py-2.5 rounded-2xl bg-slate-950 border-2 border-emerald-500/50 font-mono text-3xl font-black tracking-[0.3em] text-emerald-400 shadow-inner">
                  #{pendingReq.shortCode}
                </div>
                <p className="text-[11px] text-emerald-300/90 font-semibold">
                  {lang === 'ar' ? '⏱️ جاري الانتظار (يتحدث كل ثانيتين)...' : '⏱️ Waiting for POS counter approval (auto-unlocks)...'}
                </p>
                <p className="text-[10px] text-slate-400 font-mono">
                  {pendingReq.maskedPhone}
                </p>
              </div>

              {pendingReq.whatsappConfirmUrl && (
                <a
                  href={pendingReq.whatsappConfirmUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="w-full py-3 px-4 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-emerald-300 rounded-2xl font-bold text-xs transition-all flex items-center justify-center gap-2"
                >
                  <MessageCircle className="w-4 h-4" />
                  <span>{lang === 'ar' ? 'أو تأكيد عبر واتساب' : 'Or Confirm via WhatsApp Instead'}</span>
                </a>
              )}

              <button
                type="button"
                onClick={() => setPendingReq(null)}
                className="w-full py-3 px-4 bg-slate-950 hover:bg-slate-800 border border-slate-800 text-slate-300 rounded-2xl font-bold text-xs transition cursor-pointer"
              >
                {lang === 'ar' ? 'إلغاء / تغيير الرقم' : 'Cancel / Use Different Account'}
              </button>
            </div>
          ) : (
            <>
              {/* Quick 1-Tap Reconnect for Previously Connected Customer */}
              {savedProfile?.customerId && (
                <div className="mb-4 p-3.5 rounded-2xl bg-emerald-950/35 border border-emerald-500/40 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] font-mono uppercase tracking-wider text-emerald-400 font-bold block">
                        {lang === 'ar' ? 'حسابك المحفوظ' : 'Saved Account on This Phone'}
                      </span>
                      <span className="text-sm font-black text-white truncate block">
                        {savedProfile.customerName}
                      </span>
                      {savedProfile.maskedPhone && (
                        <span className="text-[11px] font-mono text-slate-400 block">
                          {savedProfile.maskedPhone}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => sendBindRequest({ explicitCustomerId: savedProfile.customerId, mode: 'COUNTER' })}
                      className="px-3.5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black text-xs shadow-md active:scale-95 transition cursor-pointer shrink-0 disabled:opacity-50"
                    >
                      {loading ? '...' : (lang === 'ar' ? '🏪 دخول بضغطة' : '🏪 1-Tap POS Login')}
                    </button>
                  </div>
                </div>
              )}

              {/* Primary Option: Mobile / CPR / Account Tap -> POS Counter Approval */}
              <form onSubmit={handleSubmit} className="space-y-3.5">
            <div>
              <label className="block text-xs font-bold text-slate-300 mb-1.5 flex items-center justify-between">
                <span>{lang === 'ar' ? 'رقم الجوال أو البطاقة (CPR) أو الحساب' : 'Mobile Number, CPR, or Account ID'}</span>
                <span className="text-[10px] text-emerald-400 font-medium">POS 1-Tap Approval</span>
              </label>
              <div className="relative flex items-center bg-slate-950 border border-slate-800 rounded-2xl overflow-hidden focus-within:border-emerald-500 focus-within:ring-2 focus-within:ring-emerald-500/20 transition-all">
                <div className="flex items-center gap-1.5 px-3 py-3.5 bg-slate-900/90 border-r border-slate-800 text-slate-300 select-none">
                  <Phone className="w-4 h-4 text-emerald-400" />
                </div>
                <input
                  ref={phoneInputRef}
                  type="text"
                  inputMode="text"
                  value={identifier}
                  onChange={handleIdentifierChange}
                  placeholder={lang === 'ar' ? 'مثال: 39001234 أو رقم CPR' : '3900 0000 or 9-digit CPR'}
                  autoComplete="tel-national"
                  maxLength={32}
                  disabled={loading || Boolean(successInfo)}
                  className="w-full bg-transparent px-3 py-3.5 text-base font-bold text-white font-mono placeholder:text-slate-600 focus:outline-none tracking-wider disabled:opacity-50"
                />
                {identifier.length > 0 && !loading && (
                  <button
                    type="button"
                    onClick={() => setIdentifier('')}
                    className="p-2 mr-2 text-slate-500 hover:text-slate-300 text-xs cursor-pointer"
                    tabIndex={-1}
                  >
                    ✕
                  </button>
                )}
              </div>
              <p className="mt-1 text-[10px] text-slate-400">
                {lang === 'ar'
                  ? 'اضغط إرسال، وسيظهر طلبك فوراً على شاشة الكاشير للموافقة'
                  : 'Tap below to alert the cashier POS screen — zero passwords or PIN needed.'}
              </p>
            </div>

            <button
              type="submit"
              disabled={loading || identifier.trim().length < 4 || Boolean(successInfo)}
              className="w-full min-h-[54px] py-3.5 px-4 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white rounded-2xl font-black text-sm shadow-[0_4px_20px_rgba(16,185,129,0.35)] transition-all flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer active:scale-[0.99]"
            >
              {loading ? (
                <>
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  <span>{t.loggingIn}</span>
                </>
              ) : successInfo ? (
                <>
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Connected</span>
                </>
              ) : (
                <>
                  <Store className="w-4 h-4" />
                  <span>{lang === 'ar' ? '🏪 طلب موافقة الدخول من الكاشير' : '🏪 Tap to Request POS Approval'}</span>
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>
          </form>

          {/* Divider */}
          <div className="relative my-4">
            <div className="absolute inset-0 flex items-center">
              <div className="w-full border-t border-slate-800" />
            </div>
            <div className="relative flex justify-center text-[10px] uppercase">
              <span className="bg-slate-900 px-2 text-slate-500 font-semibold tracking-wider">
                OR QUICK OPTIONS
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2">
            <a
              href={`https://wa.me/${STORE_WHATSAPP}?text=${encodeURIComponent('Connect My Layali Card')}`}
              target="_blank"
              rel="noreferrer"
              className="w-full py-3 px-4 bg-slate-800/80 hover:bg-slate-800 border border-slate-700 text-emerald-300 rounded-2xl font-bold text-xs transition-all flex items-center justify-center gap-2"
            >
              <MessageCircle className="w-4 h-4 shrink-0" />
              <span>{QUICK_WA_TEXT[lang] || QUICK_WA_TEXT.en}</span>
            </a>

            <button
              type="button"
              onClick={onScanQrClick}
              className="w-full py-3 px-4 bg-slate-950 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 text-slate-200 rounded-2xl font-bold text-xs transition-all flex items-center justify-center gap-2 cursor-pointer"
            >
              <QrCode className="w-4 h-4 text-emerald-400" />
              <span>{t.scanReceipt}</span>
            </button>
          </div>
          <p className="mt-2 text-[10px] text-slate-500 text-center leading-relaxed">
            {t.scanHint}
          </p>
            </>
          )}
        </div>
      </main>

      {/* Footer Support Hotline */}
      <footer className="relative z-10 px-4 py-3 max-w-md mx-auto w-full pb-safe">
        <div className="p-3 bg-slate-900/60 border border-slate-800/60 rounded-2xl flex items-center justify-between text-xs">
          <div className="min-w-0 pr-2">
            <p className="text-[11px] font-bold text-slate-300 truncate">{t.needHelp}</p>
            <p className="text-[10px] text-slate-500 font-mono">Store: +973 1700 0000</p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <a
              href={`https://wa.me/${STORE_WHATSAPP}?text=Hello%20Layali%20Askar%2C%20I%20need%20help%20connecting%20my%20Khata.`}
              target="_blank"
              rel="noreferrer"
              className="py-1.5 px-2.5 bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/30 text-emerald-300 rounded-xl text-[11px] font-bold flex items-center gap-1 transition"
            >
              <MessageCircle className="w-3.5 h-3.5" />
              <span>WhatsApp</span>
            </a>
            <a
              href={`tel:${STORE_PHONE}`}
              className="py-1.5 px-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-[11px] font-bold flex items-center gap-1 transition"
            >
              <PhoneCall className="w-3.5 h-3.5" />
              <span>Call</span>
            </a>
          </div>
        </div>

        <div className="text-center mt-2">
          <p className="text-[9px] text-slate-600 flex items-center justify-center gap-1">
            <ShieldCheck className="w-3 h-3 text-emerald-500/80" />
            <span>100% Secured by Sovereign Khata Vault</span>
          </p>
        </div>
      </footer>
    </div>
  );
}

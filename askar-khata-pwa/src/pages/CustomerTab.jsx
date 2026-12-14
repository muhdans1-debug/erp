import { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import { useParams, useSearchParams, useNavigate } from 'react-router-dom';
import { QRCodeSVG } from 'qrcode.react';
import BarcodeComponent from 'react-barcode';
import {
  ShieldCheck,
  ArrowLeft,
  Share2,
  Lock,
  Unlock,
  CheckCircle2,
  WifiOff,
  Printer,
  PhoneCall,
  MessageCircle,
  Clock,
  QrCode,
  Barcode as BarcodeIcon,
  Eye,
  EyeOff,
  Menu,
  User,
  Users,
  RotateCw,
  Search,
  X,
  ShoppingBag,
  CreditCard,
  Receipt,
  Bell,
  BellRing,
  BellOff,
  Fingerprint,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  Zap,
  Maximize2,
  FileText,
  Store,
  Layers
} from 'lucide-react';
import {
  isPhoneLockAvailable,
  registerPhoneLock,
  verifyPhoneLock,
  isPhoneLockConfigured,
  isSessionVerified,
  createReceiptDeviceToken,
  getDeviceAuthHeaders
} from '../utils/phoneLockAuth';
import { shouldFlipCardOnPointerEnd, formatPaymentChannelLabel } from '../utils/cardGestures';
import {
  persistCustomerSession,
  persistSavedCustomerProfile,
  getOrCreateDeviceId,
  getDeviceLabel,
  getVaultItem,
  getBestDeviceToken
} from '../utils/persistentVault';
import { apiUrl, getLocalStoreBeaconUrl, getRealtimeSseUrl, getRealtimeStreamUrl, resilientApiFetch } from '../utils/apiConfig';
import { buildWalletCardsFromLedger, getMessRowAmounts, normalizeTabPayload } from '../utils/walletCards';
import {
  initCustomerPushNotifications,
  showNativeAndroidBarNotification,
  requestCustomerPushPermission,
  unregisterPushForCustomer,
  fetchNotificationHistory,
  markNotificationsRead
} from '../utils/pushNotifications';
import { useStoreBrand } from '../utils/useStoreBrand';
import { App as CapApp } from '@capacitor/app';

export { buildWalletCardsFromLedger };

const STORE_PHONE = '+97317000000';
const STORE_WHATSAPP = '97333419252';

const TAB_TEXTS = {
  en: {
    brand: 'LAYALI SUPERMARKET',
    portal: 'Official Customer Khata Portal',
    live: 'LIVE LEDGER',
    tabOf: "'s Khata Tab",
    id: 'ID',
    owed: 'Outstanding Balance Owed',
    creditTitle: 'Advance Store Balance',
    limit: 'Monthly Tab Limit',
    allSettled: 'All Settled Up — No Debt Owed',
    viewStatement: 'Official Tax Statement (PDF)',
    secured: 'Secured by Sovereign Khata Vault',
    shareWhatsapp: 'Share Statement on WhatsApp',
    backHome: 'Back to Search',
    offlineSnapshot: 'Offline Snapshot — Reconnecting...',
    customAmount: 'Custom Payment Amount',
    payFull: 'Pay Full Balance',
    networkErr: 'No internet connection detected. Showing saved offline snapshot.',
    needHelp: 'Need help with this bill?',
    callStore: 'Call Store Hotline',
    whatsappHelp: 'WhatsApp Support',
    settledTitle: 'Balance Settled (No Debt)',
    recentPurchases: 'Transaction History',
    transactionsHistory: 'Full Transaction History',
    filterAll: 'All',
    filterPurchases: 'Purchases',
    filterPayments: 'Payments',
    searchTxPlaceholder: 'Search invoice #, item, or amount...',
    clearSearch: 'Clear',
    noTxFound: 'No transactions matching search',
    showingCount: 'Showing',
    of: 'of',
    runningBal: 'Balance',
    currency: 'BHD',
    hideBalance: 'Privacy Mode (Hide)',
    showBalance: 'Show Balance',
    freezeTitle: 'Freeze Account',
    frozenBadge: 'Account Locked / Frozen',
    frozenDesc: 'In-store tab purchases are disabled to protect your account.',
    unfreezeBtn: '🔓 Unlock / Unfreeze Khata',
    freezeBtn: '🔒 Freeze Khata (Lost Card Protection)',
    personalTab: 'Personal Member Card',
    myMessShare: 'My Mess Share',
    fullMess: 'Full Mess',
    allDebt: 'Master Consolidated Card',
    receiptVerifiedTitle: 'Authentic Receipt Verified',
    receiptZeroDrift: '100% Zero-Drift Parity',
    receiptZeroDriftDesc: 'Live cloud balance matches your printed receipt bit-for-bit.',
    counterPassTitle: 'Pay Without Card (Counter Pass)',
    counterPassDesc: 'Show this QR code to the cashier barcode gun at checkout to charge your Khata without carrying your physical card.',
    atCounterBtn: 'I AM AT THE COUNTER',
    atCounterActive: '✅ Cashier Notified (Screen Active)',
    atCounterSending: 'Pinging Register...',
    notifTitle: 'Live Transaction Alerts',
    notifSubtitleActive: '● Active • Instant alert on buy',
    notifSubtitleOff: '○ Off • Tap to enable alerts',
    notifTurnOn: 'Turn On Alerts 🔔',
    notifTurnOff: 'Turn Off Alerts',
    notifTest: 'Test Alert',
    notifActivatedToast: 'Live Alerts Activated 🔔',
    notifActivatedToastDesc: 'Your phone will ring & vibrate with purchase details on every successful counter checkout.',
    tapForQrPass: 'Tap card for Counter QR Pass',
    tapToFlip: 'Tap card to flip',
    seeAll: 'See all',
    frozenShort: 'FROZEN',
    languageLabel: 'Language',
    callStoreShort: 'Call Store'
  },
  ar: {
    brand: 'أسواق ليالي المركزية',
    portal: 'البوابة الرسمية لحسابات الزبائن',
    live: 'حساب مباشر',
    tabOf: ' - كشف الحساب',
    id: 'رقم الحساب',
    owed: 'المبلغ المستحق للدفع',
    creditTitle: 'رصيد مقدم بالمتجر',
    limit: 'الحد الشهري للحساب',
    allSettled: 'تم سداد كامل الحساب — لا توجد مبالغ مستحقة',
    viewStatement: 'كشف الحساب الضريبي الرسمي (PDF)',
    secured: 'محمي بواسطة خزنة الحساب الآمنة',
    shareWhatsapp: 'مشاركة كشف الحساب عبر واتساب',
    backHome: 'العودة للبحث',
    offlineSnapshot: 'نسخة محفوظة بدون إنترنت',
    customAmount: 'مبلغ سداد مخصص',
    payFull: 'سداد كامل المبلغ',
    networkErr: 'لا يوجد اتصال بالإنترنت. يتم عرض النسخة المحفوظة.',
    needHelp: 'هل تحتاج مساعدة في هذه الفاتورة؟',
    callStore: 'الاتصال بالفرع',
    whatsappHelp: 'دعم واتساب',
    settledTitle: 'الحساب مسدد بالكامل (لا توجد ديون)',
    recentPurchases: 'سجل المعاملات والتواريخ',
    transactionsHistory: 'سجل المعاملات بالكامل',
    filterAll: 'الكل',
    filterPurchases: 'مشتريات',
    filterPayments: 'سدادات',
    searchTxPlaceholder: 'ابحث برقم الفاتورة أو الصنف أو المبلغ...',
    clearSearch: 'مسح',
    noTxFound: 'لم يتم العثور على أي معاملات',
    showingCount: 'عرض',
    of: 'من أصل',
    runningBal: 'الرصيد',
    currency: 'د.ب',
    hideBalance: 'وضع الخصوصية (إخفاء)',
    showBalance: 'إظهار الرصيد',
    freezeTitle: 'تجميد الحساب',
    frozenBadge: 'الحساب مجمد / مقفل',
    frozenDesc: 'تم إيقاف المشتريات على الحساب لحماية بطاقتك.',
    unfreezeBtn: '🔓 إلغاء التجميد وفتح الحساب',
    freezeBtn: '🔒 تجميد الحساب (حماية البطاقة المفقودة)',
    personalTab: 'بطاقة العضو الشخصية',
    myMessShare: 'نصيبي من المشترك',
    fullMess: 'مشترك الغرفة بالكامل',
    allDebt: 'البطاقة الشاملة المدمجة',
    receiptVerifiedTitle: 'تم التحقق من صحة الإيصال',
    receiptZeroDrift: 'تطابق كامل 100% بدون أي فرق',
    receiptZeroDriftDesc: 'رصيد السحابة يطابق تماماً الرصيد المطبوع على الإيصال.',
    counterPassTitle: 'الدفع بدون بطاقة (بطاقة الكاونتر)',
    counterPassDesc: 'وجّه هذا الرمز لجهاز قارئ الباركود عند الكاشير لتسجيل مشترياتك في الحساب بدون الحاجة لبطاقتك البلاستيكية.',
    atCounterBtn: 'أنا عند الكاشير',
    atCounterActive: '✅ تم إشعار الكاشير (الشاشة نشطة)',
    atCounterSending: 'جاري الاتصال بالكاشير...',
    notifTitle: 'إشعارات الشراء المباشرة',
    notifSubtitleActive: '● مفعلة • تنبيه فوري عند الشراء',
    notifSubtitleOff: '○ متوقفة • اضغط للتفعيل',
    notifTurnOn: 'تفعيل الإشعارات 🔔',
    notifTurnOff: 'إيقاف الإشعارات',
    notifTest: 'تجربة',
    notifActivatedToast: 'تم تفعيل التنبيهات المباشرة 🔔',
    notifActivatedToastDesc: 'سيرن هاتفك ويهتز مع تفاصيل الفاتورة فور إتمام عملية الشراء عند الكاشير.',
    tapForQrPass: 'اضغط على البطاقة لعرض باركود الكاشير',
    tapToFlip: 'اضغط للرجوع',
    seeAll: 'عرض الكل',
    frozenShort: 'مجمّد',
    languageLabel: 'اللغة',
    callStoreShort: 'اتصل بالمتجر'
  },
  ml: {
    brand: 'അസ്കർ സൂപ്പർമാർക്കറ്റ്',
    portal: 'കസ്റ്റമർ ഖാത്ത പോർട്ടൽ',
    live: 'ലൈവ് ലെഡ്ജർ',
    tabOf: '-ന്റെ ഖാത്ത അക്കൗണ്ട്',
    id: 'ഐഡി',
    owed: 'നൽകാനുള്ള തുക (ബാക്കി)',
    creditTitle: 'അഡ്വാൻസ് സ്റ്റോർ ബാലൻസ്',
    limit: 'പ്രതിമാസ അക്കൗണ്ട് പരിധി',
    allSettled: 'മുഴുവൻ തുകയും അടച്ചു തീർത്തു',
    viewStatement: 'ടാക്സ് സ്റ്റേറ്റ്മെന്റ് (PDF)',
    secured: 'സുരക്ഷിത ഡിജിറ്റൽ ഖാത്ത',
    shareWhatsapp: 'വാട്ട്സ്ആപ്പിൽ പങ്കിടുക',
    backHome: 'തിരികെ പോവുക',
    offlineSnapshot: 'ഓഫ്‌ലൈൻ വിവരങ്ങൾ',
    customAmount: 'മറ്റൊരു തുക നൽകുക',
    payFull: 'മുഴുവൻ തുകയും അടയ്ക്കുക',
    networkErr: 'ഇന്റർനെറ്റ് ലഭ്യമല്ല. ഓഫ്ലൈൻ വിവരങ്ങൾ കാണിക്കുന്നു.',
    needHelp: 'ബില്ലിൽ സംശയമുണ്ടോ?',
    callStore: 'കടയിലേക്ക് വിളിക്കുക',
    whatsappHelp: 'വാട്ട്സ്ആപ്പ് സഹായം',
    settledTitle: 'മുഴുവൻ തുകയും അടച്ചു തീർത്തു',
    recentPurchases: 'ഇടപാടുകളുടെ വിവരങ്ങൾ',
    transactionsHistory: 'മുഴുവൻ ഇടപാടുകളുടെ വിവരങ്ങൾ',
    filterAll: 'എല്ലാം',
    filterPurchases: 'വാങ്ങിയവ',
    filterPayments: 'അടച്ചവ',
    searchTxPlaceholder: 'ബില്ലുകൾ അല്ലെങ്കിൽ സാധനങ്ങൾ തിരയുക...',
    clearSearch: 'ക്ലിയർ',
    noTxFound: 'ഇടപാടുകൾ ഒന്നും കണ്ടെത്തിയില്ല',
    showingCount: 'കാണിക്കുന്നത്',
    of: '/',
    runningBal: 'ബാക്കി',
    currency: 'BHD',
    hideBalance: 'തുക മറയ്ക്കുക (പ്രൈവസി)',
    showBalance: 'തുക കാണിക്കുക',
    freezeTitle: 'അക്കൗണ്ട് മരവിപ്പിക്കുക',
    frozenBadge: 'അക്കൗണ്ട് മരവിപ്പിച്ചിരിക്കുന്നു',
    frozenDesc: 'സുരക്ഷയ്ക്കായി കടയിൽ നിന്നുള്ള വാങ്ങലുകൾ താൽക്കാലികമായി നിർത്തിയിരിക്കുന്നു.',
    unfreezeBtn: '🔓 അക്കൗണ്ട് അൺലോക്ക് ചെയ്യുക',
    freezeBtn: '🔒 അക്കൗണ്ട് ഫ്രീസ് ചെയ്യുക (കാർഡ് നഷ്ടപ്പെട്ടാൽ)',
    personalTab: 'പേഴ്സണൽ അക്കൗണ്ട്',
    myMessShare: 'മെസ്സ് വിഹിതം',
    fullMess: 'മുഴുവൻ മെസ്സ് തുക',
    allDebt: 'മുഴുവൻ കുടിശ്ശിക',
    receiptVerifiedTitle: 'യഥാർത്ഥ രസീത് സ്ഥിരീകരിച്ചു',
    receiptZeroDrift: '100% കൃത്യമായ കണക്ക്',
    receiptZeroDriftDesc: 'നിങ്ങളുടെ കൈവശമുള്ള ബില്ലിലെ തുകയും ഓൺലൈൻ തുകയും ഒന്നുതന്നെയാണ്.',
    counterPassTitle: 'കാർഡില്ലാതെ വാങ്ങുക (കൗണ്ടർ പാസ്)',
    counterPassDesc: 'കാർഡ് കൈവശമില്ലാത്തപ്പോൾ ഈ ക്യുആർ കോഡ് ക്യാഷ്യറുടെ സ്കാനറിന് കാണിക്കുക.',
    atCounterBtn: '⚡ ഞാൻ കൗണ്ടറിലുണ്ട്',
    atCounterActive: '✅ ക്യാഷ്യറെ അറിയിച്ചു',
    atCounterSending: 'കണക്റ്റ് ചെയ്യുന്നു...',
    notifTitle: 'ലൈവ് ട്രാൻസാക്ഷൻ അലേർട്ട്',
    notifSubtitleActive: '● ആക്റ്റീവ് • വാങ്ങുമ്പോൾ അലേർട്ട്',
    notifSubtitleOff: '○ ഓഫ് • ഓൺ ചെയ്യാൻ ടാപ്പ് ചെയ്യുക',
    notifTurnOn: 'അലേർട്ട് ഓൺ ചെയ്യുക 🔔',
    notifTurnOff: 'അലേർട്ട് ഓഫ് ചെയ്യുക',
    notifTest: 'ടെസ്റ്റ്',
    notifActivatedToast: 'ലൈവ് അലേർട്ട് ഓൺ ചെയ്തു 🔔',
    notifActivatedToastDesc: 'കൗണ്ടറിൽ സാധനങ്ങൾ വാങ്ങുമ്പോൾ നിങ്ങളുടെ ഫോണിൽ ശബ്ദവും അലേർട്ടും ലഭിക്കും.',
    tapForQrPass: 'കൗണ്ടർ QR കാണാൻ കാർഡിൽ തൊടുക',
    tapToFlip: 'തിരിക്കാൻ തൊടുക',
    seeAll: 'എല്ലാം കാണുക',
    frozenShort: 'മരവിപ്പിച്ചു',
    languageLabel: 'ഭാഷ',
    callStoreShort: 'വിളിക്കുക'
  },
  bn: {
    brand: 'LAYALI SUPERMARKET',
    portal: 'অফিশিয়াল কাস্টমার খাতা পোর্টাল',
    live: 'লাইভ হিসাব',
    tabOf: '-এর খাতা হিসাব',
    id: 'আইডি',
    owed: 'মোট বাকি পরিমাণ',
    creditTitle: 'অগ্রিম স্টোর ব্যালেন্স',
    limit: 'মাসিক অ্যাকাউন্ট সীমা',
    allSettled: 'সব হিসাব পরিশোধিত — কোনো বাকি নেই',
    viewStatement: 'অফিশিয়াল ট্যাক্স বিবরণ (PDF)',
    secured: 'সুরক্ষিত ডিজিটাল খাতা পোর্টাল',
    shareWhatsapp: 'হোয়াটসঅ্যাপে বিবরণ পাঠান',
    backHome: 'হোমে ফিরে যান',
    offlineSnapshot: 'অফলাইন স্ন্যাপশট — পুনরায় সংযোগ হচ্ছে...',
    customAmount: 'নির্দিষ্ট পরিমাণ টাকা',
    payFull: 'সম্পূর্ণ বাকি পরিশোধ করুন',
    networkErr: 'ইন্টারনেট সংযোগ নেই। সংরক্ষিত তথ্য দেখানো হচ্ছে।',
    needHelp: 'এই বিল নিয়ে সাহায্য প্রয়োজন?',
    callStore: 'দোকানে কল করুন',
    whatsappHelp: 'হোয়াটসঅ্যাপ সহায়তা',
    settledTitle: 'সব হিসাব পরিশোধিত (কোনো বাকি নেই)',
    recentPurchases: 'লেনদেনের ইতিহাস',
    transactionsHistory: 'সম্পূর্ণ লেনদেনের ইতিহাস',
    filterAll: 'সব',
    filterPurchases: 'কেনাকাটা',
    filterPayments: 'পরিশোধ',
    searchTxPlaceholder: 'বিল নম্বর, পণ্য বা পরিমাণ খুঁজুন...',
    clearSearch: 'মুছুন',
    noTxFound: 'কোনো লেনদেন পাওয়া যায়নি',
    showingCount: 'দেখানো হচ্ছে',
    of: 'এর মধ্যে',
    runningBal: 'ব্যালেন্স',
    currency: 'BHD',
    hideBalance: 'প্রাইভেসি মোড (লুকান)',
    showBalance: 'ব্যালেন্স দেখান',
    freezeTitle: 'অ্যাকাউন্ট লক করুন',
    frozenBadge: 'অ্যাকাউন্ট লক / ফ্রিজ করা আছে',
    frozenDesc: 'আপনার অ্যাকাউন্ট সুরক্ষিত রাখতে স্টোর কেনাকাটা সাময়িকভাবে বন্ধ রাখা হয়েছে।',
    unfreezeBtn: '🔓 অ্যাকাউন্ট আনলক করুন',
    freezeBtn: '🔒 খাতা ফ্রিজ করুন (কার্ড হারালে)',
    personalTab: 'ব্যক্তিগত মেম্বার কার্ড',
    myMessShare: 'আমার মেস শেয়ার',
    fullMess: 'পুরো মেস',
    allDebt: 'সমন্বিত মাস্টার কার্ড',
    receiptVerifiedTitle: 'আসল রসিদ যাচাইকৃত',
    receiptZeroDrift: '১০০% নির্ভুল হিসাব',
    receiptZeroDriftDesc: 'লাইভ ক্লাউড ব্যালেন্স আপনার প্রিন্টেড রসিদের সাথে হুবহু মিলে যায়।',
    counterPassTitle: 'কার্ড ছাড়া কেনাকাটা (কাউন্টার পাস)',
    counterPassDesc: 'কার্ড সাথে না থাকলে ক্যাশিয়ারের স্ক্যানারে এই QR কোড দেখান।',
    atCounterBtn: 'আমি কাউন্টারে আছি',
    atCounterActive: '✅ ক্যাশিয়ারকে জানানো হয়েছে',
    atCounterSending: 'সংযোগ হচ্ছে...',
    notifTitle: 'লাইভ লেনদেন অ্যালার্ট',
    notifSubtitleActive: '● চালু • কেনাকাটায় তাৎক্ষণিক অ্যালার্ট',
    notifSubtitleOff: '○ বন্ধ • চালু করতে ট্যাপ করুন',
    notifTurnOn: 'অ্যালার্ট চালু করুন 🔔',
    notifTurnOff: 'অ্যালার্ট বন্ধ করুন',
    notifTest: 'টেস্ট',
    notifActivatedToast: 'লাইভ অ্যালার্ট চালু হয়েছে 🔔',
    notifActivatedToastDesc: 'কাউন্টারে প্রতিটি সফল কেনাকাটায় আপনার ফোনে রিং ও ভাইব্রেশন হবে।',
    tapForQrPass: 'কাউন্টার QR পাসের জন্য কার্ডে ট্যাপ করুন',
    tapToFlip: 'উল্টাতে কার্ডে ট্যাপ করুন',
    seeAll: 'সব দেখুন',
    frozenShort: 'ফ্রিজ',
    languageLabel: 'ভাষা',
    callStoreShort: 'কল করুন'
  },
  hi: {
    brand: 'LAYALI SUPERMARKET',
    portal: 'आधिकारिक ग्राहक खाता पोर्टल',
    live: 'लाइव खाता',
    tabOf: ' का खाता',
    id: 'आईडी',
    owed: 'कुल बकाया राशि',
    creditTitle: 'अग्रिम स्टोर बैलेंस',
    limit: 'मासिक खाता सीमा',
    allSettled: 'सभी बिल चुकता — कोई बकाया नहीं',
    viewStatement: 'आधिकारिक टैक्स विवरण (PDF)',
    secured: 'सुरक्षित डिजिटल खाता पोर्टल',
    shareWhatsapp: 'व्हाट्सएप पर विवरण भेजें',
    backHome: 'होम पर लौटें',
    offlineSnapshot: 'ऑफलाइन स्नैपशॉट — फिर से जुड़ रहा है...',
    customAmount: 'कस्टम भुगतान राशि',
    payFull: 'पूरा बकाया चुकाएं',
    networkErr: 'इंटरनेट कनेक्शन नहीं है। सहेजा गया विवरण दिखाया जा रहा है।',
    needHelp: 'इस बिल में सहायता चाहिए?',
    callStore: 'दुकान पर कॉल करें',
    whatsappHelp: 'व्हाट्सएप सहायता',
    settledTitle: 'खाता चुकता (कोई बकाया नहीं)',
    recentPurchases: 'लेन-देन इतिहास',
    transactionsHistory: 'पूरा लेन-देन इतिहास',
    filterAll: 'सभी',
    filterPurchases: 'खरीदारी',
    filterPayments: 'भुगतान',
    searchTxPlaceholder: 'बिल नंबर, सामान या राशि खोजें...',
    clearSearch: 'साफ़ करें',
    noTxFound: 'कोई लेन-देन नहीं मिला',
    showingCount: 'दिखाया जा रहा है',
    of: 'में से',
    runningBal: 'बैलेंस',
    currency: 'BHD',
    hideBalance: 'प्राइवेसी मोड (छुपाएं)',
    showBalance: 'बैलेंस दिखाएं',
    freezeTitle: 'खाता लॉक करें',
    frozenBadge: 'खाता लॉक / फ्रीज है',
    frozenDesc: 'आपके खाते की सुरक्षा के लिए स्टोर खरीदारी अस्थायी रूप से रोकी गई है।',
    unfreezeBtn: '🔓 खाता अनलॉक करें',
    freezeBtn: '🔒 खाता फ्रीज करें (कार्ड खोने पर)',
    personalTab: 'व्यक्तिगत मेंबर कार्ड',
    myMessShare: 'मेरा मेस हिस्सा',
    fullMess: 'पूरा मेस',
    allDebt: 'मास्टर संयुक्त कार्ड',
    receiptVerifiedTitle: 'असली रसीद सत्यापित',
    receiptZeroDrift: '100% सटीक मिलान',
    receiptZeroDriftDesc: 'लाइव क्लाउड बैलेंस आपकी छपी हुई रसीद से पूरी तरह मेल खाता है।',
    counterPassTitle: 'कार्ड के बिना खरीदें (काउंटर पास)',
    counterPassDesc: 'कार्ड साथ न होने पर कैशियर के स्कैनर को यह QR कोड दिखाएं।',
    atCounterBtn: 'मैं काउंटर पर हूँ',
    atCounterActive: '✅ कैशियर को सूचित किया गया',
    atCounterSending: 'जुड़ रहा है...',
    notifTitle: 'लाइव लेन-देन अलर्ट',
    notifSubtitleActive: '● चालू • खरीदारी पर तुरंत अलर्ट',
    notifSubtitleOff: '○ बंद • चालू करने के लिए टैप करें',
    notifTurnOn: 'अलर्ट चालू करें 🔔',
    notifTurnOff: 'अलर्ट बंद करें',
    notifTest: 'टेस्ट',
    notifActivatedToast: 'लाइव अलर्ट चालू हो गए 🔔',
    notifActivatedToastDesc: 'काउंटर पर हर सफल खरीदारी पर आपके फोन में घंटी और वाइब्रेशन होगा।',
    tapForQrPass: 'काउंटर QR पास के लिए कार्ड पर टैप करें',
    tapToFlip: 'पलटने के लिए कार्ड पर टैप करें',
    seeAll: 'सभी देखें',
    frozenShort: 'फ्रीज',
    languageLabel: 'भाषा',
    callStoreShort: 'कॉल करें'
  }
};

/**
 * Format helper for month grouping in full transaction ledger
 */
function formatMonthYear(dateStr, lang) {
  if (!dateStr) return 'Recent';
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return 'Recent';
    return d.toLocaleDateString(lang === 'ar' ? 'ar-BH' : 'en-GB', {
      month: 'long',
      year: 'numeric'
    });
  } catch {
    return 'Recent';
  }
}

/**
 * Format helper for localized date and time
 */
function formatTxDate(dateStr, lang) {
  if (!dateStr) return { date: '—', time: '' };
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return { date: String(dateStr), time: '' };
    const date = d.toLocaleDateString(lang === 'ar' ? 'ar-BH' : 'en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric'
    });
    const time = d.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    });
    return { date, time };
  } catch {
    return { date: String(dateStr), time: '' };
  }
}

const DEMO_FALLBACK = {
  id: 'DEMO-001',
  name: 'Demo Account',
  cpr: '—',
  phone: '+973 3900 0000',
  balance: 0.000,
  personalBalance: 0.000,
  messShare: 0.000,
  credit_limit: 100.000,
  is_active: 1,
  card_deposit_amount: 0.000,
  card_deposit_status: 'NONE',
  payday_day_of_month: 28,
  messes: [],
  transactions: []
};

function computeEan13Checksum(digits12) {
  if (!digits12 || digits12.length !== 12) return 0;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const digit = parseInt(digits12[i], 10);
    sum += (i % 2 === 0) ? digit : digit * 3;
  }
  const mod = sum % 10;
  return mod === 0 ? 0 : 10 - mod;
}

export default function CustomerTab() {
  const { customerId } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const receiptInv = searchParams.get('receiptInv');
  const { brand, isFlagship } = useStoreBrand();

  const [lang, setLangState] = useState(() => {
    try {
      const saved = localStorage.getItem('khata_lang');
      if (saved && ['en', 'ar', 'ml', 'bn', 'hi'].includes(saved)) return saved;
    } catch {}
    return 'en';
  });
  const setLang = useCallback((nextLang) => {
    const safeLang = ['en', 'ar', 'ml', 'bn', 'hi'].includes(nextLang) ? nextLang : 'en';
    setLangState(safeLang);
    try { localStorage.setItem('khata_lang', safeLang); } catch {}
  }, []);
  const t = TAB_TEXTS[lang] || TAB_TEXTS.en;
  const isRtl = lang === 'ar';

  // Session & Security Detection
  const isDevSession = typeof window !== 'undefined' && Boolean(
    sessionStorage.getItem('khata_dev_jwt') || searchParams.get('dev_mode') === '1'
  );

  // Device Binding: Never lock out explicit /tab/:customerId links
  // When a customer opens their WhatsApp link, it must always display their own account
  const isDeviceBoundToOther = false;

  const pairParam = searchParams.get('pair');
  const cleanLookupKey = String(customerId || '').replace(/^KHATA-/i, '').toLowerCase();

  const checkTrustedDevice = useCallback((id) => {
    if (!id || isDevSession || id === 'demo' || searchParams.get('mock') === '1') return true;
    try {
      if (localStorage.getItem(`khata_device_token_${id}`)) return true;
      const savedBound = localStorage.getItem('my_khata_customer_id') || '';
      if (savedBound && (savedBound === id || (cleanLookupKey.length >= 6 && savedBound.toLowerCase().startsWith(cleanLookupKey)))) {
        return true;
      }
    } catch { }
    return false;
  }, [isDevSession, searchParams, cleanLookupKey]);

  const [isVerifyingPair, setIsVerifyingPair] = useState(Boolean(pairParam));
  const [needsPairVerification, setNeedsPairVerification] = useState(() => {
    if (typeof window === 'undefined') return false;
    if (pairParam) return true;
    return !checkTrustedDevice(customerId);
  });
  const [pairError, setPairError] = useState('');
  const [counterBindReq, setCounterBindReq] = useState(null);
  const [requestingCounterApprove, setRequestingCounterApprove] = useState(false);

  const [phoneLockRequired, setPhoneLockRequired] = useState(() => {
    if (typeof window === 'undefined' || isDevSession) return false;
    if (isSessionVerified(customerId)) return false;
    return isPhoneLockConfigured(customerId);
  });
  const [verifyingPhoneLock, setVerifyingPhoneLock] = useState(false);
  const [phoneLockError, setPhoneLockError] = useState('');

  // Primary Ledger State (normalized + never boots from empty 0.000 stub)
  const [ledger, setLedger] = useState(() => {
    try {
      if (typeof window !== 'undefined' && customerId && !isDeviceBoundToOther) {
        const cached = localStorage.getItem(`khata_tab_cache_${customerId}`);
        if (cached) {
          const parsed = normalizeTabPayload(JSON.parse(cached), customerId);
          if (parsed && (parsed.balance !== 0 || (parsed.transactions || []).length > 0)) {
            return parsed;
          }
        }
      }
    } catch { }
    return null;
  });
  const ledgerRef = useRef(ledger);
  useEffect(() => {
    ledgerRef.current = ledger;
  }, [ledger]);
  const [loading, setLoading] = useState(!ledger);
  const [isSyncing, setIsSyncing] = useState(false);
  const [error, setError] = useState('');
  const [isOffline, setIsOffline] = useState(false);

  // 3D Card Deck State
  const cards = useMemo(() => buildWalletCardsFromLedger(ledger, lang), [ledger, lang]);
  const appliedCardParamRef = useRef(false);
  const [activeCardIndex, setActiveCardIndex] = useState(() => {
    const cardParam = searchParams.get('card');
    if (cardParam) {
      const parsed = parseInt(cardParam, 10);
      if (!isNaN(parsed) && parsed >= 0) return parsed;
    }
    return 0;
  });
  useEffect(() => {
    if (cards.length === 0) return;
    const rawCardParam = (searchParams.get('card') || '').trim().toLowerCase();
    if (!appliedCardParamRef.current && rawCardParam) {
      appliedCardParamRef.current = true;
      if (rawCardParam === 'master' || rawCardParam === 'total' || rawCardParam === 'owed') {
        const idx = cards.findIndex((c) => c.type === 'MASTER');
        if (idx >= 0) { setActiveCardIndex(idx); return; }
      } else if (rawCardParam === 'personal') {
        const idx = cards.findIndex((c) => c.type === 'PERSONAL');
        if (idx >= 0) { setActiveCardIndex(idx); return; }
      } else if (rawCardParam === 'mess') {
        const idx = cards.findIndex((c) => c.type === 'MESS');
        if (idx >= 0) { setActiveCardIndex(idx); return; }
      }
    }
    if (activeCardIndex >= cards.length) {
      setActiveCardIndex(0);
    }
  }, [cards, activeCardIndex, searchParams]);
  const [isCardFlipped, setIsCardFlipped] = useState(() => searchParams.get('flipped') === 'true');
  const [hideBalance, setHideBalance] = useState(() => {
    try {
      return localStorage.getItem('khata_hide_balance') === 'true';
    } catch {
      return false;
    }
  });

  // Peeking Card Overlap Calculations for Swipe Affordance
  const nextCard = cards.length > 1 ? cards[(activeCardIndex + 1) % cards.length] : null;
  const prevCard = cards.length > 1 ? cards[(activeCardIndex - 1 + cards.length) % cards.length] : null;
  const hasNext = cards.length > 1 && (activeCardIndex < cards.length - 1);
  const hasPrev = cards.length > 1 && activeCardIndex > 0;

  // Horizontal Card Drag & Slide Animation States (Swipe Left / Swipe Right)
  const [cardDragX, setCardDragX] = useState(0);
  const [isDraggingCard, setIsDraggingCard] = useState(false);
  const [slidePhase, setSlidePhase] = useState('IDLE'); // 'IDLE' | 'EXIT' | 'ENTER'
  const [slideDir, setSlideDir] = useState('NONE'); // 'LEFT' | 'RIGHT'
  const slideTimerRef = useRef(null);
  const cardGestureIntentRef = useRef('UNDECIDED');
  const isTransitioningRef = useRef(false);
  const transitionTimeoutRef = useRef(null);

  // Active Card Clamp
  const activeCard = cards[activeCardIndex] || cards[0] || {
    id: 'card-default',
    title: 'Layali Khata Tab',
    balance: 0,
    creditLimit: 30,
    theme: 'obsidian',
    isFrozen: false
  };

  // Google Pay Navigation Views: 'MAIN' | 'ALL_TRANSACTIONS'
  const [activeSubView, setActiveSubView] = useState('MAIN');
  const [allTxSearchQuery, setAllTxSearchQuery] = useState('');
  const [allTxTypeFilter, setAllTxTypeFilter] = useState('ALL'); // 'ALL' | 'PURCHASE' | 'PAYMENT'
  const [allTxCardScope, setAllTxCardScope] = useState('ACTIVE'); // 'ACTIVE' | 'ALL_CARDS'
  const [allTxMonthFilter, setAllTxMonthFilter] = useState('ALL');

  // Modal States
  const [isDrawerOpen, setIsDrawerOpen] = useState(() => searchParams.get('drawer') === 'open');
  const [showCounterPass, setShowCounterPass] = useState(() => searchParams.get('counter_pass') === 'open');
  const [showStatementModal, setShowStatementModal] = useState(() => searchParams.get('statement') === 'open');
  const [selectedReceipt, setSelectedReceipt] = useState(null);

  const customerRawId = ledger?.id || customerId || '';

  // Clean, high-contrast scannable Code 128 barcode value (Bahrain 8-digit phone, CPR, card UID, or short ID)
  // Code 128 Mode C numeric compression turns 8 digits into 4 ultra-wide symbol pairs that scan in 0.01s on ALL POS laser guns & 2D imagers
  const customerScanBarcode = useMemo(() => {
    if (ledger?.barcodeCode) {
      return String(ledger.barcodeCode).trim();
    }
    const phoneDigits = String(ledger?.phone || '').replace(/\D/g, '');
    if (phoneDigits.length >= 8) {
      return phoneDigits.slice(-8);
    }
    const cprDigits = String(ledger?.cpr || '').replace(/\D/g, '');
    if (cprDigits.length >= 7) {
      return cprDigits;
    }
    if (ledger?.cardUid) {
      return String(ledger.cardUid).replace(/[:\-]/g, '').toUpperCase();
    }
    return String(customerRawId || '0000').slice(0, 8).toUpperCase();
  }, [ledger, customerRawId]);

  // Guaranteed collision-proof barcode value with KHATA- prefix:
  // When scanned by any POS barcode gun, it triggers customer auto-linking in 0ms and NEVER triggers "Add Product"
  const customerPassBarcodeValue = useMemo(() => {
    return `KHATA-${customerScanBarcode}`;
  }, [customerScanBarcode]);

  const customerTabUrl = useMemo(() => {
    return `https://askar-khata-pwa.vercel.app/tab/${encodeURIComponent(customerRawId)}`;
  }, [customerRawId]);

  // Counter Beacon State + Live Delivery Status Tracking
  const [beaconStatus, setBeaconStatus] = useState(() => searchParams.get('beacon') === 'active' ? 'SENT' : 'IDLE');
  const [beaconDeliveryState, setBeaconDeliveryState] = useState('PENDING'); // 'PENDING' | 'DELIVERED' | 'LINKED' | 'FAILED'
  const [activeBeaconId, setActiveBeaconId] = useState('');
  const [beaconErrorMsg, setBeaconErrorMsg] = useState('');
  const [counterSecondsLeft, setCounterSecondsLeft] = useState(90);

  useEffect(() => {
    if (beaconStatus !== 'SENT') return;
    const timer = setInterval(() => {
      setCounterSecondsLeft(prev => {
        if (prev <= 1) {
          setBeaconStatus('IDLE');
          setActiveBeaconId('');
          setBeaconDeliveryState('PENDING');
          return 90;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [beaconStatus]);

  useEffect(() => {
    if (beaconStatus !== 'SENT' || !activeBeaconId) return;
    let cancelled = false;
    const pollDelivery = async () => {
      try {
        const res = await resilientApiFetch(`/api/khata/present-at-counter/status/${encodeURIComponent(activeBeaconId)}`);
        if (!res.ok || cancelled) return;
        const d = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (d?.status === 'DELIVERED' || d?.status === 'LINKED') {
          setBeaconDeliveryState(d.status);
        }
      } catch { }
    };
    pollDelivery();
    const t = setInterval(pollDelivery, 4000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [beaconStatus, activeBeaconId]);

  // Live Register Alert State
  const [liveTxAlert, setLiveTxAlert] = useState(() => {
    if (searchParams.get('alert') === 'mock') {
      return {
        title: 'Store Purchase Notice',
        message: '3 items (2.500 BHD) via KHATA. Inv #INV-84922',
        amount: 2.500,
        formattedAmount: '2.500 BHD',
        invoiceNo: 'INV-84922'
      };
    }
    return null;
  });
  const handledPushTxIdsRef = useRef(new Map());

  // Dual-tone Web Audio Chime
  const playTxChime = useCallback(() => {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const playTone = (freq, start, duration) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, ctx.currentTime + start);
        gain.gain.setValueAtTime(0.001, ctx.currentTime + start);
        gain.gain.exponentialRampToValueAtTime(0.3, ctx.currentTime + start + 0.04);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + start + duration);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + start);
        osc.stop(ctx.currentTime + start + duration);
      };
      playTone(587.33, 0.0, 0.12); // D5
      playTone(880.00, 0.1, 0.25); // A5
    } catch { }
  }, []);

  // Live Push / Web Notification Enabled state (persisted in localStorage, default ON)
  const [isNotifEnabled, setIsNotifEnabled] = useState(() => {
    try {
      const saved = localStorage.getItem('khata_live_notifications');
      return saved !== null ? saved === 'true' : true;
    } catch {
      return true;
    }
  });
  const isNotifEnabledRef = useRef(isNotifEnabled);
  useEffect(() => {
    isNotifEnabledRef.current = isNotifEnabled;
  }, [isNotifEnabled]);

  const [notifPermission, setNotifPermission] = useState(() => {
    return (typeof window !== 'undefined' && 'Notification' in window) ? Notification.permission : 'default';
  });
  const [pushMode, setPushMode] = useState('INITIALIZING');
  const [notifHistory, setNotifHistory] = useState([]);
  const [unreadNotifCount, setUnreadNotifCount] = useState(0);
  const [showNotifInbox, setShowNotifInbox] = useState(false);

  const knownTxIdsRef = useRef(new Set());
  const isFirstLedgerLoadRef = useRef(true);
  const latestAppliedVersionRef = useRef(0);
  const lastWakeupFetchRef = useRef(0);
  const [streamConnected, setStreamConnected] = useState(false);

  // Master Live Transaction Notification Dispatcher (Sound + Vibration + Toast + Android Bar / Web Push)
  const triggerLiveTransactionNotification = useCallback((tx, options = {}) => {
    if (!tx) return;
    const isEnabled = options.force ? true : isNotifEnabledRef.current;
    if (!isEnabled) return;

    const txKey = String(tx.eventId || tx.id || tx.invoiceNo || tx.reference || `tx_${tx.amount}_${Date.now()}`);
    if (!options.force) {
      const last = handledPushTxIdsRef.current.get(txKey);
      if (last && (Date.now() - last) < 25000) return;
      handledPushTxIdsRef.current.set(txKey, Date.now());
    }

    // 1. Dual-tone supermarket checkout audio chime
    playTxChime();

    // 2. Hardware vibration pulse
    try {
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        navigator.vibrate([120, 60, 120]);
      }
    } catch { }

    // 3. Floating emerald high-contrast alert toast
    const alertAmount = Number(tx.amount || 0);
    const formattedAmt = tx.formattedAmount || `${alertAmount.toFixed(3)} BHD`;
    const alertTitle = (lang === 'ar' && tx.titleAr) ? tx.titleAr : (tx.title || (lang === 'ar' ? 'إشعار معاملة جديدة' : 'Transaction Notice'));
    const alertMsg = (lang === 'ar' && tx.bodyAr) ? tx.bodyAr : (tx.message || `${tx.customerName || ledgerRef.current?.name || 'Customer'}: (${formattedAmt}). Ref #${tx.invoiceNo || tx.reference || tx.id || 'TX'}`);

    setLiveTxAlert({
      title: alertTitle,
      message: alertMsg,
      amount: alertAmount,
      formattedAmount: formattedAmt,
      invoiceNo: tx.invoiceNo || tx.reference || tx.id || 'TX'
    });

    // 4. Native Android Notification Bar (APK LocalNotifications) or Browser Web Notification
    showNativeAndroidBarNotification({
      eventId: txKey,
      title: alertTitle,
      body: alertMsg,
      channelId: tx.channelId || tx.channel || 'transactions_high',
      deepLink: tx.deepLink || (customerId ? `/customer/${customerId}?tx=${encodeURIComponent(txKey)}` : '/')
    }).then((shownNatively) => {
      if (shownNatively) return;
      try {
        if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
          const notifOptions = {
            body: alertMsg,
            icon: '/pwa-192x192.png',
            badge: '/pwa-192x192.png',
            tag: txKey,
            renotify: true
          };
          if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
            navigator.serviceWorker.ready.then((reg) => {
              reg.showNotification(alertTitle, notifOptions).catch(() => {
                new Notification(alertTitle, notifOptions);
              });
            }).catch(() => {
              new Notification(alertTitle, notifOptions);
            });
          } else {
            new Notification(alertTitle, notifOptions);
          }
        }
      } catch { }
    }).catch(() => {});
  }, [lang, customerId, playTxChime]);

  // Toggle Live Notifications On/Off
  const handleToggleNotifications = useCallback(async () => {
    const nextState = !isNotifEnabled;
    setIsNotifEnabled(nextState);
    try {
      localStorage.setItem('khata_live_notifications', String(nextState));
    } catch { }

    if (nextState) {
      const perm = await requestCustomerPushPermission();
      setNotifPermission(perm);
      const targetCustId = ledgerRef.current?.id || customerId;
      if (targetCustId) {
        initCustomerPushNotifications({ customerId: targetCustId, lang, enabled: true })
          .then((res) => { if (res?.mode) setPushMode(res.mode); })
          .catch(() => {});
      }
      playTxChime();
      try {
        if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
          navigator.vibrate(60);
        }
      } catch { }
      setLiveTxAlert({
        title: t.notifActivatedToast,
        message: t.notifActivatedToastDesc,
        amount: 0,
        formattedAmount: 'ACTIVE',
        invoiceNo: 'LIVE-ALERT'
      });
    } else {
      const targetCustId = ledgerRef.current?.id || customerId;
      if (targetCustId) unregisterPushForCustomer(targetCustId).catch(() => {});
      try {
        if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
          navigator.vibrate(30);
        }
      } catch { }
    }
  }, [isNotifEnabled, customerId, lang, playTxChime, t.notifActivatedToast, t.notifActivatedToastDesc]);

  // Test Live Alert Button (fires native bar notification + server test push if reachable)
  const handleTestLiveAlert = useCallback(() => {
    setIsDrawerOpen(false);
    const targetCustId = ledgerRef.current?.id || customerId;
    triggerLiveTransactionNotification({
      eventId: `TEST_${Date.now()}`,
      title: lang === 'ar' ? 'تجربة إشعار الشراء المباشر' : 'Layali Khata • Live Bar Test',
      message: `${ledgerRef.current?.name || 'Customer'}: 3 items (2.500 BHD) via KHATA. Inv #INV-TEST-${Math.floor(Math.random() * 9000 + 1000)}`,
      amount: 2.500,
      formattedAmount: '2.500 BHD',
      invoiceNo: `TEST-${Date.now().toString().slice(-4)}`,
      channelId: 'transactions_high'
    }, { force: true });
    if (targetCustId) {
      resilientApiFetch('/api/notifications/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerId: targetCustId,
          customerName: ledgerRef.current?.name || 'Customer',
          amount: 2.500
        })
      }).catch(() => {});
    }
  }, [lang, customerId, triggerLiveTransactionNotification]);

  // Fetch Live Ledger Data (Strictly No-Cache + Monotonic Version Ordering)
  const fetchLedger = useCallback(async (signal, fetchOptions = {}) => {
    const requestStartedMs = Date.now();
    try {
      if (!ledgerRef.current) setLoading(true);
      setError('');

      const savedPin = localStorage.getItem(`khata_pin_${customerId}`) || '';
      const savedJwt = localStorage.getItem(`khata_jwt_${customerId}`) || '';
      const devJwt = typeof window !== 'undefined' ? sessionStorage.getItem('khata_dev_jwt') : null;
      const deviceAuthHeaders = getDeviceAuthHeaders(customerId);
      const headers = {
        'Content-Type': 'application/json',
        ...(savedPin ? { 'x-khata-pin': savedPin } : {}),
        ...(devJwt ? { 'Authorization': `Bearer ${devJwt}` } : (savedJwt ? { 'Authorization': `Bearer ${savedJwt}` } : {})),
        ...deviceAuthHeaders
      };

      const tabPath = `/api/khata/${encodeURIComponent(customerId)}/tab`;
      const res = await resilientApiFetch(tabPath, {
        headers,
        cache: 'no-store',
        signal: signal instanceof AbortSignal ? signal : undefined
      });

      let finalRes = res;
      if (res.status === 401 || res.status === 403) {
        finalRes = await resilientApiFetch(tabPath, {
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          signal: signal instanceof AbortSignal ? signal : undefined
        });
      }

      if (!finalRes.ok) {
        const errBody = await finalRes.json().catch(() => ({}));
        throw new Error(errBody.error || errBody.message || 'Customer Khata record not found');
      }

      const data = await finalRes.json();
      if (data?.isLocked) {
        throw new Error('Account temporarily locked');
      }
      const incomingVersionMs = Number(data?.serverVersionMs || Date.now());
      if (
        !fetchOptions.force &&
        latestAppliedVersionRef.current > 0 &&
        requestStartedMs < latestAppliedVersionRef.current - 500 &&
        incomingVersionMs < latestAppliedVersionRef.current
      ) {
        return; // Drop out-of-order stale response started before newer stream/push update
      }
      latestAppliedVersionRef.current = Math.max(latestAppliedVersionRef.current, incomingVersionMs);

      const customerRecord = normalizeTabPayload(data, customerId);
      const allTx = customerRecord.transactions;

      setLedger(customerRecord);
      setIsOffline(false);

      // Real-time live transaction diff detection
      if (allTx && allTx.length > 0) {
        if (isFirstLedgerLoadRef.current) {
          allTx.forEach(tx => {
            const id = String(tx.id || tx.invoiceNo || tx.reference || `${tx.date}_${tx.amount}`);
            knownTxIdsRef.current.add(id);
          });
          isFirstLedgerLoadRef.current = false;
        } else {
          const newTxList = allTx.filter(tx => {
            const id = String(tx.id || tx.invoiceNo || tx.reference || `${tx.date}_${tx.amount}`);
            return !knownTxIdsRef.current.has(id);
          });

          allTx.forEach(tx => {
            const id = String(tx.id || tx.invoiceNo || tx.reference || `${tx.date}_${tx.amount}`);
            knownTxIdsRef.current.add(id);
          });

          if (newTxList.length > 0) {
            const latestNewTx = newTxList[0];
            triggerLiveTransactionNotification({
              title: lang === 'ar' ? 'عملية شراء جديدة معتمدة' : 'New Approved Purchase',
              message: `${customerRecord.name}: ${Number(latestNewTx.amount || 0).toFixed(3)} BHD via KHATA. Inv #${latestNewTx.invoiceNo || latestNewTx.id || 'INV'}`,
              amount: latestNewTx.amount,
              formattedAmount: `${Number(latestNewTx.amount || 0).toFixed(3)} BHD`,
              invoiceNo: latestNewTx.invoiceNo || latestNewTx.id || 'INV'
            });
          }
        }
      }

      if (!isDevSession) {
        try {
          const bindId = customerRecord.id || customerId;
          persistCustomerSession(bindId);
          const digits = String(customerRecord.phone || '').replace(/\D/g, '');
          const masked = digits.length >= 4 ? `+*** ***${digits.slice(-4)}` : '';
          persistSavedCustomerProfile({ customerId: bindId, customerName: customerRecord.name, maskedPhone: masked }).catch(() => {});
          // Self-heal legacy browser-minted dev_token_* back to server-signed khata_tok.* without clobbering existing signed tokens
          getBestDeviceToken(bindId).then((tok) => {
            if (!String(tok || '').startsWith('khata_tok.') && checkTrustedDevice(bindId)) {
              const devId = getOrCreateDeviceId();
              resilientApiFetch(`/api/khata/${encodeURIComponent(bindId)}/refresh-device-token`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-device-id': devId },
                body: JSON.stringify({ deviceId: devId })
              })
                .then((r) => (r.ok ? r.json() : null))
                .then((d) => {
                  if (d?.success && d?.deviceToken) {
                    persistCustomerSession(bindId, d.deviceToken);
                  }
                })
                .catch(() => {});
            }
          }).catch(() => {});
        } catch { }
      }

      // Never cache an unhydrated zero-tx 0.000 onboarding stub over real history
      try {
        const shouldCache = customerRecord.balance !== 0 || (customerRecord.transactions || []).length > 0;
        if (shouldCache) {
          localStorage.setItem(
            `khata_tab_cache_${customerId}`,
            JSON.stringify({ ...customerRecord, cachedAt: Date.now() })
          );
        }
      } catch { }
    } catch (err) {
      if (err.name === 'AbortError') return;
      try {
        const cached = localStorage.getItem(`khata_tab_cache_${customerId}`);
        if (cached) {
          setLedger(JSON.parse(cached));
          setIsOffline(true);
          return;
        }
      } catch { }
      if (customerId === 'demo' || searchParams.get('mock') === '1') {
        setLedger(DEMO_FALLBACK);
      } else {
        setError(err.message || 'Cannot reach central Khata ledger.');
      }
    } finally {
      setLoading(false);
    }
  }, [customerId, isDevSession, lang, triggerLiveTransactionNotification]);

  // Smooth Manual Refresh with full 360-deg animation and haptic feedback
  const handleManualRefresh = useCallback(async () => {
    if (isSyncing) return;
    setIsSyncing(true);
    try {
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        navigator.vibrate(25);
      }
    } catch { }

    const startTime = Date.now();
    try {
      await fetchLedger();
    } finally {
      const elapsed = Date.now() - startTime;
      const minDuration = 700; // Guarantee full 360° spin
      if (elapsed < minDuration) {
        await new Promise((r) => setTimeout(r, minDuration - elapsed));
      }
      setIsSyncing(false);
    }
  }, [fetchLedger, isSyncing]);

  // Verify ?pair= token on mount when arriving from WhatsApp link or Sunmi Counter QR
  useEffect(() => {
    if (!pairParam) {
      setIsVerifyingPair(false);
      setNeedsPairVerification(!checkTrustedDevice(customerId));
      return;
    }

    let active = true;
    setIsVerifyingPair(true);
    setPairError('');

    resilientApiFetch('/api/khata/verify-pair-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pairToken: pairParam,
        deviceId: getOrCreateDeviceId(),
        deviceLabel: getDeviceLabel()
      })
    })
      .then(r => r.json().catch(() => ({})))
      .then(data => {
        if (!active) return;
        if (data?.success && data?.customerId && data?.deviceToken) {
          persistCustomerSession(data.customerId, data.deviceToken);
          try {
            localStorage.setItem('khata_device_token', data.deviceToken);
            localStorage.setItem(`khata_device_token_${customerId}`, data.deviceToken);
          } catch { }
          setNeedsPairVerification(false);
          setIsVerifyingPair(false);
          try {
            window.history.replaceState({}, '', window.location.pathname);
          } catch { }
        } else {
          setIsVerifyingPair(false);
          setNeedsPairVerification(true);
          setPairError(data?.error || 'This pairing link has expired. Please tap WhatsApp below for a new link.');
        }
      })
      .catch(() => {
        if (!active) return;
        setIsVerifyingPair(false);
        setNeedsPairVerification(true);
        setPairError('Unable to verify link. Please check internet and try again.');
      });

    return () => { active = false; };
  }, [pairParam, customerId, checkTrustedDevice]);

  // Poll pending counter/WhatsApp verification when opened from an unverified raw /tab/:id URL
  useEffect(() => {
    if (!counterBindReq?.requestId) return;
    let active = true;
    const deviceId = getOrCreateDeviceId();
    const poll = async () => {
      if (!active) return;
      try {
        const res = await resilientApiFetch(
          `/api/khata/bind-status/${encodeURIComponent(counterBindReq.requestId)}?deviceId=${encodeURIComponent(deviceId)}`
        );
        const data = await res.json().catch(() => ({}));
        if (!active) return;
        if (data?.status === 'APPROVED' && data?.customerId && data?.deviceToken) {
          persistCustomerSession(data.customerId, data.deviceToken);
          try {
            localStorage.setItem('khata_device_token', data.deviceToken);
            localStorage.setItem(`khata_device_token_${customerId}`, data.deviceToken);
          } catch { }
          setCounterBindReq(null);
          setNeedsPairVerification(false);
          return;
        }
        if (data?.status === 'DENIED' || data?.status === 'EXPIRED' || data?.status === 'DEVICE_LIMIT_REACHED') {
          setCounterBindReq(null);
          setPairError(data?.error || 'Verification declined or expired. Please try again.');
        }
      } catch { }
    };
    const timer = setInterval(poll, 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [counterBindReq, customerId]);

  const requestBindVerification = async (preferredMode = 'COUNTER') => {
    if (requestingCounterApprove) return;
    setRequestingCounterApprove(true);
    setPairError('');
    try {
      let cachedFcm = null;
      try { cachedFcm = localStorage.getItem('khata_fcm_token') || null; } catch {}
      const res = await resilientApiFetch('/api/khata/bind-phone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: preferredMode,
          customerId,
          deviceId: getOrCreateDeviceId(),
          deviceLabel: getDeviceLabel(),
          ...(cachedFcm ? { fcmToken: cachedFcm } : {})
        })
      });
      const data = await res.json().catch(() => ({}));
      if (data?.success && data?.pendingVerification) {
        setCounterBindReq(data);
        if (preferredMode === 'WHATSAPP' && data.whatsappConfirmUrl) {
          try {
            window.open(data.whatsappConfirmUrl, '_blank', 'noopener,noreferrer');
          } catch { }
        }
      } else {
        setPairError(data?.error || 'Could not send verification request. Please try again.');
      }
    } catch {
      setPairError('Network error. Please check Wi-Fi or mobile data.');
    } finally {
      setRequestingCounterApprove(false);
    }
  };

  const handleRequestCounterApprove = () => requestBindVerification('COUNTER');
  const handleVerifyWithWhatsApp = () => requestBindVerification('WHATSAPP');

  useEffect(() => {
    const controller = new AbortController();
    if (!isDeviceBoundToOther && !phoneLockRequired && !needsPairVerification && !isVerifyingPair && customerId) {
      fetchLedger(controller.signal);
    }
    return () => controller.abort();
  }, [customerId, fetchLedger, isDeviceBoundToOther, phoneLockRequired, needsPairVerification, isVerifyingPair]);

  // Real-Time Balance Stream via Cloudflare Durable Object WebSocket (+ SSE Fallback)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (isDeviceBoundToOther || phoneLockRequired || needsPairVerification || isVerifyingPair) return;
    const streamCustId = String(ledger?.id || customerId || '').trim();
    if (!streamCustId || streamCustId === 'demo') return;

    let socket = null;
    let sseSource = null;
    let reconnectTimer = null;
    let pingTimer = null;
    let isCleanedUp = false;
    let consecutiveWsFailures = 0;

    const handleStreamPayload = (data) => {
      if (!data || data.type === 'PONG' || data.type === 'STREAM_READY') return;
      if (data.type === 'BEACON_STATUS') {
        const frame = data.payload || data;
        if (frame.beaconStatus === 'DELIVERED' || frame.beaconStatus === 'LINKED') {
          setBeaconDeliveryState(frame.beaconStatus);
          setBeaconStatus('SENT');
        }
        return;
      }
      if (data.type === 'BALANCE_UPDATED' || data.type === 'LEDGER_CHANGED' || data.type === 'FREEZE_UPDATED' || data.type === 'TRANSACTION_NOTIFICATION') {
        const frame = data.payload || data;
        const incomingVer = Number(frame.versionMs || Date.now());
        if (incomingVer >= latestAppliedVersionRef.current) {
          latestAppliedVersionRef.current = incomingVer;
        }
        // Optimistically reflect balance immediately for instant zero-lag perception while full /tab statement hydrates
        if (
          frame.newBalance !== undefined &&
          frame.newBalance !== null &&
          !isNaN(Number(frame.newBalance)) &&
          !ledgerRef.current?.hasMessGroup
        ) {
          const nextBal = Number(Number(frame.newBalance).toFixed(3));
          setLedger((prev) => (prev ? { ...prev, balance: nextBal, personalBalance: nextBal } : prev));
        }
        if (frame.txType && frame.txType !== 'FREEZE_UPDATED' && Number(frame.amount || 0) > 0) {
          triggerLiveTransactionNotification({
            eventId: frame.eventId || `${frame.txType}_${incomingVer}`,
            txType: frame.txType,
            customerId: streamCustId,
            amount: frame.amount,
            newBalance: frame.newBalance,
            invoiceNo: frame.invoiceNo || '',
            reference: frame.reference || ''
          });
        }
        fetchLedger(undefined, { force: true });
      }
    };

    const startSseFallback = () => {
      if (isCleanedUp || typeof EventSource === 'undefined') return;
      try {
        const dt = getDeviceAuthHeaders(customerId)['x-khata-device-token'] || '';
        sseSource = new EventSource(getRealtimeSseUrl(streamCustId, dt));
        sseSource.addEventListener('ready', () => {
          setStreamConnected(true);
        });
        sseSource.addEventListener('balance', (ev) => {
          try {
            handleStreamPayload(JSON.parse(ev.data));
          } catch {}
        });
        sseSource.onerror = () => {
          setStreamConnected(false);
          if (sseSource) {
            sseSource.close();
            sseSource = null;
          }
          if (!isCleanedUp) {
            reconnectTimer = setTimeout(connectWs, 5000);
          }
        };
      } catch {
        setStreamConnected(false);
      }
    };

    const connectWs = () => {
      if (isCleanedUp) return;
      try {
        const dt = getDeviceAuthHeaders(customerId)['x-khata-device-token'] || '';
        socket = new WebSocket(getRealtimeStreamUrl(streamCustId, dt));
        socket.onopen = () => {
          consecutiveWsFailures = 0;
          setStreamConnected(true);
          if (pingTimer) clearInterval(pingTimer);
          pingTimer = setInterval(() => {
            if (socket && socket.readyState === WebSocket.OPEN) {
              try {
                socket.send('PING');
              } catch {}
            }
          }, 25000);
        };
        socket.onmessage = (event) => {
          try {
            handleStreamPayload(JSON.parse(event.data));
          } catch {}
        };
        socket.onclose = () => {
          setStreamConnected(false);
          if (pingTimer) {
            clearInterval(pingTimer);
            pingTimer = null;
          }
          if (isCleanedUp) return;
          consecutiveWsFailures++;
          if (consecutiveWsFailures >= 2) {
            startSseFallback();
          } else {
            reconnectTimer = setTimeout(connectWs, Math.min(12000, consecutiveWsFailures * 2000));
          }
        };
        socket.onerror = () => {
          if (socket) socket.close();
        };
      } catch {
        consecutiveWsFailures++;
        if (consecutiveWsFailures >= 2) startSseFallback();
      }
    };

    connectWs();
    return () => {
      isCleanedUp = true;
      setStreamConnected(false);
      if (pingTimer) clearInterval(pingTimer);
      if (socket) socket.close();
      if (sseSource) sseSource.close();
      if (reconnectTimer) clearTimeout(reconnectTimer);
    };
  }, [customerId, ledger?.id, isDeviceBoundToOther, phoneLockRequired, needsPairVerification, isVerifyingPair, fetchLedger, triggerLiveTransactionNotification]);

  // Instant Wakeup Refresh Listeners: Browser tab visibility, window focus, network recovery, and Capacitor App foreground resume
  useEffect(() => {
    if (!customerId || isDeviceBoundToOther || phoneLockRequired || needsPairVerification || isVerifyingPair) return;

    const triggerWakeupFetch = () => {
      const now = Date.now();
      if (now - lastWakeupFetchRef.current < 400) return;
      lastWakeupFetchRef.current = now;
      fetchLedger(undefined, { force: true });
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') triggerWakeupFetch();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', triggerWakeupFetch);
    window.addEventListener('online', triggerWakeupFetch);

    let capListener = null;
    try {
      capListener = CapApp.addListener('appStateChange', ({ isActive }) => {
        if (isActive) triggerWakeupFetch();
      });
    } catch {}

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', triggerWakeupFetch);
      window.removeEventListener('online', triggerWakeupFetch);
      if (capListener && typeof capListener.then === 'function') {
        capListener.then((h) => h?.remove?.()).catch(() => {});
      }
    };
  }, [customerId, isDeviceBoundToOther, phoneLockRequired, needsPairVerification, isVerifyingPair, fetchLedger]);

  // Auto-dismiss live checkout alert
  useEffect(() => {
    if (!liveTxAlert) return;
    const timer = setTimeout(() => setLiveTxAlert(null), 8000);
    return () => clearTimeout(timer);
  }, [liveTxAlert]);

  // Service Worker Push Event Fallback
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const handleSwMessage = (event) => {
      if (event.data?.type === 'PUSH_TRANSACTION_NOTIFICATION') {
        const payload = event.data.payload;
        if (!payload) return;
        const incomingId = payload.customerId ? String(payload.customerId).trim().toLowerCase() : '';
        const curId = customerId ? String(customerId).trim().toLowerCase() : '';
        const curLedgerId = ledgerRef.current?.id ? String(ledgerRef.current.id).trim().toLowerCase() : '';
        if (incomingId && (incomingId === curId || (curLedgerId && incomingId === curLedgerId))) {
          triggerLiveTransactionNotification(payload);
          fetchLedger(undefined, { force: true });
        }
      }
    };
    navigator.serviceWorker.addEventListener('message', handleSwMessage);
    return () => navigator.serviceWorker.removeEventListener('message', handleSwMessage);
  }, [customerId, fetchLedger, triggerLiveTransactionNotification]);

  // Always-On Adaptive Safety Polling (Decoupled from notification toggle so balance always stays live)
  useEffect(() => {
    if (!customerId || isDeviceBoundToOther || phoneLockRequired || needsPairVerification || isVerifyingPair) return;
    const intervalMs = streamConnected ? 25000 : 4000;
    const pollInterval = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        fetchLedger();
      }
    }, intervalMs);
    return () => clearInterval(pollInterval);
  }, [streamConnected, customerId, isDeviceBoundToOther, phoneLockRequired, needsPairVerification, isVerifyingPair, fetchLedger]);

  const refreshNotifHistory = useCallback(async () => {
    const targetId = ledgerRef.current?.id || customerId;
    if (!targetId) return;
    const hist = await fetchNotificationHistory(targetId, 30);
    setNotifHistory(hist.notifications || []);
    setUnreadNotifCount(hist.unreadCount || 0);
  }, [customerId]);

  // Register Native Android FCM & Web Push once customer session is active
  useEffect(() => {
    const activeCustId = ledger?.id || customerId;
    if (!activeCustId || isDeviceBoundToOther || phoneLockRequired || needsPairVerification || isVerifyingPair) return;

    initCustomerPushNotifications({
      customerId: activeCustId,
      lang,
      enabled: isNotifEnabled,
      onNotificationTap: () => {
        fetchLedger();
        refreshNotifHistory();
      },
      onForegroundTransaction: (incomingTx) => {
        triggerLiveTransactionNotification(incomingTx);
        fetchLedger();
        refreshNotifHistory();
      }
    }).then((res) => {
      if (res?.mode) setPushMode(res.mode);
    }).catch(() => {});

    refreshNotifHistory();
  }, [
    ledger?.id,
    customerId,
    lang,
    isNotifEnabled,
    isDeviceBoundToOther,
    phoneLockRequired,
    needsPairVerification,
    isVerifyingPair,
    fetchLedger,
    refreshNotifHistory,
    triggerLiveTransactionNotification
  ]);

  // Tab visibility & Capacitor native resume sync (catches missed background alerts immediately)
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        fetchLedger();
        refreshNotifHistory();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    let capListener = null;
    try {
      capListener = CapApp.addListener('appStateChange', ({ isActive }) => {
        if (isActive) {
          fetchLedger();
          refreshNotifHistory();
        }
      });
    } catch {}
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      capListener?.then?.((h) => h?.remove?.())?.catch?.(() => {});
    };
  }, [fetchLedger, refreshNotifHistory]);

  // Verified Multi-Gateway "I AM AT THE COUNTER" Beacon (Checks HTTP response + Tracks Counter Delivery)
  const handleAnnounceAtCounter = async () => {
    if (beaconStatus === 'SENDING') return;
    setBeaconStatus('SENDING');
    setBeaconErrorMsg('');
    setBeaconDeliveryState('PENDING');
    try {
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        navigator.vibrate([60, 40, 60]);
      }
    } catch { }

    const payload = JSON.stringify({
      customerId: ledger?.id || customerId,
      customerName: ledger?.name || 'Customer',
      terminalId: 'T1',
      timestamp: Date.now()
    });

    const headers = { 'Content-Type': 'application/json' };

    const cloudPromise = resilientApiFetch('/api/khata/present-at-counter', {
      method: 'POST',
      headers,
      body: payload
    })
      .then(async (r) => ({ source: 'cloud', ok: r.ok, data: await r.json().catch(() => ({})) }))
      .then((res) => (res.ok ? res : Promise.reject(new Error('cloud_not_ok'))));

    const localBeaconUrl = getLocalStoreBeaconUrl();
    const localPromise = localBeaconUrl
      ? fetch(localBeaconUrl, {
          method: 'POST',
          headers,
          body: payload
        })
          .then(async (r) => ({ source: 'local', ok: r.ok, data: await r.json().catch(() => ({})) }))
          .then((res) => (res.ok ? res : Promise.reject(new Error('local_not_ok'))))
      : Promise.reject(new Error('no_local'));

    // Fastest gateway wins immediately instead of blocking on a slower/dead path
    const winner = await Promise.any([localPromise, cloudPromise]).catch(() => null);

    if (winner?.ok) {
      setActiveBeaconId(winner.data?.beaconId || '');
      setBeaconDeliveryState(winner.source === 'local' ? 'DELIVERED' : 'PENDING');
      setBeaconStatus('SENT');
      setCounterSecondsLeft(90);
    } else {
      setBeaconDeliveryState('FAILED');
      setBeaconStatus('IDLE');
      setBeaconErrorMsg(
        lang === 'ar'
          ? 'تعذر الاتصال بالكاشير. يرجى عرض رمز QR أو البطاقة.'
          : 'Could not reach counter network. Please show your Khata QR above.'
      );
    }
  };

  const [showFreezeModal, setShowFreezeModal] = useState(false);
  const [togglingFreeze, setTogglingFreeze] = useState(false);
  const [freezePinInput, setFreezePinInput] = useState('');
  const [freezeRequiresPin, setFreezeRequiresPin] = useState(false);
  const [freezeHasPin, setFreezeHasPin] = useState(false);
  const [freezeError, setFreezeError] = useState('');
  const [showCreateFreezePin, setShowCreateFreezePin] = useState(false);
  const [newFreezePin, setNewFreezePin] = useState('');

  // Instant Card Freeze Toggle (Elder-safe in-app modal guard)
  const handleToggleFreeze = () => {
    if (!ledger) return;
    setFreezePinInput('');
    setFreezeRequiresPin(false);
    setFreezeHasPin(Boolean(ledger.hasPin));
    setFreezeError('');
    setShowCreateFreezePin(false);
    setNewFreezePin('');
    setShowFreezeModal(true);
  };

  const executeToggleFreeze = async (overrideToken = '') => {
    if (!ledger || togglingFreeze) return;
    const targetId = ledger.id || customerId;
    const isCurrentlyActive = !(ledger.is_frozen === 1 || ledger.isFrozen === true || ledger.is_active === 0);
    setTogglingFreeze(true);
    setFreezeError('');
    try {
      const devToken = overrideToken || (await getBestDeviceToken(targetId)) || (await getBestDeviceToken(customerId));
      const devId = getOrCreateDeviceId();

      const reqHeaders = { 'Content-Type': 'application/json', 'x-device-id': devId };
      if (devToken) {
        reqHeaders['x-khata-token'] = devToken;
        reqHeaders['Authorization'] = `Bearer ${devToken}`;
      }
      if (freezePinInput.trim()) {
        reqHeaders['x-khata-pin'] = freezePinInput.trim();
      }

      const res = await resilientApiFetch(`/api/khata/${encodeURIComponent(targetId)}/freeze`, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify({
          freeze: isCurrentlyActive,
          deviceId: devId,
          ...(freezePinInput.trim() ? { pin: freezePinInput.trim() } : {})
        })
      });
      const result = await res.json().catch(() => ({}));
      if (result.deviceToken) {
        persistCustomerSession(targetId, result.deviceToken);
      }
      if (result.success) {
        const nextActive = result.is_active !== undefined ? Number(result.is_active) : (isCurrentlyActive ? 0 : 1);
        const nextFrozen = result.is_frozen !== undefined ? Number(result.is_frozen) : (nextActive === 0 ? 1 : 0);
        const updated = {
          ...ledger,
          is_active: nextActive,
          is_frozen: nextFrozen,
          isFrozen: Boolean(nextFrozen),
          ...(result.hasPin !== undefined ? { hasPin: Boolean(result.hasPin) } : {})
        };
        setLedger(updated);
        try {
          localStorage.setItem(`khata_tab_cache_${customerId}`, JSON.stringify(updated));
        } catch { }
        setShowFreezeModal(false);
      } else {
        const resolvedHasPin = result.hasPin !== undefined ? Boolean(result.hasPin) : Boolean(ledger.hasPin);
        setFreezeHasPin(resolvedHasPin);
        if (result.hasPin !== undefined) {
          setLedger((prev) => (prev ? { ...prev, hasPin: Boolean(result.hasPin) } : prev));
        }
        if (res.status === 401 || res.status === 403 || result.requiresPin || result.code === 'DEVICE_REVERIFICATION_REQUIRED') {
          setFreezeRequiresPin(true);
        }
        setFreezeError(result.error || 'Failed to update account freeze state');
      }
    } catch {
      setFreezeError('Connection error updating account lock status');
    } finally {
      setTogglingFreeze(false);
    }
  };

  const handleCreateFreezePinAndSubmit = async () => {
    const clean = newFreezePin.trim();
    if (!/^\d{4}$/.test(clean)) {
      setFreezeError(lang === 'ar' ? 'أدخل رمز PIN من 4 أرقام بالضبط' : 'Please enter exactly 4 digits for your new PIN');
      return;
    }
    const targetId = ledger?.id || customerId;
    setTogglingFreeze(true);
    setFreezeError('');
    try {
      const res = await resilientApiFetch('/api/auth/change-pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uuid: targetId, newPin: clean })
      });
      const data = await res.json().catch(() => ({}));
      if (data?.success) {
        if (data.deviceToken) persistCustomerSession(targetId, data.deviceToken);
        setLedger((prev) => (prev ? { ...prev, hasPin: true } : prev));
        setFreezeHasPin(true);
        setFreezePinInput(clean);
        setShowCreateFreezePin(false);
        setTogglingFreeze(false);
        await executeToggleFreeze(data.deviceToken || '');
        return;
      }
      setFreezeError(data?.error || 'Could not save new PIN');
    } catch {
      setFreezeError('Connection error saving PIN');
    } finally {
      setTogglingFreeze(false);
    }
  };

  // Transition Lock: Prevents bounce oscillation while animating
  const lockTransition = useCallback((durationMs = 380) => {
    isTransitioningRef.current = true;
    if (transitionTimeoutRef.current) clearTimeout(transitionTimeoutRef.current);
    transitionTimeoutRef.current = setTimeout(() => {
      isTransitioningRef.current = false;
    }, durationMs);
  }, []);

  // Buttery Smooth Horizontal Card Slide Lifecycle (Direction or Direct Index)
  const handleSlideCard = useCallback((directionOrIndex) => {
    if (cards.length <= 1 || isTransitioningRef.current) return;

    let targetIndex;
    let isNext;

    if (typeof directionOrIndex === 'number') {
      if (directionOrIndex === activeCardIndex || directionOrIndex < 0 || directionOrIndex >= cards.length) return;
      targetIndex = directionOrIndex;
      isNext = directionOrIndex > activeCardIndex;
    } else {
      isNext = directionOrIndex === 'NEXT';
      targetIndex = isNext
        ? (activeCardIndex + 1) % cards.length
        : (activeCardIndex - 1 + cards.length) % cards.length;
    }

    setIsCardFlipped(false);
    setCardDragX(0);

    setSlideDir(isNext ? 'LEFT' : 'RIGHT');
    setSlidePhase('EXIT');
    lockTransition(380);

    if (slideTimerRef.current) clearTimeout(slideTimerRef.current);
    slideTimerRef.current = setTimeout(() => {
      setActiveCardIndex(targetIndex);
      setSlidePhase('ENTER');

      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setSlidePhase('IDLE');
          setSlideDir('NONE');
        });
      });
    }, 150);
  }, [activeCardIndex, cards.length, lockTransition]);

  // Keyboard Navigation for Card Carousel
  const handleCarouselKeyDown = useCallback((e) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (hasNext) handleSlideCard('NEXT');
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (hasPrev) handleSlideCard('PREV');
    } else if (e.key === 'Home') {
      e.preventDefault();
      if (activeCardIndex !== 0) handleSlideCard(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      if (activeCardIndex !== cards.length - 1) handleSlideCard(cards.length - 1);
    }
  }, [hasNext, hasPrev, activeCardIndex, cards.length, handleSlideCard]);

  // Compute 60/120 FPS GPU Horizontal Slide Transform
  const cardSlideTransform = useMemo(() => {
    if (cardDragX !== 0) {
      return {
        transform: `translate3d(${cardDragX}px, 0, 0) rotate(${cardDragX * 0.024}deg)`,
        transition: 'none',
        opacity: Math.max(0.72, 1 - Math.abs(cardDragX) * 0.0016)
      };
    }
    if (slidePhase === 'EXIT') {
      const exitX = slideDir === 'LEFT' ? '-115%' : '115%';
      const exitRot = slideDir === 'LEFT' ? '-5deg' : '5deg';
      return {
        transform: `translate3d(${exitX}, 0, 0) rotate(${exitRot}) scale(0.92)`,
        transition: 'transform 160ms cubic-bezier(0.4, 0, 1, 1), opacity 150ms ease-out',
        opacity: 0
      };
    }
    if (slidePhase === 'ENTER') {
      const enterX = slideDir === 'LEFT' ? '90%' : '-90%';
      const enterRot = slideDir === 'LEFT' ? '4deg' : '-4deg';
      return {
        transform: `translate3d(${enterX}, 0, 0) rotate(${enterRot}) scale(0.94)`,
        transition: 'none',
        opacity: 0
      };
    }
    return {
      transform: 'translate3d(0, 0, 0) rotate(0deg) scale(1)',
      transition: 'transform 340ms cubic-bezier(0.22, 1, 0.36, 1), opacity 260ms ease-out',
      opacity: 1
    };
  }, [cardDragX, slidePhase, slideDir]);

  // Touch gesture handlers on physical card
  const cardTouchStartXRef = useRef(0);
  const cardTouchStartYRef = useRef(0);
  const cardTouchStartTimeRef = useRef(0);
  const lastTouchFlipAtRef = useRef(0);

  const handleCardTouchStart = (e) => {
    cardTouchStartXRef.current = e.touches[0].clientX;
    cardTouchStartYRef.current = e.touches[0].clientY;
    cardTouchStartTimeRef.current = Date.now();
    cardGestureIntentRef.current = 'UNDECIDED';
    setIsDraggingCard(false);
  };

  const handleCardTouchMove = (e) => {
    if (isTransitioningRef.current) return;
    const currentX = e.touches[0].clientX;
    const currentY = e.touches[0].clientY;
    const deltaX = currentX - cardTouchStartXRef.current;
    const deltaY = currentY - cardTouchStartYRef.current;

    if (cardGestureIntentRef.current === 'UNDECIDED') {
      if (Math.abs(deltaX) > 7 && Math.abs(deltaX) > Math.abs(deltaY)) {
        cardGestureIntentRef.current = 'HORIZONTAL';
        setIsDraggingCard(true);
      } else if (Math.abs(deltaY) > 7 && Math.abs(deltaY) > Math.abs(deltaX)) {
        cardGestureIntentRef.current = 'VERTICAL';
      }
    }

    if (cardGestureIntentRef.current === 'HORIZONTAL') {
      let dampedX = deltaX;
      if (activeCardIndex === 0 && deltaX > 0) dampedX = deltaX * 0.28;
      else if (activeCardIndex === cards.length - 1 && deltaX < 0) dampedX = deltaX * 0.28;
      setCardDragX(dampedX);
    }
  };

  const handleCardTouchEnd = (e) => {
    const endX = e.changedTouches[0].clientX;
    const endY = e.changedTouches[0].clientY;
    const deltaX = endX - cardTouchStartXRef.current;
    const deltaY = endY - cardTouchStartYRef.current;
    const duration = Date.now() - cardTouchStartTimeRef.current;
    const intent = cardGestureIntentRef.current;
    cardGestureIntentRef.current = 'UNDECIDED';
    setIsDraggingCard(false);

    if (intent === 'HORIZONTAL' || (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) > 20)) {
      const isFastFlick = duration < 280 && Math.abs(deltaX) > 25;
      const passedThreshold = Math.abs(cardDragX || deltaX) > 45 || isFastFlick;

      if (passedThreshold) {
        if ((cardDragX < 0 || deltaX < 0) && hasNext) {
          handleSlideCard('NEXT');
          return;
        } else if ((cardDragX > 0 || deltaX > 0) && hasPrev) {
          handleSlideCard('PREV');
          return;
        }
      }
      setCardDragX(0);
      return;
    }
    setCardDragX(0);

    if (shouldFlipCardOnPointerEnd({
      deltaX,
      deltaY,
      durationMs: duration,
      intent,
      target: e.target
    })) {
      lastTouchFlipAtRef.current = Date.now();
      handleToggleCardFlip();
    }
  };

  // Mouse Drag Swiping for Desktop
  const isMouseDownRef = useRef(false);
  const cardMouseStartXRef = useRef(0);
  const cardMouseStartYRef = useRef(0);

  const handleCardMouseDown = (e) => {
    if (e.button !== 0) return;
    isMouseDownRef.current = true;
    cardMouseStartXRef.current = e.clientX;
    cardMouseStartYRef.current = e.clientY;
    cardTouchStartTimeRef.current = Date.now();
    cardGestureIntentRef.current = 'UNDECIDED';
    setIsDraggingCard(false);
  };

  const handleCardMouseMove = (e) => {
    if (!isMouseDownRef.current || isTransitioningRef.current) return;
    const deltaX = e.clientX - cardMouseStartXRef.current;
    const deltaY = e.clientY - cardMouseStartYRef.current;

    if (cardGestureIntentRef.current === 'UNDECIDED') {
      if (Math.abs(deltaX) > 6 && Math.abs(deltaX) > Math.abs(deltaY)) {
        cardGestureIntentRef.current = 'HORIZONTAL';
        setIsDraggingCard(true);
      } else if (Math.abs(deltaY) > 7 && Math.abs(deltaY) > Math.abs(deltaX)) {
        cardGestureIntentRef.current = 'VERTICAL';
      }
    }

    if (cardGestureIntentRef.current === 'HORIZONTAL') {
      let dampedX = deltaX;
      if (activeCardIndex === 0 && deltaX > 0) dampedX = deltaX * 0.28;
      else if (activeCardIndex === cards.length - 1 && deltaX < 0) dampedX = deltaX * 0.28;
      setCardDragX(dampedX);
    }
  };

  const handleCardMouseUp = (e) => {
    if (!isMouseDownRef.current) return;
    isMouseDownRef.current = false;
    const deltaX = e.clientX - cardMouseStartXRef.current;
    const deltaY = e.clientY - cardMouseStartYRef.current;
    const duration = Date.now() - cardTouchStartTimeRef.current;
    const intent = cardGestureIntentRef.current;
    cardGestureIntentRef.current = 'UNDECIDED';
    setIsDraggingCard(false);

    if (intent === 'HORIZONTAL') {
      const isFastFlick = duration < 280 && Math.abs(deltaX) > 25;
      const passedThreshold = Math.abs(cardDragX || deltaX) > 45 || isFastFlick;

      if (passedThreshold) {
        if ((cardDragX < 0 || deltaX < 0) && hasNext) {
          handleSlideCard('NEXT');
          return;
        } else if ((cardDragX > 0 || deltaX > 0) && hasPrev) {
          handleSlideCard('PREV');
          return;
        }
      }
    }
    setCardDragX(0);

    if (
      Date.now() - lastTouchFlipAtRef.current > 450 &&
      shouldFlipCardOnPointerEnd({
        deltaX,
        deltaY,
        durationMs: duration,
        intent,
        target: e.target
      })
    ) {
      handleToggleCardFlip();
    }
  };

  const handleCardMouseLeave = () => {
    if (isMouseDownRef.current) {
      isMouseDownRef.current = false;
      cardGestureIntentRef.current = 'UNDECIDED';
      setIsDraggingCard(false);
      setCardDragX(0);
    }
  };

  const handleToggleCardFlip = () => {
    setIsCardFlipped(prev => !prev);
  };

  // Share Statement via WhatsApp
  const handleShareWhatsApp = () => {
    if (!ledger) return;
    const balanceNum = Number(activeCard.balance || 0);
    const balanceStr = Math.abs(balanceNum).toFixed(3);
    const isSettled = Math.abs(balanceNum) < 0.0005;

    let textStr = '';
    if (lang === 'ar') {
      textStr = `*${brand.displayName} - كشف الحساب*\nالزبون: ${ledger.name}\nالبطاقة: ${activeCard.title}\n${isSettled ? 'الحالة: الحساب مسدد بالكامل' : `المبلغ المستحق: ${balanceStr} د.ب`}\nرابط الكشف: ${window.location.href}`;
    } else {
      textStr = `*${brand.khataHeader} Tab*\nCustomer: ${ledger.name}\nCard: ${activeCard.title}\n${isSettled ? 'Status: Fully Settled' : `Outstanding Balance: BHD ${balanceStr}`}\nView Statement: ${window.location.href}`;
    }
    window.open(`https://wa.me/?text=${encodeURIComponent(textStr)}`, '_blank');
  };

  // Google Pay Transactions Filtering
  const allTransactions = useMemo(() => {
    return ledger?.transactions || ledger?.statement || [];
  }, [ledger]);

  // Recent 10 Transactions (Card-Bound)
  const recent10Tx = useMemo(() => {
    let list = allTransactions;
    if (activeCard.type === 'PERSONAL') {
      list = list.filter(tx => !tx.mess_id && tx.walletName !== 'Room Mess');
    } else if (activeCard.type === 'MESS' && activeCard.messId) {
      list = list.filter(tx => tx.mess_id === activeCard.messId);
    }
    return list.slice(0, 10);
  }, [allTransactions, activeCard]);

  // Full Transactions Filtered & Grouped
  const filteredAllTx = useMemo(() => {
    return allTransactions.filter(tx => {
      // Scope filter
      if (allTxCardScope === 'ACTIVE') {
        if (activeCard.type === 'PERSONAL' && (tx.mess_id || tx.walletName === 'Room Mess')) return false;
        if (activeCard.type === 'MESS' && tx.mess_id !== activeCard.messId) return false;
      }
      // Type filter
      if (allTxTypeFilter === 'PURCHASE' && tx.type !== 'PURCHASE' && tx.type !== 'CHARGE') return false;
      if (allTxTypeFilter === 'PAYMENT' && tx.type !== 'PAYMENT') return false;
      // Search filter
      if (allTxSearchQuery) {
        const q = allTxSearchQuery.toLowerCase();
        const inv = String(tx.invoiceNo || tx.reference || '').toLowerCase();
        const amt = String(tx.amount || '').toLowerCase();
        const items = Array.isArray(tx.items) ? tx.items.map(i => i.name?.toLowerCase()).join(' ') : '';
        if (!inv.includes(q) && !amt.includes(q) && !items.includes(q)) return false;
      }
      // Month filter
      if (allTxMonthFilter !== 'ALL') {
        const d = tx.timestamp || tx.created_at || '';
        if (!d.startsWith(allTxMonthFilter)) return false;
      }
      return true;
    });
  }, [allTransactions, allTxCardScope, activeCard, allTxTypeFilter, allTxSearchQuery, allTxMonthFilter]);

  // Month-grouped records for All Transactions
  const groupedAllTx = useMemo(() => {
    const groups = {};
    for (const tx of filteredAllTx) {
      const monthKey = formatMonthYear(tx.timestamp || tx.created_at, lang);
      if (!groups[monthKey]) groups[monthKey] = [];
      groups[monthKey].push(tx);
    }
    return groups;
  }, [filteredAllTx, lang]);

  // Security Gate: Account Mismatch Lockout Screen
  if (isDeviceBoundToOther) {
    return (
      <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-4 text-white">
        <div className="bg-slate-900 border border-rose-500/30 rounded-3xl p-8 w-full max-w-md text-center shadow-2xl">
          <div className="w-16 h-16 bg-rose-500/20 text-rose-400 rounded-full flex items-center justify-center mx-auto mb-4 border border-rose-500/40">
            <Lock className="w-8 h-8 text-rose-400" />
          </div>
          <span className="text-[10px] font-mono tracking-widest uppercase px-3 py-1 rounded-full bg-rose-500/20 text-rose-300 font-bold border border-rose-500/30">
            Account Protected
          </span>
          <h2 className="text-xl font-black text-white mt-4 mb-2">Personal Khata Locked</h2>
          <p className="text-slate-300 text-xs mb-6 leading-relaxed">
            This device is registered to another Khata account. Opening another patron's tab is restricted for camp privacy.
          </p>
          <button
            type="button"
            onClick={() => { window.location.href = `/tab/${encodeURIComponent(boundCustomerId)}`; }}
            className="w-full py-4 bg-emerald-600 hover:bg-emerald-500 text-white font-black rounded-2xl text-sm transition cursor-pointer flex items-center justify-center gap-2 shadow-lg"
          >
            <ShieldCheck className="w-5 h-5" />
            <span>Return to My Khata</span>
          </button>
          <button
            type="button"
            onClick={() => {
              persistCustomerSession(customerId);
              window.location.reload();
            }}
            className="w-full mt-3 py-3.5 bg-slate-800 hover:bg-slate-700 text-emerald-400 border border-emerald-500/30 font-bold rounded-2xl text-xs transition cursor-pointer flex items-center justify-center gap-2"
          >
            <Unlock className="w-4 h-4" />
            <span>Switch Device to this Account</span>
          </button>
        </div>
      </div>
    );
  }

  // Security Gate: Biometric Phone Lock Gate
  if (phoneLockRequired) {
    const handleUnlock = async () => {
      setVerifyingPhoneLock(true);
      setPhoneLockError('');
      try {
        const res = await verifyPhoneLock(customerId);
        if (res.success) {
          setPhoneLockRequired(false);
          fetchLedger();
        } else {
          setPhoneLockError(res.error || 'Authentication cancelled');
        }
      } catch (e) {
        setPhoneLockError(e.message || 'Verification failed');
      } finally {
        setVerifyingPhoneLock(false);
      }
    };

    return (
      <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-4 text-white">
        <div className="bg-slate-900 border border-slate-800 rounded-3xl p-8 w-full max-w-md text-center shadow-2xl">
          <div className="w-20 h-20 bg-emerald-500/20 text-emerald-400 rounded-3xl flex items-center justify-center mx-auto mb-5 border-2 border-emerald-500/40">
            <Fingerprint className="w-12 h-12" />
          </div>
          <span className="text-[10px] font-mono tracking-widest uppercase px-3 py-1 rounded-full bg-emerald-500/20 text-emerald-300 font-bold border border-emerald-500/30">
            Biometric Phone Lock
          </span>
          <h2 className="text-2xl font-black text-white mt-4 mb-2">Touch to Unlock</h2>
          <p className="text-slate-300 text-xs mb-6 leading-relaxed">
            Use your phone fingerprint, face unlock, or screen pattern to open your Khata tab.
          </p>
          {phoneLockError && (
            <div className="mb-4 p-3 bg-rose-500/15 border border-rose-500/30 rounded-2xl text-rose-300 text-xs font-semibold">
              {phoneLockError}
            </div>
          )}
          <button
            type="button"
            onClick={handleUnlock}
            disabled={verifyingPhoneLock}
            className="w-full py-4 px-6 bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white font-black rounded-2xl text-sm transition flex items-center justify-center gap-2 cursor-pointer shadow-lg"
          >
            {verifyingPhoneLock ? 'Verifying...' : 'Unlock with Phone Lock'}
          </button>
        </div>
      </div>
    );
  }

  // Security Gate: Elder-Safe 1-Tap Pairing Gate for Unverified Devices
  if (isVerifyingPair) {
    return (
      <div className="min-h-screen bg-[#000000] text-white flex flex-col items-center justify-center p-6 text-center font-sans">
        <div className="w-12 h-12 rounded-full border-4 border-emerald-500/30 border-t-emerald-400 animate-spin mb-4" />
        <p className="text-sm font-bold text-emerald-400">
          {lang === 'ar' ? 'جارٍ ربط هاتفك بأمان...' : 'Connecting your phone safely...'}
        </p>
      </div>
    );
  }

  if (needsPairVerification) {
    return (
      <div className="min-h-screen bg-slate-950 text-white flex flex-col items-center justify-center p-4 font-sans">
        <div className="bg-slate-900 border border-slate-800 rounded-3xl p-6 w-full max-w-md text-center shadow-2xl space-y-5">
          <div className="w-16 h-16 bg-emerald-500/20 text-emerald-400 rounded-2xl flex items-center justify-center mx-auto border border-emerald-500/40">
            <ShieldCheck className="w-9 h-9" />
          </div>
          <div>
            <span className="text-[10px] font-mono tracking-widest uppercase px-3 py-1 rounded-full bg-emerald-500/15 text-emerald-300 font-bold border border-emerald-500/30">
              {lang === 'ar' ? 'حماية الخصوصية' : '1-Tap Phone Check'}
            </span>
            <h2 className="text-xl font-black text-white mt-3 mb-1.5">
              {lang === 'ar' ? 'تأكيد فتح حساب الخاتا' : 'Verify Your Phone'}
            </h2>
            <p className="text-slate-300 text-xs leading-relaxed">
              {lang === 'ar'
                ? 'لحماية حسابك من الغرباء، اضغط الزر الأخضر لتأكيد رقمك عبر واتساب بدون كتابة أي رموز.'
                : 'To protect your balance from others, tap below to confirm once via WhatsApp or ask the Layali cashier.'}
            </p>
          </div>

          {pairError && (
            <div className="p-3 bg-rose-950/60 border border-rose-500/40 rounded-2xl text-rose-200 text-xs font-medium">
              {pairError}
            </div>
          )}

          {counterBindReq ? (
            <div className="p-4 bg-emerald-950/40 border border-emerald-500/40 rounded-2xl space-y-3">
              <p className="text-xs font-bold text-white">
                {lang === 'ar' ? 'أظهر هذا الرمز للكاشير أو أكّد في واتساب:' : 'Show this code to Layali cashier or tap WhatsApp:'}
              </p>
              <div className="inline-block px-5 py-2 rounded-2xl bg-slate-950 border border-emerald-500/40 font-mono text-2xl font-black tracking-[0.3em] text-emerald-400">
                {counterBindReq.shortCode}
              </div>
              <p className="text-[11px] text-slate-400">
                {lang === 'ar' ? 'انتظر هنا بعد الموافقة — سيفتح حسابك تلقائياً' : 'Keep this screen open — unlocks automatically in ~2 seconds after approval'}
              </p>
              {counterBindReq.whatsappConfirmUrl && (
                <a
                  href={counterBindReq.whatsappConfirmUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-1 w-full py-3.5 px-4 bg-emerald-600 hover:bg-emerald-500 text-white font-black rounded-2xl text-xs flex items-center justify-center gap-2 shadow-lg"
                >
                  <MessageCircle className="w-4 h-4" />
                  <span>{lang === 'ar' ? '✅ اضغط لإرسال الرمز في واتساب' : '✅ Tap to Send Code in WhatsApp'}</span>
                </a>
              )}
              <button
                type="button"
                onClick={() => {
                  setCounterBindReq(null);
                  setPairError('');
                }}
                className="w-full py-2.5 px-4 bg-slate-950 hover:bg-slate-800 border border-slate-800 text-slate-300 rounded-2xl font-bold text-xs cursor-pointer"
              >
                {lang === 'ar' ? 'إلغاء / إعادة المحاولة' : 'Cancel / Try Again'}
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              <button
                type="button"
                onClick={handleRequestCounterApprove}
                disabled={requestingCounterApprove}
                className="w-full py-4 px-5 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-black rounded-2xl text-sm flex items-center justify-center gap-2 shadow-lg cursor-pointer disabled:opacity-50"
              >
                <Store className="w-5 h-5" />
                <span>
                  {requestingCounterApprove
                    ? (lang === 'ar' ? 'جاري إرسال الطلب...' : 'Sending request...')
                    : (lang === 'ar' ? '🏪 أنا عند الكاشير (طلب موافقة)' : '🏪 I Am at Counter (Ask Cashier to Approve)')}
                </span>
              </button>

              <button
                type="button"
                onClick={handleVerifyWithWhatsApp}
                disabled={requestingCounterApprove}
                className="w-full py-3.5 px-4 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white font-bold rounded-2xl text-xs flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <MessageCircle className="w-4 h-4 text-emerald-400" />
                <span>
                  {requestingCounterApprove
                    ? (lang === 'ar' ? 'جاري التحضير...' : 'Starting verification...')
                    : (lang === 'ar' ? '💬 تأكيد بضغطة واحدة عبر واتساب' : '💬 Verify with WhatsApp (1 Tap)')}
                </span>
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  // Error state when ledger failed to load
  if (!loading && !ledger && error) {
    return (
      <div className="min-h-screen bg-[#000000] text-white flex flex-col items-center justify-center p-6 text-center font-sans">
        <div className="max-w-sm w-full p-6 bg-[#121214] border border-white/10 rounded-3xl shadow-2xl flex flex-col items-center gap-4">
          <div className="w-16 h-16 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
            <WifiOff className="w-8 h-8" />
          </div>
          <div>
            <h2 className="text-lg font-black text-white mb-1">
              {lang === 'ar' ? 'جارٍ إعادة الاتصال بالخاتا...' : 'Connecting to Khata Tab...'}
            </h2>
            <p className="text-xs text-slate-400 leading-relaxed">
              {error}
            </p>
          </div>
          <button
            type="button"
            onClick={() => fetchLedger()}
            className="w-full py-3.5 px-4 bg-[#0071E3] hover:bg-[#0077ED] active:scale-95 text-white font-bold rounded-2xl text-sm transition shadow-lg cursor-pointer flex items-center justify-center gap-2"
          >
            <RotateCw className="w-4 h-4" />
            <span>{lang === 'ar' ? 'إعادة المحاولة الآن' : 'Tap to Reconnect'}</span>
          </button>
        </div>
      </div>
    );
  }

  // Loading Skeleton
  if (loading || !ledger) {
    return (
      <div className="min-h-screen bg-[#000000] text-white flex flex-col items-center justify-between p-4 animate-pulse">
        <header
          style={{ paddingTop: 'max(14px, calc(env(safe-area-inset-top, 0px) + 8px))' }}
          className="w-full max-w-md flex items-center justify-between pb-2"
        >
          <div className="w-10 h-10 bg-white/10 rounded-2xl" />
          <div className="w-32 h-6 bg-white/10 rounded-xl" />
          <div className="w-20 h-10 bg-white/10 rounded-2xl" />
        </header>
        <main className="w-full max-w-md flex-1 flex flex-col gap-4 my-auto">
          <div className="w-full aspect-[1.58/1] bg-white/5 border border-white/10 rounded-3xl" />
          <div className="h-32 bg-white/5 border border-white/10 rounded-3xl" />
        </main>
      </div>
    );
  }

  return (
    <div
      dir={isRtl ? 'rtl' : 'ltr'}
      className="min-h-[100dvh] bg-[#000000] text-[#FFFAFA] font-sans flex flex-col items-center justify-between selection:bg-[#0071E3] selection:text-white relative overflow-x-hidden"
    >
      {/* ─────────────────────────────────────────────────────────────
          1. REAL-TIME REGISTER ALERT TOAST (Safe-area aware, under apex)
          ───────────────────────────────────────────────────────────── */}
      {liveTxAlert && (
        <aside
          role="alert"
          style={{ top: 'calc(max(14px, env(safe-area-inset-top, 0px)) + 58px)' }}
          className="fixed left-3 right-3 z-[70] max-w-md mx-auto p-3.5 rounded-2xl bg-[#121214]/95 border-2 border-emerald-400 shadow-[0_12px_40px_rgba(16,185,129,0.45)] text-white animate-in slide-in-from-top duration-200 flex items-center justify-between gap-3 backdrop-blur-xl"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/20 border border-emerald-400/50 flex items-center justify-center shrink-0 text-emerald-300">
              <ShoppingBag className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-emerald-400">
                  {liveTxAlert.title || 'Store Purchase Notice'}
                </span>
                <span className="text-xs font-mono font-black text-white">
                  {liveTxAlert.formattedAmount || `${Number(liveTxAlert.amount || 0).toFixed(3)} BHD`}
                </span>
              </div>
              <p className="text-[11px] text-neutral-300 truncate font-medium">
                {liveTxAlert.message || `Invoice #${liveTxAlert.invoiceNo || 'INV'}: Balance updated`}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setLiveTxAlert(null)}
            className="w-7 h-7 rounded-lg bg-white/10 hover:bg-white/20 text-neutral-300 hover:text-white flex items-center justify-center transition cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </aside>
      )}

      {/* ─────────────────────────────────────────────────────────────
          2. APEX BAR (Header: Hamburger Menu, Brand & Privacy Eye)
          ───────────────────────────────────────────────────────────── */}
      <header
        style={{ paddingTop: 'max(14px, calc(env(safe-area-inset-top, 0px) + 8px))' }}
        className="w-full max-w-md px-4 pb-3 flex items-center justify-between shrink-0 border-b border-white/[0.08] bg-[#0A0A0A]/95 backdrop-blur-xl z-30"
      >
        {/* Left: 0ms PointerDown Hamburger Menu Button */}
        <div className="w-20 flex items-center justify-start shrink-0">
          <button
            type="button"
            onClick={() => setIsDrawerOpen(true)}
            onPointerDown={() => setIsDrawerOpen(true)}
            className="h-10 px-2.5 sm:px-3 bg-white/10 hover:bg-white/15 active:scale-95 border border-white/15 rounded-2xl flex items-center gap-1.5 text-white transition cursor-pointer shadow-xs"
            title="Open Menu & Tools"
          >
            <Menu className="w-5 h-5 text-[#0071E3] shrink-0" />
            <span className="text-[11px] font-bold font-mono tracking-wider hidden sm:inline">MENU</span>
          </button>
        </div>

        {/* Center: Brand Title */}
        <div className="flex-1 flex flex-col items-center justify-center text-center px-1 min-w-0 pointer-events-none">
          <div className="flex items-center justify-center gap-1.5 leading-none">
            <span className="text-sm font-black tracking-wider text-white">
              {brand.shortBadge}
            </span>
            <span className="text-sm font-black tracking-wider text-[#0071E3]">
              KHATA
            </span>
          </div>
          <span className="text-[10px] text-neutral-400 font-sans tracking-wide mt-0.5">{brand.arabicName}</span>
        </div>

        {/* Right: Refresh & Hide Balance Toggle */}
        <div className="w-20 flex items-center justify-end gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              setShowNotifInbox(true);
              const targetId = ledger?.id || customerId;
              if (targetId && unreadNotifCount > 0) {
                setUnreadNotifCount(0);
                markNotificationsRead(targetId);
              }
            }}
            className="relative w-9 h-9 rounded-2xl bg-white/10 hover:bg-white/15 active:scale-95 border border-white/15 flex items-center justify-center text-white transition cursor-pointer shrink-0"
            title={lang === 'ar' ? 'سجل الإشعارات' : 'Notification History'}
          >
            <Bell className={`w-3.5 h-3.5 ${unreadNotifCount > 0 ? 'text-emerald-400' : 'text-neutral-300'}`} />
            {unreadNotifCount > 0 && (
              <span className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-emerald-500 text-white text-[9px] font-black flex items-center justify-center shadow">
                {unreadNotifCount > 9 ? '9+' : unreadNotifCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={handleManualRefresh}
            disabled={isSyncing}
            className={`w-9 h-9 rounded-2xl bg-white/10 hover:bg-white/15 active:scale-95 border border-white/15 flex items-center justify-center text-white transition cursor-pointer shrink-0 ${isSyncing ? 'opacity-80 pointer-events-none' : ''
              }`}
            title="Refresh Ledger"
          >
            <RotateCw
              className={`w-3.5 h-3.5 transition-colors duration-200 ${isSyncing ? 'animate-spin text-[#0071E3]' : 'text-neutral-300'
                }`}
            />
          </button>
          <button
            type="button"
            onClick={() => {
              setHideBalance(prev => {
                const next = !prev;
                try { localStorage.setItem('khata_hide_balance', String(next)); } catch { }
                return next;
              });
            }}
            className="w-9 h-9 rounded-2xl bg-white/10 hover:bg-white/15 active:scale-95 border border-white/15 flex items-center justify-center text-white transition cursor-pointer shrink-0"
            title={hideBalance ? t.showBalance : t.hideBalance}
          >
            {hideBalance ? <EyeOff className="w-3.5 h-3.5 text-amber-400" /> : <Eye className="w-3.5 h-3.5 text-neutral-300" />}
          </button>
        </div>
      </header>

      {/* ─────────────────────────────────────────────────────────────
          3. MAIN VIEW: CONDITIONAL (ALL TRANSACTIONS vs 3D CARD HERO)
          ───────────────────────────────────────────────────────────── */}
      {activeSubView === 'ALL_TRANSACTIONS' ? (
        /* ═════════════════════════════════════════════════════════════
           GOOGLE PAY ALL TRANSACTIONS DEDICATED VIEW
           ═════════════════════════════════════════════════════════════ */
        <div className="w-full max-w-md flex-1 flex flex-col overflow-y-auto px-4 py-3 space-y-3.5">
          {/* Subview Nav Header */}
          <div className="flex items-center justify-between shrink-0 pb-2 border-b border-white/10">
            <button
              type="button"
              onClick={() => setActiveSubView('MAIN')}
              className="flex items-center gap-2 text-xs font-bold text-white hover:text-[#0071E3] transition cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Wallet</span>
            </button>
            <span className="text-[10px] font-mono font-bold bg-[#0071E3]/20 text-[#0071E3] px-2.5 py-0.5 rounded-full border border-[#0071E3]/30">
              {filteredAllTx.length} items
            </span>
          </div>

          {/* Search Bar */}
          <div className="relative flex items-center bg-[#161616] border border-white/15 rounded-full px-3.5 py-2">
            <Search className="w-4 h-4 text-neutral-400 shrink-0 mr-2" />
            <input
              type="text"
              value={allTxSearchQuery}
              onChange={(e) => setAllTxSearchQuery(e.target.value)}
              placeholder={t.searchTxPlaceholder}
              className="w-full bg-transparent text-xs text-white placeholder-neutral-500 focus:outline-hidden font-medium"
            />
            {allTxSearchQuery && (
              <button
                type="button"
                onClick={() => setAllTxSearchQuery('')}
                className="text-neutral-400 hover:text-white p-0.5 rounded-full cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Filter Chips */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 text-xs no-scrollbar">
            {['ALL', 'PURCHASE', 'PAYMENT'].map((type) => (
              <button
                key={type}
                type="button"
                onClick={() => setAllTxTypeFilter(type)}
                className={`px-3 py-1 rounded-full text-xs font-bold shrink-0 transition cursor-pointer border ${allTxTypeFilter === type
                    ? 'bg-[#0071E3] text-white border-[#0071E3]'
                    : 'bg-white/5 hover:bg-white/10 text-neutral-400 border-white/10'
                  }`}
              >
                {type === 'ALL' ? t.filterAll : type === 'PURCHASE' ? t.filterPurchases : t.filterPayments}
              </button>
            ))}
          </div>

          {/* Month Grouped Transaction Ledger */}
          <div className="space-y-4">
            {Object.keys(groupedAllTx).length > 0 ? (
              Object.entries(groupedAllTx).map(([month, txs]) => (
                <div key={month} className="space-y-1.5">
                  <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-neutral-400 px-1">
                    {month}
                  </span>
                  <div className="rounded-2xl bg-[#141414] border border-white/10 divide-y divide-white/[0.06] overflow-hidden">
                    {txs.map((tx) => {
                      const {
                        isDeposit,
                        isMessSplit,
                        hasDualMessAmounts,
                        fullBasketBill,
                        memberShareBill,
                        memberCount
                      } = getMessRowAmounts(tx);
                      const isDeferredDeposit = tx.subledger_type === 'DEPOSIT_DEFERRED' || tx.type === 'DEPOSIT_DEFERRED' || (tx.reference && tx.reference.toLowerCase().includes('card security deposit'));
                      const isDepositHeld = tx.type === 'CARD_DEPOSIT' || tx.type === 'DEPOSIT_COLLECTED' || tx.subledger_type === 'DEPOSIT';
                      const isPurchase = !isDeposit && (tx.type === 'PURCHASE' || tx.type === 'CHARGE');

                      const { date, time } = formatTxDate(tx.timestamp || tx.created_at, lang);
                      const depositAmountVal = Number(tx.displayAmount ?? tx.depositAmount ?? (Number(tx.amount) > 0 ? tx.amount : null) ?? ledger?.card_deposit_amount ?? 3.0).toFixed(3);
                      return (
                        <div
                          key={tx.id || tx.invoiceNo}
                          onClick={() => setSelectedReceipt(tx)}
                          className="p-3.5 hover:bg-white/[0.04] active:bg-white/[0.08] transition cursor-pointer flex items-center justify-between gap-3"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <div className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 border ${isDeferredDeposit
                                ? 'bg-amber-500/20 text-amber-400 border-amber-500/40'
                                : isDepositHeld
                                  ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                                  : isPurchase
                                    ? (isMessSplit ? 'bg-indigo-500/20 text-indigo-400 border-indigo-500/40' : 'bg-[#0071E3]/20 text-[#0071E3] border-[#0071E3]/40')
                                    : 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                              }`}>
                              {isDeposit ? <ShieldCheck className="w-4 h-4" /> : isPurchase ? (isMessSplit ? <Users className="w-4 h-4" /> : <ShoppingBag className="w-4 h-4" />) : <CreditCard className="w-4 h-4" />}
                            </div>
                            <div className="min-w-0">
                              <span className="text-xs font-bold text-white flex items-center gap-1.5 truncate">
                                <span>
                                  {isDeferredDeposit
                                    ? (lang === 'ar' ? 'تأمين بطاقة المتجر (تسوية شهرية)' : 'Card Security Deposit (Monthly Settlement)')
                                    : isDepositHeld
                                      ? (lang === 'ar' ? 'تأمين البطاقة في صندوق الأمانات' : 'Card Security Deposit (Held in Trust)')
                                      : formatPaymentChannelLabel(tx.reference || tx.invoiceNo || (isPurchase ? 'Store Purchase' : 'Counter Payment'), 'Counter Payment')}
                                </span>
                                {isMessSplit && (
                                  <span className="text-[10px] font-semibold text-indigo-400 bg-indigo-500/20 px-1.5 py-0.2 rounded border border-indigo-500/30 shrink-0">
                                    🥘 {tx.messName || 'Mess'} {tx.member_count ? `(1/${tx.member_count})` : ''}
                                  </span>
                                )}
                              </span>
                              <span className="text-[10px] text-neutral-400 block font-mono">
                                {isDeferredDeposit
                                  ? `${date} - Due on ${ledger?.payday_day_of_month || 28}th`
                                  : isDepositHeld
                                    ? `${date} - Refundable upon card return`
                                    : `${date} - ${time}`}
                              </span>
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            {hasDualMessAmounts ? (
                              <>
                                <span className="text-xs font-black font-mono block text-white">
                                  Bill BD {fullBasketBill.toFixed(3)}
                                </span>
                                <span className="text-[10px] font-bold text-amber-400 font-mono block">
                                  {memberCount > 1 ? `Your Split (1/${memberCount}): ` : 'Your Split: '}+BD {memberShareBill.toFixed(3)}
                                </span>
                              </>
                            ) : (
                              <span className={`text-xs font-black font-mono block ${isDeferredDeposit
                                  ? 'text-amber-400'
                                  : isDepositHeld
                                    ? 'text-emerald-400'
                                    : isPurchase
                                      ? 'text-white'
                                      : 'text-emerald-400'
                                }`}>
                                {isDeposit ? `BD ${depositAmountVal}` : `${isPurchase ? '' : '-'}BD ${Number(tx.amount || 0).toFixed(3)}`}
                              </span>
                            )}
                            <span className="text-[9px] text-neutral-500 font-mono">
                              Bal: BD {Number(tx.runningBalance ?? tx.running_balance ?? 0).toFixed(3)}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))
            ) : (
              <div className="p-8 text-center text-neutral-400 text-xs">
                {t.noTxFound}
              </div>
            )}
          </div>
        </div>
      ) : (
        /* ═════════════════════════════════════════════════════════════
           MAIN 3D CARD HERO & GOOGLE PAY RECENT 10 VIEW
           ═════════════════════════════════════════════════════════════ */
        <main className="w-full max-w-md flex-1 flex flex-col justify-between px-4 py-3 space-y-4">

          {/* Offline Warning */}
          {isOffline && (
            <div className="p-2.5 bg-amber-500/10 border border-amber-500/30 rounded-2xl text-amber-300 text-xs font-semibold flex items-center gap-2 justify-center">
              <WifiOff className="w-4 h-4 text-amber-400 shrink-0" />
              <span>{t.offlineSnapshot}</span>
            </div>
          )}

          {/* ─────────────────────────────────────────────────────────────
              3D PHYSICAL CARD CAROUSEL (Exact Apple Wallet Deck)
              ───────────────────────────────────────────────────────────── */}
          <div
            role="region"
            aria-roledescription="carousel"
            aria-label="Store Member Cards"
            tabIndex={0}
            onKeyDown={handleCarouselKeyDown}
            className="relative w-full flex items-center justify-center outline-hidden select-none"
          >
            {/* 1. Peeking Previous Card (Left Edge when on Card 1 or 2) */}
            {hasPrev && prevCard && (
              <div
                onClick={(e) => { e.stopPropagation(); handleSlideCard('PREV'); }}
                className="absolute left-0 top-0 bottom-0 rounded-r-[28px] sm:rounded-r-[32px] border-y border-r bg-gradient-to-b cursor-pointer z-30 shadow-2xl flex items-center justify-center group active:scale-95 transition-all duration-300 ease-out overflow-hidden"
                style={{
                  width: cardDragX > 0 ? `${Math.min(38, 22 + cardDragX * 0.25)}px` : '22px',
                  transform: cardDragX > 0 ? `scale(${Math.min(1.04, 1 + cardDragX * 0.001)})` : 'scale(1)',
                  background: 'linear-gradient(to bottom, #1C1C1C, #0D0D0D)',
                  borderColor: 'rgba(0,113,227,0.3)',
                  boxShadow: '10px 0 30px rgba(0,0,0,0.85), 0 10px 25px rgba(0,113,227,0.22), inset -1px 0 1px rgba(255,255,255,0.25)'
                }}
                title={`Swipe back to ${prevCard.title}`}
              >
                <div className="absolute inset-y-0 right-0 w-px bg-gradient-to-b from-white/40 via-white/10 to-transparent pointer-events-none" />
                <div className="w-1 h-12 rounded-full bg-white/40 group-hover:bg-white/70 transition shadow-xs" />
              </div>
            )}

            {/* 2. Main Active Card (h-[475px] rounded-[32px]) */}
            <section
              role="group"
              aria-roledescription="slide"
              aria-label={`Card ${activeCardIndex + 1} of ${cards.length}: ${activeCard.title}, Balance BHD ${Number(activeCard.balance).toFixed(3)}. Tap card to flip`}
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  handleToggleCardFlip();
                }
              }}
              onTouchStart={handleCardTouchStart}
              onTouchMove={handleCardTouchMove}
              onTouchEnd={handleCardTouchEnd}
              onMouseDown={handleCardMouseDown}
              onMouseMove={handleCardMouseMove}
              onMouseUp={handleCardMouseUp}
              onMouseLeave={handleCardMouseLeave}
              style={{
                transition: isDraggingCard
                  ? 'none'
                  : 'height 380ms cubic-bezier(0.22, 1, 0.36, 1), border-radius 380ms cubic-bezier(0.22, 1, 0.36, 1), padding 380ms cubic-bezier(0.22, 1, 0.36, 1), width 380ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 380ms cubic-bezier(0.22, 1, 0.36, 1), transform 320ms cubic-bezier(0.22, 1, 0.36, 1), opacity 260ms ease-out',
                transform: cardSlideTransform.transform,
                opacity: cardSlideTransform.opacity,
                willChange: 'height, border-radius, width, transform',
                backfaceVisibility: 'hidden',
                WebkitBackfaceVisibility: 'hidden'
              }}
              className={`overflow-hidden backdrop-blur-2xl border relative z-20 h-[475px] rounded-[32px] bg-gradient-to-b ${activeCard.gradient} ${activeCard.borderGlow} p-5 flex flex-col justify-between cursor-pointer active:cursor-grabbing select-none outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3] ${cards.length > 1 ? 'w-[calc(100%-28px)] mx-auto' : 'w-full'
                }`}
            >
              {/* Specular Laser Edge Highlight & Chamfer Ring */}
              <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-white/30 to-transparent pointer-events-none" />
              <div className="absolute inset-0 rounded-[inherit] ring-1 ring-inset ring-white/10 pointer-events-none" />

              {/* ─────────────────────────────────────────────────────
                  3D FLIPPER SCENE (Perspective & Preserve-3d)
                  ───────────────────────────────────────────────────── */}
              <div
                className="flex-1 relative transition-all duration-350 ease-out"
                style={{ perspective: '1200px' }}
              >
                <div
                  className="relative w-full h-full flex flex-col justify-between transition-transform duration-500 ease-out"
                  style={{
                    transformStyle: 'preserve-3d',
                    transform: isCardFlipped ? 'rotateY(180deg)' : 'rotateY(0deg)'
                  }}
                >
                  {/* ═════════════════════════════════════════════════
                      A. FRONT FACE: HEADER, BALANCE, GAUGE & ACTIONS
                      ═════════════════════════════════════════════════ */}
                  <div
                    className="w-full h-full flex flex-col justify-between"
                    style={{ backfaceVisibility: 'hidden', WebkitBackfaceVisibility: 'hidden' }}
                  >
                    {/* Header Row: Patron Avatar, Customer Name & Card Title */}
                    <div className="flex items-center justify-between gap-2 shrink-0 pt-0.5">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-8 h-8 rounded-xl bg-white/10 border border-white/15 flex items-center justify-center text-[#0071E3] font-bold text-xs shrink-0 shadow-inner">
                          {activeCard.type === 'MESS' ? <Users className="w-4 h-4 text-white" /> : <User className="w-4 h-4 text-[#0071E3]" />}
                        </div>
                        <div className="min-w-0 flex-1">
                          <h3 className="font-black text-[#FFFAFA] leading-snug text-base sm:text-lg truncate">
                            {ledger.name || 'Valued Customer'}
                          </h3>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-[11px] text-neutral-400 font-medium block">
                              {activeCard.title}
                            </span>
                            {/* Clean Colored Typography Status Badge (Strictly NO circular dots) */}
                            {activeCard.type === 'PERSONAL' && (
                              (activeCard.depositStatus === 'IN_CREDIT' || activeCard.depositStatus === 'DEFERRED_CREDIT' || activeCard.depositStatus === 'DEFERRED_PAYDAY' || Number(activeCard.depositInCredit || 0) > 0) ? (
                                <span className="text-[10px] font-black uppercase tracking-wider text-rose-400 bg-rose-500/10 border border-rose-500/30 px-2 py-0.5 rounded-full">
                                  IN CREDIT (DUE): BD {Number(activeCard.depositAmount || 0).toFixed(3)}
                                </span>
                              ) : (activeCard.depositStatus === 'HELD' || activeCard.depositStatus === 'HELD_IN_TRUST') ? (
                                <span className="text-[10px] font-black uppercase tracking-wider text-emerald-400 bg-emerald-500/10 border border-emerald-500/30 px-2 py-0.5 rounded-full">
                                  HELD IN TRUST: BD {Number(activeCard.depositAmount || 0).toFixed(3)}
                                </span>
                              ) : (
                                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-300 bg-white/5 border border-white/10 px-2 py-0.5 rounded-full">
                                  NO DEPOSIT
                                </span>
                              )
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Top Action Row: Frozen badge */}
                      <div className="flex items-center gap-2 shrink-0">
                        {activeCard.isFrozen && (
                          <span className="text-[9px] font-mono font-bold uppercase bg-rose-500/20 text-rose-300 border border-rose-500/40 px-2 py-0.5 rounded-full flex items-center gap-1 animate-pulse">
                            <Lock className="w-2.5 h-2.5" />
                            <span>{t.frozenShort}</span>
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Big Live Balance Centerpiece */}
                    {(() => {
                      const isMessCard = activeCard.type === 'MESS';
                      const hasRoomTotal = isMessCard && activeCard.roomTotal !== undefined && activeCard.roomTotal !== null;
                      const heroAmount = hasRoomTotal
                        ? Number(activeCard.roomTotal)
                        : Number(activeCard.balance || 0);
                      const mySplitVal = Number(activeCard.balance || 0);
                      const messMembersCount = Math.max(1, Number(activeCard.memberCount || 1));
                      const sharePct = isMessCard
                        ? (activeCard.sharePercent ?? (heroAmount > 0.0005 ? Math.min(100, Math.round((mySplitVal / heroAmount) * 100)) : Math.round(100 / messMembersCount)))
                        : Math.round((mySplitVal / Math.max(1, activeCard.creditLimit || 100)) * 100);

                      return (
                    <div className="py-1">
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className={`w-1.5 h-3 rounded-full shrink-0 ${mySplitVal < -0.0005 ? 'bg-emerald-400 shadow-[0_0_8px_rgba(16,185,129,0.7)]' : 'bg-[#0071E3]'}`} />
                          <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-300 truncate">
                            {isMessCard
                              ? (lang === 'ar'
                                ? `إجمالي الميس (${messMembersCount} أفراد)`
                                : lang === 'ml'
                                  ? `മെസ്സ് ആകെ തുക (${messMembersCount} പേർ)`
                                  : `Room Mess Total (${messMembersCount} Members)`)
                              : activeCard.balance < -0.0005
                                ? (lang === 'ar' ? 'رصيد إيداع مسبق / رصيد دائن' : t.creditTitle)
                                : activeCard.type === 'PERSONAL' && cards.length > 1
                                  ? (lang === 'ar' ? 'رصيد الحساب الشخصي المستحق' : lang === 'ml' ? 'പേഴ്സണൽ അക്കൗണ്ട് ബാക്കി' : 'Personal Tab Balance')
                                  : (lang === 'ar' ? 'إجمالي الرصيد المستحق للدفع' : t.owed)}
                          </span>
                        </div>
                        {isMessCard ? (
                          <span className="text-[10.5px] font-mono font-black text-amber-300 tracking-wide bg-amber-500/15 border border-amber-400/35 px-2.5 py-0.5 rounded-full shrink-0 shadow-xs">
                            {hideBalance
                              ? (lang === 'ar' ? 'حصتك: •••' : 'Your Split: •••')
                              : `${lang === 'ar' ? 'حصتك' : lang === 'ml' ? 'വിഹിതം' : 'Your Split'}: BD ${mySplitVal.toFixed(3)}`}
                          </span>
                        ) : activeCard.balance < -0.0005 ? (
                          <span className="text-[10px] font-mono font-bold text-emerald-400 uppercase tracking-wider bg-emerald-500/10 border border-emerald-500/30 px-2 py-0.5 rounded-full shrink-0">
                            {lang === 'ar' ? 'دفعة مقدمة متاحة' : 'Credit Deposit'}
                          </span>
                        ) : null}
                      </div>

                      <div className="flex items-baseline gap-2 mt-0.5">
                        <span className="text-[11px] font-mono font-bold tracking-widest text-[#FFFAFA] uppercase bg-white/[0.08] border border-white/10 px-2 py-0.5 rounded-md shadow-xs">
                          BHD
                        </span>
                        <span className={`text-4xl sm:text-5xl font-black font-mono tracking-tight tabular-nums ${heroAmount < -0.0005 ? 'text-emerald-400' : 'text-[#FFFAFA]'}`}>
                          {hideBalance ? '••••••' : (heroAmount < -0.0005 ? Math.abs(heroAmount).toFixed(3) : heroAmount.toFixed(3))}
                        </span>
                      </div>

                      {/* MASTER CARD DEDICATED MESS SPLIT BREAKDOWN WITH #FF9900 PERSONAL ACCENT */}
                      {activeCard.type === 'MASTER' ? (
                        <div className="mt-2 space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] font-mono font-bold">
                            <div className="flex items-center gap-1">
                              <span className="text-[#FF9900] font-medium">{lang === 'ar' ? 'شخصي' : 'Personal'}:</span>
                              <span className="text-[#FFFAFA] tabular-nums font-bold">BD {hideBalance ? '•••' : Number(activeCard.personalBalance || 0).toFixed(3)}</span>
                            </div>
                            {Number(activeCard.depositBalance || 0) > 0 && (
                              <div className="flex items-center gap-1">
                                <span className="text-amber-400 font-medium">{lang === 'ar' ? 'تأمين' : 'Deposit'}:</span>
                                <span className="text-amber-300 tabular-nums font-bold">BD {hideBalance ? '•••' : Number(activeCard.depositBalance || 0).toFixed(3)}</span>
                              </div>
                            )}
                            <div className="flex items-center gap-1">
                              <span className="text-[#0071E3] font-medium">{lang === 'ar' ? 'الميس' : 'Mess Split'}:</span>
                              <span className="text-[#0071E3] tabular-nums font-bold">BD {hideBalance ? '•••' : Number(activeCard.messBalance || 0).toFixed(3)}</span>
                            </div>
                          </div>

                          {/* Dual/Tri Proportion Splitting Line: Personal (#FF9900), Deposit (Amber), Mess (#0071E3) */}
                          <div className="w-full bg-black/60 h-2 rounded-full overflow-hidden flex border border-white/10">
                            <div
                              className="h-full bg-[#FF9900] rounded-l-full shadow-[0_0_8px_rgba(255,153,0,0.6)] transition-all duration-500"
                              style={{ width: `${Math.round(((activeCard.personalBalance || 0) / Math.max(0.001, activeCard.balance)) * 100)}%` }}
                              title="Personal Share (#FF9900)"
                            />
                            {Number(activeCard.depositBalance || 0) > 0 && (
                              <div
                                className="h-full bg-amber-400 transition-all duration-500"
                                style={{ width: `${Math.round(((activeCard.depositBalance || 0) / Math.max(0.001, activeCard.balance)) * 100)}%` }}
                                title="Card Security Deposit"
                              />
                            )}
                            <div
                              className="h-full bg-[#0071E3] rounded-r-full shadow-[0_0_8px_rgba(0,113,227,0.5)] transition-all duration-500"
                              style={{ width: `${Math.round(((activeCard.messBalance || 0) / Math.max(0.001, activeCard.balance)) * 100)}%` }}
                              title="Mess Split Share (#0071E3)"
                            />
                          </div>
                        </div>
                      ) : (
                        <>
                          {/* Standard Credit Limit / Mess Share Proportion Gauge */}
                          <div className="w-full bg-black/60 h-1.5 rounded-full mt-2 overflow-hidden border border-white/5">
                            <div
                              className={`h-full rounded-full transition-all duration-500 ${isMessCard ? 'bg-amber-400' : 'bg-[#0071E3]'}`}
                              style={{
                                width: `${isMessCard ? Math.min(100, sharePct) : Math.min(100, (mySplitVal / Math.max(1, activeCard.creditLimit || 100)) * 100)}%`
                              }}
                            />
                          </div>
                          <div className="flex justify-between items-center text-[9px] text-neutral-400 font-mono mt-1">
                            <span>
                              {isMessCard
                                ? `Split 1/${messMembersCount} • Share BD ${hideBalance ? '•••' : mySplitVal.toFixed(3)}`
                                : `Tab Limit: BHD ${Number(activeCard.creditLimit || 30).toFixed(3)}`}
                            </span>
                            <span>
                              {isMessCard
                                ? `${sharePct}% of Room Total`
                                : `${sharePct}% utilized`}
                            </span>
                          </div>

                          {/* Personal Card Dedicated Deposit Entity Row */}
                          {activeCard.type === 'PERSONAL' && (
                            <div className="flex items-center justify-between text-[10px] font-mono mt-2 pt-1.5 border-t border-white/10">
                              <span className="text-neutral-400 font-medium">Card Security Deposit:</span>
                              <span className={`font-black text-xs uppercase tracking-wider ${activeCard.depositStatus === 'HELD' || activeCard.depositStatus === 'HELD_IN_TRUST'
                                  ? 'text-emerald-400'
                                  : (activeCard.depositStatus === 'IN_CREDIT' || activeCard.depositStatus === 'DEFERRED_CREDIT' || activeCard.depositStatus === 'DEFERRED_PAYDAY' || Number(activeCard.depositInCredit || 0) > 0)
                                    ? 'text-amber-400'
                                    : 'text-slate-400'
                                }`}>
                                {activeCard.depositStatus === 'HELD' || activeCard.depositStatus === 'HELD_IN_TRUST'
                                  ? `Deposited (BD ${Number(activeCard.depositAmount || 0).toFixed(3)})`
                                  : (activeCard.depositStatus === 'IN_CREDIT' || activeCard.depositStatus === 'DEFERRED_CREDIT' || activeCard.depositStatus === 'DEFERRED_PAYDAY' || Number(activeCard.depositInCredit || 0) > 0)
                                    ? `Deferred Deposit (BD ${Number(activeCard.depositAmount || 0).toFixed(3)})`
                                    : 'No Deposit'}
                              </span>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                      );
                    })()}

                    {/* Minimalist Optical Carousel Indicator Dots */}
                    {cards.length > 1 && (
                      <div className="flex items-center justify-center gap-1 py-1 select-none" role="tablist" aria-label="Card pagination">
                        {cards.map((c, idx) => {
                          const isActive = activeCardIndex === idx;
                          return (
                            <button
                              key={c.id}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (idx !== activeCardIndex) {
                                  handleSlideCard(idx);
                                }
                              }}
                              className="py-2 px-1 flex items-center justify-center transition-all cursor-pointer border-0 bg-transparent group"
                              title={c.title}
                              aria-label={`Go to card ${idx + 1}: ${c.title}`}
                              aria-selected={isActive}
                              role="tab"
                            >
                              <span className={`block w-2 h-2 rounded-full transition-all duration-300 ease-out ${isActive ? 'bg-[#0071E3] shadow-[0_0_8px_#0071E3]' : 'bg-white/25 group-hover:bg-white/45'
                                }`} />
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {/* Front Action Hint: Tap card anywhere to flip */}
                    <div className="flex items-center justify-center gap-1.5 pt-2 border-t border-white/10 shrink-0 text-[11px] font-semibold text-neutral-300/90 pointer-events-none">
                      <QrCode className="w-3.5 h-3.5 text-[#0071E3]" />
                      <span>{t.tapForQrPass}</span>
                    </div>
                  </div>

                  {/* ═════════════════════════════════════════════════
                      B. BACK FACE: 3D FLIPPED CASHIER QR & BEACON PASS
                      ═════════════════════════════════════════════════ */}
                  <div
                    className="absolute inset-0 w-full h-full flex flex-col justify-between"
                    style={{
                      backfaceVisibility: 'hidden',
                      WebkitBackfaceVisibility: 'hidden',
                      transform: 'rotateY(180deg)'
                    }}
                  >
                    {/* Magnetic Credit Hologram Stripe */}
                    <div className="w-full h-8 bg-gradient-to-r from-neutral-900 via-black to-neutral-900 border-y border-white/10 rounded-xl shrink-0 shadow-inner" />

                    {/* Counter Beacon Header & Flip Back Action */}
                    <div className="flex items-center justify-between pt-1">
                      <div>
                        <span className="text-xs font-black text-[#FFFAFA] uppercase tracking-wider block font-mono">
                          {beaconStatus === 'SENT'
                            ? (lang === 'ar' ? 'جاهز للمسح عند الكاشير' : 'COUNTER SCANNER ACTIVE')
                            : (lang === 'ar' ? 'رمز مسح بطاقة المتجر' : 'OFFICIAL STORE QR PASS')}
                        </span>
                        <span className="text-[9px] text-neutral-400 font-mono">
                          Station #01 Ready • Instant 0.1s Scan
                        </span>
                      </div>

                      <div className="flex items-center gap-2">
                        {beaconStatus === 'SENT' && (
                          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#0071E3]/20 border border-[#0071E3]/40 text-[#0071E3] font-mono text-[10px] font-bold shadow-xs">
                            <Clock className="w-3 h-3 text-[#0071E3] animate-spin" />
                            <span>{counterSecondsLeft}s</span>
                          </div>
                        )}
                        <span className="text-[10px] font-semibold text-neutral-400 pointer-events-none">
                          {t.tapToFlip}
                        </span>
                      </div>
                    </div>

                    {/* High-Contrast Unified Layali Cashier Scan Pass (Works on 1D Laser Guns & 2D Scanners) */}
                    <div className="flex flex-col items-center justify-center my-auto py-1">
                      {/* Neon Blue Rounded Badge Container matching user reference */}
                      <div className="w-full max-w-[320px] bg-[#000000] border-[2.5px] border-[#3b82f6] shadow-[0_0_30px_rgba(59,130,246,0.7)] rounded-[24px] p-3 flex flex-col items-center">
                        <div className="w-full bg-white rounded-2xl p-2.5 shadow-sm flex flex-col items-center justify-center">
                          {/* 1D Linear Code 128 Barcode: 100% compatible with handheld laser scanner guns */}
                          <div className="w-full flex justify-center overflow-hidden">
                            <BarcodeComponent
                              value={customerPassBarcodeValue}
                              format="CODE128"
                              width={1.6}
                              height={50}
                              displayValue={true}
                              font="monospace"
                              fontSize={12}
                              margin={4}
                              background="#ffffff"
                              lineColor="#000000"
                            />
                          </div>
                          <span className="text-[9px] font-black text-slate-600 uppercase tracking-wider -mt-0.5 mb-1.5">
                            ⚡ POS Cashier Barcode Scanner Pass
                          </span>

                          {/* Thin Divider */}
                          <div className="w-full h-px bg-slate-200 my-1" />

                          {/* 2D QR Code & Customer Credentials Row */}
                          <div className="w-full flex items-center justify-center gap-3 pt-1">
                            <div className="p-1 bg-white rounded-lg border border-slate-200 shrink-0">
                              <QRCodeSVG
                                value={customerTabUrl}
                                size={88}
                                level="L"
                                fgColor="#000000"
                                bgColor="#ffffff"
                                includeMargin={false}
                              />
                            </div>
                            <div className="flex-1 min-w-0 text-left">
                              <span className="text-[12px] font-black text-slate-900 truncate block">
                                {ledger?.name || 'Customer Pass'}
                              </span>
                              <span className="text-[11px] font-mono font-bold text-blue-600 block">
                                {ledger?.phone || customerScanBarcode}
                              </span>
                              <span className="text-[9px] font-mono text-slate-500 uppercase tracking-wider block mt-0.5">
                                Station #01 Ready
                              </span>
                              <span className="text-[9px] text-emerald-600 font-bold block">
                                ● Auto-Link Active
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* Store Bold Modern Typography directly under badge */}
                      <span className="text-base font-black text-white tracking-[0.25em] font-sans mt-2">
                        {brand.shortBadge}
                      </span>

                      {/* "I AM AT THE COUNTER" BEACON ACTION BUTTON RIGHT NEAR THE QR CODE */}
                      <div className="w-full max-w-xs mt-2 px-1">
                        {beaconStatus !== 'SENT' ? (
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); handleAnnounceAtCounter(); }}
                            disabled={beaconStatus === 'SENDING'}
                            className="w-full py-2.5 px-3 rounded-xl bg-[#0071E3] hover:bg-[#0077ED] active:scale-95 text-[#FFFAFA] font-black text-xs flex items-center justify-center gap-2 transition shadow-lg shadow-[#0071E3]/35 cursor-pointer disabled:opacity-50 border-t border-white/20"
                            title="Alert Layali Cashier Counter"
                          >
                            <Zap className="w-4 h-4 text-amber-300 fill-amber-300 shrink-0" />
                            <span>
                              {beaconStatus === 'SENDING'
                                ? t.atCounterSending
                                : t.atCounterBtn}
                            </span>
                          </button>
                        ) : (
                          <div className="w-full flex items-center justify-between gap-2 bg-[#0071E3]/25 border border-[#0071E3]/50 rounded-xl px-3 py-2 shadow-md">
                            <div className="flex items-center gap-2">
                              <span className="w-2.5 h-2.5 rounded-full bg-[#0071E3] animate-ping shrink-0" />
                              <span className="text-xs font-black text-[#0071E3] font-mono">
                                {lang === 'ar' ? `● نشط عند الكاشير: ${counterSecondsLeft}ث` : `● Active at POS: ${counterSecondsLeft}s`}
                              </span>
                            </div>
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); setBeaconStatus('IDLE'); }}
                              className="py-1 px-2.5 rounded-lg bg-[#0071E3] hover:bg-[#0077ED] text-[#FFFAFA] font-bold text-[10px] flex items-center gap-1 transition active:scale-95 cursor-pointer shadow-xs"
                            >
                              <CheckCircle2 className="w-3 h-3" />
                              <span>Done</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            {/* 3. Peeking Next Card (Right Edge - Essential Swipe Signifier) */}
            {hasNext && nextCard && (
              <div
                onClick={(e) => { e.stopPropagation(); handleSlideCard('NEXT'); }}
                className="absolute right-0 top-0 bottom-0 rounded-l-[28px] sm:rounded-l-[32px] border-y border-l bg-gradient-to-b cursor-pointer z-30 shadow-2xl flex items-center justify-center group active:scale-95 transition-all duration-300 ease-out overflow-hidden"
                style={{
                  width: cardDragX < 0 ? `${Math.min(38, 22 + Math.abs(cardDragX) * 0.25)}px` : '22px',
                  transform: cardDragX < 0 ? `scale(${Math.min(1.04, 1 + Math.abs(cardDragX) * 0.001)})` : 'scale(1)',
                  background: 'linear-gradient(to bottom, #1C1C1C, #0D0D0D)',
                  borderColor: 'rgba(0,113,227,0.3)',
                  boxShadow: '-10px 0 30px rgba(0,0,0,0.85), 0 10px 25px rgba(0,113,227,0.22), inset 1px 0 1px rgba(255,255,255,0.25)'
                }}
                title={`Swipe to ${nextCard.title}`}
              >
                <div className="absolute inset-y-0 left-0 w-px bg-gradient-to-b from-white/40 via-white/10 to-transparent pointer-events-none" />
                <div className="w-1 h-12 rounded-full bg-white/40 group-hover:bg-white/70 transition shadow-xs" />
              </div>
            )}
          </div>

          {/* Monthly Cycle Transparency Card (Scoped to Solo Card or Consolidated MASTER card so multi-wallet launch avoids large-sum shock) */}
          {Boolean((cards.length <= 1 || activeCard.type === 'MASTER') && ledger?.cycleBreakdown && (ledger.cycleBreakdown.hasPriorCarryOver || Math.abs(Number(ledger.cycleBreakdown.priorCycleBalance || 0)) > 0.001)) && (
            <div className="rounded-3xl bg-[#141414] border border-amber-500/30 p-4 space-y-2.5 shadow-xl">
              <div className="flex items-center justify-between text-xs font-bold text-amber-300">
                <span className="flex items-center gap-1.5">
                  <span>📌</span>
                  <span>{lang === 'ar' ? 'تفصيل الدورة الشهرية' : 'Monthly Cycle Breakdown'}</span>
                  <span className="text-[10px] bg-amber-500/20 text-amber-300 px-2 py-0.5 rounded-full border border-amber-500/30 font-medium">
                    {lang === 'ar' ? 'رصيد مرحل' : 'Brought Forward'}
                  </span>
                </span>
                <span className="text-[10px] text-neutral-400 font-mono">
                  {ledger.cycleBreakdown.currentMonthLabel}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2 pt-0.5 text-center font-mono">
                <div className="bg-black/50 p-2.5 rounded-2xl border border-white/5">
                  <div className="text-[10px] text-neutral-400 font-sans font-medium">
                    {lang === 'ar' ? 'الشهر السابق' : 'Prior Month (B/F)'}
                  </div>
                  <div className="text-xs font-black text-amber-400 mt-1">
                    BD {Number(ledger.cycleBreakdown.priorCycleBalance || 0).toFixed(3)}
                  </div>
                  <div className="text-[9px] text-neutral-500 font-sans mt-0.5">
                    {ledger.cycleBreakdown.priorMonthLabel}
                  </div>
                </div>
                <div className="bg-black/50 p-2.5 rounded-2xl border border-white/5">
                  <div className="text-[10px] text-neutral-400 font-sans font-medium">
                    {lang === 'ar' ? 'مشتريات الشهر' : 'This Month Spent'}
                  </div>
                  <div className="text-xs font-black text-rose-400 mt-1">
                    +BD {Number(ledger.cycleBreakdown.currentMonthPurchases || 0).toFixed(3)}
                  </div>
                  <div className="text-[9px] text-neutral-500 font-sans mt-0.5">
                    {lang === 'ar' ? 'مشتريات' : 'Purchases'}
                  </div>
                </div>
                <div className="bg-black/50 p-2.5 rounded-2xl border border-white/5">
                  <div className="text-[10px] text-neutral-400 font-sans font-medium">
                    {lang === 'ar' ? 'إجمالي المستحق' : 'Total Outstanding'}
                  </div>
                  <div className="text-xs font-black text-emerald-400 mt-1">
                    BD {Number(ledger.cycleBreakdown.currentBalance ?? activeCard.balance).toFixed(3)}
                  </div>
                  <div className="text-[9px] text-neutral-500 font-sans mt-0.5">
                    {lang === 'ar' ? 'الحساب الشامل' : 'Consolidated'}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 3-Tier FIFO Debt Aging Schedule (Engine 6) */}
          {(ledger?.cycleBreakdown?.aging || ledger?.aging) && (Number(activeCard.balance || 0) > 0) && (
            <div className="rounded-3xl bg-[#141414] border border-white/10 p-4 space-y-2.5 shadow-xl">
              <div className="flex items-center justify-between text-xs font-bold text-neutral-300">
                <span className="flex items-center gap-1.5">
                  <span>⏱️</span>
                  <span>{lang === 'ar' ? 'فترات استحقاق الدين (FIFO)' : 'Debt Aging Schedule (FIFO)'}</span>
                </span>
                <span className="text-[10px] text-neutral-400 font-mono">
                  {(ledger.cycleBreakdown?.maxDebtAgeDays || ledger.maxDebtAgeDays) ? `${ledger.cycleBreakdown?.maxDebtAgeDays || ledger.maxDebtAgeDays}d oldest` : ''}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2 pt-0.5 text-center font-mono">
                <div className="bg-black/50 p-2.5 rounded-2xl border border-emerald-500/20">
                  <div className="text-[10px] text-emerald-400 font-sans font-medium flex items-center justify-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                    <span>0–30 Days</span>
                  </div>
                  <div className="text-xs font-black text-emerald-400 mt-1">
                    BD {Number((ledger.cycleBreakdown?.aging || ledger.aging).current || 0).toFixed(3)}
                  </div>
                  <div className="text-[9px] text-neutral-500 font-sans mt-0.5">
                    {lang === 'ar' ? 'حالي' : 'Current'}
                  </div>
                </div>
                <div className="bg-black/50 p-2.5 rounded-2xl border border-amber-500/20">
                  <div className="text-[10px] text-amber-400 font-sans font-medium flex items-center justify-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-400"></span>
                    <span>31–60 Days</span>
                  </div>
                  <div className="text-xs font-black text-amber-400 mt-1">
                    BD {Number((ledger.cycleBreakdown?.aging || ledger.aging).warning || 0).toFixed(3)}
                  </div>
                  <div className="text-[9px] text-neutral-500 font-sans mt-0.5">
                    {lang === 'ar' ? 'تحذير' : 'Warning'}
                  </div>
                </div>
                <div className="bg-black/50 p-2.5 rounded-2xl border border-red-500/20">
                  <div className="text-[10px] text-red-400 font-sans font-medium flex items-center justify-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-red-400 animate-pulse"></span>
                    <span>61+ Days</span>
                  </div>
                  <div className="text-xs font-black text-red-400 mt-1">
                    BD {Number((ledger.cycleBreakdown?.aging || ledger.aging).delinquent || 0).toFixed(3)}
                  </div>
                  <div className="text-[9px] text-neutral-500 font-sans mt-0.5">
                    {lang === 'ar' ? 'متأخر +61' : 'Overdue 61+'}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ─────────────────────────────────────────────────────────────
              4. GOOGLE PAY RECENT ACTIVITY (10 ITEMS DIRECTLY BELOW)
              ───────────────────────────────────────────────────────────── */}
          <section className="space-y-2.5 pt-1">
            <div className="flex items-center justify-between px-1">
              <div>
                <h4 className="text-sm font-bold text-white tracking-tight">
                  {t.recentPurchases}
                </h4>
                <span className="text-[10px] text-neutral-400 font-medium">
                  Latest 10 transactions • {activeCard.title}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveSubView('ALL_TRANSACTIONS')}
                className="text-xs font-bold text-[#0071E3] hover:text-[#47a3ff] flex items-center gap-0.5 cursor-pointer active:scale-95 transition"
              >
                <span>{t.seeAll}</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Inset List Card */}
            <div className="rounded-3xl bg-[#141414] border border-white/10 divide-y divide-white/[0.06] overflow-hidden shadow-xl">
              {recent10Tx.length > 0 ? (
                recent10Tx.map((tx) => {
                  const {
                    isDeposit,
                    isMessSplit,
                    hasDualMessAmounts,
                    fullBasketBill,
                    memberShareBill,
                    memberCount
                  } = getMessRowAmounts(tx);
                  const isDeferredDeposit = tx.subledger_type === 'DEPOSIT_DEFERRED' || tx.type === 'DEPOSIT_DEFERRED' || (tx.reference && tx.reference.toLowerCase().includes('card security deposit'));
                  const isDepositHeld = tx.type === 'CARD_DEPOSIT' || tx.type === 'DEPOSIT_COLLECTED' || tx.subledger_type === 'DEPOSIT';
                  const isPurchase = !isDeposit && (tx.type === 'PURCHASE' || tx.type === 'CHARGE');

                  const { date, time } = formatTxDate(tx.timestamp || tx.created_at, lang);
                  const depositAmountVal = Number(tx.displayAmount ?? tx.depositAmount ?? (Number(tx.amount) > 0 ? tx.amount : null) ?? ledger?.card_deposit_amount ?? 3.0).toFixed(3);
                  return (
                    <div
                      key={tx.id || tx.invoiceNo}
                      onClick={() => setSelectedReceipt(tx)}
                      className="p-3.5 hover:bg-white/[0.04] active:bg-white/[0.08] transition cursor-pointer flex items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 border ${isDeferredDeposit
                            ? 'bg-amber-500/20 text-amber-400 border-amber-500/40'
                            : isDepositHeld
                              ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                              : isPurchase
                                ? (isMessSplit ? 'bg-indigo-500/20 text-indigo-400 border-indigo-500/40' : 'bg-[#0071E3]/20 text-[#0071E3] border-[#0071E3]/40')
                                : 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                          }`}>
                          {isDeposit ? <ShieldCheck className="w-4 h-4" /> : isPurchase ? (isMessSplit ? <Users className="w-4 h-4" /> : <ShoppingBag className="w-4 h-4" />) : <CreditCard className="w-4 h-4" />}
                        </div>
                        <div className="min-w-0">
                          <span className="text-xs font-bold text-white flex items-center gap-1.5 truncate">
                            <span>
                              {isDeferredDeposit
                                ? (lang === 'ar' ? 'تأمين بطاقة الائتمان (مؤجل ليوم الراتب)' : 'Card Security Deposit (Payable on Payday)')
                                : isDepositHeld
                                  ? (lang === 'ar' ? 'تأمين البطاقة في صندوق الأمانات' : 'Card Security Deposit (Held in Trust)')
                                  : formatPaymentChannelLabel(tx.reference || tx.invoiceNo || (isPurchase ? 'Store Purchase' : 'Counter Payment'), 'Counter Payment')}
                            </span>
                            {isMessSplit && (
                              <span className="text-[10px] font-semibold text-indigo-400 bg-indigo-500/20 px-1.5 py-0.2 rounded border border-indigo-500/30 shrink-0">
                                🥘 {tx.messName || 'Mess'} {tx.member_count ? `(1/${tx.member_count})` : ''}
                              </span>
                            )}
                          </span>
                          <span className="text-[10px] text-neutral-400 block font-mono">
                            {isDeferredDeposit
                              ? `${date} - Due on ${ledger?.payday_day_of_month || 28}th Payday`
                              : isDepositHeld
                                ? `${date} - Refundable upon card return`
                                : `${date} - ${time}`}
                          </span>
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        {hasDualMessAmounts ? (
                          <>
                            <span className="text-xs font-black font-mono block text-white">
                              Bill BD {fullBasketBill.toFixed(3)}
                            </span>
                            <span className="text-[10px] font-bold text-amber-400 font-mono block">
                              {memberCount > 1 ? `Your Split (1/${memberCount}): ` : 'Your Split: '}+BD {memberShareBill.toFixed(3)}
                            </span>
                          </>
                        ) : (
                          <span className={`text-xs font-black font-mono block ${isDeferredDeposit
                              ? 'text-amber-400'
                              : isDepositHeld
                                ? 'text-emerald-400'
                                : isPurchase
                                  ? 'text-white'
                                  : 'text-emerald-400'
                            }`}>
                            {isDeposit ? `BD ${depositAmountVal}` : `${isPurchase ? '' : '-'}BD ${Number(tx.amount || 0).toFixed(3)}`}
                          </span>
                        )}
                        <span className="text-[9px] text-neutral-500 font-mono">
                          Bal: BD {Number(tx.runningBalance ?? tx.running_balance ?? 0).toFixed(3)}
                        </span>
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="p-6 text-center text-neutral-400 text-xs">
                  {t.noTxFound}
                </div>
              )}
            </div>
          </section>

          {/* Footer Store Tag */}
          <footer className="py-2 text-center text-neutral-600 text-[10px] font-mono">
            {isFlagship
              ? 'Layali Supermarket • Block 951 Askar • CR: 12345-1'
              : `${brand.displayName} • ${brand.addressShort}${brand.crNumber ? ` • CR: ${brand.crNumber}` : ''}`}
          </footer>
        </main>
      )}

      {/* ─────────────────────────────────────────────────────────────
          5. HAMBURGER SLIDE-OUT DRAWER (0ms GPU Motion, bg-black/80)
          ───────────────────────────────────────────────────────────── */}
      <div
        className={`fixed inset-0 z-50 flex transition-all duration-200 ${isDrawerOpen ? 'pointer-events-auto visible opacity-100' : 'pointer-events-none invisible opacity-0'
          }`}
        aria-hidden={!isDrawerOpen}
      >
        {/* Backdrop (Dark Overlay, No Heavy Blur Filter to Avoid WebKit Stall) */}
        <div
          onClick={() => setIsDrawerOpen(false)}
          onPointerDown={() => setIsDrawerOpen(false)}
          className={`fixed inset-0 bg-black/80 transition-opacity duration-200 ease-out ${isDrawerOpen ? 'opacity-100' : 'opacity-0'
            }`}
        />

        {/* Drawer Sheet */}
        <div
          dir={isRtl ? 'rtl' : 'ltr'}
          className={`relative w-[85%] max-w-[340px] h-full bg-[#121214] border-r border-white/10 z-50 flex flex-col justify-between p-5 shadow-2xl overflow-y-auto transition-transform duration-200 ease-out transform ${isDrawerOpen ? 'translate-x-0' : (isRtl ? 'translate-x-full' : '-translate-x-full')
            }`}
          style={{ willChange: 'transform' }}
        >
          <div className="space-y-4">
            {/* Header */}
            <div className="flex items-start justify-between pb-3 border-b border-white/10">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-[#0071E3]/20 border border-[#0071E3]/40 flex items-center justify-center text-[#0071E3]">
                  <Store className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-black text-white font-mono uppercase">{brand.displayName}</h3>
                  <p className="text-[10px] text-neutral-400">
                    {brand.crNumber ? `CR: ${brand.crNumber}` : 'Bahrain Retail'}
                    {brand.vatTrn ? ` • NBR VAT: ${brand.vatTrn}` : ''}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsDrawerOpen(false)}
                className="p-1 rounded-xl bg-white/10 text-neutral-400 hover:text-white transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* 🌟 1. PAY WITHOUT CARD (COUNTER PASS) BUTTON (User Request) */}
            <button
              type="button"
              onClick={() => {
                setIsDrawerOpen(false);
                setShowCounterPass(true);
              }}
              className="w-full p-3.5 rounded-2xl bg-gradient-to-r from-blue-900/40 via-blue-800/30 to-blue-900/40 hover:from-blue-800/50 hover:to-blue-700/50 border-2 border-blue-500/60 shadow-[0_0_20px_rgba(43,130,246,0.35)] flex items-center justify-between text-left transition cursor-pointer active:scale-95"
            >
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-blue-500/20 border border-blue-400/50 flex items-center justify-center text-blue-400 shrink-0">
                  <QrCode className="w-5 h-5 text-blue-300" />
                </div>
                <div>
                  <span className="text-xs font-black text-white block">
                    {t.counterPassTitle}
                  </span>
                  <span className="text-[10px] text-blue-300 font-mono block">
                    Instant 0.1s Barcode Gun Scan
                  </span>
                </div>
              </div>
              <span className="text-[10px] font-mono font-bold bg-blue-500 text-white px-2 py-0.5 rounded-full uppercase">
                OPEN
              </span>
            </button>

            {/* Card Security Suite: Freeze Toggle */}
            <div className="p-3 rounded-2xl bg-white/[0.03] border border-white/10 space-y-2">
              <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-neutral-400 block">
                Card & Account Security
              </span>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className={`w-7 h-7 rounded-lg flex items-center justify-center ${activeCard.isFrozen ? 'bg-rose-500/20 text-rose-400' : 'bg-emerald-500/20 text-emerald-400'}`}>
                    {activeCard.isFrozen ? <Lock className="w-4 h-4" /> : <Unlock className="w-4 h-4" />}
                  </div>
                  <div>
                    <span className="text-xs font-bold text-white block">
                      {activeCard.isFrozen ? 'Card is Frozen' : 'Card is Active'}
                    </span>
                    <span className="text-[10px] text-neutral-400 font-mono block">
                      {activeCard.title}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleToggleFreeze}
                  className={`px-3 py-1.5 rounded-xl font-bold text-xs transition cursor-pointer border ${activeCard.isFrozen
                      ? 'bg-rose-500 text-white border-rose-400'
                      : 'bg-white/10 hover:bg-white/20 text-neutral-200 border-white/15'
                    }`}
                >
                  {activeCard.isFrozen ? 'Unfreeze' : 'Freeze'}
                </button>
              </div>
            </div>

            {/* Card Security Deposit (Independent Entity) */}
            <div className="p-3.5 rounded-2xl bg-white/[0.03] border border-white/10 space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <ShieldCheck className={`w-4 h-4 ${ledger?.card_deposit_status === 'HELD' || ledger?.card_deposit_status === 'HELD_IN_TRUST'
                      ? 'text-emerald-400'
                      : (ledger?.card_deposit_status === 'IN_CREDIT' || ledger?.card_deposit_status === 'DEFERRED_CREDIT' || ledger?.card_deposit_status === 'DEFERRED_PAYDAY' || Number(ledger?.depositInCredit || 0) > 0)
                        ? 'text-rose-400'
                        : 'text-slate-400'
                    }`} />
                  <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-neutral-300">
                    {lang === 'ar' ? 'تأمين البطاقة الذكية' : 'Card Security Deposit'}
                  </span>
                </div>
                <span className={`text-xs font-black uppercase tracking-wider ${ledger?.card_deposit_status === 'HELD' || ledger?.card_deposit_status === 'HELD_IN_TRUST'
                    ? 'text-emerald-400'
                    : (ledger?.card_deposit_status === 'IN_CREDIT' || ledger?.card_deposit_status === 'DEFERRED_CREDIT' || ledger?.card_deposit_status === 'DEFERRED_PAYDAY' || Number(ledger?.depositInCredit || 0) > 0)
                      ? 'text-amber-400'
                      : 'text-slate-400'
                  }`}>
                  {ledger?.card_deposit_status === 'HELD' || ledger?.card_deposit_status === 'HELD_IN_TRUST'
                    ? 'Deposited'
                    : (ledger?.card_deposit_status === 'IN_CREDIT' || ledger?.card_deposit_status === 'DEFERRED_CREDIT' || ledger?.card_deposit_status === 'DEFERRED_PAYDAY' || Number(ledger?.depositInCredit || 0) > 0)
                      ? 'Deferred Deposit'
                      : 'No Deposit'}
                </span>
              </div>
              <div className="flex items-center justify-between text-xs pt-0.5">
                <span className="text-neutral-400 font-medium">
                  {lang === 'ar' ? 'مبلغ التأمين' : 'Deposit Amount'}:
                </span>
                <span className="font-mono font-bold text-white">
                  BD {Number(ledger?.card_deposit_amount || 0).toFixed(3)}
                </span>
              </div>
              <div className="flex items-center justify-between text-[11px] text-neutral-400">
                <span>{lang === 'ar' ? 'حالة السداد والراتب' : 'Deposit Settlement'}:</span>
                <span className={`font-mono font-bold ${ledger?.card_deposit_status === 'HELD' || ledger?.card_deposit_status === 'HELD_IN_TRUST'
                    ? 'text-emerald-300'
                    : (ledger?.card_deposit_status === 'IN_CREDIT' || ledger?.card_deposit_status === 'DEFERRED_CREDIT' || ledger?.card_deposit_status === 'DEFERRED_PAYDAY' || Number(ledger?.depositInCredit || 0) > 0)
                      ? 'text-amber-300'
                      : 'text-slate-400'
                  }`}>
                  {ledger?.card_deposit_status === 'HELD' || ledger?.card_deposit_status === 'HELD_IN_TRUST'
                    ? (lang === 'ar' ? 'محفوظ كأمانة مستردة' : 'Paid (Custodial Collateral)')
                    : (ledger?.card_deposit_status === 'IN_CREDIT' || ledger?.card_deposit_status === 'DEFERRED_CREDIT' || ledger?.card_deposit_status === 'DEFERRED_PAYDAY' || Number(ledger?.depositInCredit || 0) > 0)
                      ? (lang === 'ar' ? `مستحق في يوم ${ledger?.payday_day_of_month || 28}` : `Due on ${ledger?.payday_day_of_month || 28}th`)
                      : (lang === 'ar' ? 'لا يوجد تأمين مسجل' : 'No Deposit Recorded')}
                </span>
              </div>
              <p className="text-[10px] text-neutral-400 leading-tight pt-1 border-t border-white/5">
                {ledger?.card_deposit_status === 'HELD' || ledger?.card_deposit_status === 'HELD_IN_TRUST'
                  ? (lang === 'ar' ? 'مبلغ التأمين محفوظ كأمانة ومسترد بالكامل عند إعادة البطاقة بحالة سليمة.' : 'Deposit is safely held in custodial trust and fully refunded upon card return.')
                  : (ledger?.card_deposit_status === 'IN_CREDIT' || ledger?.card_deposit_status === 'DEFERRED_CREDIT' || ledger?.card_deposit_status === 'DEFERRED_PAYDAY' || Number(ledger?.depositInCredit || 0) > 0)
                    ? (lang === 'ar' ? 'تم تسجيل التأمين بشكل منفصل عن المشتريات ومستحق عند التسوية الشهرية.' : 'Deposit is recorded separately and payable at the store counter.')
                    : (lang === 'ar' ? 'لا يوجد رصيد تأمين مقيد على هذا الحساب.' : 'No card security deposit is held or owed on this customer account.')
                }
              </p>
            </div>

            {/* 🔔 LIVE TRANSACTION NOTIFICATIONS & ALERT TOGGLE (User Request) */}
            <div className={`p-3.5 rounded-2xl border transition-all ${isNotifEnabled
                ? 'bg-gradient-to-r from-emerald-950/40 via-emerald-900/20 to-emerald-950/40 border-emerald-500/50 shadow-[0_0_20px_rgba(16,185,129,0.2)]'
                : 'bg-white/[0.03] border-white/10'
              }`}>
              <div className="flex items-center justify-between mb-2.5">
                <div className="flex items-center gap-2.5">
                  <div className={`w-8 h-8 rounded-xl flex items-center justify-center transition ${isNotifEnabled ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 shadow-sm' : 'bg-white/10 text-neutral-400'
                    }`}>
                    {isNotifEnabled ? <BellRing className="w-4 h-4 animate-pulse" /> : <BellOff className="w-4 h-4" />}
                  </div>
                  <div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-black text-white block">
                        {t.notifTitle}
                      </span>
                      <span className={`text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full uppercase ${isNotifEnabled ? 'bg-emerald-500/30 text-emerald-300 border border-emerald-500/40' : 'bg-neutral-800 text-neutral-400'
                        }`}>
                        {isNotifEnabled ? 'ON' : 'OFF'}
                      </span>
                    </div>
                    <span className="text-[10px] text-neutral-400 font-medium block">
                      {isNotifEnabled ? `${t.notifSubtitleActive} (${pushMode === 'FCM_ACTIVE' ? 'Native FCM' : pushMode === 'WEB_PUSH_ACTIVE' ? 'Web Push' : 'Bar Ready'})` : t.notifSubtitleOff}
                    </span>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-5 gap-2 pt-2 border-t border-white/10">
                <button
                  type="button"
                  id="toggle-notifications-btn"
                  onClick={handleToggleNotifications}
                  className={`col-span-3 py-2 px-3 rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 transition cursor-pointer active:scale-95 border ${isNotifEnabled
                      ? 'bg-emerald-500 hover:bg-emerald-400 text-white border-emerald-400 shadow-md'
                      : 'bg-white/10 hover:bg-white/20 text-neutral-200 border-white/15'
                    }`}
                >
                  <Bell className="w-3.5 h-3.5" />
                  <span>{isNotifEnabled ? t.notifTurnOff : t.notifTurnOn}</span>
                </button>
                <button
                  type="button"
                  id="test-notifications-btn"
                  onClick={handleTestLiveAlert}
                  className="col-span-2 py-2 px-2.5 rounded-xl font-bold text-xs bg-white/[0.07] hover:bg-white/[0.14] text-neutral-200 border border-white/15 flex items-center justify-center gap-1 transition cursor-pointer active:scale-95"
                  title="Test live purchase alert sound, vibration & toast"
                >
                  <Zap className="w-3.5 h-3.5 text-amber-400" />
                  <span>{t.notifTest}</span>
                </button>
              </div>
            </div>

            {/* Official Tax Statement Modal Launcher */}
            <button
              type="button"
              onClick={() => {
                setIsDrawerOpen(false);
                setShowStatementModal(true);
              }}
              className="w-full p-3 rounded-2xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 flex items-center justify-between text-xs transition cursor-pointer text-white"
            >
              <span className="flex items-center gap-2">
                <FileText className="w-4 h-4 text-[#0071E3]" />
                <span className="font-semibold">{t.viewStatement}</span>
              </span>
              <Printer className="w-3.5 h-3.5 text-neutral-400" />
            </button>

            {/* Share WhatsApp Statement */}
            <button
              type="button"
              onClick={handleShareWhatsApp}
              className="w-full p-3 rounded-2xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 flex items-center justify-between text-xs transition cursor-pointer text-white"
            >
              <span className="flex items-center gap-2">
                <MessageCircle className="w-4 h-4 text-emerald-400" />
                <span className="font-semibold">{t.shareWhatsapp}</span>
              </span>
              <Share2 className="w-3.5 h-3.5 text-neutral-400" />
            </button>

            {/* Language Preferences */}
            <div className="space-y-1.5 pt-1">
              <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-neutral-400 px-1">
                {t.languageLabel}
              </span>
              <div className="flex flex-wrap gap-1.5 p-1.5 rounded-xl bg-black/40 border border-white/10">
                {[
                  { code: 'en', label: 'English' },
                  { code: 'ar', label: 'العربية' },
                  { code: 'ml', label: 'മലയാളം' },
                  { code: 'bn', label: 'বাংলা' },
                  { code: 'hi', label: 'हिन्दी' }
                ].map((item) => (
                  <button
                    key={item.code}
                    type="button"
                    onClick={() => setLang(item.code)}
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${lang === item.code ? 'bg-[#0071E3] text-white shadow-xs' : 'text-neutral-400 hover:text-white'
                      }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Drawer Support Footer */}
          <div className="pt-4 border-t border-white/10 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <a
                href={`tel:${STORE_PHONE}`}
                className="flex-1 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-neutral-300 text-xs font-semibold flex items-center justify-center gap-1.5 border border-white/10 transition"
              >
                <PhoneCall className="w-3.5 h-3.5 text-[#0071E3]" />
                <span>Call Store</span>
              </a>
              <a
                href={`https://wa.me/${STORE_WHATSAPP}`}
                target="_blank"
                rel="noreferrer"
                className="flex-1 py-2 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-400 text-xs font-semibold flex items-center justify-center gap-1.5 border border-emerald-500/30 transition"
              >
                <MessageCircle className="w-3.5 h-3.5" />
                <span>WhatsApp</span>
              </a>
            </div>
          </div>
        </div>
      </div>

      {/* ─────────────────────────────────────────────────────────────
          6. LAYALI COUNTER PASS MODAL (PAY WITHOUT CARD REFERENCE)
          ───────────────────────────────────────────────────────────── */}
      {showCounterPass && (
        <div
          style={{ paddingTop: 'max(16px, calc(env(safe-area-inset-top, 0px) + 16px))' }}
          className="fixed inset-0 z-[10000] bg-black/95 flex flex-col items-center justify-center p-4 animate-in fade-in duration-200"
        >
          <div className="w-full max-w-sm flex flex-col items-center">
            {/* Close button */}
            <div className="w-full flex justify-end mb-4">
              <button
                type="button"
                onClick={() => setShowCounterPass(false)}
                className="w-10 h-10 rounded-full bg-slate-900 border border-slate-800 text-neutral-400 hover:text-white flex items-center justify-center cursor-pointer active:scale-95"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Styled Layali Badge Container (Unified Cashier Scan Pass - 1D Laser Gun & 2D Imager) */}
            <div className="w-full bg-[#000000] border-[3px] border-[#3b82f6] shadow-[0_0_45px_rgba(59,130,246,0.65)] rounded-[32px] p-5 flex flex-col items-center">
              <div className="w-full bg-white rounded-2xl p-4 flex flex-col items-center justify-center shadow-lg">
                {/* 1D Linear Code 128 Barcode */}
                <div className="w-full flex justify-center overflow-hidden">
                  <BarcodeComponent
                    value={customerPassBarcodeValue}
                    format="CODE128"
                    width={1.8}
                    height={75}
                    displayValue={true}
                    font="monospace"
                    fontSize={14}
                    margin={8}
                    background="#ffffff"
                    lineColor="#000000"
                  />
                </div>
                <span className="text-[10px] font-black text-slate-700 tracking-wider uppercase block -mt-0.5 mb-2">
                  ⚡ 1D Laser Scanner Gun & 2D Imager Compatible Pass
                </span>

                {/* Divider */}
                <div className="w-full h-px bg-slate-200 my-1.5" />

                {/* 2D QR Code & Customer Profile */}
                <div className="w-full flex items-center justify-center gap-4 pt-1">
                  <div className="p-1.5 bg-white rounded-xl border border-slate-200 shrink-0">
                    <QRCodeSVG
                      value={customerTabUrl}
                      size={110}
                      level="L"
                      fgColor="#000000"
                      bgColor="#ffffff"
                      includeMargin={false}
                    />
                  </div>
                  <div className="flex-1 min-w-0 text-left">
                    <span className="text-sm font-black text-slate-900 truncate block">
                      {ledger?.name || 'Customer Pass'}
                    </span>
                    <span className="text-xs font-mono font-bold text-blue-600 block mt-0.5">
                      {ledger?.phone || customerScanBarcode}
                    </span>
                    <span className="text-[10px] font-mono text-slate-500 uppercase tracking-wider block mt-1">
                      Station #01 Ready
                    </span>
                    <span className="text-[10px] text-emerald-600 font-bold block mt-0.5">
                      ● Instant POS Auto-Link
                    </span>
                  </div>
                </div>
              </div>

              {/* Bold Store Modern Typography */}
              <div className="mt-4 text-center">
                <h2 className="text-3xl font-black text-white tracking-[0.25em] font-sans">
                  {brand.shortBadge}
                </h2>
                <span className="text-[11px] text-blue-400 font-mono tracking-widest uppercase block mt-1 font-semibold">
                  Official Digital Khata Pass • Scanner Gun & Phone Compatible
                </span>
              </div>
            </div>

            {/* Zero-Scan Instant Alternative Hint */}
            <div className="w-full mt-3 bg-gradient-to-r from-amber-500/10 via-amber-500/15 to-amber-500/10 border border-amber-500/30 rounded-2xl p-3 text-center">
              <span className="text-[11px] text-amber-200 font-semibold block">
                💡 Laser guns reflect off screen glass?
              </span>
              <span className="text-[10px] text-amber-300/80 block mt-0.5">
                Tap <strong>"I AM AT THE COUNTER"</strong> below to instantly alert the POS with zero scanning!
              </span>
            </div>

            {/* Cashier Beacon Action */}
            <div className="w-full mt-5 space-y-2.5">
              {beaconStatus !== 'SENT' ? (
                <button
                  type="button"
                  onClick={handleAnnounceAtCounter}
                  disabled={beaconStatus === 'SENDING'}
                  className="w-full py-3.5 bg-blue-600 hover:bg-blue-500 active:scale-95 disabled:opacity-75 text-white font-black rounded-2xl text-xs uppercase tracking-wider transition cursor-pointer shadow-lg shadow-blue-950 flex items-center justify-center gap-2"
                >
                  {beaconStatus === 'SENDING' ? (
                    <span>{t.atCounterSending}</span>
                  ) : (
                    <>
                      <Zap className="w-4 h-4 text-amber-300 fill-amber-300 shrink-0" />
                      <span>{t.atCounterBtn}</span>
                    </>
                  )}
                </button>
              ) : (
                <div className="w-full bg-blue-950/60 border-2 border-blue-500 rounded-2xl p-3 flex items-center justify-between shadow-lg shadow-blue-950">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="w-3 h-3 rounded-full bg-emerald-400 animate-ping shrink-0" />
                    <div>
                      <span className="text-xs font-black text-white block">
                        {lang === 'ar' ? `● تم إشعار الكاشير: ${counterSecondsLeft}ث` : `● Cashier Notified: ${counterSecondsLeft}s`}
                      </span>
                      <span className="text-[10px] text-blue-300 font-mono block">
                        {beaconDeliveryState === 'LINKED'
                          ? (lang === 'ar' ? '✅ تم ربط البطاقة بالكاشير الآن' : '✅ Linked to Cashier Cart!')
                          : beaconDeliveryState === 'DELIVERED'
                            ? (lang === 'ar' ? '✅ وصلت الإشارة إلى شاشة الكاشير' : '✅ Received on Counter 1 Screen')
                            : 'POS Station #01 Active • Waiting Pickup'}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => { setBeaconStatus('IDLE'); setActiveBeaconId(''); setBeaconDeliveryState('PENDING'); }}
                    className="py-1 px-2.5 rounded-lg bg-white/10 hover:bg-white/20 text-white font-bold text-xs flex items-center gap-1 active:scale-95 cursor-pointer shrink-0"
                  >
                    <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                    <span>Done</span>
                  </button>
                </div>
              )}
              {beaconErrorMsg && (
                <div className="text-[11px] text-rose-400 bg-rose-500/10 border border-rose-500/30 rounded-xl px-3 py-2 text-center font-semibold">
                  {beaconErrorMsg}
                </div>
              )}
              <p className="text-center text-[11px] text-neutral-400 leading-relaxed px-2">
                {t.counterPassDesc}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* ─────────────────────────────────────────────────────────────
          7. OFFICIAL BAHRAIN TAX STATEMENT MODAL (10% VAT PRINT READY)
          ───────────────────────────────────────────────────────────── */}
      {showStatementModal && (
        <div className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4">
          <div className="bg-[#121214] border border-white/15 rounded-[32px] p-6 max-w-md w-full space-y-4 shadow-2xl animate-in zoom-in-95 text-white max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between pb-3 border-b border-white/10">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-[#0071E3]/20 border border-[#0071E3]/40 flex items-center justify-center text-[#0071E3]">
                  <Store className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-black text-white font-mono uppercase">
                    {brand.legalName}
                  </h3>
                  <p className="text-[10px] text-neutral-400 font-mono">
                    {brand.crNumber ? `CR: ${brand.crNumber}` : 'Bahrain Commercial'}
                    {brand.vatTrn ? ` • NBR VAT TIN: ${brand.vatTrn}` : ''}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowStatementModal(false)}
                className="p-1 rounded-xl bg-white/10 text-neutral-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Patron CPR & Card Info */}
            <div className="p-3 rounded-2xl bg-black/40 border border-white/5 grid grid-cols-2 gap-2 text-xs font-mono">
              <div>
                <span className="text-[10px] text-neutral-400 block">PATRON NAME:</span>
                <span className="font-bold text-white block truncate">{ledger.name}</span>
                <span className="text-[10px] text-neutral-400 block mt-1">CPR NUMBER:</span>
                <span className="text-white font-bold">{ledger.cpr || '—'}</span>
              </div>
              <div>
                <span className="text-[10px] text-neutral-400 block">ACCOUNT/CARD:</span>
                <span className="font-bold text-[#0071E3] block truncate">{activeCard.title}</span>
                <span className="text-[10px] text-neutral-400 block mt-1">DATE:</span>
                <span className="text-white">{new Date().toLocaleDateString('en-GB')}</span>
              </div>
            </div>

            {/* 10% VAT Breakdown */}
            <div className="space-y-1.5 p-3 rounded-2xl bg-white/[0.03] border border-white/10 font-mono text-xs">
              <div className="flex justify-between text-neutral-400">
                <span>Net Total (Excl. VAT):</span>
                <span className="text-white font-bold">BHD {(Number(activeCard.balance || 0) / 1.10).toFixed(3)}</span>
              </div>
              <div className="flex justify-between text-neutral-400">
                <span>Bahrain VAT (10%):</span>
                <span className="text-[#0071E3] font-bold">BHD {(Number(activeCard.balance || 0) - (Number(activeCard.balance || 0) / 1.10)).toFixed(3)}</span>
              </div>
              <div className="flex justify-between font-bold text-sm pt-2 border-t border-white/10 text-white">
                <span>Total Balance Payable:</span>
                <span className="text-[#0071E3]">BHD {Number(activeCard.balance || 0).toFixed(3)}</span>
              </div>
            </div>

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => window.print()}
                className="flex-1 py-3 bg-[#0071E3] hover:bg-[#0077ED] text-white font-bold rounded-xl text-xs transition cursor-pointer flex items-center justify-center gap-1.5 shadow-md active:scale-95"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print / Save PDF</span>
              </button>
              <button
                type="button"
                onClick={() => setShowStatementModal(false)}
                className="py-3 px-5 bg-white/10 text-white font-bold rounded-xl text-xs"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─────────────────────────────────────────────────────────────
          8. ITEMIZED RECEIPT MODAL
          ───────────────────────────────────────────────────────────── */}
      {selectedReceipt && (
        <div className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4">
          <div className="bg-[#121214] border border-white/15 rounded-[32px] p-6 max-w-sm w-full space-y-4 shadow-2xl animate-in zoom-in-95 text-white max-h-[85vh] overflow-y-auto">
            <div className="flex items-start justify-between pb-3 border-b border-white/10">
              <div>
                <span className="text-xs font-black tracking-wider uppercase font-mono block text-[#0071E3]">
                  {brand.displayName}
                </span>
                <h3 className="text-sm font-bold text-white font-mono">
                  Invoice #{selectedReceipt.invoiceNo || selectedReceipt.reference || 'INV'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedReceipt(null)}
                className="p-1 rounded-xl bg-white/10 text-neutral-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {(() => {
              const {
                isDeposit: isDep,
                isMessSplit,
                hasDualMessAmounts,
                fullBasketBill,
                memberShareBill,
                memberCount: resolvedMembers
              } = getMessRowAmounts(selectedReceipt);
              const isDepDef = selectedReceipt.subledger_type === 'DEPOSIT_DEFERRED' || selectedReceipt.type === 'DEPOSIT_DEFERRED' || (selectedReceipt.reference && selectedReceipt.reference.toLowerCase().includes('payday'));
              const memberCount = selectedReceipt.member_count || resolvedMembers || 1;
              const shopper = selectedReceipt.shopper_name || selectedReceipt.shopperName || null;

              const billedAmt = isDep
                ? Number(selectedReceipt.displayAmount ?? selectedReceipt.depositAmount ?? (Number(selectedReceipt.amount) > 0 ? selectedReceipt.amount : null) ?? ledger?.card_deposit_amount ?? 3.0).toFixed(3)
                : Number(selectedReceipt.amount || 0).toFixed(3);

              return (
                <>
                  {/* Mess Split Highlight Banner: Total Purchased UP, Your Split DOWN */}
                  {isMessSplit && (
                    <div className="p-3 rounded-2xl bg-indigo-950/60 border border-indigo-500/40 text-xs font-mono space-y-1.5 text-left">
                      <div className="flex items-center justify-between text-indigo-200 font-bold">
                        <span className="flex items-center gap-1.5">
                          <Users className="w-4 h-4 text-indigo-400" />
                          <span>Room Mess: {selectedReceipt.messName || 'Shared Mess'}</span>
                        </span>
                        <span className="text-[10px] bg-indigo-500/30 px-2 py-0.5 rounded text-indigo-200 font-bold">
                          {memberCount} Room Members
                        </span>
                      </div>
                      {shopper && (
                        <p className="text-[11px] text-indigo-300 font-sans">
                          Counter Shopper: <strong className="text-white">{shopper}</strong>
                        </p>
                      )}
                      {hasDualMessAmounts && (
                        <div className="pt-1.5 border-t border-indigo-500/30 flex items-center justify-between text-xs">
                          <span className="text-slate-200 font-bold">Purchased Total Bill:</span>
                          <span className="text-white font-black text-base">BD {fullBasketBill.toFixed(3)}</span>
                        </div>
                      )}
                      <div className="flex items-center justify-between text-xs font-bold text-amber-300 bg-indigo-900/40 p-2 rounded-xl">
                        <span>Your Split ({memberCount > 1 ? `1/${memberCount}` : 'Share'}):</span>
                        <span className="text-amber-400 font-mono text-sm">+BD {memberShareBill.toFixed(3)}</span>
                      </div>
                    </div>
                  )}

                  {/* Date & Amount */}
                  <div className="flex items-center justify-between p-3 rounded-2xl bg-black/40 border border-white/5 font-mono text-xs">
                    <span className="text-neutral-400">
                      {isDep ? 'Security Deposit:' : hasDualMessAmounts ? 'Purchased Total:' : isMessSplit ? 'Your Share Billed:' : 'Total Billed:'}
                    </span>
                    <div className="text-right">
                      <span className={`text-base font-black block ${isDep ? (isDepDef ? 'text-amber-400' : 'text-emerald-400') : hasDualMessAmounts ? 'text-white' : isMessSplit ? 'text-amber-400' : 'text-white'}`}>
                        {hasDualMessAmounts ? `BHD ${fullBasketBill.toFixed(3)}` : isMessSplit ? `+BHD ${memberShareBill.toFixed(3)}` : `BHD ${billedAmt}`}
                      </span>
                      {hasDualMessAmounts && (
                        <span className="text-[11px] font-bold text-amber-400 block">
                          Your Split: +BHD {memberShareBill.toFixed(3)}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Items List (if available) */}
                  {isDep ? (
                    <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 text-xs font-mono space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="text-neutral-400">Deposit Status:</span>
                        <span className={`font-black text-xs uppercase tracking-wider ${isDepDef ? 'text-amber-400' : 'text-emerald-400'}`}>
                          {isDepDef ? 'Deferred Deposit' : 'Deposited'}
                        </span>
                      </div>
                      <p className="text-[11px] text-neutral-400 font-sans leading-relaxed pt-1 border-t border-slate-800/80">
                        {isDepDef
                          ? 'Physical NFC card security deposit scheduled for monthly settlement. Excluded from grocery tab balance.'
                          : 'Physical NFC card security deposit held safely in store trust. Excluded from grocery tab balance and refundable upon card return.'}
                      </p>
                    </div>
                  ) : Array.isArray(selectedReceipt.items) && selectedReceipt.items.length > 0 ? (
                    <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                      {selectedReceipt.items.map((it, idx) => (
                        <div key={idx} className="flex justify-between text-xs py-1 border-b border-white/5">
                          <span className="text-neutral-300 truncate max-w-[180px]">{it.name} x{it.qty || 1}</span>
                          <span className="font-mono text-white">BD {Number(it.total || it.unitPrice || 0).toFixed(3)}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-neutral-400 text-center py-2">
                      Official store register transaction record
                    </p>
                  )}
                </>
              );
            })()}

            <button
              type="button"
              onClick={() => setSelectedReceipt(null)}
              className="w-full py-3 bg-white/10 hover:bg-white/20 text-white font-bold rounded-xl text-xs transition cursor-pointer"
            >
              Done
            </button>
          </div>
        </div>
      )}

      {/* Elder-Safe Freeze Confirmation Dialog */}
      {showFreezeModal && ledger && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-[#141414] border border-white/15 rounded-3xl max-w-sm w-full p-6 text-white shadow-2xl space-y-4">
            <div className="flex items-center gap-3">
              <div className={`w-12 h-12 rounded-2xl flex items-center justify-center ${ledger.is_active !== 0 ? 'bg-rose-500/20 text-rose-400 border border-rose-500/30' : 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'}`}>
                {ledger.is_active !== 0 ? <Lock className="w-6 h-6" /> : <Unlock className="w-6 h-6" />}
              </div>
              <div>
                <h3 className="text-base font-black text-white">
                  {ledger.is_active !== 0
                    ? (lang === 'ar' ? 'تجميد البطاقة؟' : 'Freeze Your Card?')
                    : (lang === 'ar' ? 'إلغاء تجميد البطاقة؟' : 'Unlock Your Card?')}
                </h3>
                <p className="text-xs text-neutral-400">
                  {ledger.is_active !== 0
                    ? (lang === 'ar' ? 'لن تتمكن من الشراء بالدين حتى تفتح البطاقة.' : 'Purchases on Khata will pause until you unlock it.')
                    : (lang === 'ar' ? 'سيتم تفعيل بطاقتك للشراء من جديد.' : 'Your card will be active again at Layali checkout.')}
                </p>
              </div>
            </div>
            {freezeRequiresPin && freezeHasPin && (
              <div className="space-y-1.5">
                <label className="text-[11px] font-bold text-neutral-300 block">
                  {lang === 'ar' ? 'رمز PIN المكون من 4 أرقام' : '4-Digit Khata PIN'}
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={6}
                  value={freezePinInput}
                  onChange={(e) => setFreezePinInput(e.target.value)}
                  placeholder="••••"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-black/60 border border-white/20 text-white font-mono text-sm tracking-widest focus:outline-none focus:border-emerald-400"
                />
              </div>
            )}
            {freezeError && (
              <div className="space-y-2">
                <div className="text-xs text-rose-400 bg-rose-500/10 border border-rose-500/30 rounded-xl px-3 py-2 font-semibold">
                  {freezeError}
                </div>
                {freezeRequiresPin && (
                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={() => {
                        setShowFreezeModal(false);
                        setNeedsPairVerification(true);
                      }}
                      className="w-full py-2.5 px-3 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-300 text-xs font-bold cursor-pointer"
                    >
                      {lang === 'ar' ? '💬 إعادة توثيق الهاتف عبر واتساب / الكاشير' : '💬 Verify This Phone via WhatsApp / Counter'}
                    </button>
                    {!freezeHasPin && (
                      !showCreateFreezePin ? (
                        <button
                          type="button"
                          onClick={() => { setShowCreateFreezePin(true); setFreezeError(''); }}
                          className="w-full py-2 px-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-neutral-300 text-[11px] font-bold cursor-pointer"
                        >
                          {lang === 'ar' ? '🔐 تعيين رمز PIN مكون من 4 أرقام (اختياري)' : '🔐 Create a 4-Digit Security PIN Instead'}
                        </button>
                      ) : (
                        <div className="p-3 rounded-xl bg-black/40 border border-white/15 space-y-2">
                          <label className="text-[11px] font-bold text-neutral-300 block">
                            {lang === 'ar' ? 'أدخل رمز PIN جديد (4 أرقام):' : 'Choose a New 4-Digit Security PIN:'}
                          </label>
                          <div className="flex gap-2">
                            <input
                              type="password"
                              inputMode="numeric"
                              maxLength={4}
                              value={newFreezePin}
                              onChange={(e) => setNewFreezePin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                              placeholder="••••"
                              className="flex-1 px-3 py-2 rounded-lg bg-black/60 border border-white/20 text-white font-mono text-sm tracking-widest focus:outline-none focus:border-emerald-400"
                            />
                            <button
                              type="button"
                              onClick={handleCreateFreezePinAndSubmit}
                              disabled={togglingFreeze || newFreezePin.length !== 4}
                              className="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
                            >
                              {lang === 'ar' ? 'حفظ' : 'Save & Lock'}
                            </button>
                          </div>
                        </div>
                      )
                    )}
                  </div>
                )}
              </div>
            )}
            <div className="grid grid-cols-2 gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setShowFreezeModal(false)}
                disabled={togglingFreeze}
                className="py-3.5 px-4 rounded-2xl bg-white/10 hover:bg-white/15 text-white font-bold text-xs cursor-pointer"
              >
                {lang === 'ar' ? 'إلغاء' : 'Cancel'}
              </button>
              <button
                type="button"
                onClick={() => executeToggleFreeze()}
                disabled={togglingFreeze}
                className={`py-3.5 px-4 rounded-2xl font-black text-xs text-white cursor-pointer ${ledger.is_active !== 0 ? 'bg-rose-600 hover:bg-rose-500' : 'bg-emerald-600 hover:bg-emerald-500'}`}
              >
                {togglingFreeze
                  ? '...'
                  : (ledger.is_active !== 0
                    ? (lang === 'ar' ? 'نعم، جمّد البطاقة' : 'Yes, Freeze')
                    : (lang === 'ar' ? 'نعم، افتح البطاقة' : 'Yes, Unlock'))}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* 🔔 IN-APP NOTIFICATION HISTORY INBOX MODAL */}
      {showNotifInbox && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/80 backdrop-blur-md"
          onClick={() => setShowNotifInbox(false)}
        >
          <div
            className="w-full sm:max-w-md max-h-[82vh] bg-[#161616] border border-white/15 rounded-t-3xl sm:rounded-3xl p-5 flex flex-col space-y-3.5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-white/10 pb-3">
              <div className="flex items-center gap-2">
                <BellRing className="w-4 h-4 text-emerald-400" />
                <h3 className="font-black text-white text-sm">
                  {lang === 'ar' ? 'سجل إشعارات المعاملات' : 'Transaction Alerts Inbox'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowNotifInbox(false)}
                className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto space-y-2 pr-1">
              {notifHistory.length === 0 ? (
                <div className="py-10 text-center text-xs text-neutral-400">
                  {lang === 'ar' ? 'لا توجد إشعارات مسجلة حتى الآن.' : 'No transaction notifications logged yet.'}
                </div>
              ) : (
                notifHistory.map((item) => {
                  const titleText = (lang === 'ar' && item.titleAr) ? item.titleAr : item.title;
                  const bodyText = (lang === 'ar' && item.bodyAr) ? item.bodyAr : item.body;
                  return (
                    <div
                      key={item.id || item.eventId}
                      className="p-3 rounded-2xl bg-white/[0.04] border border-white/10 space-y-1"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="text-xs font-bold text-white leading-snug">{titleText}</span>
                        <span className="text-[9px] font-mono text-neutral-400 shrink-0">
                          {item.createdAt ? new Date(item.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''}
                        </span>
                      </div>
                      <p className="text-[11px] text-neutral-300 leading-relaxed">{bodyText}</p>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

import { Link } from 'react-router-dom';
import { ShieldCheck, ArrowLeft, Lock, Bell, Camera, Database, PhoneCall } from 'lucide-react';

export default function PrivacyPolicy() {
  return (
    <div className="min-h-screen bg-slate-950 text-slate-200 px-4 py-8 sm:py-12 font-sans antialiased">
      <div className="max-w-2xl mx-auto space-y-6">
        <div className="flex items-center justify-between gap-3">
          <Link
            to="/"
            className="inline-flex items-center gap-2 text-xs font-bold text-emerald-400 hover:text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 px-3 py-2 rounded-xl transition"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to Layali Khata</span>
          </Link>
          <span className="text-[11px] font-mono text-slate-400">Updated: Dec 2026</span>
        </div>

        <header className="p-6 rounded-3xl bg-slate-900/90 border border-slate-800 space-y-3">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-xs font-bold">
            <ShieldCheck className="w-4 h-4" />
            <span>Official Privacy Policy</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-black text-white tracking-tight">
            Layali Supermarket — Customer Khata App
          </h1>
          <p className="text-sm text-slate-300 leading-relaxed">
            <strong>LAYALI AL-KHARIF SUPERMARKET W.L.L.</strong> (Block 951, Askar, Kingdom of Bahrain) operates the
            Layali Customer Khata portal and Android app (<code className="text-emerald-400">bh.layali.app</code>) so
            store patrons can view their personal grocery tab, itemized receipts, shared room mess balances,
            and digital store counter pass.
          </p>
        </header>

        <section className="space-y-4">
          <div className="p-5 rounded-2xl bg-slate-900/70 border border-slate-800 space-y-2">
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <Database className="w-4 h-4 text-emerald-400" />
              <span>1. Information Stored & Displayed</span>
            </h2>
            <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
              Your Khata account links your name, registered phone number or store customer identifier, store purchase
              invoices, itemized line items, counter settlements, optional shared room mess splits, and card security
              status created at Layali Supermarket&apos;s point-of-sale register.
            </p>
          </div>

          <div className="p-5 rounded-2xl bg-slate-900/70 border border-slate-800 space-y-2">
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <Lock className="w-4 h-4 text-emerald-400" />
              <span>2. Account Privacy & Device Binding</span>
            </h2>
            <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
              Public customer search is disabled. Statements are accessed via private receipt QR links, trusted device
              tokens, and customer 4-digit PIN or biometric Phone-Lock verification. Device binding identifiers are used
              solely to prevent unauthorized access and enforce card freeze protections.
            </p>
          </div>

          <div className="p-5 rounded-2xl bg-slate-900/70 border border-slate-800 space-y-2">
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <Camera className="w-4 h-4 text-emerald-400" />
              <span>3. Camera Permission</span>
            </h2>
            <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
              Camera access is requested only when you tap &ldquo;Scan Receipt QR&rdquo; to open your private customer
              ledger. Camera frames are processed locally on your device to decode the receipt QR code and are never
              recorded or uploaded to third-party servers.
            </p>
          </div>

          <div className="p-5 rounded-2xl bg-slate-900/70 border border-slate-800 space-y-2">
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <Bell className="w-4 h-4 text-emerald-400" />
              <span>4. Push Notifications</span>
            </h2>
            <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
              If you opt in to live transaction alerts, a device push token (FCM / Web Push subscription) is stored to
              deliver instant purchase, payment, and card security notifications. You may turn off alerts at any time
              from the app menu or your device settings.
            </p>
          </div>

          <div className="p-5 rounded-2xl bg-slate-900/70 border border-slate-800 space-y-2">
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <PhoneCall className="w-4 h-4 text-emerald-400" />
              <span>5. Data Retention, Deletion & Contact</span>
            </h2>
            <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
              We do not sell personal data or display third-party advertisements. Store financial ledger records are
              retained in accordance with Bahrain commercial and VAT record-keeping obligations. To request account review,
              device unpairing, or notification/data removal, send <strong>STOP</strong> or <strong>DELETE</strong> via{' '}
              <a href="https://wa.me/97333419252" target="_blank" rel="noreferrer" className="text-emerald-400 underline">
                WhatsApp Support (+973 3341 9252)
              </a>
              , call <a href="tel:+97317000000" className="text-emerald-400 underline">+973 1700 0000</a>, or email{' '}
              <a href="mailto:layali.askar.pos@gmail.com" className="text-emerald-400 underline">layali.askar.pos@gmail.com</a>.
              Requests are processed within 48 hours after verification and account settlement.
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}

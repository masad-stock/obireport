import { Link } from 'react-router-dom';
import { ArrowLeft, Moon, Sun } from 'lucide-react';
import type { ThemeMode } from '../hooks/useTheme';

interface LegalPageProps {
  kind: 'privacy' | 'terms';
  theme: ThemeMode;
  onToggleTheme: () => void;
}

export function LegalPage({ kind, theme, onToggleTheme }: LegalPageProps) {
  const privacy = kind === 'privacy';

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <header className="border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between">
          <Link to="/" className="font-display font-bold text-lg">ObiReport</Link>
          <button
            type="button"
            onClick={onToggleTheme}
            className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-700"
            aria-label="Toggle theme"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        </div>
      </header>
      <main className="max-w-3xl mx-auto px-4 sm:px-6 py-10 sm:py-14">
        <Link to="/" className="inline-flex items-center gap-2 text-sm text-slate-600 dark:text-slate-400">
          <ArrowLeft className="w-4 h-4" />
          Back to ObiReport
        </Link>
        <h1 className="mt-6 font-display text-3xl font-bold">
          {privacy ? 'Privacy Policy' : 'Terms of Service'}
        </h1>
        {privacy ? (
          <div className="mt-6 space-y-5 text-sm leading-7 text-slate-700 dark:text-slate-300">
            <p>ObiReport processes account and document data to provide verification reports and payment credits.</p>
            <h2 className="font-semibold text-lg text-slate-900 dark:text-white">Data we process</h2>
            <ul className="list-disc pl-5 space-y-1">
              <li>Account identity, email address, profile name, and authentication provider.</li>
              <li>Uploaded manuscript files, extracted text, verification results, and report exports.</li>
              <li>Payment identifiers, purchase status, and masked transaction metadata.</li>
              <li>Operational security and performance logs needed to operate the service.</li>
            </ul>
            <h2 className="font-semibold text-lg text-slate-900 dark:text-white">How reports are processed</h2>
            <p>
              Documents may be processed by a configured Dablues Reports integration or a configured AI
              forensic engine. Documents may be retained for report access and retrieval while the
              account remains active. Manuscripts are not intentionally indexed into a public repository.
            </p>
            <h2 className="font-semibold text-lg text-slate-900 dark:text-white">Your controls</h2>
            <p>
              You can delete reports from the workspace and permanently delete your account from
              Settings. Account deletion removes your profile, reports, payment records, and stored
              uploads subject to legal, fraud-control, and accounting retention requirements.
            </p>
            <h2 className="font-semibold text-lg text-slate-900 dark:text-white">Security and inquiries</h2>
            <p>
              Upload access is authenticated and restricted to the owner. Payment and service credentials
              remain server-side. For privacy questions or a data request, contact the service operator
              before using the account deletion control for information that may be needed for a dispute.
            </p>
          </div>
        ) : (
          <div className="mt-6 space-y-5 text-sm leading-7 text-slate-700 dark:text-slate-300">
            <p>
              ObiReport provides educational verification assistance. Use of the service does not
              guarantee that a submission will comply with an institution's academic-integrity rules.
            </p>
            <h2 className="font-semibold text-lg text-slate-900 dark:text-white">Acceptable use</h2>
            <p>
              Do not upload content you are not authorized to submit or process. Do not attempt to
              bypass authentication, payment reconciliation, usage controls, or access another user's data.
            </p>
            <h2 className="font-semibold text-lg text-slate-900 dark:text-white">Scores and reports</h2>
            <p>
              AI-writing and similarity scores are probabilistic indicators based on available analysis.
              They may contain false positives or false negatives and must be reviewed by a qualified
              academic or integrity officer. ObiReport reports are not a final adjudication.
            </p>
            <h2 className="font-semibold text-lg text-slate-900 dark:text-white">Payments and refunds</h2>
            <p>
              Each completed verification consumes one credit. Verification credits are generally
              refunded when an analysis exhausts retries and ends in a recoverable failure. Payment
              purchases are fulfilled only after a verified successful gateway callback.
            </p>
          </div>
        )}
      </main>
    </div>
  );
}

import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Check, Loader2, TriangleAlert } from 'lucide-react';
import { confirmAccountMerge, getAccountMergePreview } from '../api.js';
import { useAuth } from '../auth.jsx';
import { errMsg } from '../utils.js';
import { systemRoleBadgeClass, systemRoleLabel } from '../utils/roleLabels.js';
import { toast } from '../components/Toast.jsx';

function AccountCard({ label, account, t }) {
  if (!account) return null;
  const name = account.display_name || t('app.account.defaultName');
  const identities = Array.isArray(account.identities) ? account.identities : [];
  return (
    <div className="rounded-card bg-inset p-4">
      <div className="mb-3 text-meta font-medium uppercase tracking-wide text-ink-3">{label}</div>
      <div className="flex items-center gap-3">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-pill bg-surface text-base font-semibold text-ink-2">
          {account.avatar_url ? (
            <img
              src={account.avatar_url}
              alt=""
              className="h-full w-full object-cover"
              referrerPolicy="no-referrer"
            />
          ) : (
            name.slice(0, 1).toUpperCase()
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-ui font-semibold text-ink">{name}</span>
            <span
              className={`shrink-0 rounded-sm px-2 py-0.5 text-meta font-medium ${systemRoleBadgeClass(
                account.role
              )}`}
            >
              {systemRoleLabel(account.role, t)}
            </span>
          </div>
        </div>
      </div>
      {identities.length > 0 && (
        <ul className="mt-3 space-y-1 border-t border-line pt-3">
          {identities.map((identity) => (
            <li
              key={identity.provider}
              className="flex items-center justify-between gap-3 text-caption text-ink-2"
            >
              <span className="font-medium">{identity.provider.toUpperCase()}</span>
              <span className="min-w-0 truncate text-ink-3">
                {identity.login || identity.display_name || t('account.bound')}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function AccountMergePage() {
  const { t } = useTranslation();
  const { completeOAuthLogin } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const ticket = searchParams.get('ticket') || '';
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!ticket) {
      setError(t('accountMerge.invalid'));
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError('');
    getAccountMergePreview(ticket, { signal: controller.signal })
      .then((merge) => {
        if (controller.signal.aborted) return;
        if (merge) setPreview(merge);
        else setError(t('accountMerge.invalid'));
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        setError(
          e?.response?.status === 401 ? t('accountMerge.invalid') : errMsg(e, t('accountMerge.invalid'))
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [t, ticket]);

  const handleConfirm = async () => {
    if (!preview || busy) return;
    setBusy(true);
    setError('');
    try {
      const { authCode } = await confirmAccountMerge(ticket);
      await completeOAuthLogin(authCode);
      toast.success(t('accountMerge.success'));
      navigate('/', { replace: true });
    } catch (e) {
      setError(
        e?.response?.status === 401 ? t('accountMerge.invalid') : errMsg(e, t('accountMerge.failed'))
      );
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-[calc(100vh_-_110px)] flex-col items-center justify-center gap-3 text-sm text-ink-3">
        <Loader2 className="h-5 w-5 animate-spin" />
        <span>{t('accountMerge.loading')}</span>
      </div>
    );
  }

  if (!preview) {
    return (
      <div className="mx-auto flex min-h-[calc(100vh_-_110px)] w-full max-w-xl items-center justify-center">
        <div className="w-full rounded-panel border border-line bg-surface p-6 text-center">
          <TriangleAlert className="mx-auto mb-3 h-6 w-6 text-red-text" />
          <h1 className="text-base font-semibold text-ink">{t('accountMerge.title')}</h1>
          <p className="mt-2 text-ui text-ink-2">{error || t('accountMerge.invalid')}</p>
          <Link
            to="/"
            className="mt-5 inline-flex h-9 items-center justify-center gap-1.5 rounded-control bg-surface px-4 text-caption font-medium text-ink-2 shadow-hairline transition-colors hover:bg-hover hover:text-ink"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {t('accountMerge.cancel')}
          </Link>
        </div>
      </div>
    );
  }

  const providerLabel = String(preview.provider || '').toUpperCase();
  return (
    <div className="mx-auto flex min-h-[calc(100vh_-_110px)] w-full max-w-xl items-center justify-center">
      <div className="w-full rounded-panel border border-line bg-surface p-6">
        <h1 className="text-lg font-semibold text-ink">{t('accountMerge.title')}</h1>
        <p className="mt-1.5 text-ui text-ink-2">
          {t('accountMerge.subtitle', { provider: providerLabel })}
        </p>

        <div className="mt-5 space-y-3">
          <AccountCard label={t('accountMerge.currentAccount')} account={preview.target} t={t} />
          <AccountCard label={t('accountMerge.sourceAccount')} account={preview.source} t={t} />
        </div>

        <div className="mt-5 rounded-card bg-orange-soft p-4 text-caption text-ink-2">
          <div className="mb-2 flex items-center gap-1.5 font-medium text-orange-text">
            <TriangleAlert className="h-3.5 w-3.5" />
            {t('accountMerge.warningTitle')}
          </div>
          <ul className="list-disc space-y-1 pl-4">
            <li>{t('accountMerge.warningKeep')}</li>
            <li>{t('accountMerge.warningRole')}</li>
            <li>{t('accountMerge.warningDelete')}</li>
          </ul>
        </div>

        {error && (
          <p className="mt-4 rounded-control bg-red-soft px-3 py-2 text-caption text-red-text">
            {error}
          </p>
        )}

        <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
          <Link
            to="/"
            className="inline-flex h-9 items-center justify-center rounded-control bg-surface px-4 text-caption font-medium text-ink-2 shadow-hairline transition-colors hover:bg-hover hover:text-ink"
          >
            {t('accountMerge.cancel')}
          </Link>
          <button
            type="button"
            disabled={busy}
            onClick={handleConfirm}
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-control bg-ink px-4 text-caption font-medium text-page transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {busy ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t('accountMerge.confirming')}
              </>
            ) : (
              <>
                <Check className="h-3.5 w-3.5" />
                {t('accountMerge.confirm')}
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

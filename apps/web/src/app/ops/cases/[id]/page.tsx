'use client';

import type { OpsCaseDetail } from '@trust-drive/contracts';
import { formatINR } from '@trust-drive/domain';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { EvaluationPanel } from '@/components/evaluation-panel';
import { PurchasePanel } from '@/components/purchase-panel';
import { RegistrationCheck } from '@/components/registration-check';
import { Alert, Button, Card, Field, Input, Spinner, StatusBadge } from '@/components/ui';
import { api, ApiRequestError, errorMessage } from '@/lib/api';
import { useSession } from '@/lib/session';

const ACTIONS: Record<string, { label: string; path: string; needsReason: boolean; variant: 'primary' | 'secondary' | 'danger' }> = {
  qualify: { label: 'Mark contacted (qualify)', path: 'qualify', needsReason: false, variant: 'primary' },
  reject: { label: 'Reject', path: 'reject', needsReason: true, variant: 'danger' },
  close_lost: { label: 'Close: seller not interested', path: 'close', needsReason: true, variant: 'secondary' },
  mark_duplicate: { label: 'Mark duplicate', path: 'mark-duplicate', needsReason: true, variant: 'secondary' },
};

/** The steps of a seller lead, in order, and what to do at each one. */
const STEPS = ['Contact seller', 'Book inspection', 'Inspect & QC', 'Valuation', 'Choose route', 'Buy / sell', 'Done'] as const;
const NEXT: Record<string, { step: number; text: string; link?: { href: string; label: string } }> = {
  new: { step: 0, text: 'Call the seller, then press "Mark contacted (qualify)" under Actions.' },
  qualifying: { step: 1, text: 'Book the inspection in the Inspection section below: pick a time and an inspector.' },
  evaluation_scheduled: {
    step: 2,
    text: 'The inspector checks the car in the inspector app. Once it is submitted, open the QC queue, review the photos and approve it.',
    link: { href: '/ops/qc', label: 'Open QC queue' },
  },
  evaluated: { step: 3, text: 'Enter the retail price estimate in the Valuation section below.' },
  awaiting_decision: { step: 4, text: 'Choose how to sell this car in the Route section below.' },
  route_active: { step: 5, text: 'Follow the route below: make an offer, the seller accepts, then the purchase order and payment.' },
  completed: { step: 6, text: 'This car is done.' },
};

function NextStep({ status }: { status: string }) {
  const n = NEXT[status];
  if (!n) return <Alert kind="info">This lead is closed ({status.replace(/_/g, ' ')}). Nothing more to do.</Alert>;
  return (
    <Card className="space-y-3 border-brand-500">
      <ol className="flex flex-wrap gap-1 text-xs">
        {STEPS.map((label, i) => (
          <li
            key={label}
            className={`rounded-full px-2 py-1 ${
              i < n.step ? 'bg-canvas text-muted line-through' : i === n.step ? 'bg-brand-500 font-semibold text-white' : 'bg-canvas text-muted'
            }`}
          >
            {i + 1}. {label}
          </li>
        ))}
      </ol>
      <p className="text-sm">
        <strong>Next step:</strong> {n.text}{' '}
        {n.link && (
          <Link href={n.link.href} className="font-medium text-brand-600 underline">
            {n.link.label}
          </Link>
        )}
      </p>
    </Card>
  );
}

export default function OpsCaseDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useSession();
  const [c, setCase] = useState<OpsCaseDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await api<{ data: OpsCaseDetail }>(`/ops/cases/${id}`);
      setCase(res.data);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(event: string) {
    if (!c) return;
    const action = ACTIONS[event]!;
    if (action.needsReason && reason.trim().length < 3) {
      setError('Enter a reason (at least 3 characters) for this action.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api(`/ops/cases/${c.id}/${action.path}`, {
        method: 'POST',
        json: { version: c.version, ...(action.needsReason ? { reason: reason.trim() } : {}) },
      });
      setReason('');
      await load();
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'VERSION_CONFLICT') {
        setError('Someone else updated this lead. The latest version has been loaded; please review and try again.');
        await load();
      } else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function assignToMe() {
    if (!c || !me) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/ops/cases/${c.id}/assign`, { method: 'POST', json: { version: c.version, user_id: me.id } });
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!c) return error ? <Alert>{error}</Alert> : <Spinner />;

  return (
    <div className="space-y-3">
      <Card className="space-y-2">
        <div className="flex items-center justify-between">
          <h1 className="font-mono text-xl font-bold">{c.registration}</h1>
          <StatusBadge status={c.status} />
        </div>
        <p className="text-sm text-muted">
          {c.case_number} · {c.city}
        </p>
        <dl className="grid grid-cols-2 gap-2 text-sm">
          <dt className="text-muted">Seller</dt>
          <dd>
            {c.seller_name ?? '—'}{' '}
            {c.seller_phone ? (
              <a className="font-medium text-brand-600" href={`tel:${c.seller_phone}`}>
                {c.seller_phone}
              </a>
            ) : (
              c.seller_phone_masked
            )}
          </dd>
          <dt className="text-muted">Km at submission</dt>
          <dd>{c.km_at_submission?.toLocaleString('en-IN') ?? '—'}</dd>
          <dt className="text-muted">Expected price</dt>
          <dd>{c.expected_price_paise != null ? formatINR(c.expected_price_paise) : '—'}</dd>
          <dt className="text-muted">Vehicle identity</dt>
          <dd>{c.vehicle.identity_status}</dd>
          <dt className="text-muted">Assigned to</dt>
          <dd>{c.assigned_to ? (c.assigned_to === me?.id ? 'You' : 'Another staff member') : 'Unassigned'}</dd>
        </dl>
        {c.flags.includes('ownership_conflict') && (
          <Alert>The same car was submitted by different people. Confirm who the registered owner is before going further.</Alert>
        )}
      </Card>

      <NextStep status={c.status} />

      {c.allowed_events.length > 0 && (
        <Card className="space-y-3">
          <h2 className="font-semibold">Actions</h2>
          {c.assigned_to !== me?.id && (
            <Button variant="secondary" className="w-full" onClick={assignToMe} disabled={busy}>
              Assign to me
            </Button>
          )}
          <Field label="Reason (needed for reject / close / duplicate)">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Seller sold the car elsewhere" />
          </Field>
          <div className="grid gap-2">
            {c.allowed_events
              .filter((e) => ACTIONS[e])
              .map((e) => (
                <Button key={e} variant={ACTIONS[e]!.variant} onClick={() => run(e)} disabled={busy}>
                  {ACTIONS[e]!.label}
                </Button>
              ))}
          </div>
        </Card>
      )}
      {error && <Alert>{error}</Alert>}

      <RegistrationCheck vehicleId={c.vehicle.id} />

      {me?.permissions.includes('inspection.job.read') && (
        <EvaluationPanel
          caseId={c.id}
          caseStatus={c.status}
          caseVersion={c.version}
          canManage={me.permissions.includes('inspection.job.manage') && me.permissions.includes('acquisition.case.manage')}
          onChanged={load}
        />
      )}

      <PurchasePanel caseId={c.id} vehicleId={c.vehicle.id} onChanged={load} />

      <Card className="space-y-2">
        <h2 className="font-semibold">Submissions ({c.submission_list.length})</h2>
        {c.submission_list.map((s) => (
          <div key={s.id} className="rounded-xl bg-canvas p-3 text-sm">
            <p className="text-xs text-muted">
              {new Date(s.submitted_at).toLocaleString('en-IN')} · {s.submitted_by_phone_masked}
            </p>
            <p>
              {String(s.payload.km_driven ?? '—')} km
              {s.payload.notes ? ` · ${String(s.payload.notes)}` : ''}
              {s.media_ids.length ? ` · ${s.media_ids.length} photo(s)` : ''}
            </p>
          </div>
        ))}
      </Card>

      <Card className="space-y-2">
        <h2 className="font-semibold">History</h2>
        <ol className="space-y-1 text-sm">
          {c.history.map((h, i) => (
            <li key={i} className="flex justify-between gap-2">
              <span>
                {h.from_status ? `${h.from_status} → ` : ''}
                <strong>{h.to_status}</strong>
                {h.reason ? ` · ${h.reason}` : ''}
              </span>
              <span className="shrink-0 text-xs text-muted">{new Date(h.occurred_at).toLocaleString('en-IN')}</span>
            </li>
          ))}
        </ol>
      </Card>
    </div>
  );
}

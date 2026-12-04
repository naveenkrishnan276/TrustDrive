'use client';

import type { PurchaseOrderView } from '@trust-drive/contracts';
import { formatINR } from '@trust-drive/domain';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Field, Input, Select, Spinner, StatusBadge } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import { useSession } from '@/lib/session';
import { uploadFile } from '@/lib/upload';

const DOC_LABEL: Record<string, string> = {
  rc: 'Registration certificate (RC)',
  insurance: 'Insurance',
  seller_id: 'Seller ID proof',
  form29: 'Form 29 (transfer notice)',
  form30: 'Form 30 (transfer application)',
  noc: 'Lender NOC / foreclosure letter',
};

export default function PurchaseOrderPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useSession();
  const [po, setPo] = useState<PurchaseOrderView | null>(null);
  const [hubs, setHubs] = useState<{ id: string; name: string; city: string }[]>([]);
  const [loan, setLoan] = useState('');
  const [lender, setLender] = useState('');
  const [hub, setHub] = useState('');
  const [km, setKm] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api<{ data: PurchaseOrderView }>(`/ops/purchase-orders/${id}`);
      setPo(r.data);
      setLoan(r.data.loan_payoff_paise ? String(r.data.loan_payoff_paise / 100) : '');
      setLender(r.data.lender_name ?? '');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [id]);
  useEffect(() => {
    void load();
    api<{ data: { id: string; name: string; city: string }[] }>('/public/hubs').then((r) => setHubs(r.data)).catch(() => {});
  }, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (!po) return error ? <Alert>{error}</Alert> : <Spinner />;
  const canManage = !!me?.permissions.includes('acquisition.po.manage');
  const docsOpen = po.status === 'documents_pending';

  return (
    <div className="space-y-3">
      <Card className="space-y-1">
        <div className="flex items-center justify-between">
          <h1 className="text-xl font-bold">{po.po_number}</h1>
          <StatusBadge status={po.status} />
        </div>
        <p className="font-mono">{po.registration}</p>
        <p className="text-sm text-muted">
          Seller: {po.seller_name ?? '—'} ·{' '}
          <Link className="font-semibold text-brand-600" href={`/ops/cases/${po.case_id}`}>
            {po.case_number}
          </Link>
        </p>
        <dl className="grid grid-cols-2 gap-1 pt-2 text-sm">
          <dt className="text-muted">Agreed price</dt>
          <dd className="font-semibold">{formatINR(po.agreed_price_paise)}</dd>
          <dt className="text-muted">Loan payoff</dt>
          <dd>{po.loan_payoff_paise ? `${formatINR(po.loan_payoff_paise)} (${po.lender_name})` : '—'}</dd>
          <dt className="text-muted">Net to seller</dt>
          <dd>{formatINR(po.net_to_seller_paise)}</dd>
        </dl>
      </Card>
      {error && <Alert>{error}</Alert>}

      {canManage && docsOpen && (
        <Card className="space-y-2">
          <h2 className="font-semibold">Loan on the car?</h2>
          <div className="grid grid-cols-2 gap-2">
            <Input inputMode="numeric" placeholder="Payoff amount (₹)" value={loan} onChange={(e) => setLoan(e.target.value.replace(/[^\d]/g, ''))} aria-label="Loan payoff" />
            <Input placeholder="Lender (bank)" value={lender} onChange={(e) => setLender(e.target.value)} aria-label="Lender" />
          </div>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => run(() => api(`/ops/purchase-orders/${id}`, { method: 'PATCH', json: { version: po.version, loan_payoff_paise: Math.round(Number(loan || 0) * 100), ...(lender ? { lender_name: lender } : {}) } }))}
          >
            Save loan details
          </Button>
        </Card>
      )}

      <Card className="space-y-2">
        <h2 className="font-semibold">Documents</h2>
        {!me?.can_approve_own_work && <p className="text-xs text-muted">Someone other than the person who uploaded a document must verify it.</p>}
        <ul className="divide-y divide-line">
          {po.documents
            .filter((d) => d.required || d.status !== 'missing')
            .map((d) => (
              <li key={d.doc_type} className="space-y-2 py-2 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <span>{DOC_LABEL[d.doc_type]}</span>
                  <StatusBadge status={d.status} />
                </div>
                {d.note && <p className="text-xs text-red-700">{d.note}</p>}
                {canManage && docsOpen && (
                  <div className="flex flex-wrap items-center gap-2">
                    {d.status !== 'verified' && (
                      <label className="inline-flex min-h-11 cursor-pointer items-center rounded-xl border border-line px-3 text-sm font-semibold">
                        {d.status === 'missing' || d.status === 'rejected' ? 'Upload' : 'Replace'}
                        <input
                          type="file"
                          accept="image/jpeg,image/png,application/pdf"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void run(async () => api(`/ops/purchase-orders/${id}/documents/${d.doc_type}`, { method: 'POST', json: { media_id: await uploadFile(f, 'vehicle_document') } }));
                          }}
                        />
                      </label>
                    )}
                    {d.media_id && (
                      <button className="text-sm font-semibold text-brand-600" onClick={() => api<{ data: { url: string } }>(`/media/${d.media_id}/url`).then((r) => window.open(r.data.url, '_blank'))}>
                        View
                      </button>
                    )}
                    {d.status === 'uploaded' && (
                      <>
                        <Button disabled={busy} onClick={() => run(() => api(`/ops/purchase-orders/${id}/documents/${d.doc_type}/verify`, { method: 'POST', json: { status: 'verified' } }))}>
                          Verify
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={busy}
                          onClick={() => {
                            const note = window.prompt('Why is this document rejected?');
                            if (note) void run(() => api(`/ops/purchase-orders/${id}/documents/${d.doc_type}/verify`, { method: 'POST', json: { status: 'rejected', note } }));
                          }}
                        >
                          Reject
                        </Button>
                      </>
                    )}
                  </div>
                )}
              </li>
            ))}
        </ul>
      </Card>

      <Card className="space-y-2">
        <h2 className="font-semibold">Payments</h2>
        {po.payouts.length === 0 ? (
          <p className="text-sm text-muted">Payouts are raised automatically once all documents are verified.</p>
        ) : (
          <ul className="space-y-2 text-sm">
            {po.payouts.map((p) => (
              <li key={p.id} className="flex items-center justify-between rounded-xl bg-canvas p-3">
                <div>
                  <p className="font-medium">
                    {p.purpose.replace('_', ' ')} · {formatINR(p.amount_paise)}
                  </p>
                  <p className="text-xs text-muted">
                    {p.payee_name} · {p.payout_number}
                    {p.utr ? ` · UTR ${p.utr}` : ''}
                  </p>
                </div>
                <StatusBadge status={p.status} />
              </li>
            ))}
          </ul>
        )}
        {po.payouts.some((p) => p.status !== 'paid' && p.status !== 'cancelled') && <p className="text-xs text-muted">Finance approves and records each transfer in Back office → Finance.</p>}
      </Card>

      {canManage && po.status === 'paid' && (
        <Card className="space-y-2">
          <h2 className="font-semibold">Handover</h2>
          <Field label="Odometer at handover (km)">
            <Input inputMode="numeric" value={km} onChange={(e) => setKm(e.target.value.replace(/\D/g, ''))} />
          </Field>
          <Field label="Receiving hub">
            <Select value={hub} onChange={(e) => setHub(e.target.value)}>
              <option value="">Choose hub</option>
              {hubs.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.city} · {h.name}
                </option>
              ))}
            </Select>
          </Field>
          <Button className="w-full" disabled={busy || !km || !hub} onClick={() => run(() => api(`/ops/purchase-orders/${id}/complete`, { method: 'POST', json: { version: po.version, handover_km: Number(km), hub_id: hub } }))}>
            Car received: complete purchase
          </Button>
        </Card>
      )}

      {po.inventory_unit_id && (
        <Alert kind="success">
          The car is in stock.{' '}
          <Link href="/ops/inventory" className="font-semibold underline">
            View inventory
          </Link>
        </Alert>
      )}

      {canManage && (po.status === 'documents_pending' || po.status === 'ready_for_payment') && (
        <Card className="space-y-2">
          <h2 className="font-semibold">Cancel purchase</h2>
          <Input value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} placeholder="Reason (e.g. RC shows a different owner)" aria-label="Cancel reason" />
          <Button variant="danger" disabled={busy || cancelReason.trim().length < 3} onClick={() => run(() => api(`/ops/purchase-orders/${id}/cancel`, { method: 'POST', json: { version: po.version, reason: cancelReason } }))}>
            Cancel purchase order
          </Button>
        </Card>
      )}
    </div>
  );
}

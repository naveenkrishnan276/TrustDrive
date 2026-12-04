'use client';

import type { RtoTransferView } from '@trust-drive/contracts';
import { formatINR } from '@trust-drive/domain';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { RtoStatus, rtoDay } from '@/components/rto';
import { Alert, Button, Card, Field, Input, Select, Spinner } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import { useSession } from '@/lib/session';
import { uploadFile } from '@/lib/upload';

const RESPONSIBLE = { trust_drive: 'We file', dealer: 'Dealer files', buyer: 'Buyer files' } as const;

/** RTO transfers: every change of owner until the new RC is issued. */
export default function RtoTransfersPage() {
  const [filter, setFilter] = useState('open');
  const [rows, setRows] = useState<RtoTransferView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const q = filter === 'overdue' ? 'overdue=true' : filter === 'open' ? '' : `status=${filter}`;
    try {
      setRows((await api<{ data: RtoTransferView[] }>(`/ops/rto-transfers${q ? `?${q}` : ''}`)).data);
    } catch (e) {
      setError(errorMessage(e));
      setRows([]);
    }
  }, [filter]);
  useEffect(() => {
    setRows(null);
    void load();
  }, [load]);
  return (
    <div className="space-y-3">
      <h1 className="text-xl font-bold">RTO transfers</h1>
      <p className="text-sm text-muted">Every change of owner, until the RTO issues the RC in the new name. The law allows 30 days.</p>
      <Select value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Show">
        <option value="open">Open</option>
        <option value="overdue">Overdue</option>
        <option value="submitted">With the RTO</option>
        <option value="approved">Done</option>
        <option value="cancelled">Cancelled</option>
      </Select>
      {error && <Alert>{error}</Alert>}
      {!rows ? <Spinner /> : rows.length === 0 ? <Card className="text-sm text-muted">Nothing here.</Card> : rows.map((t) => <Transfer key={t.id} initial={t} onError={setError} />)}
    </div>
  );
}

function Transfer({ initial, onError }: { initial: RtoTransferView; onError: (e: string | null) => void }) {
  const { me } = useSession();
  // Two-person rule: you check documents others uploaded, unless you may approve your own work (single-operator mode).
  const checkerId = me?.can_approve_own_work ? undefined : me?.id;
  const [t, setT] = useState(initial);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ rto_office: '', application_number: '', fees: '', rc: initial.new_rc_number ?? initial.vehicle.registration ?? '', issued: initial.rc_issued_on ?? '', reason: '' });
  const [rcFile, setRcFile] = useState<File | null>(null);
  const run = async (fn: () => Promise<{ data: RtoTransferView }>) => {
    setBusy(true);
    onError(null);
    try {
      setT((await fn()).data);
    } catch (e) {
      onError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const post = (path: string, json: unknown) => api<{ data: RtoTransferView }>(`/ops/rto-transfers/${t.id}${path}`, { method: 'POST', json });
  const papers = t.status === 'documents_pending' || t.status === 'rejected';
  return (
    <Card className="space-y-2">
      <button className="flex w-full items-start justify-between gap-2 text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
        <div className="min-w-0">
          <p className="font-semibold">
            <span className="font-mono">{t.vehicle.registration}</span> <span className="font-normal text-muted">· {t.vehicle.title}</span>
          </p>
          <p className="text-xs text-muted">
            {t.transfer_number} · {t.from_name} → {t.to_name} · {RESPONSIBLE[t.responsible]} · due {rtoDay(t.due_at)}
            {t.hypothecated ? ' · loan to close' : ''}
          </p>
        </div>
        <RtoStatus t={t} />
      </button>
      {open && (
        <div className="space-y-3 border-t border-line pt-3">
          <Link href={`/ops/vehicles/${t.vehicle.id}`} className="text-sm text-brand-600">
            Vehicle history →
          </Link>
          {t.rejection_reason && t.status === 'rejected' && <Alert>Sent back: {t.rejection_reason}</Alert>}
          {t.application_number && (
            <p className="text-sm">
              Filed at {t.rto_office ?? 'the RTO'} · application <span className="font-mono">{t.application_number}</span>
              {t.fees_paise !== null ? ` · fees ${formatINR(t.fees_paise)}` : ''}
            </p>
          )}
          {t.new_rc_number && (
            <p className="text-sm">
              New RC <span className="font-mono">{t.new_rc_number}</span>
              {t.rc_issued_on ? `, issued ${rtoDay(t.rc_issued_on)}` : ''}
            </p>
          )}

          {t.responsible === 'trust_drive' && t.documents.length > 0 && (
            <ul className="space-y-2">
              {t.documents.map((d) => (
                <li key={d.doc_type} className="rounded-xl bg-canvas p-2 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span>{d.label}</span>
                    <span className={`text-xs font-medium ${d.status === 'verified' ? 'text-emerald-700' : d.status === 'rejected' ? 'text-red-700' : 'text-amber-800'}`}>
                      {d.status === 'missing' ? 'Missing' : d.status === 'uploaded' ? 'To check' : d.status === 'verified' ? '✓ Checked' : '✕ Rejected'}
                    </span>
                  </div>
                  {d.note && <p className="text-xs text-red-700">{d.note}</p>}
                  {papers && (
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <label className="cursor-pointer text-xs font-semibold text-brand-600">
                        {d.status === 'missing' ? 'Upload' : 'Replace'}
                        <input
                          type="file"
                          className="sr-only"
                          accept="image/*,application/pdf"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void run(async () => post(`/documents/${d.doc_type}`, { media_id: await uploadFile(f, 'vehicle_document') }));
                          }}
                        />
                      </label>
                      {d.status === 'uploaded' && d.uploaded_by !== checkerId && (
                        <>
                          <button className="text-xs font-semibold text-emerald-700" disabled={busy} onClick={() => run(() => post(`/documents/${d.doc_type}/verify`, { status: 'verified' }))}>
                            Mark checked
                          </button>
                          <button
                            className="text-xs font-semibold text-red-700"
                            disabled={busy}
                            onClick={() => {
                              const note = window.prompt('What is wrong with this document?');
                              if (note) void run(() => post(`/documents/${d.doc_type}/verify`, { status: 'rejected', note }));
                            }}
                          >
                            Reject
                          </button>
                        </>
                      )}
                      {d.status === 'uploaded' && d.uploaded_by === checkerId && <span className="text-xs text-muted">Someone else checks what you upload</span>}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {t.submit_blockers.length > 0 && <p className="text-xs text-amber-800">{t.submit_blockers.length} document(s) still to upload or check before filing.</p>}

          {papers && t.responsible === 'trust_drive' && t.status === 'documents_pending' && t.submit_blockers.length === 0 && (
            <div className="grid gap-2 sm:grid-cols-3">
              <Field label="RTO office">
                <Input value={form.rto_office} onChange={(e) => setForm({ ...form, rto_office: e.target.value })} placeholder="KA-03 Indiranagar" />
              </Field>
              <Field label="Application number">
                <Input value={form.application_number} onChange={(e) => setForm({ ...form, application_number: e.target.value })} />
              </Field>
              <Field label="Fees paid (₹)">
                <Input inputMode="numeric" value={form.fees} onChange={(e) => setForm({ ...form, fees: e.target.value })} />
              </Field>
              <Button
                disabled={busy || form.rto_office.length < 2 || form.application_number.length < 4 || form.fees === ''}
                onClick={() => run(() => post('/submit', { version: t.version, rto_office: form.rto_office, application_number: form.application_number, fees_paise: Math.round(Number(form.fees) * 100) }))}
              >
                Filed at the RTO
              </Button>
            </div>
          )}

          {t.status === 'submitted' && (
            <div className="space-y-2 rounded-xl border border-line p-3">
              <p className="text-sm font-medium">{t.responsible === 'trust_drive' ? 'New RC received' : 'Check the RC the new owner sent'}</p>
              <div className="grid gap-2 sm:grid-cols-2">
                <Field label="RC registration number">
                  <Input value={form.rc} onChange={(e) => setForm({ ...form, rc: e.target.value.toUpperCase() })} />
                </Field>
                <Field label="Issued on">
                  <Input type="date" value={form.issued} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setForm({ ...form, issued: e.target.value })} />
                </Field>
              </div>
              {!t.rc_media_id && (
                <Field label="Copy of the new RC">
                  <Input type="file" accept="image/*,application/pdf" onChange={(e) => setRcFile(e.target.files?.[0] ?? null)} />
                </Field>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={busy || form.rc.length < 4 || !form.issued || (!t.rc_media_id && !rcFile)}
                  onClick={() =>
                    run(async () =>
                      post('/approve', { version: t.version, new_rc_number: form.rc, rc_issued_on: form.issued, rc_media_id: t.rc_media_id ?? (await uploadFile(rcFile!, 'vehicle_document')) }),
                    )
                  }
                >
                  New RC issued
                </Button>
                <Input className="min-w-0 flex-1" placeholder="Reason, if the RTO or we send it back" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
                <Button variant="secondary" disabled={busy || form.reason.trim().length < 5} onClick={() => run(() => post('/reject', { version: t.version, reason: form.reason }))}>
                  Send back
                </Button>
              </div>
            </div>
          )}
          {t.status === 'rejected' && t.responsible === 'trust_drive' && (
            <Button variant="secondary" disabled={busy} onClick={() => run(() => post('/reopen', { version: t.version }))}>
              Fix the papers
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

'use client';

import type { ExpenseView, InvoiceView, InventoryUnitView, JournalEntryView, PayoutView, TrialBalanceRow, VehiclePnlView } from '@trust-drive/contracts';
import { formatINR } from '@trust-drive/domain';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { INVOICE_KIND, InvoiceStatus, invoiceDay } from '@/components/invoices';
import { BankAccountForm, BankAccountStatus } from '@/components/bank-account';
import { Alert, Button, Card, Field, Input, Select, Spinner, StatusBadge } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import { useSession } from '@/lib/session';

type Tab = 'payouts' | 'invoices' | 'expenses' | 'pnl' | 'exports';
type TrialBalance = { rows: TrialBalanceRow[]; total_debit_paise: number; total_credit_paise: number };

function FinanceInner() {
  const params = useSearchParams();
  const { me } = useSession();
  const [tab, setTab] = useState<Tab>(params.get('vehicle') ? 'pnl' : 'payouts');
  const can = (p: string) => !!me?.permissions.includes(p);
  const tabs: { id: Tab; label: string; show: boolean }[] = [
    { id: 'payouts', label: 'Payouts', show: can('finance.ledger.read') },
    { id: 'invoices', label: 'Invoices', show: can('finance.ledger.read') || can('commerce.payment.record') },
    { id: 'expenses', label: 'Expenses', show: can('finance.expense.create') },
    { id: 'pnl', label: 'Car P&L', show: can('finance.ledger.read') },
    { id: 'exports', label: 'For the CA', show: can('finance.ledger.read') },
  ];
  return (
    <div className="space-y-3">
      <h1 className="text-xl font-bold">Finance</h1>
      <div className="flex flex-wrap gap-2">
        {tabs
          .filter((t) => t.show)
          .map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`rounded-full border px-3 py-1.5 text-sm ${tab === t.id ? 'border-brand-500 bg-brand-50 font-semibold text-brand-700' : 'border-line bg-surface'}`}
            >
              {t.label}
            </button>
          ))}
      </div>
      {tab === 'payouts' && <Payouts myId={me?.can_approve_own_work ? '' : (me?.id ?? '')} canManage={can('finance.payout.manage')} />}
      {tab === 'invoices' && <Invoices canRecord={can('commerce.payment.record')} />}
      {tab === 'expenses' && <Expenses myId={me?.can_approve_own_work ? '' : (me?.id ?? '')} canApprove={can('finance.expense.approve')} />}
      {tab === 'pnl' && <Pnl initialVehicle={params.get('vehicle')} />}
      {tab === 'exports' && <Exports />}
    </div>
  );
}

export default function FinancePage() {
  return (
    <Suspense>
      <FinanceInner />
    </Suspense>
  );
}

// ---------------------------------------------------------------- exports for the chartered accountant
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/** Downloads through the same-origin proxy so the session cookie is sent. */
async function download(path: string, filename: string) {
  const res = await fetch(`/v1${path}`, { credentials: 'same-origin', cache: 'no-store' });
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function Exports() {
  const [asOf, setAsOf] = useState(istToday());
  const [from, setFrom] = useState(`${istToday().slice(0, 8)}01`);
  const [to, setTo] = useState(istToday());
  const [tb, setTb] = useState<TrialBalance | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setTb(null);
    api<{ data: TrialBalance }>(`/ops/finance/exports/trial-balance?as_of=${asOf}`)
      .then((r) => setTb(r.data))
      .catch((err) => setError(errorMessage(err)));
  }, [asOf]);
  const run = (fn: () => Promise<void>) => fn().catch((err) => setError(errorMessage(err)));
  return (
    <div className="space-y-3">
      {error && <Alert>{error}</Alert>}
      <Card className="space-y-2">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h2 className="font-semibold">Trial balance</h2>
          <div className="flex items-center gap-2">
            <Input type="date" aria-label="As of" value={asOf} onChange={(e) => e.target.value && setAsOf(e.target.value)} />
            <Button variant="secondary" onClick={() => run(() => download(`/ops/finance/exports/trial-balance.csv?as_of=${asOf}`, `trust-drive-trial-balance-${asOf}.csv`))}>
              Download CSV
            </Button>
          </div>
        </div>
        {!tb ? (
          <Spinner />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[28rem] text-sm">
              <thead>
                <tr className="text-left text-xs text-muted">
                  <th className="py-1 font-medium">Account</th>
                  <th className="py-1 text-right font-medium">Debit</th>
                  <th className="py-1 text-right font-medium">Credit</th>
                  <th className="py-1 text-right font-medium">Balance</th>
                </tr>
              </thead>
              <tbody>
                {tb.rows.map((r) => (
                  <tr key={r.code} className="border-t border-line">
                    <td className="py-1.5">
                      {r.code} {r.name}
                    </td>
                    <td className="py-1.5 text-right tabular-nums">{formatINR(r.debit_paise)}</td>
                    <td className="py-1.5 text-right tabular-nums">{formatINR(r.credit_paise)}</td>
                    <td className="py-1.5 text-right tabular-nums">{formatINR(r.balance_paise)}</td>
                  </tr>
                ))}
                <tr className="border-t-2 border-ink font-semibold">
                  <td className="py-1.5">Total</td>
                  <td className="py-1.5 text-right tabular-nums">{formatINR(tb.total_debit_paise)}</td>
                  <td className="py-1.5 text-right tabular-nums">{formatINR(tb.total_credit_paise)}</td>
                  <td className="py-1.5 text-right text-xs font-normal text-muted">{tb.total_debit_paise === tb.total_credit_paise ? 'balanced' : 'NOT balanced'}</td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card className="space-y-2">
        <h2 className="font-semibold">Journal</h2>
        <p className="text-xs text-muted">Every journal line with date, narration, account, party and car. Opens in Excel; import into Tally.</p>
        <div className="flex flex-wrap items-center gap-2">
          <Input type="date" aria-label="From" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} />
          <span className="text-sm text-muted">to</span>
          <Input type="date" aria-label="To" value={to} min={from} onChange={(e) => e.target.value && setTo(e.target.value)} />
          <Button variant="secondary" onClick={() => run(() => download(`/ops/finance/exports/journal.csv?from=${from}&to=${to}`, `trust-drive-journal-${from}-to-${to}.csv`))}>
            Download CSV
          </Button>
        </div>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------- payouts
function Payouts({ myId, canManage }: { myId: string; canManage: boolean }) {
  const [status, setStatus] = useState('pending_approval');
  const [rows, setRows] = useState<PayoutView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setRows((await api<{ data: PayoutView[] }>(`/ops/finance/payouts${status ? `?status=${status}` : ''}`)).data);
    } catch (err) {
      setError(errorMessage(err));
      setRows([]);
    }
  }, [status]);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <div className="space-y-2">
      <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Payout status">
        <option value="pending_approval">Waiting for approval</option>
        <option value="approved">Approved, ready to send</option>
        <option value="processing">With the bank</option>
        <option value="failed">Failed</option>
        <option value="paid">Paid</option>
        <option value="reversed">Returned by the bank</option>
        <option value="">All</option>
      </Select>
      {error && <Alert>{error}</Alert>}
      {rows === null ? (
        <Spinner />
      ) : rows.length === 0 ? (
        <Card className="text-sm text-muted">Nothing here.</Card>
      ) : (
        rows.map((p) => <PayoutCard key={p.id} p={p} myId={myId} canManage={canManage} onChange={load} onError={setError} />)
      )}
    </div>
  );
}

function PayoutCard({ p, myId, canManage, onChange, onError }: { p: PayoutView; myId: string; canManage: boolean; onChange: () => Promise<void>; onError: (e: string | null) => void }) {
  const [panel, setPanel] = useState<null | 'bank' | 'manual' | 'accept'>(null);
  const [utr, setUtr] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    onError(null);
    try {
      await fn();
      setPanel(null);
      await onChange();
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const acc = p.bank_account;
  const open = ['pending_approval', 'approved', 'failed'].includes(p.status);
  const sendableNow = canManage && (p.status === 'approved' || p.status === 'failed') && p.send_blockers.length === 0;
  // myId is blank when this admin may approve their own work (single-operator mode).
  const enteredByMe = p.bank_account_entered_by_me && myId !== '';
  const sendable = sendableNow && !enteredByMe;
  return (
    <Card className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="font-semibold tabular-nums">{formatINR(p.amount_paise)}</span>
        <StatusBadge status={p.status} />
      </div>
      <p className="text-sm">
        {p.purpose.replace('_', ' ')} → {p.payee_name}
      </p>
      <p className="text-xs text-muted">
        {p.payout_number}
        {p.utr ? ` · UTR ${p.utr}` : ''}
        {p.attempts > 0 ? ` · ${p.attempts} attempt${p.attempts === 1 ? '' : 's'}` : ''}
        {p.fees_paise ? ` · fees ${formatINR(p.fees_paise)}` : ''}
      </p>
      {acc ? (
        <div className="rounded-xl bg-canvas p-2 text-sm">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono">
              {acc.account_masked} · {acc.ifsc}
            </span>
            <BankAccountStatus account={acc} />
          </div>
          <p className="text-xs text-muted">
            {acc.holder_name}
            {acc.registered_name && acc.registered_name.toUpperCase() !== acc.holder_name.toUpperCase() ? ` · bank says ${acc.registered_name}` : ''}
            {acc.added_via === 'self' ? ' · added by the payee' : ' · entered by staff'}
          </p>
          {acc.overridden && acc.override_reason && <p className="text-xs text-muted">Name accepted: “{acc.override_reason}”</p>}
          {acc.shared_with_other_payees > 0 && (
            <p className="mt-1 text-xs font-semibold text-red-700">
              Warning: {acc.shared_with_other_payees} other payee{acc.shared_with_other_payees === 1 ? ' uses' : 's use'} this same account.
            </p>
          )}
        </div>
      ) : null}
      {sendableNow && enteredByMe && <p className="text-xs text-amber-800">You entered these bank details, so another finance user must send the money.</p>}
      {p.failure_reason && <Alert>{p.failure_reason}</Alert>}
      {open && p.send_blockers.length > 0 && p.status !== 'pending_approval' && <p className="text-xs text-amber-800">{p.send_blockers.join('. ')}</p>}

      {canManage && p.status === 'pending_approval' &&
        (p.created_by === myId ? (
          <p className="text-xs text-amber-700">You raised this payout, so another finance user must approve it.</p>
        ) : (
          <Button disabled={busy} onClick={() => act(() => api(`/ops/finance/payouts/${p.id}/approve`, { method: 'POST', json: { version: p.version } }))}>
            Approve
          </Button>
        ))}
      {canManage && (
        <div className="flex flex-wrap gap-2">
          {sendable && (
            <Button disabled={busy} onClick={() => act(() => api(`/ops/finance/payouts/${p.id}/send`, { method: 'POST', json: { version: p.version } }))}>
              {p.status === 'failed' ? 'Send again' : `Send ${p.amount_paise <= 5_00_000_00 ? 'by IMPS' : 'by RTGS'}`}
            </Button>
          )}
          {open && (
            <Button variant="secondary" onClick={() => setPanel(panel === 'bank' ? null : 'bank')}>
              {acc ? 'New bank details' : 'Add bank details'}
            </Button>
          )}
          {acc?.status === 'name_mismatch' && !acc.overridden && (
            <Button variant="secondary" onClick={() => setPanel(panel === 'accept' ? null : 'accept')}>
              Accept name
            </Button>
          )}
          {p.status === 'approved' && (
            <button className="text-sm text-muted underline" onClick={() => setPanel(panel === 'manual' ? null : 'manual')}>
              Paid outside the system?
            </button>
          )}
        </div>
      )}
      {panel === 'bank' && (
        <div className="rounded-xl border border-line p-3">
          <BankAccountForm
            initialHolder={p.payee_name}
            busy={busy}
            submitLabel="Check and save"
            onCancel={() => setPanel(null)}
            onSubmit={(d) => act(() => api(`/ops/finance/payouts/${p.id}/bank-account`, { method: 'POST', json: d }))}
          />
          <p className="mt-2 text-xs text-muted">Someone else must send the money to an account you enter.</p>
        </div>
      )}
      {panel === 'accept' && acc && (
        <div className="space-y-2 rounded-xl border border-line p-3">
          <Field label="Why the name is acceptable" hint="E.g. proprietor’s account checked against a cancelled cheque. Kept on record.">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <Button disabled={busy || reason.trim().length < 10} onClick={() => act(() => api(`/ops/finance/bank-accounts/${acc.id}/accept-name`, { method: 'POST', json: { reason } }))}>
            Accept this account
          </Button>
        </div>
      )}
      {panel === 'manual' && (
        <div className="grid grid-cols-[1fr_auto] gap-2">
          <Input placeholder="Bank UTR / reference" value={utr} onChange={(e) => setUtr(e.target.value.trim())} aria-label="UTR" />
          <Button disabled={busy || utr.length < 6} onClick={() => act(() => api(`/ops/finance/payouts/${p.id}/mark-paid`, { method: 'POST', json: { version: p.version, utr } }))}>
            Mark paid
          </Button>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- expenses
function Expenses({ myId, canApprove }: { myId: string; canApprove: boolean }) {
  const [rows, setRows] = useState<ExpenseView[] | null>(null);
  const [stock, setStock] = useState<InventoryUnitView[]>([]);
  const [form, setForm] = useState({ category: 'refurb', vehicle_id: '', vendor_name: '', description: '', amount: '' });
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setRows((await api<{ data: ExpenseView[] }>('/ops/finance/expenses')).data);
    } catch (err) {
      setError(errorMessage(err));
      setRows([]);
    }
  }, []);
  useEffect(() => {
    void load();
    api<{ data: InventoryUnitView[] }>('/ops/inventory').then((r) => setStock(r.data)).catch(() => {});
  }, [load]);
  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  return (
    <div className="space-y-2">
      <Card className="space-y-2">
        <h2 className="font-semibold">New expense</h2>
        <div className="grid grid-cols-2 gap-2">
          <Select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} aria-label="Category">
            {['refurb', 'inspection', 'logistics', 'rto', 'marketing', 'other'].map((c) => (
              <option key={c}>{c}</option>
            ))}
          </Select>
          <Select value={form.vehicle_id} onChange={(e) => setForm({ ...form, vehicle_id: e.target.value })} aria-label="Car">
            <option value="">No specific car</option>
            {stock.map((u) => (
              <option key={u.vehicle_id} value={u.vehicle_id}>
                {u.registration}
              </option>
            ))}
          </Select>
          <Input placeholder="Vendor" value={form.vendor_name} onChange={(e) => setForm({ ...form, vendor_name: e.target.value })} aria-label="Vendor" />
          <Input inputMode="numeric" placeholder="Amount (₹)" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value.replace(/\D/g, '') })} aria-label="Amount" />
        </div>
        <Input placeholder="What was it for?" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} aria-label="Description" />
        <Button
          disabled={!form.vendor_name || !form.amount || form.description.length < 3}
          onClick={() =>
            act(async () => {
              await api('/ops/finance/expenses', {
                method: 'POST',
                json: { category: form.category, vendor_name: form.vendor_name, description: form.description, amount_paise: Number(form.amount) * 100, ...(form.vehicle_id ? { vehicle_id: form.vehicle_id } : {}) },
              });
              setForm({ ...form, vendor_name: '', description: '', amount: '' });
            })
          }
        >
          Submit for approval
        </Button>
      </Card>
      {error && <Alert>{error}</Alert>}
      {rows === null ? (
        <Spinner />
      ) : (
        rows.map((e) => (
          <Card key={e.id} className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="font-semibold">{formatINR(e.amount_paise)}</span>
              <StatusBadge status={e.status} />
            </div>
            <p className="text-sm">
              {e.category} · {e.vendor_name} {e.registration ? `· ${e.registration}` : ''}
            </p>
            <p className="text-xs text-muted">
              {e.expense_number} · {e.description}
            </p>
            {canApprove && e.status === 'submitted' && e.created_by !== myId && (
              <div className="flex gap-2 pt-1">
                <Button onClick={() => act(() => api(`/ops/finance/expenses/${e.id}/approve`, { method: 'POST', json: { version: e.version } }))}>Approve</Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    const reason = window.prompt('Reason for rejecting?');
                    if (reason) void act(() => api(`/ops/finance/expenses/${e.id}/reject`, { method: 'POST', json: { version: e.version, reason } }));
                  }}
                >
                  Reject
                </Button>
              </div>
            )}
          </Card>
        ))
      )}
    </div>
  );
}

// ---------------------------------------------------------------- per-car P&L
function Pnl({ initialVehicle }: { initialVehicle: string | null }) {
  const [stock, setStock] = useState<InventoryUnitView[]>([]);
  const [vehicle, setVehicle] = useState(initialVehicle ?? '');
  const [pnl, setPnl] = useState<VehiclePnlView | null>(null);
  const [journal, setJournal] = useState<JournalEntryView[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ data: InventoryUnitView[] }>('/ops/inventory').then((r) => setStock(r.data)).catch(() => {});
  }, []);
  useEffect(() => {
    if (!vehicle) return;
    setError(null);
    Promise.all([api<{ data: VehiclePnlView }>(`/ops/finance/vehicles/${vehicle}/pnl`), api<{ data: JournalEntryView[] }>(`/ops/finance/journal?vehicle_id=${vehicle}`)])
      .then(([p, j]) => {
        setPnl(p.data);
        setJournal(j.data);
      })
      .catch((err) => setError(errorMessage(err)));
  }, [vehicle]);
  return (
    <div className="space-y-2">
      <Field label="Car">
        <Select value={vehicle} onChange={(e) => setVehicle(e.target.value)}>
          <option value="">Choose a car in stock</option>
          {stock.map((u) => (
            <option key={u.vehicle_id} value={u.vehicle_id}>
              {u.registration} {u.make_model ? `· ${u.make_model}` : ''}
            </option>
          ))}
        </Select>
      </Field>
      {error && <Alert>{error}</Alert>}
      {pnl && (
        <Card className="space-y-1 text-sm">
          <h2 className="font-semibold">{pnl.registration}</h2>
          <dl className="grid grid-cols-2 gap-1">
            <dt className="text-muted">Purchase cost</dt>
            <dd>{formatINR(pnl.purchase_cost_paise)}</dd>
            <dt className="text-muted">Refurbishment (capitalised)</dt>
            <dd>{formatINR(pnl.capitalised_refurb_paise)}</dd>
            <dt className="text-muted">Other direct costs</dt>
            <dd>{formatINR(pnl.direct_expenses_paise)}</dd>
            <dt className="font-semibold">Total invested</dt>
            <dd className="font-semibold">{formatINR(pnl.purchase_cost_paise + pnl.capitalised_refurb_paise + pnl.direct_expenses_paise)}</dd>
            <dt className="text-muted">Revenue</dt>
            <dd>{pnl.sold ? formatINR(pnl.revenue_paise) : 'Not sold yet'}</dd>
          </dl>
        </Card>
      )}
      {journal.map((e) => (
        <Card key={e.id} className="space-y-1 text-xs">
          <p className="font-semibold">
            {e.entry_number} · {e.entry_type}
            {e.reversed_by ? ' · reversed' : ''}
          </p>
          <p className="text-muted">{e.description}</p>
          <table className="w-full">
            <tbody>
              {e.lines.map((l, i) => (
                <tr key={i}>
                  <td>
                    {l.account_code} {l.account_name}
                  </td>
                  <td className="text-right">{l.debit_paise ? formatINR(l.debit_paise) : ''}</td>
                  <td className="text-right">{l.credit_paise ? formatINR(l.credit_paise) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      ))}
    </div>
  );
}

function Invoices({ canRecord }: { canRecord: boolean }) {
  const [filter, setFilter] = useState<'open' | 'overdue' | 'paid'>('open');
  const [rows, setRows] = useState<InvoiceView[] | null>(null);
  const [paying, setPaying] = useState<InvoiceView | null>(null);
  const load = useCallback(() => {
    const q = filter === 'overdue' ? 'overdue=true' : filter === 'paid' ? 'status=paid' : 'status=issued';
    return api<{ data: InvoiceView[] }>(`/ops/invoices?${q}`).then((r) => setRows(r.data));
  }, [filter]);
  useEffect(() => {
    setRows(null);
    void load();
  }, [load]);
  const total = (rows ?? []).reduce((s, r) => s + r.balance_paise, 0);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {(['open', 'overdue', 'paid'] as const).map((f) => (
          <button key={f} onClick={() => setFilter(f)} className={`rounded-full border px-3 py-1 text-sm ${filter === f ? 'border-brand-500 bg-brand-50 font-semibold text-brand-700' : 'border-line bg-surface'}`}>
            {f === 'open' ? 'Open' : f === 'overdue' ? 'Overdue' : 'Paid'}
          </button>
        ))}
        {rows && filter !== 'paid' && <span className="ml-auto text-sm text-muted">Outstanding {formatINR(total)}</span>}
      </div>
      {paying && (
        <RecordInvoicePayment
          invoice={paying}
          onClose={() => setPaying(null)}
          onDone={async () => {
            setPaying(null);
            await load();
          }}
        />
      )}
      {!rows ? (
        <Spinner />
      ) : rows.length === 0 ? (
        <Card className="text-sm text-muted">No invoices here.</Card>
      ) : (
        <div className="space-y-2">
          {rows.map((i) => (
            <Card key={i.id} className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="font-semibold">
                  {i.bill_to.name} <span className="font-normal text-muted">· {INVOICE_KIND[i.kind]}</span>
                </p>
                <p className="text-xs text-muted">
                  <Link href={`/invoices/${i.id}`} className="font-mono text-brand-600">
                    {i.invoice_number}
                  </Link>
                  {i.vehicle?.registration ? ` · ${i.vehicle.registration}` : ''} · due {invoiceDay(i.due_at)}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <div className="text-right">
                  <p className="font-semibold tabular-nums">{formatINR(i.status === 'issued' ? i.balance_paise : i.amount_paise)}</p>
                  <InvoiceStatus invoice={i} />
                </div>
                {canRecord && i.status === 'issued' && (
                  <Button variant="secondary" onClick={() => setPaying(i)}>
                    Record payment
                  </Button>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

function RecordInvoicePayment({ invoice, onClose, onDone }: { invoice: InvoiceView; onClose: () => void; onDone: () => Promise<void> }) {
  const [rupees, setRupees] = useState(String(invoice.balance_paise / 100));
  const [ref, setRef] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Card className="space-y-3 border-brand-200">
      <p className="font-semibold">
        Payment for {invoice.invoice_number} · {invoice.bill_to.name}
      </p>
      {error && <Alert>{error}</Alert>}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Amount received (₹)" hint={`Balance ${formatINR(invoice.balance_paise)}`}>
          <Input inputMode="decimal" value={rupees} onChange={(e) => setRupees(e.target.value)} />
        </Field>
        <Field label="Bank reference (UTR)">
          <Input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="e.g. HDFC0000123456" />
        </Field>
      </div>
      <div className="flex gap-2">
        <Button
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await api(`/ops/invoices/${invoice.id}/payments`, { method: 'POST', json: { amount_paise: Math.round(Number(rupees) * 100), bank_reference: ref } });
              await onDone();
            } catch (e) {
              setError(errorMessage(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          Record payment
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </Card>
  );
}

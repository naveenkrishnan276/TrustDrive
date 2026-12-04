'use client';

import type { StaffDeviceRow } from '@trust-drive/contracts';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Spinner, StatusBadge } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import { useSession } from '@/lib/session';

const FILTERS = [
  { value: 'pending', label: 'Waiting for approval' },
  { value: 'approved', label: 'Approved' },
  { value: 'revoked', label: 'Revoked' },
  { value: '', label: 'All' },
] as const;

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '');

/**
 * Inspector app devices. A phone registers itself after the inspector signs in and stays pending until
 * someone with identity.device.manage (QC lead, admin) approves it; only approved devices can sync.
 */
export default function DevicesPage() {
  const { me } = useSession();
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['value']>('pending');
  const [rows, setRows] = useState<StaffDeviceRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows((await api<{ data: StaffDeviceRow[] }>(`/ops/staff-devices${filter ? `?status=${filter}` : ''}`)).data);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
      setRows([]);
    }
  }, [filter]);

  useEffect(() => {
    setRows(null);
    void load();
    // New phones appear while this page is open (the inspector is usually signing in right now).
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [load]);

  async function decide(d: StaffDeviceRow, action: 'approve' | 'revoke') {
    setBusy(d.id);
    setNotice(null);
    try {
      await api(`/ops/staff-devices/${d.id}/${action}`, { method: 'POST', json: { version: d.version } });
      setError(null);
      setNotice(`${d.user_name ?? d.user_phone}'s ${d.model ?? d.platform} ${action === 'approve' ? 'can now sync inspections' : 'is revoked and can no longer sync'}.`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
      await load();
    }
  }

  return (
    <div className="space-y-3">
      <h1 className="text-xl font-bold">Inspector devices</h1>
      <p className="text-sm text-muted">
        When an inspector signs in to the inspector app, their phone appears here. It can sync inspections only after you approve it. Revoke a phone that is lost or no longer used.
      </p>
      <div className="flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <button
            key={f.value}
            onClick={() => setFilter(f.value)}
            className={`rounded-full border px-3 py-1 text-sm ${filter === f.value ? 'border-brand-500 bg-brand-50 font-semibold text-brand-700' : 'border-line bg-surface'}`}
          >
            {f.label}
          </button>
        ))}
      </div>
      {error && <Alert>{error}</Alert>}
      {notice && <Alert kind="success">{notice}</Alert>}
      {!rows ? (
        <Spinner />
      ) : rows.length === 0 ? (
        <Card className="text-sm text-muted">
          {filter === 'pending' ? 'No phones are waiting. Ask the inspector to sign in to the inspector app; their phone shows up here within a few seconds.' : 'No devices.'}
        </Card>
      ) : (
        <div className="space-y-2">
          {rows.map((d) => {
            const own = d.user_id === me?.id;
            return (
              <Card key={d.id} className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium">
                    {d.user_name ?? 'Inspector'} <span className="text-sm font-normal text-muted">{d.user_phone}</span>
                  </p>
                  <p className="text-sm text-muted">
                    {d.model ?? 'Unknown model'} · {d.platform === 'ios' ? 'iPhone' : 'Android'}
                    {d.app_version ? ` · app ${d.app_version}` : ''}
                  </p>
                  <p className="text-xs text-muted">
                    Registered {when(d.created_at)}
                    {d.approved_at ? ` · approved ${when(d.approved_at)}` : ''}
                    {d.revoked_at ? ` · revoked ${when(d.revoked_at)}` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <StatusBadge status={d.status} />
                  {own && d.status !== 'revoked' ? (
                    <span className="text-xs text-muted">Your own device: someone else must decide</span>
                  ) : (
                    <>
                      {d.status === 'pending' && (
                        <Button onClick={() => decide(d, 'approve')} disabled={busy === d.id}>
                          Approve
                        </Button>
                      )}
                      {d.status !== 'revoked' && (
                        <Button variant="ghost" onClick={() => decide(d, 'revoke')} disabled={busy === d.id}>
                          {d.status === 'pending' ? 'Reject' : 'Revoke'}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}

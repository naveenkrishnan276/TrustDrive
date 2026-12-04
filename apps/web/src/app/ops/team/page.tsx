'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Alert, Button, Card, Field, Input, Spinner, StatusBadge } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import { useSession } from '@/lib/session';

interface StaffRow {
  id: string;
  name: string | null;
  phone: string;
  status: string;
  employee_code: string;
  active: boolean;
  roles: { id: string; role: string; scope_type: string; scope_id: string | null }[];
}

const ROLE_LABEL: Record<string, string> = { admin: 'Admin', inspector: 'Inspector', senior_inspector: 'Inspector' };
const roleNames = (s: StaffRow) => [...new Set(s.roles.map((r) => ROLE_LABEL[r.role] ?? r.role.replace(/_/g, ' ')))].join(', ') || 'No role';

/**
 * The team: the admin (who runs the back office) and the field inspectors. Customers do not appear here:
 * anyone who signs in with their phone number is a customer automatically.
 */
export default function TeamPage() {
  const { me } = useSession();
  const [rows, setRows] = useState<StaffRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');

  const load = useCallback(async () => {
    try {
      setRows((await api<{ data: StaffRow[] }>('/ops/staff')).data);
    } catch (e) {
      setError(errorMessage(e));
      setRows([]);
    }
  }, []);

  useEffect(() => void load(), [load]);

  async function addInspector(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const digits = phone.replace(/\D/g, '').slice(-10);
      const created = await api<{ data: { user_id: string } }>('/ops/staff', {
        method: 'POST',
        json: { name: name.trim(), phone, employee_code: `INS-${digits}` },
      });
      await api(`/ops/staff/${created.data.user_id}/roles`, { method: 'POST', json: { role: 'inspector', scope_type: 'global' } });
      setNotice(`${name.trim()} is added. Next: they sign in to the inspector app with ${phone}, then you approve their phone under Devices.`);
      setName('');
      setPhone('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
      await load();
    }
  }

  async function remove(s: StaffRow) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api(`/ops/staff/${s.id}/deactivate`, { method: 'POST', json: {} });
      setNotice(`${s.name ?? s.phone} can no longer sign in. Their phone is signed out.`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
      await load();
    }
  }

  const active = (rows ?? []).filter((s) => s.active && s.status === 'active');
  const removed = (rows ?? []).filter((s) => !(s.active && s.status === 'active'));

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-bold">Team</h1>
      <p className="text-sm text-muted">
        You (the admin) handle every back-office step. Inspectors check cars with the inspector app. Customers need no setup: anyone who signs in
        with their phone number on the website is a customer.
      </p>

      <Card>
        <form onSubmit={addInspector} className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <Field label="Inspector's name">
            <Input value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} />
          </Field>
          <Field label="Mobile number">
            <Input value={phone} onChange={(e) => setPhone(e.target.value)} required inputMode="tel" placeholder="98765 43210" />
          </Field>
          <Button type="submit" disabled={busy || !name.trim() || phone.replace(/\D/g, '').length < 10}>
            Add inspector
          </Button>
        </form>
      </Card>

      {error && <Alert>{error}</Alert>}
      {notice && (
        <Alert kind="success">
          {notice} <Link href="/ops/devices" className="underline">Open Devices</Link>
        </Alert>
      )}

      {!rows ? (
        <Spinner />
      ) : (
        <div className="space-y-2">
          {active.map((s) => (
            <Card key={s.id} className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="font-medium">
                  {s.name ?? 'No name'} <span className="text-sm font-normal text-muted">{s.phone}</span>
                </p>
                <p className="text-sm text-muted">{roleNames(s)}</p>
              </div>
              {s.id === me?.id ? (
                <span className="text-xs text-muted">You</span>
              ) : (
                <Button variant="ghost" onClick={() => remove(s)} disabled={busy}>
                  Remove
                </Button>
              )}
            </Card>
          ))}
          {removed.length > 0 && (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted">Removed ({removed.length})</summary>
              <div className="mt-2 space-y-2">
                {removed.map((s) => (
                  <Card key={s.id} className="flex items-center justify-between gap-3">
                    <span>
                      {s.name ?? 'No name'} <span className="text-muted">{s.phone}</span> · {roleNames(s)}
                    </span>
                    <StatusBadge status="inactive" />
                  </Card>
                ))}
              </div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

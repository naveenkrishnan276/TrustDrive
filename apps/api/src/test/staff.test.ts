import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootApp, login, loginStaff, migratorQuery, randomPhone, type TestApp } from './helpers';

describe('staff, roles and devices', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await bootApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it('customers cannot reach back-office routes', async () => {
    const c = await login(t, randomPhone());
    const res = await c.auth(t.http.get('/v1/ops/staff')).expect(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    await c.auth(t.http.get('/v1/ops/cases')).expect(403);
  });

  it('admin creates staff and assigns roles; everything is audited', async () => {
    const admin = await loginStaff(t, 'admin');
    const phone = randomPhone();
    const created = await admin.auth(t.http.post('/v1/ops/staff')).send({ phone, name: 'Ravi', employee_code: `E-${phone}` }).expect(201);
    const userId = created.body.data.user_id;

    const assigned = await admin.auth(t.http.post(`/v1/ops/staff/${userId}/roles`)).send({ role: 'ops' }).expect(201);
    // Same role + scope twice is rejected.
    await admin.auth(t.http.post(`/v1/ops/staff/${userId}/roles`)).send({ role: 'ops' }).expect(409);

    const list = await admin.auth(t.http.get('/v1/ops/staff')).expect(200);
    const row = list.body.data.find((s: { id: string }) => s.id === userId);
    expect(row.roles.map((r: { role: string }) => r.role)).toEqual(['ops']);

    await admin.auth(t.http.delete(`/v1/ops/staff/${userId}/roles/${assigned.body.data.assignment_id}`)).expect(200);
    const audit = await migratorQuery<{ action: string }>(
      `select action from platform.audit_log where entity_id = $1 order by occurred_at`,
      [userId],
    );
    expect(audit.map((a) => a.action)).toEqual(['staff.created', 'role.assigned', 'role.revoked']);
  });

  it('admin cannot grant privileged roles or change their own roles', async () => {
    const admin = await loginStaff(t, 'admin');
    const target = await login(t, randomPhone());
    const res = await admin.auth(t.http.post(`/v1/ops/staff/${target.userId}/roles`)).send({ role: 'finance' }).expect(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    await admin.auth(t.http.post(`/v1/ops/staff/${admin.userId}/roles`)).send({ role: 'ops' }).expect(403);
  });

  it('super_admin can grant privileged roles', async () => {
    const sa = await loginStaff(t, 'super_admin');
    const target = await login(t, randomPhone());
    await sa.auth(t.http.post(`/v1/ops/staff/${target.userId}/roles`)).send({ role: 'finance' }).expect(201);
  });

  it('validates role scope shape', async () => {
    const admin = await loginStaff(t, 'admin');
    const target = await login(t, randomPhone());
    await admin.auth(t.http.post(`/v1/ops/staff/${target.userId}/roles`)).send({ role: 'ops', scope_type: 'city' }).expect(422);
  });

  it('deactivating a staff member revokes their sessions immediately', async () => {
    const admin = await loginStaff(t, 'admin');
    const ops = await loginStaff(t, 'ops');
    await ops.auth(t.http.get('/v1/ops/cases')).expect(200);
    await admin.auth(t.http.post(`/v1/ops/staff/${ops.userId}/deactivate`)).expect(200);
    await ops.auth(t.http.get('/v1/ops/cases')).expect(401);
  });

  it('inspector registers a device and a qc_lead approves it (not their own)', async () => {
    const inspector = await loginStaff(t, 'inspector');
    const reg = await inspector
      .auth(t.http.post('/v1/inspector/devices'))
      .send({ device_fingerprint: `fp-${Date.now()}`, platform: 'android', model: 'Pixel 7', app_version: '0.1.0' })
      .expect(201);
    expect(reg.body.data.status).toBe('pending');
    const lead = await loginStaff(t, 'qc_lead');
    const pending = await lead.auth(t.http.get('/v1/ops/staff-devices?status=pending')).expect(200);
    const listed = pending.body.data.find((d: { id: string }) => d.id === reg.body.data.id);
    // The back-office screen shows whose device it is and sends the version back with the decision.
    expect(listed).toMatchObject({ status: 'pending', version: 1, user_id: reg.body.data.user_id, approved_at: null });
    expect(listed.user_phone).toMatch(/^\+91\d{10}$/);
    const approved = await lead.auth(t.http.post(`/v1/ops/staff-devices/${reg.body.data.id}/approve`)).send({ version: listed.version }).expect(200);
    expect(approved.body.data.to).toBe('approved');
    // Stale version → conflict; approving twice → invalid transition.
    const stale = await lead.auth(t.http.post(`/v1/ops/staff-devices/${reg.body.data.id}/revoke`)).send({ version: 1 }).expect(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const twice = await lead.auth(t.http.post(`/v1/ops/staff-devices/${reg.body.data.id}/approve`)).send({ version: 2 }).expect(409);
    expect(twice.body.error.code).toBe('INVALID_TRANSITION');
  });

  it('customers cannot register staff devices', async () => {
    const c = await login(t, randomPhone(), 'mobile');
    await c.auth(t.http.post('/v1/inspector/devices')).send({ device_fingerprint: 'fp-customer-1', platform: 'ios' }).expect(403);
  });
});

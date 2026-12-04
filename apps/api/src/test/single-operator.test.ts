import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evaluatedCase, setVehicleYear } from './fixtures';
import { bootApp, loginStaff, type Session, type TestApp } from './helpers';

/**
 * SINGLE_OPERATOR_MODE=true: a company with one back-office person. The admin does every step and may
 * approve their own work; everyone else still needs a second person.
 */
describe('single-operator mode', () => {
  let t: TestApp;
  let admin: Session;
  let finance: Session;

  beforeAll(async () => {
    process.env.SINGLE_OPERATOR_MODE = 'true';
    t = await bootApp();
    [admin, finance] = await Promise.all([loginStaff(t, 'admin'), loginStaff(t, 'finance')]);
  });

  afterAll(async () => {
    await t.close();
    process.env.SINGLE_OPERATOR_MODE = 'false';
  });

  it('tells the web app who may approve their own work', async () => {
    expect((await admin.auth(t.http.get('/v1/me')).expect(200)).body.data.can_approve_own_work).toBe(true);
    expect((await finance.auth(t.http.get('/v1/me')).expect(200)).body.data.can_approve_own_work).toBe(false);
  });

  it('the admin takes a car from lead to sent offer alone, approving their own offer', async () => {
    // Admin qualifies, books the inspection and does QC (the inspector is the only other person).
    const ec = await evaluatedCase(t, admin, admin);
    await setVehicleYear(t, admin, ec.vehicleId, 2021);
    const v = await admin.auth(t.http.post(`/v1/ops/cases/${ec.caseId}/valuations`)).send({ retail_estimate_paise: 70000000 }).expect(201);
    await admin.auth(t.http.post(`/v1/ops/cases/${ec.caseId}/route-decisions`)).send({ case_version: v.body.data.case_version, route: 'direct_purchase' }).expect(201);

    // Above the maximum purchase price, so the offer needs approval: the admin gives it.
    const o = await admin.auth(t.http.post(`/v1/ops/cases/${ec.caseId}/offers`)).send({ amount_paise: 65000000, valid_hours: 24 }).expect(201);
    expect(o.body.data.status).toBe('pending_approval');
    const approved = await admin.auth(t.http.post(`/v1/ops/offers/${o.body.data.id}/approve`)).send({ version: o.body.data.version }).expect(200);
    expect(approved.body.data).toMatchObject({ status: 'draft', approved_by: admin.userId });
    const sent = await admin.auth(t.http.post(`/v1/ops/offers/${o.body.data.id}/send`)).send({ version: approved.body.data.version }).expect(200);
    expect(sent.body.data.status).toBe('sent');
  });

  it('the admin approves their own expense; other roles still need a second person', async () => {
    const mine = await admin
      .auth(t.http.post('/v1/ops/finance/expenses'))
      .send({ category: 'logistics', vendor_name: 'City Towing', description: 'Tow to hub', amount_paise: 250000 })
      .expect(201);
    await admin.auth(t.http.post(`/v1/ops/finance/expenses/${mine.body.data.id}/approve`)).send({ version: mine.body.data.version }).expect(200);

    const theirs = await finance
      .auth(t.http.post('/v1/ops/finance/expenses'))
      .send({ category: 'logistics', vendor_name: 'City Towing', description: 'Tow to hub', amount_paise: 250000 })
      .expect(201);
    const denied = await finance.auth(t.http.post(`/v1/ops/finance/expenses/${theirs.body.data.id}/approve`)).send({ version: theirs.body.data.version }).expect(403);
    expect(denied.body.error.code).toBe('FOUR_EYES_VIOLATION');
  });
});

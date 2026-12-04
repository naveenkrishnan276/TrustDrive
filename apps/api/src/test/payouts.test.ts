import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PAYOUT_PROVIDER, SimulatedPayoutProvider } from '../finance/payout-provider';
import { PayoutsService } from '../finance/payouts.service';
import { drainOutbox } from './fixtures';
import { bootApp, login, loginStaff, migratorQuery, passOtpCooldown, randomPhone, type Session, type TestApp } from './helpers';

interface Payout {
  id: string;
  status: string;
  version: number;
  utr: string | null;
  attempts: number;
  failure_reason: string | null;
  fees_paise: number | null;
  bank_account: { id: string; status: string; account_masked: string; registered_name: string | null; overridden: boolean; shared_with_other_payees: number } | null;
  send_blockers: string[];
}

/** A random 12-digit account number ending in the given four digits (they pick the simulated outcome). */
const account = (ending = '4821') => `${Math.floor(10_000_000 + Math.random() * 89_999_999)}${ending}`;

describe('automated payouts (RazorpayX) with verified bank accounts', () => {
  let t: TestApp;
  let ops: Session;
  let finance: Session; // approves and sends
  let finance2: Session; // creates payouts and enters bank details
  let sim: SimulatedPayoutProvider;

  beforeAll(async () => {
    t = await bootApp();
    [ops, finance, finance2] = await Promise.all([loginStaff(t, 'ops'), loginStaff(t, 'finance'), loginStaff(t, 'finance')]);
    sim = t.app.get(PAYOUT_PROVIDER) as SimulatedPayoutProvider;
  });
  afterAll(async () => {
    await t.close();
  });

  const get = async (id: string): Promise<Payout> => {
    const all = (await finance.auth(t.http.get('/v1/ops/finance/payouts')).expect(200)).body.data as (Payout & { id: string })[];
    return all.find((p) => p.id === id)!;
  };

  /** Approved vendor expense → payout created by finance2 → approved by finance. */
  async function approvedVendorPayout(amount = 1_850_000, vendor = 'Shine Auto Works'): Promise<{ payout: Payout; expenseId: string }> {
    const exp = await ops.auth(t.http.post('/v1/ops/finance/expenses')).send({ category: 'logistics', vendor_name: vendor, description: 'Car carrier, Hosur to Bengaluru hub', amount_paise: amount }).expect(201);
    await finance.auth(t.http.post(`/v1/ops/finance/expenses/${exp.body.data.id}/approve`)).send({ version: exp.body.data.version }).expect(200);
    const created = (await finance2.auth(t.http.post(`/v1/ops/finance/expenses/${exp.body.data.id}/payout`)).expect(201)).body.data as Payout;
    const approved = (await finance.auth(t.http.post(`/v1/ops/finance/payouts/${created.id}/approve`)).send({ version: created.version }).expect(200)).body.data as Payout;
    return { payout: approved, expenseId: exp.body.data.id };
  }

  const addAccount = (s: Session, payoutId: string, holder: string, number: string, ifsc = 'HDFC0001234') =>
    s.auth(t.http.post(`/v1/ops/finance/payouts/${payoutId}/bank-account`)).send({ holder_name: holder, ifsc, account_number: number, confirm_account_number: number });
  const send = (s: Session, p: Payout) => s.auth(t.http.post(`/v1/ops/finance/payouts/${p.id}/send`)).send({ version: p.version });
  const age = (payoutId: string) => migratorQuery(`update finance.payouts set sent_at = now() - interval '2 minutes' where id = $1`, [payoutId]);

  it('verified account → sent by someone other than who entered it → bank confirms → paid, with ledger and fees', async () => {
    const { payout } = await approvedVendorPayout();
    expect(payout.send_blockers).toEqual(['No bank account for this payee']);
    expect((await send(finance, payout)).status).toBe(409);

    // Validation errors.
    expect((await addAccount(finance2, payout.id, 'Shine Auto Works', account(), 'HDFC1001234')).status).toBe(422);
    const mismatch = await finance2
      .auth(t.http.post(`/v1/ops/finance/payouts/${payout.id}/bank-account`))
      .send({ holder_name: 'Shine Auto Works', ifsc: 'HDFC0001234', account_number: account(), confirm_account_number: account() });
    expect(mismatch.status).toBe(422);

    const number = account();
    const added = await addAccount(finance2, payout.id, 'Shine Auto Works', number).expect(201);
    const withAccount = added.body.data as Payout;
    expect(withAccount.bank_account).toMatchObject({ status: 'verified', account_masked: `•••• ${number.slice(-4)}`, registered_name: 'SHINE AUTO WORKS' });
    expect(withAccount.send_blockers).toEqual([]);
    // The full number never leaves the server and is not stored in clear.
    expect(JSON.stringify(added.body)).not.toContain(number);
    const [stored] = await migratorQuery<{ account_enc: string }>(`select account_enc from finance.bank_accounts where id = $1`, [withAccount.bank_account!.id]);
    expect(stored!.account_enc).not.toContain(number);

    // Four eyes: whoever typed the bank details cannot send the money.
    const own = await send(finance2, withAccount);
    expect(own.status).toBe(403);
    expect(own.body.error.code).toBe('FOUR_EYES_VIOLATION');
    const sent = (await send(finance, withAccount).expect(200)).body.data as Payout;
    expect(sent).toMatchObject({ status: 'processing', attempts: 1 });
    expect((await send(finance, sent)).status).toBe(409);

    // The bank's answer arrives by reconciliation (no webhook).
    await age(payout.id);
    await t.app.get(PayoutsService).reconcile();
    const paid = await get(payout.id);
    expect(paid).toMatchObject({ status: 'paid', fees_paise: 590 });
    expect(paid.utr).toMatch(/^SIMUTR/);
    const lines = await migratorQuery<{ account_code: string; debit: string; credit: string }>(
      `select l.account_code, sum(l.debit_paise)::text as debit, sum(l.credit_paise)::text as credit
         from finance.journal_lines l join finance.journal_entries e on e.id = l.entry_id
        where e.source_type = 'payout' and e.source_id = $1 group by 1 order by 1`,
      [payout.id],
    );
    expect(lines).toEqual([
      { account_code: '1110', debit: '0', credit: String(1_850_000 + 590) },
      { account_code: '2300', debit: '1850000', credit: '0' },
      { account_code: '5500', debit: '590', credit: '0' },
    ]);
    const [attempts] = await migratorQuery<{ n: number }>(`select count(*)::int as n from finance.payout_attempts where payout_id = $1`, [payout.id]);
    expect(attempts!.n).toBe(1);
    // A second reconciliation changes nothing.
    await t.app.get(PayoutsService).reconcile();
    const [entries] = await migratorQuery<{ n: number }>(`select count(*)::int as n from finance.journal_entries where source_type = 'payout' and source_id = $1`, [payout.id]);
    expect(entries!.n).toBe(2);
  });

  it('name mismatch needs a second person to accept it; rejected accounts cannot be used', async () => {
    const { payout } = await approvedVendorPayout(900_000, 'Sri Balaji Towing');
    const bad = (await addAccount(finance2, payout.id, 'Sri Balaji Towing', account('0000')).expect(201)).body.data as Payout;
    expect(bad.bank_account!.status).toBe('failed');
    expect(bad.send_blockers[0]).toMatch(/failed/);

    const other = (await addAccount(finance2, payout.id, 'Sri Balaji Towing', account('1111')).expect(201)).body.data as Payout;
    expect(other.bank_account).toMatchObject({ status: 'name_mismatch', registered_name: 'SURESH BABU' });
    expect(other.send_blockers[0]).toMatch(/does not match/);
    const accept = (s: Session, reason = 'Proprietor’s own account; checked the GST certificate and a cancelled cheque') =>
      s.auth(t.http.post(`/v1/ops/finance/bank-accounts/${other.bank_account!.id}/accept-name`)).send({ reason });
    expect((await accept(finance2)).status).toBe(403);
    expect((await accept(finance, 'ok')).status).toBe(422);
    expect((await accept(finance).expect(200)).body.data.overridden).toBe(true);
    const ready = await get(payout.id);
    expect(ready.send_blockers).toEqual([]);
    await send(finance, ready).expect(200);
  });

  it('a failed payout is retried to new bank details; webhooks are signed and deduplicated', async () => {
    const { payout } = await approvedVendorPayout(2_400_000, 'Metro Car Spa');
    const p1 = (await addAccount(finance2, payout.id, 'Metro Car Spa', account('2222')).expect(201)).body.data as Payout;
    await send(finance, p1).expect(200);
    await age(payout.id);
    await t.app.get(PayoutsService).reconcile();
    const failed = await get(payout.id);
    expect(failed).toMatchObject({ status: 'failed', failure_reason: 'Beneficiary bank is not responding' });
    const [task] = await migratorQuery<{ status: string }>(`select status from ops.ops_tasks where type = 'payout_failed' and entity_id = $1`, [payout.id]);
    expect(task!.status).toBe('open');
    const [noLedger] = await migratorQuery<{ n: number }>(`select count(*)::int as n from finance.journal_entries where source_type = 'payout' and source_id = $1`, [payout.id]);
    expect(noLedger!.n).toBe(0);

    // New details, second attempt; the bank's webhook confirms.
    const p2 = (await addAccount(finance2, payout.id, 'Metro Car Spa', account()).expect(201)).body.data as Payout;
    const resent = (await send(finance, p2).expect(200)).body.data as Payout;
    expect(resent).toMatchObject({ status: 'processing', attempts: 2 });
    const [row] = await migratorQuery<{ provider_payout_id: string }>(`select provider_payout_id from finance.payouts where id = $1`, [payout.id]);
    const hook = sim.webhook(row!.provider_payout_id, 'payout.processed');
    const post = (body: Buffer, signature: string, eventId: string) =>
      t.http.post('/v1/webhooks/razorpayx').set('content-type', 'application/json').set('x-razorpay-signature', signature).set('x-razorpay-event-id', eventId).send(body.toString());
    await post(hook.body, 'f'.repeat(64), hook.eventId).expect(401);
    expect((await post(hook.body, hook.signature, hook.eventId).expect(200)).body.data.duplicate).toBe(false);
    expect((await post(hook.body, hook.signature, hook.eventId).expect(200)).body.data.duplicate).toBe(true);
    expect((await get(payout.id)).status).toBe('paid');
    const [closed] = await migratorQuery<{ status: string }>(`select status from ops.ops_tasks where type = 'payout_failed' and entity_id = $1`, [payout.id]);
    expect(closed!.status).toBe('done');
  });

  it('money the bank returns is reversed in the ledger, and a new payout can be made', async () => {
    const { payout, expenseId } = await approvedVendorPayout(1_200_000, 'Quick Tow Services');
    const p = (await addAccount(finance2, payout.id, 'Quick Tow Services', account('3333')).expect(201)).body.data as Payout;
    await send(finance, p).expect(200);
    const [row] = await migratorQuery<{ provider_payout_id: string }>(`select provider_payout_id from finance.payouts where id = $1`, [payout.id]);
    const post = async (ev: 'payout.processed' | 'payout.reversed') => {
      const h = sim.webhook(row!.provider_payout_id, ev);
      await t.http.post('/v1/webhooks/razorpayx').set('content-type', 'application/json').set('x-razorpay-signature', h.signature).set('x-razorpay-event-id', h.eventId).send(h.body.toString()).expect(200);
    };
    await post('payout.processed');
    expect((await get(payout.id)).status).toBe('paid');
    // A new payout for the same expense is refused while this one stands.
    await finance2.auth(t.http.post(`/v1/ops/finance/expenses/${expenseId}/payout`)).expect(409);
    await post('payout.reversed');
    const reversed = await get(payout.id);
    expect(reversed.status).toBe('reversed');
    const [bal] = await migratorQuery<{ payable: string; bank: string }>(
      `select coalesce(sum(l.credit_paise - l.debit_paise) filter (where l.account_code = '2300'), 0)::text as payable,
              coalesce(sum(l.debit_paise - l.credit_paise) filter (where l.account_code = '1110' and e.entry_type in ('payout', 'payout_reversal')), 0)::text as bank
         from finance.journal_lines l join finance.journal_entries e on e.id = l.entry_id
        where e.source_type = 'payout' and e.source_id = $1`,
      [payout.id],
    );
    // Net effect of payout + reversal on the payable and the bank is nil (fees stay spent).
    expect(bal).toEqual({ payable: '0', bank: '0' });
    const [task] = await migratorQuery<{ n: number }>(`select count(*)::int as n from ops.ops_tasks where type = 'payout_reversed' and entity_id = $1`, [payout.id]);
    expect(task!.n).toBe(1);
    await finance2.auth(t.http.post(`/v1/ops/finance/expenses/${expenseId}/payout`)).expect(201);
  });

  it('a person sets their own account with an OTP; money waits 24 hours after a change; they are told when it is sent', async () => {
    const phone = randomPhone();
    const seller = await login(t, phone);
    await migratorQuery(`update identity.users set name = 'Kavya Nair' where id = $1`, [seller.userId]);
    expect((await seller.auth(t.http.get('/v1/me/bank-account')).expect(200)).body.data).toBeNull();

    const number = account();
    const body = { holder_name: 'Kavya Nair', ifsc: 'icic0000123', account_number: number, confirm_account_number: number };
    await passOtpCooldown(phone);
    const code = (await seller.auth(t.http.post('/v1/me/bank-account/otp')).expect(200)).body.data;
    await seller.auth(t.http.put('/v1/me/bank-account')).send({ ...body, challenge_id: code.challenge_id, code: '000000' }).expect(422);
    const mine = (await seller.auth(t.http.put('/v1/me/bank-account')).send({ ...body, challenge_id: code.challenge_id, code: code.dev_code }).expect(200)).body.data;
    expect(mine).toMatchObject({ status: 'verified', ifsc: 'ICIC0000123', account_masked: `•••• ${number.slice(-4)}`, added_via: 'self' });
    // The code cannot be used twice.
    await seller.auth(t.http.put('/v1/me/bank-account')).send({ ...body, challenge_id: code.challenge_id, code: code.dev_code }).expect(422);

    // A payout to this person (seeded on a vendor expense for brevity).
    const { payout } = await approvedVendorPayout(600_000, 'Kavya Nair');
    const [party] = await migratorQuery<{ id: string }>(`select id from identity.parties where user_id = $1`, [seller.userId]);
    await migratorQuery(`update finance.payouts set payee_party_id = $1 where id = $2`, [party!.id, payout.id]);
    const waiting = await get(payout.id);
    expect(waiting.bank_account!.status).toBe('verified');
    expect(waiting.send_blockers[0]).toMatch(/changed their bank account .* wait 24 h/);
    await migratorQuery(`update finance.bank_accounts set created_at = now() - interval '25 hours' where id = $1`, [waiting.bank_account!.id]);
    const ready = await get(payout.id);
    expect(ready.send_blockers).toEqual([]);
    await send(finance, ready).expect(200);
    await age(payout.id);
    await t.app.get(PayoutsService).reconcile();
    await drainOutbox(t);
    const inbox = (await seller.auth(t.http.get('/v1/me/notifications')).expect(200)).body.data.items as { title: string }[];
    expect(inbox.map((i) => i.title)).toEqual(expect.arrayContaining(['₹6,000 sent to your bank account', `Bank account ending ${number.slice(-4)} verified`]));

    // The same account given by another person is visible to finance (not to the person).
    const other = await login(t, randomPhone());
    await migratorQuery(`update identity.users set name = 'Kavya Nair' where id = $1`, [other.userId]);
    const c2 = (await other.auth(t.http.post('/v1/me/bank-account/otp')).expect(200)).body.data;
    const theirs = (await other.auth(t.http.put('/v1/me/bank-account')).send({ ...body, challenge_id: c2.challenge_id, code: c2.dev_code }).expect(200)).body.data;
    expect(theirs.shared_with_other_payees).toBe(0);
    const [acc] = await migratorQuery<{ id: string }>(`select id from finance.bank_accounts where party_id = (select id from identity.parties where user_id = $1) and disabled_at is null`, [other.userId]);
    const view = (await t.app.get((await import('../finance/bank-accounts.service')).BankAccountsService).view(acc!.id));
    expect(view.shared_with_other_payees).toBe(1);
  });
});

describe('simulated payout provider', () => {
  it('answers for payouts and validations issued by another process (the worker, or the API before a restart)', async () => {
    const api = new SimulatedPayoutProvider('secret');
    const worker = new SimulatedPayoutProvider('secret');
    const ok = await api.addAccount({ holderName: 'Ravi Kumar', ifsc: 'HDFC0001234', accountNumber: '50100012345678' });
    const bad = await api.addAccount({ holderName: 'Ravi Kumar', ifsc: 'HDFC0001234', accountNumber: '50100012342222' });
    expect(await worker.fetchValidation(ok.validationId)).toMatchObject({ state: 'completed', valid: true, registeredName: 'RAVI KUMAR' });

    const paid = await api.createPayout({ fundAccountId: ok.fundAccountId, amountPaise: 7500000, idempotencyKey: 'k1' });
    expect(await worker.fetchPayout(paid.id)).toMatchObject({ status: 'processed', failureReason: null });
    const failed = await api.createPayout({ fundAccountId: bad.fundAccountId, amountPaise: 7500000, idempotencyKey: 'k2' });
    expect(await worker.fetchPayout(failed.id)).toMatchObject({ status: 'failed', failureReason: 'Beneficiary bank is not responding' });
    // A worker that never saw the account still sends to it correctly.
    const fromWorker = await worker.createPayout({ fundAccountId: bad.fundAccountId, amountPaise: 100, idempotencyKey: 'k3' });
    expect((await api.fetchPayout(fromWorker.id)).status).toBe('failed');
  });
});

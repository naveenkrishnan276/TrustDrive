import { Inject, Injectable } from '@nestjs/common';
import type { ExpenseView, PayoutView } from '@trust-drive/contracts';
import { expenseMachine, payoutMachine, sendBlockers } from '@trust-drive/domain';
import { sql } from 'kysely';
import { z } from 'zod';
import type { createExpenseBody } from '@trust-drive/contracts';
import { DB, isUniqueViolation, type Db, type DbOrTrx } from '../db/database';
import { AppError, Errors } from '../common/errors';
import type { RequestMeta } from '../common/request-context';
import type { Actor } from '../identity/actor';
import { AuthzService } from '../identity/authz.service';
import { AuditService } from '../platform/audit.service';
import { OutboxService } from '../platform/outbox.service';
import { TransitionService } from '../platform/transition.service';
import { BankAccountsService } from './bank-accounts.service';
import { LedgerService } from './ledger.service';

/** Expense category → ledger account (docs/architecture/07-finance.md §3). */
const EXPENSE_ACCOUNT: Record<string, string> = {
  inspection: '5200',
  refurb: '1210', // capitalised into the car's cost while it is in stock
  logistics: '5300',
  rto: '5400',
  marketing: '6100',
  other: '6900',
};
export const PAYABLE_ACCOUNT: Record<string, string> = { seller_payment: '2200', loan_payoff: '2210', vendor: '2300' };

/** Expenses and payouts with maker-checker (creator ≠ approver). Every approval or payment posts to the ledger. */
@Injectable()
export class FinanceService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly ledger: LedgerService,
    private readonly authz: AuthzService,
    private readonly transitions: TransitionService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly accounts: BankAccountsService,
  ) {}

  // ------------------------------------------------------------------ expenses
  async createExpense(actor: Actor, body: z.infer<typeof createExpenseBody>, meta: RequestMeta): Promise<ExpenseView> {
    this.authz.require(actor, 'finance.expense.create');
    if (body.category === 'refurb' && !body.vehicle_id) throw Errors.validation('Refurbishment expenses must name the vehicle');
    const id = await this.db.transaction().execute(async (trx) => {
      let unitId: string | null = null;
      if (body.vehicle_id) {
        const v = await trx.selectFrom('vehicle.vehicles').select('id').where('id', '=', body.vehicle_id).executeTakeFirst();
        if (!v) throw Errors.validation('Unknown vehicle');
        unitId =
          (await trx.selectFrom('inventory.inventory_units').select('id').where('vehicle_id', '=', body.vehicle_id).where('status', '<>', 'closed').executeTakeFirst())?.id ?? null;
        if (body.category === 'refurb' && !unitId) throw Errors.validation('Refurbishment can only be booked for a car in Trust Drive stock');
      }
      if (body.invoice_media_id) {
        const m = await trx.selectFrom('media.media_objects').select(['uploaded_by', 'status', 'owner_context_type']).where('id', '=', body.invoice_media_id).executeTakeFirst();
        if (!m || m.uploaded_by !== actor.userId || m.status !== 'uploaded' || m.owner_context_type !== 'expense_invoice') {
          throw Errors.validation('Invoice file not found or not uploaded');
        }
      }
      const n = (await sql<{ n: string }>`select platform.next_number('EXP') as n`.execute(trx)).rows[0]!.n;
      const row = await trx
        .insertInto('finance.expenses')
        .values({
          expense_number: n,
          category: body.category,
          vehicle_id: body.vehicle_id ?? null,
          inventory_unit_id: unitId,
          vendor_name: body.vendor_name,
          description: body.description,
          amount_paise: body.amount_paise,
          invoice_media_id: body.invoice_media_id ?? null,
          created_by: actor.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.transitions.recordInitial(trx, expenseMachine.name, row.id, 'submitted', actor.userId);
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'expense.created', entityType: 'expense', entityId: row.id, after: body, meta });
      return row.id;
    });
    return (await this.listExpenses(actor, { id }))[0]!;
  }

  async decideExpense(actor: Actor, id: string, event: 'approve' | 'reject', input: { version: number; reason?: string }, meta: RequestMeta): Promise<ExpenseView> {
    this.authz.require(actor, 'finance.expense.approve');
    await this.db.transaction().execute(async (trx) => {
      const e = await trx.selectFrom('finance.expenses').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!e) throw Errors.notFound('Expense');
      this.authz.requireSecondPerson(actor, e.created_by, 'Someone else must approve an expense you created');
      if (event === 'reject' && !input.reason) throw Errors.validation('A reason is required to reject');
      await this.transitions.apply(trx, {
        machine: expenseMachine,
        table: ['finance', 'expenses'],
        id,
        event,
        actorUserId: actor.userId,
        expectedVersion: input.version,
        reason: input.reason ?? null,
        set: event === 'approve' ? { approved_by: actor.userId, approved_at: new Date() } : { rejected_reason: input.reason ?? null },
      });
      if (event === 'approve') {
        const account = e.category === 'refurb' ? '1210' : (EXPENSE_ACCOUNT[e.category] ?? '6900');
        const entryId = await this.ledger.post(trx, {
          entryType: 'expense',
          sourceType: 'expense',
          sourceId: id,
          idempotencyKey: `expense.approved:${id}`,
          description: `${e.expense_number} ${e.category}: ${e.description} (${e.vendor_name})`,
          postedBy: actor.userId,
          lines: [
            { account, debit: e.amount_paise, vehicleId: e.vehicle_id, inventoryUnitId: e.inventory_unit_id, memo: e.vendor_name },
            { account: '2300', credit: e.amount_paise, vehicleId: e.vehicle_id, inventoryUnitId: e.inventory_unit_id, memo: e.vendor_name },
          ],
        });
        await trx.updateTable('finance.expenses').set({ journal_entry_id: entryId }).where('id', '=', id).execute();
      }
      await this.audit.record(trx, { actorUserId: actor.userId, action: `expense.${event}d`, entityType: 'expense', entityId: id, after: input, meta });
    });
    return (await this.listExpenses(actor, { id }))[0]!;
  }

  async listExpenses(actor: Actor, filter: { status?: string; id?: string; vehicleId?: string } = {}): Promise<ExpenseView[]> {
    if (!this.authz.hasAnywhere(actor, 'finance.ledger.read') && !this.authz.hasAnywhere(actor, 'finance.expense.create')) throw Errors.forbidden();
    let q = this.db
      .selectFrom('finance.expenses as e')
      .leftJoin('vehicle.vehicles as v', 'v.id', 'e.vehicle_id')
      .selectAll('e')
      .select('v.registration_normalized');
    if (filter.id) q = q.where('e.id', '=', filter.id);
    if (filter.status) q = q.where('e.status', '=', filter.status as 'submitted');
    if (filter.vehicleId) q = q.where('e.vehicle_id', '=', filter.vehicleId);
    // Without ledger access, staff only see the expenses they raised.
    if (!this.authz.hasAnywhere(actor, 'finance.ledger.read')) q = q.where('e.created_by', '=', actor.userId);
    const rows = await q.orderBy('e.created_at', 'desc').limit(200).execute();
    return rows.map((e) => ({
      id: e.id,
      expense_number: e.expense_number,
      category: e.category,
      vehicle_id: e.vehicle_id,
      registration: e.registration_normalized,
      vendor_name: e.vendor_name,
      description: e.description,
      amount_paise: e.amount_paise,
      status: e.status,
      created_by: e.created_by,
      approved_by: e.approved_by,
      journal_entry_id: e.journal_entry_id,
      created_at: e.created_at.toISOString(),
      version: e.version,
    }));
  }

  /** Vendor payout for an approved expense (settles 2300 Payable: vendors). */
  async createVendorPayout(actor: Actor, expenseId: string, meta: RequestMeta): Promise<PayoutView> {
    this.authz.require(actor, 'finance.payout.manage');
    const id = await this.db.transaction().execute(async (trx) => {
      const e = await trx.selectFrom('finance.expenses').selectAll().where('id', '=', expenseId).executeTakeFirst();
      if (!e) throw Errors.notFound('Expense');
      if (e.status !== 'approved') throw Errors.invalidTransition(e.status, 'pay');
      const existing = await trx.selectFrom('finance.payouts').select('id').where('expense_id', '=', expenseId).where('status', 'not in', ['cancelled', 'reversed']).executeTakeFirst();
      if (existing) throw new AppError('INVALID_TRANSITION', 409, 'A payout already exists for this expense');
      return this.insertPayout(trx, { purpose: 'vendor', expenseId, payeeName: e.vendor_name, amountPaise: e.amount_paise, createdBy: actor.userId }, meta);
    });
    return (await this.listPayouts(actor, { id }))[0]!;
  }

  // ------------------------------------------------------------------ payouts
  async insertPayout(
    trx: DbOrTrx,
    p: { purpose: 'seller_payment' | 'loan_payoff' | 'vendor'; purchaseOrderId?: string; expenseId?: string; payeePartyId?: string | null; payeeName: string; amountPaise: number; createdBy: string | null },
    meta?: RequestMeta,
  ): Promise<string> {
    const n = (await sql<{ n: string }>`select platform.next_number('PAY') as n`.execute(trx)).rows[0]!.n;
    const row = await trx
      .insertInto('finance.payouts')
      .values({
        payout_number: n,
        purpose: p.purpose,
        purchase_order_id: p.purchaseOrderId ?? null,
        expense_id: p.expenseId ?? null,
        payee_party_id: p.payeePartyId ?? null,
        payee_name: p.payeeName,
        amount_paise: p.amountPaise,
        created_by: p.createdBy,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await this.audit.record(trx, { actorUserId: p.createdBy, action: 'payout.created', entityType: 'payout', entityId: row.id, after: p, meta });
    return row.id;
  }

  async approvePayout(actor: Actor, id: string, version: number, meta: RequestMeta): Promise<PayoutView> {
    this.authz.require(actor, 'finance.payout.manage');
    await this.db.transaction().execute(async (trx) => {
      const p = await trx.selectFrom('finance.payouts').select(['created_by']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!p) throw Errors.notFound('Payout');
      this.authz.requireSecondPerson(actor, p.created_by, 'Someone else must approve a payout you created');
      await this.transitions.apply(trx, {
        machine: payoutMachine,
        table: ['finance', 'payouts'],
        id,
        event: 'approve',
        actorUserId: actor.userId,
        expectedVersion: version,
        set: { approved_by: actor.userId, approved_at: new Date() },
      });
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'payout.approved', entityType: 'payout', entityId: id, meta });
    });
    return (await this.listPayouts(actor, { id }))[0]!;
  }

  /** Records the bank transfer (UTR) and posts Dr payable / Cr bank. */
  async markPaid(actor: Actor, id: string, input: { version: number; utr: string }, meta: RequestMeta): Promise<PayoutView> {
    this.authz.require(actor, 'finance.payout.manage');
    try {
      await this.db.transaction().execute(async (trx) => {
        const p = await trx.selectFrom('finance.payouts').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
        if (!p) throw Errors.notFound('Payout');
        await this.transitions.apply(trx, {
          machine: payoutMachine,
          table: ['finance', 'payouts'],
          id,
          event: 'mark_paid',
          actorUserId: actor.userId,
          expectedVersion: input.version,
          set: { utr: input.utr, paid_by: actor.userId, paid_at: new Date() },
        });
        const tags = await this.payoutTags(trx, p);
        const entryId = await this.ledger.post(trx, {
          entryType: 'payout',
          sourceType: 'payout',
          sourceId: id,
          idempotencyKey: `payout.paid:${id}`,
          description: `${p.payout_number} ${p.purpose.replace('_', ' ')} to ${p.payee_name} (UTR ${input.utr})`,
          postedBy: actor.userId,
          lines: [
            { account: PAYABLE_ACCOUNT[p.purpose]!, debit: p.amount_paise, ...tags, memo: p.payee_name },
            { account: '1110', credit: p.amount_paise, ...tags, memo: `UTR ${input.utr}` },
          ],
        });
        await trx.updateTable('finance.payouts').set({ journal_entry_id: entryId }).where('id', '=', id).execute();
        await this.outbox.add(trx, {
          aggregateType: 'payout',
          aggregateId: id,
          eventType: 'payout.paid',
          payload: { payout_id: id, purchase_order_id: p.purchase_order_id, expense_id: p.expense_id },
        });
        await this.audit.record(trx, { actorUserId: actor.userId, action: 'payout.paid', entityType: 'payout', entityId: id, after: { utr: input.utr }, meta });
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw Errors.validation('This UTR has already been used for another payout');
      throw err;
    }
    return (await this.listPayouts(actor, { id }))[0]!;
  }

  async listPayouts(actor: Actor, filter: { status?: string; id?: string; purchaseOrderId?: string } = {}): Promise<PayoutView[]> {
    if (!this.authz.hasAnywhere(actor, 'finance.ledger.read') && !this.authz.hasAnywhere(actor, 'acquisition.po.manage')) throw Errors.forbidden();
    let q = this.db.selectFrom('finance.payouts').selectAll();
    if (filter.id) q = q.where('id', '=', filter.id);
    if (filter.status) q = q.where('status', '=', filter.status as 'approved');
    if (filter.purchaseOrderId) q = q.where('purchase_order_id', '=', filter.purchaseOrderId);
    const rows = await q.orderBy('created_at', 'desc').limit(200).execute();
    const accountIds = await Promise.all(rows.map((p) => this.accounts.forPayout(this.db, p)));
    const ids = accountIds.filter((x): x is string => !!x);
    const accounts = await this.accounts.viewMany(ids);
    const enteredByMe = new Set(
      ids.length
        ? (await this.db.selectFrom('finance.bank_accounts').select('id').where('id', 'in', ids).where('added_via', '=', 'staff').where('added_by', '=', actor.userId).execute()).map((r) => r.id)
        : [],
    );
    const now = new Date();
    return rows.map((p, i) => {
      const acc = accountIds[i] ? (accounts.get(accountIds[i]!) ?? null) : null;
      return {
      id: p.id,
      payout_number: p.payout_number,
      purpose: p.purpose,
      payee_name: p.payee_name,
      amount_paise: p.amount_paise,
      status: p.status,
      utr: p.utr,
      purchase_order_id: p.purchase_order_id,
      expense_id: p.expense_id,
      created_by: p.created_by,
      approved_by: p.approved_by,
      paid_at: p.paid_at?.toISOString() ?? null,
      version: p.version,
      method: p.method,
      provider: p.provider,
      attempts: p.attempts,
      failure_reason: p.failure_reason,
      sent_at: p.sent_at?.toISOString() ?? null,
      fees_paise: p.fees_paise === null ? null : Number(p.fees_paise),
      bank_account: acc,
      bank_account_entered_by_me: !!acc && enteredByMe.has(acc.id),
      send_blockers: sendBlockers({
        status: p.status,
        attempts: p.attempts,
        account: acc ? { status: acc.status, overridden: acc.overridden, addedVia: acc.added_via, addedAt: new Date(acc.created_at), disabled: acc.status === 'disabled' } : null,
        now,
      }),
      };
    });
  }

  async payoutTags(trx: DbOrTrx, p: { purchase_order_id: string | null; expense_id: string | null; payee_party_id: string | null }) {
    if (p.purchase_order_id) {
      const po = await trx.selectFrom('acquisition.purchase_orders').select(['vehicle_id', 'case_id']).where('id', '=', p.purchase_order_id).executeTakeFirstOrThrow();
      return { vehicleId: po.vehicle_id, caseId: po.case_id, route: 'direct_purchase', partyId: p.payee_party_id };
    }
    const e = p.expense_id ? await trx.selectFrom('finance.expenses').select(['vehicle_id', 'inventory_unit_id']).where('id', '=', p.expense_id).executeTakeFirst() : null;
    return { vehicleId: e?.vehicle_id ?? null, inventoryUnitId: e?.inventory_unit_id ?? null, partyId: p.payee_party_id };
  }
}

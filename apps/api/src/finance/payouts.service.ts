import { Inject, Injectable, Logger } from '@nestjs/common';
import type { PayoutView } from '@trust-drive/contracts';
import { narration, payoutMachine, sendBlockers, transferMode } from '@trust-drive/domain';
import { sql } from 'kysely';
import { AppError, Errors } from '../common/errors';
import type { RequestMeta } from '../common/request-context';
import { DB, type Db, type Trx } from '../db/database';
import type { Actor } from '../identity/actor';
import { AuthzService } from '../identity/authz.service';
import { OpsTaskService } from '../ops/ops.module';
import { AuditService } from '../platform/audit.service';
import { OutboxService } from '../platform/outbox.service';
import { TransitionService } from '../platform/transition.service';
import { BankAccountsService } from './bank-accounts.service';
import { FinanceService, PAYABLE_ACCOUNT } from './finance.service';
import { LedgerService } from './ledger.service';
import { PAYOUT_PROVIDER, type PayoutProvider, type ProviderPayout } from './payout-provider';

const FEES_ACCOUNT = '5500';

/**
 * Sending approved payouts through the payout provider (RazorpayX). The ledger moves only when the bank
 * confirms: processed → Dr payable / Cr bank (+ fees), reversed → the reverse. Every request carries an
 * idempotency key per attempt, so a retry after a timeout can never pay twice.
 */
@Injectable()
export class PayoutsService {
  private readonly log = new Logger('Payouts');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PAYOUT_PROVIDER) private readonly provider: PayoutProvider,
    private readonly authz: AuthzService,
    private readonly transitions: TransitionService,
    private readonly ledger: LedgerService,
    private readonly finance: FinanceService,
    private readonly accounts: BankAccountsService,
    private readonly outbox: OutboxService,
    private readonly tasks: OpsTaskService,
    private readonly audit: AuditService,
  ) {}

  private key(payoutId: string, attempt: number) {
    return `td-payout-${payoutId}-${attempt}`;
  }

  /** Finance sends an approved (or failed) payout to the payee's verified bank account. */
  async send(actor: Actor, payoutId: string, version: number, meta: RequestMeta): Promise<PayoutView> {
    this.authz.require(actor, 'finance.payout.manage');
    const prepared = await this.db.transaction().execute(async (trx) => {
      const p = await trx.selectFrom('finance.payouts').selectAll().where('id', '=', payoutId).forUpdate().executeTakeFirst();
      if (!p) throw Errors.notFound('Payout');
      if (p.version !== version) throw Errors.versionConflict(p.version);
      const accountId = await this.accounts.forPayout(trx, p);
      const acc = accountId ? await this.accounts.facts(trx, accountId) : undefined;
      const blockers = sendBlockers({
        status: p.status,
        attempts: p.attempts,
        account: acc
          ? { status: acc.status, overridden: !!acc.override_by, addedVia: acc.added_via, addedAt: acc.created_at, disabled: !!acc.disabled_at }
          : null,
        now: new Date(),
      });
      if (blockers.length) throw new AppError('PAYOUT_NOT_SENDABLE', 409, blockers.join('. '));
      if (acc!.added_via === 'staff') this.authz.requireSecondPerson(actor, acc!.added_by, 'Someone else must send money to a bank account you entered');
      if (!acc!.provider_fund_account_id) throw new AppError('PAYOUT_NOT_SENDABLE', 409, 'The bank account is not registered with the payout provider');
      const attempt = p.attempts + 1;
      await this.transitions.apply(trx, {
        machine: payoutMachine,
        table: ['finance', 'payouts'],
        id: payoutId,
        event: 'send',
        actorUserId: actor.userId,
        set: { attempts: attempt, provider: this.provider.name, method: this.provider.name, sent_by: actor.userId, sent_at: new Date(), bank_account_id: acc!.id, provider_payout_id: null, failure_reason: null },
      });
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'payout.sent', entityType: 'payout', entityId: payoutId, after: { attempt, bank_account_id: acc!.id }, meta });
      return { p, attempt, fundAccountId: acc!.provider_fund_account_id };
    });
    await this.request(prepared.p.id, prepared.attempt, prepared.fundAccountId, actor.userId);
    return (await this.finance.listPayouts(actor, { id: payoutId }))[0]!;
  }

  /** The provider call itself (also used to retry a request whose answer was lost). Idempotent per attempt. */
  private async request(payoutId: string, attempt: number, fundAccountId: string, actorUserId: string | null): Promise<void> {
    const p = await this.db.selectFrom('finance.payouts').select(['payout_number', 'purpose', 'amount_paise']).where('id', '=', payoutId).executeTakeFirstOrThrow();
    const key = this.key(payoutId, attempt);
    let res: ProviderPayout;
    try {
      res = await this.provider.createPayout({
        fundAccountId,
        amountPaise: Number(p.amount_paise),
        mode: transferMode(Number(p.amount_paise)),
        purpose: p.purpose === 'vendor' ? 'vendor bill' : 'payout',
        reference: p.payout_number,
        narration: narration(`Trust Drive ${p.payout_number}`),
        idempotencyKey: key,
      });
    } catch (err) {
      // Unknown outcome: stay `processing`; reconciliation repeats the same request (same key) shortly.
      this.log.warn(`Payout ${payoutId} attempt ${attempt}: ${(err as Error).message}`);
      await this.db
        .insertInto('finance.payout_attempts')
        .values({ payout_id: payoutId, attempt, idempotency_key: key, provider: this.provider.name, status: 'error', detail: JSON.stringify({ error: (err as Error).message }), created_by: actorUserId })
        .onConflict((oc) => oc.column('idempotency_key').doNothing())
        .execute();
      return;
    }
    await this.db
      .insertInto('finance.payout_attempts')
      .values({ payout_id: payoutId, attempt, idempotency_key: key, provider: this.provider.name, provider_payout_id: res.id, status: res.status, detail: JSON.stringify(res), created_by: actorUserId })
      .onConflict((oc) => oc.column('idempotency_key').doNothing())
      .execute();
    await this.db.updateTable('finance.payouts').set({ provider_payout_id: res.id }).where('id', '=', payoutId).where('status', '=', 'processing').execute();
    await this.apply(payoutId, res, 'request');
  }

  /** Applies a provider status (from the request, a webhook or reconciliation). Safe to call repeatedly. */
  async apply(payoutId: string, res: ProviderPayout, source: 'request' | 'webhook' | 'reconciliation'): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const p = await trx.selectFrom('finance.payouts').selectAll().where('id', '=', payoutId).forUpdate().executeTakeFirst();
      if (!p || (p.provider_payout_id && p.provider_payout_id !== res.id)) return;
      if (res.status === 'processed' && p.status === 'processing') await this.markProcessed(trx, p, res, source);
      else if ((res.status === 'failed' || res.status === 'rejected' || res.status === 'cancelled' || res.status === 'reversed') && p.status === 'processing') {
        await this.transitions.apply(trx, {
          machine: payoutMachine,
          table: ['finance', 'payouts'],
          id: payoutId,
          event: 'fail',
          actorUserId: null,
          reason: res.failureReason ?? res.status,
          set: { failure_reason: res.failureReason ?? `The bank returned the payout (${res.status})` },
        });
        await this.outbox.add(trx, { aggregateType: 'payout', aggregateId: payoutId, eventType: 'payout.failed', payload: { payout_id: payoutId, reason: res.failureReason } });
        await this.tasks.create(trx, { type: 'payout_failed', entityType: 'payout', entityId: payoutId, title: `Payout ${p.payout_number} failed: ${res.failureReason ?? res.status}`, priority: 1, dueInMinutes: 120 });
      } else if (res.status === 'reversed' && p.status === 'paid') await this.markReversed(trx, p, res);
    });
  }

  private async markProcessed(trx: Trx, p: { id: string; payout_number: string; purpose: string; payee_name: string; amount_paise: number; purchase_order_id: string | null; expense_id: string | null; payee_party_id: string | null }, res: ProviderPayout, source: string) {
    await this.transitions.apply(trx, {
      machine: payoutMachine,
      table: ['finance', 'payouts'],
      id: p.id,
      event: 'processed',
      actorUserId: null,
      set: { utr: res.utr, paid_at: new Date(), fees_paise: res.feesPaise },
    });
    const tags = await this.finance.payoutTags(trx, p);
    const lines = [
      { account: PAYABLE_ACCOUNT[p.purpose]!, debit: Number(p.amount_paise), ...tags, memo: p.payee_name },
      { account: '1110', credit: Number(p.amount_paise), ...tags, memo: `UTR ${res.utr ?? res.id}` },
    ];
    const entryId = await this.ledger.post(trx, {
      entryType: 'payout',
      sourceType: 'payout',
      sourceId: p.id,
      idempotencyKey: `payout.paid:${p.id}`,
      description: `${p.payout_number} ${p.purpose.replace('_', ' ')} to ${p.payee_name} via ${this.provider.name} (UTR ${res.utr ?? 'pending'})`,
      postedBy: null,
      lines,
    });
    if (res.feesPaise && res.feesPaise > 0) {
      await this.ledger.post(trx, {
        entryType: 'payout_fees',
        sourceType: 'payout',
        sourceId: p.id,
        idempotencyKey: `payout.fees:${p.id}`,
        description: `${p.payout_number} payout fees`,
        postedBy: null,
        lines: [
          { account: FEES_ACCOUNT, debit: res.feesPaise, memo: 'Payout fees incl. GST' },
          { account: '1110', credit: res.feesPaise, memo: res.id },
        ],
      });
    }
    await trx.updateTable('finance.payouts').set({ journal_entry_id: entryId }).where('id', '=', p.id).execute();
    await this.outbox.add(trx, {
      aggregateType: 'payout',
      aggregateId: p.id,
      eventType: 'payout.paid',
      payload: { payout_id: p.id, purchase_order_id: p.purchase_order_id, expense_id: p.expense_id, source },
    });
    await this.tasks.closeOpen(trx, p.id, ['payout_failed'], null);
  }

  private async markReversed(trx: Trx, p: { id: string; payout_number: string; purpose: string; payee_name: string; amount_paise: number; purchase_order_id: string | null; expense_id: string | null; payee_party_id: string | null }, res: ProviderPayout) {
    await this.transitions.apply(trx, {
      machine: payoutMachine,
      table: ['finance', 'payouts'],
      id: p.id,
      event: 'reverse',
      actorUserId: null,
      reason: res.failureReason ?? 'reversed by the bank',
      set: { reversed_at: new Date(), failure_reason: res.failureReason ?? 'The bank returned the money' },
    });
    const tags = await this.finance.payoutTags(trx, p);
    await this.ledger.post(trx, {
      entryType: 'payout_reversal',
      sourceType: 'payout',
      sourceId: p.id,
      idempotencyKey: `payout.reversed:${p.id}`,
      description: `${p.payout_number} returned by the bank: ${res.failureReason ?? 'reversed'}`,
      postedBy: null,
      lines: [
        { account: '1110', debit: Number(p.amount_paise), ...tags, memo: `Reversal ${res.id}` },
        { account: PAYABLE_ACCOUNT[p.purpose]!, credit: Number(p.amount_paise), ...tags, memo: p.payee_name },
      ],
    });
    await this.outbox.add(trx, { aggregateType: 'payout', aggregateId: p.id, eventType: 'payout.reversed', payload: { payout_id: p.id, purchase_order_id: p.purchase_order_id } });
    await this.tasks.create(trx, {
      type: 'payout_reversed',
      entityType: 'payout',
      entityId: p.id,
      title: `Payout ${p.payout_number} to ${p.payee_name} came back: ${res.failureReason ?? 'reversed'}. Get new bank details and create a new payout.`,
      priority: 1,
      dueInMinutes: 240,
    });
  }

  // ---------------------------------------------------------------- webhooks & reconciliation
  async handleWebhook(rawBody: Buffer, signature: string | undefined, eventIdHeader: string | undefined): Promise<{ duplicate: boolean }> {
    if (!signature || !this.provider.verifyWebhookSignature(rawBody, signature)) throw new AppError('WEBHOOK_SIGNATURE_INVALID', 401, 'Invalid webhook signature');
    const event = JSON.parse(rawBody.toString('utf8')) as {
      event: string;
      created_at?: number;
      payload?: {
        payout?: { entity?: { id: string; status: ProviderPayout['status']; utr?: string | null; fees?: number | null; status_details?: { description?: string | null } | null } };
        'fund_account.validation'?: { entity?: { id: string } };
      };
    };
    const po = event.payload?.payout?.entity;
    const eventId = eventIdHeader || `${event.event}:${po?.id ?? ''}:${event.created_at ?? ''}`;
    const inserted = await this.db
      .insertInto('platform.webhook_events')
      .values({ provider: `${this.provider.name}-payouts`, provider_event_id: eventId, event_type: event.event, payload: JSON.stringify(event), signature_valid: true })
      .onConflict((oc) => oc.columns(['provider', 'provider_event_id']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!inserted) return { duplicate: true };
    let error: string | null = null;
    try {
      if (po && event.event.startsWith('payout.')) {
        const p = await this.db.selectFrom('finance.payouts').select('id').where('provider_payout_id', '=', po.id).executeTakeFirst();
        if (!p) error = 'Unknown payout';
        else await this.apply(p.id, { id: po.id, status: po.status, utr: po.utr ?? null, feesPaise: po.fees ?? null, failureReason: po.status_details?.description ?? null }, 'webhook');
      } else if (event.event === 'fund_account.validation.completed' || event.event === 'fund_account.validation.failed') {
        const vid = event.payload?.['fund_account.validation']?.entity?.id;
        const acc = vid ? await this.db.selectFrom('finance.bank_accounts').select('id').where('provider_validation_id', '=', vid).executeTakeFirst() : undefined;
        if (acc) await this.accounts.applyValidation(acc.id, null, await this.provider.fetchValidation(vid!));
      }
    } catch (err) {
      error = (err as Error).message;
    }
    await this.db.updateTable('platform.webhook_events').set({ processed_at: new Date(), error }).where('id', '=', inserted.id).execute();
    if (error) this.log.warn(`Payout webhook ${eventId}: ${error}`);
    return { duplicate: false };
  }

  /** Job: payouts still processing (lost answers or webhooks) and pending penny drops. */
  async reconcile(): Promise<{ checked: number; validations: number }> {
    const open = await this.db
      .selectFrom('finance.payouts as p')
      .innerJoin('finance.bank_accounts as b', 'b.id', 'p.bank_account_id')
      .select(['p.id', 'p.provider_payout_id', 'p.attempts', 'b.provider_fund_account_id'])
      .where('p.status', '=', 'processing')
      .where('p.sent_at', '<', sql<Date>`now() - interval '1 minute'`)
      .limit(100)
      .execute();
    for (const p of open) {
      try {
        if (!p.provider_payout_id) await this.request(p.id, p.attempts, p.provider_fund_account_id!, null);
        else {
          const res = await this.provider.fetchPayout(p.provider_payout_id);
          if (res.status !== 'processing' && res.status !== 'queued' && res.status !== 'pending') await this.apply(p.id, res, 'reconciliation');
        }
      } catch (err) {
        this.log.warn(`Reconcile payout ${p.id}: ${(err as Error).message}`);
      }
    }
    return { checked: open.length, validations: await this.accounts.refreshPending() };
  }
}

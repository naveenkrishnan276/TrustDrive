import { Inject, Injectable, Logger } from '@nestjs/common';
import type { BankAccountView } from '@trust-drive/contracts';
import { isValidAccountNumber, isValidIfsc, last4, normalizeAccountNumber, normalizeIfsc, verificationOutcome } from '@trust-drive/domain';
import { createHmac } from 'node:crypto';
import { sql } from 'kysely';
import { AppError, Errors } from '../common/errors';
import type { RequestMeta } from '../common/request-context';
import { APP_CONFIG, type AppConfig } from '../config/env';
import { DB, type Db, type DbOrTrx } from '../db/database';
import type { Actor } from '../identity/actor';
import { AuthzService } from '../identity/authz.service';
import { encrypt } from '../identity/crypto';
import { AuditService } from '../platform/audit.service';
import { OutboxService } from '../platform/outbox.service';
import { PAYOUT_PROVIDER, type PayoutProvider, type ValidationResult } from './payout-provider';

type Row = {
  id: string;
  party_id: string | null;
  holder_name: string;
  ifsc: string;
  account_last4: string;
  fingerprint: string;
  status: BankAccountView['status'];
  registered_name: string | null;
  name_score: number | string | null;
  failure_reason: string | null;
  verified_at: Date | null;
  added_via: 'self' | 'staff';
  added_by: string;
  override_by: string | null;
  override_reason: string | null;
  created_at: Date;
  disabled_at: Date | null;
};

/**
 * Payee bank accounts. Numbers are encrypted at rest and never returned; a ₹1 penny drop (provider
 * fund-account validation) confirms the account exists and returns the bank's name for it, which must
 * match the payee. A person changes their own account only with a fresh OTP; staff add accounts for
 * vendors and lenders, and are then barred from sending money to them (four eyes).
 */
@Injectable()
export class BankAccountsService {
  private readonly log = new Logger('BankAccounts');
  private readonly key: string;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Inject(PAYOUT_PROVIDER) private readonly provider: PayoutProvider,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {
    this.key = cfg.BANK_ACCOUNT_KEY ?? cfg.MFA_ENCRYPTION_KEY;
  }

  private fingerprint(ifsc: string, number: string) {
    return createHmac('sha256', `${this.cfg.OTP_HMAC_SECRET}:bank-fingerprint`).update(`${ifsc}:${number}`).digest('hex');
  }

  /**
   * Stores a new account (replacing the payee's previous one) and starts the penny drop.
   * `expectedName` is who the money is for: the bank's name must match it, not merely what was typed.
   */
  async add(
    actor: Actor,
    a: { partyId: string | null; expectedName: string; holderName: string; ifsc: string; accountNumber: string; via: 'self' | 'staff'; payoutId?: string },
    meta: RequestMeta,
  ): Promise<BankAccountView> {
    const ifsc = normalizeIfsc(a.ifsc);
    const number = normalizeAccountNumber(a.accountNumber);
    if (!isValidIfsc(ifsc)) throw Errors.validation('Enter a valid IFSC (11 characters, e.g. HDFC0001234)');
    if (!isValidAccountNumber(number)) throw Errors.validation('Enter a valid account number (9 to 18 digits)');
    const id = await this.db.transaction().execute(async (trx) => {
      if (a.partyId) {
        await trx
          .updateTable('finance.bank_accounts')
          .set({ status: 'disabled', disabled_at: sql`now()`, version: sql`version + 1` })
          .where('party_id', '=', a.partyId)
          .where('disabled_at', 'is', null)
          .execute();
      }
      const row = await trx
        .insertInto('finance.bank_accounts')
        .values({
          party_id: a.partyId,
          holder_name: a.holderName.trim(),
          ifsc,
          account_enc: encrypt(this.key, number),
          account_last4: last4(number),
          fingerprint: this.fingerprint(ifsc, number),
          added_via: a.via,
          added_by: actor.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (a.payoutId) await trx.updateTable('finance.payouts').set({ bank_account_id: row.id }).where('id', '=', a.payoutId).execute();
      await this.audit.record(trx, {
        actorUserId: actor.userId,
        action: a.via === 'self' ? 'bank_account.changed_by_payee' : 'bank_account.added_by_staff',
        entityType: 'bank_account',
        entityId: row.id,
        after: { party_id: a.partyId, payout_id: a.payoutId ?? null, ifsc, account_last4: last4(number), holder_name: a.holderName },
        meta,
      });
      return row.id;
    });

    // The penny drop happens outside the transaction (a network call); failures leave a clear status.
    try {
      const r = await this.provider.addAccount({ holderName: a.holderName.trim(), ifsc, accountNumber: number, reference: id, type: a.via === 'self' ? 'customer' : 'vendor' });
      await this.db
        .updateTable('finance.bank_accounts')
        .set({ provider_contact_id: r.contactId, provider_fund_account_id: r.fundAccountId, provider_validation_id: r.validationId })
        .where('id', '=', id)
        .execute();
      await this.applyValidation(id, a.expectedName, r.result);
    } catch (err) {
      this.log.warn(`Bank account ${id}: provider error ${(err as Error).message}`);
      await this.db.updateTable('finance.bank_accounts').set({ status: 'failed', failure_reason: 'Could not reach the bank verification service. Try again.' }).where('id', '=', id).execute();
    }
    return this.view(id);
  }

  /** Records a penny-drop result (immediate, polled or from a webhook). */
  async applyValidation(id: string, expectedName: string | null, r: ValidationResult): Promise<void> {
    if (r.state === 'pending') return;
    const acc = await this.db.selectFrom('finance.bank_accounts').select(['status', 'party_id', 'holder_name', 'account_last4', 'added_via']).where('id', '=', id).executeTakeFirst();
    if (!acc || acc.status !== 'pending') return;
    const expected = expectedName ?? (await this.expectedName(id)) ?? acc.holder_name;
    const outcome = r.state === 'failed' ? { status: 'failed' as const, score: null } : verificationOutcome(expected, { valid: r.valid, registeredName: r.registeredName });
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('finance.bank_accounts')
        .set({
          status: outcome.status,
          registered_name: r.registeredName,
          name_score: outcome.score,
          failure_reason: outcome.status === 'failed' ? (r.reason ?? 'The bank could not confirm this account') : null,
          verified_at: outcome.status === 'verified' ? sql`now()` : null,
          version: sql`version + 1`,
        })
        .where('id', '=', id)
        .execute();
      await this.outbox.add(trx, { aggregateType: 'bank_account', aggregateId: id, eventType: 'bank_account.checked', payload: { bank_account_id: id, status: outcome.status } });
    });
  }

  /** The payee name a validation is compared with: the person's or organisation's name on record. */
  private async expectedName(id: string): Promise<string | null> {
    const r = await this.db
      .selectFrom('finance.bank_accounts as b')
      .leftJoin('identity.parties as p', 'p.id', 'b.party_id')
      .leftJoin('identity.users as u', 'u.id', 'p.user_id')
      .leftJoin('identity.organisations as o', 'o.id', 'p.organisation_id')
      .leftJoin('finance.payouts as po', 'po.bank_account_id', 'b.id')
      .select(['u.name', 'o.legal_name', 'p.display_name', 'po.payee_name'])
      .where('b.id', '=', id)
      .executeTakeFirst();
    return r?.legal_name ?? r?.name ?? r?.display_name ?? r?.payee_name ?? null;
  }

  /** Job: pending penny drops (the bank answered late or the webhook was lost). */
  async refreshPending(): Promise<number> {
    const rows = await this.db
      .selectFrom('finance.bank_accounts')
      .select(['id', 'provider_validation_id'])
      .where('status', '=', 'pending')
      .where('provider_validation_id', 'is not', null)
      .where('created_at', '<', sql<Date>`now() - interval '30 seconds'`)
      .limit(50)
      .execute();
    let n = 0;
    for (const r of rows) {
      try {
        const v = await this.provider.fetchValidation(r.provider_validation_id!);
        if (v.state !== 'pending') {
          await this.applyValidation(r.id, null, v);
          n++;
        }
      } catch (err) {
        this.log.warn(`Validation refresh ${r.id}: ${(err as Error).message}`);
      }
    }
    return n;
  }

  /** Finance accepts a name mismatch they have checked (e.g. a joint account, a trade name). Not the person who added it. */
  async override(actor: Actor, id: string, reason: string, meta: RequestMeta): Promise<BankAccountView> {
    this.authz.require(actor, 'finance.payout.manage');
    await this.db.transaction().execute(async (trx) => {
      const a = await trx.selectFrom('finance.bank_accounts').select(['status', 'added_by']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!a) throw Errors.notFound('Bank account');
      this.authz.requireSecondPerson(actor, a.added_by, 'Someone else must accept a bank account you added');
      if (a.status !== 'name_mismatch') throw Errors.invalidTransition(a.status, 'override');
      await trx.updateTable('finance.bank_accounts').set({ override_by: actor.userId, override_reason: reason, version: sql`version + 1` }).where('id', '=', id).execute();
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'bank_account.name_mismatch_accepted', entityType: 'bank_account', entityId: id, after: { reason }, meta });
    });
    return this.view(id);
  }

  // ---------------------------------------------------------------- reading
  private async rows(db: DbOrTrx, ids: string[]): Promise<Map<string, BankAccountView>> {
    if (!ids.length) return new Map();
    const rows = (await db
      .selectFrom('finance.bank_accounts as b')
      .select([
        'b.id',
        'b.party_id',
        'b.holder_name',
        'b.ifsc',
        'b.account_last4',
        'b.fingerprint',
        'b.status',
        'b.registered_name',
        'b.name_score',
        'b.failure_reason',
        'b.verified_at',
        'b.added_via',
        'b.added_by',
        'b.override_by',
        'b.override_reason',
        'b.created_at',
        'b.disabled_at',
        sql<number>`(select count(distinct coalesce(o.party_id::text, o.id::text)) from finance.bank_accounts o
                     where o.fingerprint = b.fingerprint and o.disabled_at is null and o.id <> b.id
                       and (b.party_id is null or o.party_id is distinct from b.party_id))::int`.as('shared'),
      ])
      .where('b.id', 'in', ids)
      .execute()) as (Row & { shared: number })[];
    return new Map(rows.map((r) => [r.id, this.toView(r)]));
  }

  private toView(r: Row & { shared: number }): BankAccountView {
    return {
      id: r.id,
      holder_name: r.holder_name,
      ifsc: r.ifsc,
      account_masked: `•••• ${r.account_last4}`,
      status: r.disabled_at ? 'disabled' : r.status,
      registered_name: r.registered_name,
      name_score: r.name_score === null ? null : Number(r.name_score),
      failure_reason: r.failure_reason,
      verified_at: r.verified_at?.toISOString() ?? null,
      added_via: r.added_via,
      created_at: r.created_at.toISOString(),
      overridden: !!r.override_by,
      override_reason: r.override_reason,
      shared_with_other_payees: Number(r.shared),
    };
  }

  async view(id: string): Promise<BankAccountView> {
    const v = (await this.rows(this.db, [id])).get(id);
    if (!v) throw Errors.notFound('Bank account');
    return v;
  }

  async viewMany(ids: string[]) {
    return this.rows(this.db, [...new Set(ids)]);
  }

  /** Who added an account (for four-eyes checks) and the facts `sendBlockers` needs. */
  async facts(db: DbOrTrx, id: string) {
    return db
      .selectFrom('finance.bank_accounts')
      .select(['id', 'status', 'override_by', 'added_via', 'added_by', 'created_at', 'disabled_at', 'provider_fund_account_id'])
      .where('id', '=', id)
      .executeTakeFirst();
  }

  /** The account a payout goes to: the payee's active account, or the one staff attached to the payout. */
  async forPayout(db: DbOrTrx, p: { payee_party_id: string | null; bank_account_id: string | null; status: string }): Promise<string | null> {
    // Once sent, the payout stays with the account it was sent to.
    if (p.bank_account_id && ['processing', 'paid', 'reversed'].includes(p.status)) return p.bank_account_id;
    if (p.payee_party_id) {
      const a = await db.selectFrom('finance.bank_accounts').select('id').where('party_id', '=', p.payee_party_id).where('disabled_at', 'is', null).executeTakeFirst();
      if (a) return a.id;
    }
    return p.bank_account_id;
  }

  // ---------------------------------------------------------------- the person's own account
  async personParty(db: DbOrTrx, userId: string): Promise<string> {
    const p = await db.selectFrom('identity.parties').select('id').where('user_id', '=', userId).executeTakeFirst();
    if (p) return p.id;
    return (await db.insertInto('identity.parties').values({ type: 'person', user_id: userId }).returning('id').executeTakeFirstOrThrow()).id;
  }

  async mine(actor: Actor): Promise<BankAccountView | null> {
    const party = await this.db.selectFrom('identity.parties').select('id').where('user_id', '=', actor.userId).executeTakeFirst();
    if (!party) return null;
    const a = await this.db.selectFrom('finance.bank_accounts').select('id').where('party_id', '=', party.id).where('disabled_at', 'is', null).executeTakeFirst();
    if (!a) return null;
    const v = await this.view(a.id);
    // A payee never sees the fraud signal or the override note.
    return { ...v, shared_with_other_payees: 0, override_reason: null };
  }

  async setMine(actor: Actor, b: { holder_name: string; ifsc: string; account_number: string }, meta: RequestMeta): Promise<BankAccountView> {
    const party = await this.personParty(this.db, actor.userId);
    const u = await this.db.selectFrom('identity.users').select('name').where('id', '=', actor.userId).executeTakeFirstOrThrow();
    const v = await this.add(actor, { partyId: party, expectedName: u.name ?? b.holder_name, holderName: b.holder_name, ifsc: b.ifsc, accountNumber: b.account_number, via: 'self' }, meta);
    return { ...v, shared_with_other_payees: 0, override_reason: null };
  }
}

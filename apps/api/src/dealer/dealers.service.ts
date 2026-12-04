import { Inject, Injectable } from '@nestjs/common';
import type { DealerDocType, DealerView } from '@trust-drive/contracts';
import { AUCTION_POLICY, dealerIneligibility, dealerMachine, maskPhone, normalizeIndianMobile } from '@trust-drive/domain';
import { sql } from 'kysely';
import { AppError, Errors } from '../common/errors';
import type { RequestMeta } from '../common/request-context';
import { DB, isUniqueViolation, type Db, type DbOrTrx, type Trx } from '../db/database';
import { InvoicesService } from '../finance/invoices.service';
import { LedgerService } from '../finance/ledger.service';
import type { Actor } from '../identity/actor';
import { AuthzService } from '../identity/authz.service';
import { OpsTaskService } from '../ops/ops.module';
import { AuditService } from '../platform/audit.service';
import { TransitionService } from '../platform/transition.service';
import { dealerFacts } from './eligibility';

/** KYC documents that must be verified before a dealer is activated (trade licence is optional). */
const REQUIRED_DOCS: DealerDocType[] = ['gstin_certificate', 'pan_card', 'cancelled_cheque'];

/**
 * Dealer organisations (docs/architecture/02-modules.md identity, 03 §5). Self-service application
 * with KYC documents → ops verifies (not the uploader) → activation grants the members the
 * organisation-scoped `dealer_member` role. Deposits and money owed come from the ledger.
 */
@Injectable()
export class DealersService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly authz: AuthzService,
    private readonly transitions: TransitionService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly tasks: OpsTaskService,
    private readonly invoices: InvoicesService,
  ) {}

  /** The organisation the actor belongs to (as a dealer member), or null. */
  async orgOf(db: DbOrTrx, userId: string): Promise<{ organisation_id: string; member_role: string } | null> {
    return (await db.selectFrom('identity.organisation_members').select(['organisation_id', 'member_role']).where('user_id', '=', userId).executeTakeFirst()) ?? null;
  }

  async apply(
    actor: Actor,
    input: {
      legal_name: string;
      trade_name?: string;
      gstin: string;
      pan_last4?: string;
      city_slug: string;
      address: string;
      operating_city_slugs: string[];
      documents: { doc_type: DealerDocType; media_id: string }[];
    },
    meta: RequestMeta,
  ): Promise<DealerView> {
    if (actor.isStaff) throw Errors.forbidden('Staff accounts cannot apply as dealers');
    const orgId = await this.db.transaction().execute(async (trx) => {
      if (await this.orgOf(trx, actor.userId)) throw new AppError('INVALID_TRANSITION', 409, 'You already belong to a dealer organisation');
      const slugs = [...new Set([input.city_slug, ...input.operating_city_slugs])];
      const cities = await trx.selectFrom('vehicle.cities').select(['id', 'slug']).where('slug', 'in', slugs).where('active', '=', true).execute();
      const city = cities.find((c) => c.slug === input.city_slug);
      const operating = input.operating_city_slugs.map((s) => cities.find((c) => c.slug === s));
      if (!city || operating.some((c) => !c)) throw Errors.validation('Unknown city');
      if (new Set(input.documents.map((d) => d.doc_type)).size !== input.documents.length) throw Errors.validation('One file per document type');
      const media = await trx.selectFrom('media.media_objects').select(['id', 'uploaded_by', 'status', 'owner_context_type']).where('id', 'in', input.documents.map((d) => d.media_id)).execute();
      for (const d of input.documents) {
        const m = media.find((x) => x.id === d.media_id);
        if (!m || m.uploaded_by !== actor.userId || m.status !== 'uploaded' || m.owner_context_type !== 'dealer_document') {
          throw Errors.validation(`Upload the ${d.doc_type.replace(/_/g, ' ')} first`);
        }
      }
      let org: { id: string };
      try {
        org = await trx
          .insertInto('identity.organisations')
          .values({ legal_name: input.legal_name, trade_name: input.trade_name ?? null, gstin: input.gstin, pan_last4: input.pan_last4 ?? null, city_id: city.id, address: input.address })
          .returning('id')
          .executeTakeFirstOrThrow();
      } catch (err) {
        if (isUniqueViolation(err)) throw Errors.validation('A dealer with this GSTIN is already registered');
        throw err;
      }
      await trx.insertInto('identity.parties').values({ type: 'organisation', organisation_id: org.id, display_name: input.trade_name ?? input.legal_name }).execute();
      await trx.insertInto('identity.organisation_members').values({ organisation_id: org.id, user_id: actor.userId, member_role: 'owner' }).execute();
      await trx
        .insertInto('identity.dealer_profiles')
        .values({ organisation_id: org.id, deposit_required_paise: AUCTION_POLICY.dealerDepositPaise, operating_city_ids: operating.map((c) => c!.id), applied_by: actor.userId })
        .execute();
      await trx
        .insertInto('identity.dealer_documents')
        .values(input.documents.map((d) => ({ organisation_id: org.id, doc_type: d.doc_type, media_id: d.media_id, uploaded_by: actor.userId })))
        .execute();
      await this.transitions.recordInitial(trx, dealerMachine.name, org.id, 'applied', actor.userId);
      await this.tasks.create(trx, { type: 'dealer_application', entityType: 'dealer', entityId: org.id, title: `Dealer application: ${input.trade_name ?? input.legal_name}`, cityId: city.id, dueInMinutes: 24 * 60, priority: 2 });
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'dealer.applied', entityType: 'dealer', entityId: org.id, after: { legal_name: input.legal_name, gstin: input.gstin }, meta });
      return org.id;
    });
    return this.view(orgId);
  }

  async mine(actor: Actor): Promise<DealerView | null> {
    const m = await this.orgOf(this.db, actor.userId);
    return m ? this.view(m.organisation_id) : null;
  }

  /** Ops manage dealers; finance needs the list to record deposits and commission. */
  async list(actor: Actor, status?: string): Promise<DealerView[]> {
    if (!this.authz.hasAnywhere(actor, 'dealer.manage') && !this.authz.hasAnywhere(actor, 'commerce.payment.record')) throw Errors.forbidden();
    let q = this.db.selectFrom('identity.dealer_profiles').select('organisation_id');
    if (status) q = q.where('status', '=', status);
    const rows = await q.orderBy('created_at', 'desc').limit(200).execute();
    return Promise.all(rows.map((r) => this.view(r.organisation_id)));
  }

  async view(orgId: string): Promise<DealerView> {
    const o = await this.db
      .selectFrom('identity.organisations as o')
      .innerJoin('identity.dealer_profiles as d', 'd.organisation_id', 'o.id')
      .innerJoin('vehicle.cities as c', 'c.id', 'o.city_id')
      .select(['o.id', 'o.legal_name', 'o.trade_name', 'o.gstin', 'o.created_at', 'c.name as city', 'c.id as city_id', 'd.status', 'd.status_reason', 'd.strikes', 'd.operating_city_ids', 'd.version'])
      .where('o.id', '=', orgId)
      .executeTakeFirst();
    if (!o) throw Errors.notFound('Dealer');
    const [facts, docs, members, cities] = await Promise.all([
      dealerFacts(this.db, [orgId]),
      this.db.selectFrom('identity.dealer_documents').select(['doc_type', 'media_id', 'status']).where('organisation_id', '=', orgId).execute(),
      this.db
        .selectFrom('identity.organisation_members as m')
        .innerJoin('identity.users as u', 'u.id', 'm.user_id')
        .select(['m.user_id', 'm.member_role', 'u.phone_e164', 'u.name'])
        .where('m.organisation_id', '=', orgId)
        .orderBy('m.added_at')
        .execute(),
      this.db.selectFrom('vehicle.cities').select(['id', 'name']).where('id', 'in', o.operating_city_ids).execute(),
    ]);
    const f = facts[0]!;
    return {
      organisation_id: o.id,
      legal_name: o.legal_name,
      trade_name: o.trade_name,
      gstin: o.gstin,
      city: o.city,
      operating_cities: cities.map((c) => c.name),
      status: o.status,
      status_reason: o.status_reason,
      strikes: o.strikes,
      deposit_required_paise: f.facts.depositRequiredPaise,
      deposit_held_paise: f.facts.depositHeldPaise,
      commission_due_paise: f.owedPaise,
      eligible_reasons: dealerIneligibility(f.facts, f.facts.operatingCityIds[0] ?? o.city_id),
      documents: docs.map((d) => ({ doc_type: d.doc_type, media_id: d.media_id, status: d.status })),
      members: members.map((m) => ({ user_id: m.user_id, phone_masked: maskPhone(m.phone_e164), name: m.name, member_role: m.member_role })),
      created_at: o.created_at.toISOString(),
      version: o.version,
    };
  }

  /** KYC check by staff. The person who uploaded a document cannot verify it. */
  async verifyDocument(actor: Actor, orgId: string, docType: string, input: { status: 'verified' | 'rejected'; note?: string }, meta: RequestMeta) {
    this.authz.require(actor, 'dealer.manage');
    await this.db.transaction().execute(async (trx) => {
      const d = await trx.selectFrom('identity.dealer_documents').select(['uploaded_by']).where('organisation_id', '=', orgId).where('doc_type', '=', docType).forUpdate().executeTakeFirst();
      if (!d) throw Errors.notFound('Document');
      this.authz.requireSecondPerson(actor, d.uploaded_by, 'You cannot verify a document you uploaded');
      await trx
        .updateTable('identity.dealer_documents')
        .set({ status: input.status, verified_by: actor.userId, verified_at: new Date(), note: input.note ?? null })
        .where('organisation_id', '=', orgId)
        .where('doc_type', '=', docType)
        .execute();
      await this.audit.record(trx, { actorUserId: actor.userId, action: `dealer.document_${input.status}`, entityType: 'dealer', entityId: orgId, after: { doc_type: docType, note: input.note }, meta });
    });
    return this.view(orgId);
  }

  async decide(actor: Actor, orgId: string, event: 'activate' | 'reject' | 'suspend' | 'reinstate', input: { version: number; reason?: string }, meta: RequestMeta) {
    this.authz.require(actor, 'dealer.manage');
    if ((event === 'reject' || event === 'suspend') && !input.reason) throw Errors.validation('Give a reason');
    await this.db.transaction().execute(async (trx) => {
      if (event === 'activate') {
        const docs = await trx.selectFrom('identity.dealer_documents').select(['doc_type', 'status']).where('organisation_id', '=', orgId).execute();
        const missing = REQUIRED_DOCS.filter((t) => docs.find((d) => d.doc_type === t)?.status !== 'verified');
        if (missing.length) throw Errors.validation(`Verify these documents first: ${missing.map((m) => m.replace(/_/g, ' ')).join(', ')}`);
      }
      await this.transitions.apply(trx, {
        machine: dealerMachine,
        table: ['identity', 'dealer_profiles'],
        id: orgId,
        event,
        actorUserId: actor.userId,
        expectedVersion: input.version,
        reason: input.reason ?? null,
        set: { decided_by: actor.userId, decided_at: new Date(), status_reason: input.reason ?? null },
      });
      if (event === 'activate' || event === 'reinstate') {
        const members = await trx.selectFrom('identity.organisation_members').select('user_id').where('organisation_id', '=', orgId).execute();
        for (const m of members) await this.grantDealerRole(trx, m.user_id, orgId, actor.userId);
      }
      await this.audit.record(trx, { actorUserId: actor.userId, action: `dealer.${event}`, entityType: 'dealer', entityId: orgId, after: { reason: input.reason ?? null }, meta });
      await this.tasks.closeOpen(trx, orgId, ['dealer_application'], actor.userId);
    });
    return this.view(orgId);
  }

  private async grantDealerRole(trx: Trx, userId: string, orgId: string, grantedBy: string) {
    await sql`
      insert into identity.role_assignments (user_id, role_id, scope_type, scope_id, granted_by)
      select ${userId}, r.id, 'organisation', ${orgId}, ${grantedBy} from identity.roles r
      where r.code = 'dealer_member'
        and not exists (select 1 from identity.role_assignments ra
                        where ra.user_id = ${userId} and ra.role_id = r.id and ra.scope_id = ${orgId} and ra.revoked_at is null)`.execute(trx);
  }

  /** The organisation's owner (or staff) adds a buyer/owner who can bid for the organisation. */
  async addMember(actor: Actor, orgId: string, input: { phone: string; member_role: 'owner' | 'buyer' }, meta: RequestMeta) {
    const mine = await this.orgOf(this.db, actor.userId);
    const isOwner = mine?.organisation_id === orgId && mine.member_role === 'owner';
    if (!isOwner && !this.authz.hasAnywhere(actor, 'dealer.manage')) throw Errors.notFound('Dealer');
    const phone = normalizeIndianMobile(input.phone);
    if (!phone) throw Errors.validation('Enter a valid mobile number');
    await this.db.transaction().execute(async (trx) => {
      const u = await trx
        .insertInto('identity.users')
        .values({ phone_e164: phone })
        .onConflict((oc) => oc.column('phone_e164').doUpdateSet({ phone_e164: phone }))
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx.insertInto('identity.parties').values({ type: 'person', user_id: u.id }).onConflict((oc) => oc.column('user_id').doNothing()).execute();
      const staff = await trx.selectFrom('identity.staff_profiles').select('user_id').where('user_id', '=', u.id).executeTakeFirst();
      if (staff) throw Errors.validation('Staff accounts cannot be dealer members');
      try {
        await trx.insertInto('identity.organisation_members').values({ organisation_id: orgId, user_id: u.id, member_role: input.member_role }).execute();
      } catch (err) {
        if (isUniqueViolation(err)) throw Errors.validation('This person already belongs to a dealer organisation');
        throw err;
      }
      const d = await trx.selectFrom('identity.dealer_profiles').select('status').where('organisation_id', '=', orgId).executeTakeFirstOrThrow();
      if (d.status === 'active') await this.grantDealerRole(trx, u.id, orgId, actor.userId);
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'dealer.member_added', entityType: 'dealer', entityId: orgId, after: { user_id: u.id, member_role: input.member_role }, meta });
    });
    return this.view(orgId);
  }

  /**
   * Finance records money received from a dealer by bank transfer (unique reference):
   * deposit → Cr 2400 deposits held; commission / vehicle payment → Cr 1310 dealer receivable.
   */
  async recordReceipt(actor: Actor, orgId: string, input: { purpose: 'deposit' | 'commission' | 'vehicle_payment'; amount_paise: number; bank_reference: string }, meta: RequestMeta) {
    this.authz.require(actor, 'commerce.payment.record');
    await this.db.transaction().execute(async (trx) => {
      const [f] = await dealerFacts(trx, [orgId]);
      if (!f) throw Errors.notFound('Dealer');
      if (input.purpose !== 'deposit' && input.amount_paise > f.owedPaise) throw Errors.validation(`The dealer owes ${f.owedPaise / 100} rupees`);
      const ref = input.bank_reference.toUpperCase();
      const n = (await sql<{ n: string }>`select platform.next_number('DRC') as n`.execute(trx)).rows[0]!.n;
      const entryId = await this.ledger.post(trx, {
        entryType: `dealer_${input.purpose}`,
        sourceType: 'dealer_receipt',
        sourceId: orgId,
        idempotencyKey: `dealer_receipt:${ref}`,
        description: `${n}: dealer ${input.purpose.replace('_', ' ')} received, ref ${ref}`,
        postedBy: actor.userId,
        lines: [
          { account: '1110', debit: input.amount_paise, partyId: f.partyId },
          { account: input.purpose === 'deposit' ? '2400' : '1310', credit: input.amount_paise, partyId: f.partyId },
        ],
      });
      try {
        const receipt = await trx
          .insertInto('finance.dealer_receipts')
          .values({ receipt_number: n, organisation_id: orgId, purpose: input.purpose, amount_paise: input.amount_paise, bank_reference: ref, recorded_by: actor.userId, journal_entry_id: entryId })
          .returning('id')
          .executeTakeFirstOrThrow();
        if (input.purpose !== 'deposit') {
          // Pay the matching invoices oldest-due first; anything left over still reduces 1310 (on account).
          await this.invoices.allocateFifo(trx, f.partyId, [input.purpose === 'commission' ? 'dealer_fee' : 'vehicle_sale'], 'dealer_receipt', receipt.id, input.amount_paise);
        }
      } catch (err) {
        if (isUniqueViolation(err)) throw Errors.validation('This bank reference has already been recorded');
        throw err;
      }
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'dealer.receipt_recorded', entityType: 'dealer', entityId: orgId, after: input, meta });
    });
    return this.view(orgId);
  }
}

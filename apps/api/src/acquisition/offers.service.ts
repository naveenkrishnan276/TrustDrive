import { Inject, Injectable } from '@nestjs/common';
import type { OfferView, OtpRequestResult, SellerOfferView } from '@trust-drive/contracts';
import { purchaseOfferMachine } from '@trust-drive/domain';
import { sql } from 'kysely';
import { DB, isUniqueViolation, type Db, type Trx } from '../db/database';
import { AppError, Errors } from '../common/errors';
import type { RequestMeta } from '../common/request-context';
import type { Actor } from '../identity/actor';
import { AuthzService } from '../identity/authz.service';
import { OtpService } from '../identity/otp.service';
import { OpsTaskService } from '../ops/ops.module';
import { AuditService } from '../platform/audit.service';
import { OutboxService } from '../platform/outbox.service';
import { TransitionService } from '../platform/transition.service';
import { RegistrationService } from '../vehicle/registration.service';
import { RoutingService } from './routing.service';

/** Offers above this amount always need a second approver (docs/architecture/03 §3.5). ₹15,00,000. */
export const OFFER_APPROVAL_THRESHOLD_PAISE = 15_00_000_00;
const REQUIRED_DOCS = ['rc', 'insurance', 'seller_id', 'form29', 'form30'] as const;

type OfferRow = {
  id: string;
  offer_number: string;
  case_id: string;
  amount_paise: number;
  valid_until: Date;
  status: string;
  conditions: unknown;
  terms_version: string;
  seller_counter_paise: number | null;
  created_by: string;
  approved_by: string | null;
  sent_at: Date | null;
  responded_at: Date | null;
  created_at: Date;
  version: number;
  max_purchase_paise?: number;
};

/** Direct-purchase offers (docs/architecture/03-lifecycle-and-routing.md §4.1). */
@Injectable()
export class OffersService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly authz: AuthzService,
    private readonly routing: RoutingService,
    private readonly transitions: TransitionService,
    private readonly otp: OtpService,
    private readonly tasks: OpsTaskService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly registration: RegistrationService,
  ) {}

  // ------------------------------------------------------------------ ops side
  async create(actor: Actor, caseId: string, input: { amount_paise: number; valid_hours: number; conditions: string[] }, meta: RequestMeta): Promise<OfferView> {
    let id: string;
    try {
      id = await this.db.transaction().execute(async (trx) => {
        const c = await this.routing.lockCase(trx, actor, caseId, 'acquisition.offer.manage');
        if (c.status !== 'route_active') throw Errors.invalidTransition(c.status, 'create_offer');
        const decision = await trx.selectFrom('acquisition.route_decisions').select(['id', 'route']).where('case_id', '=', caseId).where('status', '=', 'active').executeTakeFirst();
        if (decision?.route !== 'direct_purchase') throw Errors.validation('Offers are only made on the direct-purchase route');
        const caseRow = await trx.selectFrom('acquisition.acquisition_cases').select('vehicle_id').where('id', '=', caseId).executeTakeFirstOrThrow();
        const regBlock = await this.registration.saleBlocker(trx, caseRow.vehicle_id);
        if (regBlock) throw new AppError('REGISTRATION_BLOCKED', 409, regBlock);
        const valuation = await trx.selectFrom('acquisition.valuations').select(['id', 'max_purchase_paise']).where('case_id', '=', caseId).orderBy('created_at', 'desc').limit(1).executeTakeFirstOrThrow();
        const previous = await trx.selectFrom('acquisition.purchase_offers').select('id').where('case_id', '=', caseId).orderBy('created_at', 'desc').limit(1).executeTakeFirst();
        const n = (await sql<{ n: string }>`select platform.next_number('OFR') as n`.execute(trx)).rows[0]!.n;
        const row = await trx
          .insertInto('acquisition.purchase_offers')
          .values({
            offer_number: n,
            case_id: caseId,
            route_decision_id: decision.id,
            valuation_id: valuation.id,
            amount_paise: input.amount_paise,
            // Placeholder validity window; it restarts when the offer is actually sent.
            valid_until: new Date(Date.now() + input.valid_hours * 3600_000),
            conditions: JSON.stringify(input.conditions),
            supersedes_offer_id: previous?.id ?? null,
            created_by: actor.userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await this.transitions.recordInitial(trx, purchaseOfferMachine.name, row.id, 'draft', actor.userId);
        if (this.needsApproval(input.amount_paise, valuation.max_purchase_paise)) {
          await this.transitions.apply(trx, {
            machine: purchaseOfferMachine,
            table: ['acquisition', 'purchase_offers'],
            id: row.id,
            event: 'submit_for_approval',
            actorUserId: actor.userId,
            reason: input.amount_paise > valuation.max_purchase_paise ? 'above maximum purchase price' : 'above approval threshold',
          });
        }
        await this.audit.record(trx, { actorUserId: actor.userId, action: 'offer.created', entityType: 'purchase_offer', entityId: row.id, after: input, meta });
        return row.id;
      });
    } catch (err) {
      if (isUniqueViolation(err, 'purchase_offers_live_uq')) {
        throw new AppError('INVALID_TRANSITION', 409, 'This case already has an open offer. Withdraw it or wait for the seller first.');
      }
      throw err;
    }
    return this.get(actor, id);
  }

  async approve(actor: Actor, offerId: string, version: number, meta: RequestMeta): Promise<OfferView> {
    await this.db.transaction().execute(async (trx) => {
      const o = await this.lockOffer(trx, actor, offerId, 'acquisition.offer.approve');
      this.authz.requireSecondPerson(actor, o.created_by, 'Someone else must approve an offer you created');
      await this.transitions.apply(trx, {
        machine: purchaseOfferMachine,
        table: ['acquisition', 'purchase_offers'],
        id: offerId,
        event: 'approve',
        actorUserId: actor.userId,
        expectedVersion: version,
        set: { approved_by: actor.userId, approved_at: new Date() },
      });
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'offer.approved', entityType: 'purchase_offer', entityId: offerId, meta });
    });
    return this.get(actor, offerId);
  }

  async send(actor: Actor, offerId: string, version: number, meta: RequestMeta): Promise<OfferView> {
    await this.db.transaction().execute(async (trx) => {
      const o = await this.lockOffer(trx, actor, offerId, 'acquisition.offer.manage');
      if (this.needsApproval(o.amount_paise, o.max_purchase_paise!) && !o.approved_by) {
        throw new AppError('INVALID_TRANSITION', 409, 'This offer needs approval before it can be sent');
      }
      const windowMs = Math.max(3600_000, o.valid_until.getTime() - o.created_at.getTime());
      await this.transitions.apply(trx, {
        machine: purchaseOfferMachine,
        table: ['acquisition', 'purchase_offers'],
        id: offerId,
        event: 'send',
        actorUserId: actor.userId,
        expectedVersion: version,
        set: { sent_at: new Date(), valid_until: new Date(Date.now() + windowMs) },
      });
      await this.outbox.add(trx, { aggregateType: 'purchase_offer', aggregateId: offerId, eventType: 'offer.sent', payload: { offer_id: offerId, case_id: o.case_id } });
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'offer.sent', entityType: 'purchase_offer', entityId: offerId, meta });
    });
    return this.get(actor, offerId);
  }

  async withdraw(actor: Actor, offerId: string, version: number, meta: RequestMeta): Promise<OfferView> {
    await this.db.transaction().execute(async (trx) => {
      await this.lockOffer(trx, actor, offerId, 'acquisition.offer.manage');
      await this.transitions.apply(trx, { machine: purchaseOfferMachine, table: ['acquisition', 'purchase_offers'], id: offerId, event: 'withdraw', actorUserId: actor.userId, expectedVersion: version });
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'offer.withdrawn', entityType: 'purchase_offer', entityId: offerId, meta });
    });
    return this.get(actor, offerId);
  }

  async listForCase(actor: Actor, caseId: string): Promise<OfferView[]> {
    const c = await this.db.selectFrom('acquisition.acquisition_cases').select('city_id').where('id', '=', caseId).executeTakeFirst();
    if (!c || !this.authz.can(actor, 'acquisition.case.read', { cityId: c.city_id })) throw Errors.notFound('Case');
    const rows = await this.baseQuery().where('o.case_id', '=', caseId).orderBy('o.created_at', 'desc').execute();
    return rows.map((r) => this.toView(r));
  }

  async get(actor: Actor, offerId: string): Promise<OfferView> {
    const r = await this.baseQuery().select('c.city_id').where('o.id', '=', offerId).executeTakeFirst();
    if (!r || !this.authz.can(actor, 'acquisition.case.read', { cityId: r.city_id })) throw Errors.notFound('Offer');
    return this.toView(r);
  }

  /** Scheduled (worker, every minute): sent offers past their validity become expired. */
  async expireDue(): Promise<number> {
    return this.db.transaction().execute(async (trx) => {
      const due = await sql<{ id: string; case_id: string }>`
        select id, case_id from acquisition.purchase_offers
        where status = 'sent' and valid_until <= now() for update skip locked limit 100`.execute(trx);
      for (const o of due.rows) await this.expire(trx, o.id, o.case_id);
      return due.rows.length;
    });
  }

  // ------------------------------------------------------------------ seller side
  async getForSeller(actor: Actor, offerId: string): Promise<SellerOfferView> {
    const r = await this.db
      .selectFrom('acquisition.purchase_offers as o')
      .innerJoin('acquisition.acquisition_cases as c', 'c.id', 'o.case_id')
      .innerJoin('vehicle.vehicles as v', 'v.id', 'c.vehicle_id')
      .select(['o.id', 'o.offer_number', 'o.amount_paise', 'o.valid_until', 'o.status', 'o.conditions', 'o.terms_version', 'v.registration_normalized', 'c.seller_party_id'])
      .where('o.id', '=', offerId)
      .executeTakeFirst();
    // Drafts and offers awaiting approval are internal; sellers only ever see what was sent to them.
    if (!r || r.seller_party_id !== actor.partyId || ['draft', 'pending_approval'].includes(r.status)) throw Errors.notFound('Offer');
    return {
      id: r.id,
      offer_number: r.offer_number,
      registration: r.registration_normalized,
      amount_paise: r.amount_paise,
      valid_until: r.valid_until.toISOString(),
      status: r.status,
      conditions: (r.conditions as string[]) ?? [],
      terms_version: r.terms_version,
    };
  }

  async listForSeller(actor: Actor): Promise<SellerOfferView[]> {
    if (!actor.partyId) return [];
    const ids = await this.db
      .selectFrom('acquisition.purchase_offers as o')
      .innerJoin('acquisition.acquisition_cases as c', 'c.id', 'o.case_id')
      .select('o.id')
      .where('c.seller_party_id', '=', actor.partyId)
      .where('o.status', 'not in', ['draft', 'pending_approval'])
      .orderBy('o.created_at', 'desc')
      .limit(20)
      .execute();
    return Promise.all(ids.map((r) => this.getForSeller(actor, r.id)));
  }

  async requestAcceptCode(actor: Actor, offerId: string, meta: RequestMeta): Promise<OtpRequestResult> {
    const offer = await this.getForSeller(actor, offerId);
    if (offer.status !== 'sent') throw Errors.invalidTransition(offer.status, 'accept');
    return this.otp.requestAction(actor.userId, `offer.accept:${offerId}`, meta);
  }

  /**
   * Seller acceptance: step-up OTP bound to this offer, validity checked against DB time inside the
   * transaction. Creates the purchase order and its document checklist.
   */
  async accept(actor: Actor, offerId: string, confirmation: { challenge_id: string; code: string }, meta: RequestMeta): Promise<{ purchase_order_id: string }> {
    await this.getForSeller(actor, offerId); // ownership check (404 for others)
    await this.otp.verifyAction(actor.userId, `offer.accept:${offerId}`, confirmation.challenge_id, confirmation.code);

    const outcome = await this.db.transaction().execute(async (trx) => {
      const o = await trx
        .selectFrom('acquisition.purchase_offers as o')
        .innerJoin('acquisition.acquisition_cases as c', 'c.id', 'o.case_id')
        .select(['o.id', 'o.case_id', 'o.status', 'o.amount_paise', 'o.terms_version', 'o.offer_number', 'c.vehicle_id', 'c.seller_party_id', sql<boolean>`o.valid_until <= now()`.as('expired')])
        .where('o.id', '=', offerId)
        .forUpdate('o') // lock only the offer row
        .executeTakeFirstOrThrow();
      if (o.status !== 'sent') return { error: Errors.invalidTransition(o.status, 'accept') };
      if (o.expired) {
        await this.expire(trx, o.id, o.case_id);
        return { error: new AppError('OFFER_EXPIRED', 410, 'This offer has expired. Our team will contact you with a fresh offer.') };
      }
      await this.transitions.apply(trx, {
        machine: purchaseOfferMachine,
        table: ['acquisition', 'purchase_offers'],
        id: offerId,
        event: 'accept',
        actorUserId: actor.userId,
        set: {
          responded_at: new Date(),
          response_meta: JSON.stringify({ ip: meta.ip, user_agent: meta.userAgent, terms_version: o.terms_version, amount_paise: o.amount_paise, confirmation_challenge: confirmation.challenge_id }),
        },
      });
      const n = (await sql<{ n: string }>`select platform.next_number('PO') as n`.execute(trx)).rows[0]!.n;
      const po = await trx
        .insertInto('acquisition.purchase_orders')
        .values({ po_number: n, case_id: o.case_id, offer_id: o.id, vehicle_id: o.vehicle_id, seller_party_id: o.seller_party_id, agreed_price_paise: o.amount_paise })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('acquisition.po_document_checklist')
        .values([...REQUIRED_DOCS.map((d) => ({ po_id: po.id, doc_type: d, required: true })), { po_id: po.id, doc_type: 'noc' as const, required: false }])
        .execute();
      await this.transitions.recordInitial(trx, 'purchase_order', po.id, 'documents_pending', actor.userId);
      await this.tasks.create(trx, {
        type: 'collect_documents',
        entityType: 'purchase_order',
        entityId: po.id,
        title: `${n}: collect seller documents and arrange pickup`,
        dueInMinutes: 24 * 60,
        priority: 1,
      });
      await this.outbox.add(trx, { aggregateType: 'purchase_offer', aggregateId: offerId, eventType: 'offer.accepted', payload: { offer_id: offerId, case_id: o.case_id, purchase_order_id: po.id } });
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'offer.accepted', entityType: 'purchase_offer', entityId: offerId, after: { purchase_order_id: po.id, amount_paise: o.amount_paise }, meta });
      return { ok: po.id };
    });
    if ('error' in outcome) throw outcome.error;
    return { purchase_order_id: outcome.ok };
  }

  async reject(actor: Actor, offerId: string, input: { reason?: string; counter_paise?: number }, meta: RequestMeta): Promise<SellerOfferView> {
    await this.getForSeller(actor, offerId);
    await this.db.transaction().execute(async (trx) => {
      const o = await trx.selectFrom('acquisition.purchase_offers').select(['case_id', 'offer_number']).where('id', '=', offerId).forUpdate().executeTakeFirstOrThrow();
      const event = input.counter_paise ? 'counter' : 'reject';
      await this.transitions.apply(trx, {
        machine: purchaseOfferMachine,
        table: ['acquisition', 'purchase_offers'],
        id: offerId,
        event,
        actorUserId: actor.userId,
        reason: input.reason ?? null,
        set: { responded_at: new Date(), seller_counter_paise: input.counter_paise ?? null, response_meta: JSON.stringify({ reason: input.reason ?? null, ip: meta.ip }) },
      });
      await this.tasks.create(trx, {
        type: 'offer_response',
        entityType: 'acquisition_case',
        entityId: o.case_id,
        title: `${o.offer_number}: seller ${input.counter_paise ? 'countered' : 'rejected'}, decide next step`,
        dueInMinutes: 120,
        priority: 1,
      });
      await this.audit.record(trx, { actorUserId: actor.userId, action: `offer.${event === 'counter' ? 'countered' : 'rejected'}`, entityType: 'purchase_offer', entityId: offerId, after: input, meta });
    });
    return this.getForSeller(actor, offerId);
  }

  // ------------------------------------------------------------------ helpers
  needsApproval(amount: number, maxPurchase: number) {
    return amount > OFFER_APPROVAL_THRESHOLD_PAISE || amount > maxPurchase;
  }

  private async expire(trx: Trx, offerId: string, caseId: string) {
    await this.transitions.apply(trx, { machine: purchaseOfferMachine, table: ['acquisition', 'purchase_offers'], id: offerId, event: 'expire', actorUserId: null });
    await this.tasks.create(trx, { type: 'offer_response', entityType: 'acquisition_case', entityId: caseId, title: 'Offer expired: decide next step', dueInMinutes: 240, priority: 2 });
  }

  private async lockOffer(trx: Trx, actor: Actor, offerId: string, permission: 'acquisition.offer.manage' | 'acquisition.offer.approve') {
    const o = await trx
      .selectFrom('acquisition.purchase_offers as o')
      .innerJoin('acquisition.acquisition_cases as c', 'c.id', 'o.case_id')
      .innerJoin('acquisition.valuations as v', 'v.id', 'o.valuation_id')
      .selectAll('o')
      .select(['c.city_id', 'v.max_purchase_paise'])
      .where('o.id', '=', offerId)
      // Lock only the offer: valuations are append-only, so the app role may not lock their rows.
      .forUpdate('o')
      .executeTakeFirst();
    if (!o || !this.authz.can(actor, 'acquisition.case.read', { cityId: o.city_id })) throw Errors.notFound('Offer');
    this.authz.require(actor, permission, { cityId: o.city_id });
    return o;
  }

  private baseQuery() {
    return this.db
      .selectFrom('acquisition.purchase_offers as o')
      .innerJoin('acquisition.acquisition_cases as c', 'c.id', 'o.case_id')
      .innerJoin('acquisition.valuations as v', 'v.id', 'o.valuation_id')
      .selectAll('o')
      .select('v.max_purchase_paise');
  }

  private toView(r: OfferRow): OfferView {
    return {
      id: r.id,
      offer_number: r.offer_number,
      case_id: r.case_id,
      amount_paise: r.amount_paise,
      valid_until: r.valid_until.toISOString(),
      status: r.status,
      conditions: (r.conditions as string[]) ?? [],
      terms_version: r.terms_version,
      seller_counter_paise: r.seller_counter_paise,
      needs_approval: this.needsApproval(r.amount_paise, r.max_purchase_paise ?? Number.MAX_SAFE_INTEGER),
      created_by: r.created_by,
      approved_by: r.approved_by,
      sent_at: r.sent_at?.toISOString() ?? null,
      responded_at: r.responded_at?.toISOString() ?? null,
      version: r.version,
    };
  }
}

import { Inject, Injectable } from '@nestjs/common';
import type { PurchaseOrderView } from '@trust-drive/contracts';
import { acquisitionCaseMachine, inventoryUnitMachine, maskPhone, payoutMachine, purchaseOrderMachine } from '@trust-drive/domain';
import { sql } from 'kysely';
import { DB, type Db, type Trx } from '../db/database';
import { AppError, Errors } from '../common/errors';
import type { RequestMeta } from '../common/request-context';
import { FinanceService } from '../finance/finance.service';
import { LedgerService } from '../finance/ledger.service';
import type { Actor } from '../identity/actor';
import { AuthzService } from '../identity/authz.service';
import { OpsTaskService } from '../ops/ops.module';
import { AuditService } from '../platform/audit.service';
import { OutboxService } from '../platform/outbox.service';
import { TransitionService } from '../platform/transition.service';
import { VehicleService } from '../vehicle/vehicle.module';
import { RoutingService } from './routing.service';

/** The company's own party (seeded in migration 0008). */
export const TRUST_DRIVE_PARTY_ID = '7d000000-0000-4000-8000-000000000001';
const DOC_TYPE_TO_VEHICLE_DOC = { rc: 'rc', insurance: 'insurance', seller_id: 'other', form29: 'form29', form30: 'form30', noc: 'noc' } as const;
type DocType = keyof typeof DOC_TYPE_TO_VEHICLE_DOC;

/** Best available seller name: profile name, account name, else masked phone (never the full number). */
function sellerLabel(displayName: string | null, userName: string | null, phone: string | null): string {
  return displayName ?? userName ?? (phone ? `Seller ${maskPhone(phone)}` : 'Seller');
}

/**
 * Purchase order after the seller accepts: documents → payment → handover
 * (docs/architecture/03-lifecycle-and-routing.md §4.2, 07-finance.md §3).
 */
@Injectable()
export class PurchaseOrdersService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly authz: AuthzService,
    private readonly transitions: TransitionService,
    private readonly ledger: LedgerService,
    private readonly finance: FinanceService,
    private readonly vehicles: VehicleService,
    private readonly routing: RoutingService,
    private readonly tasks: OpsTaskService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
  ) {}

  async update(actor: Actor, poId: string, input: { version: number; loan_payoff_paise: number; lender_name?: string }, meta: RequestMeta) {
    await this.db.transaction().execute(async (trx) => {
      const po = await this.lockPo(trx, actor, poId);
      if (po.version !== input.version) throw Errors.versionConflict(po.version);
      if (po.status !== 'documents_pending') throw Errors.invalidTransition(po.status, 'update');
      if (input.loan_payoff_paise > po.agreed_price_paise) throw Errors.validation('Loan payoff cannot exceed the agreed price');
      if (input.loan_payoff_paise > 0 && !input.lender_name) throw Errors.validation('Name the lender for the loan payoff');
      await trx
        .updateTable('acquisition.purchase_orders')
        .set({ loan_payoff_paise: input.loan_payoff_paise, lender_name: input.loan_payoff_paise > 0 ? input.lender_name! : null, version: sql`version + 1` })
        .where('id', '=', poId)
        .execute();
      // A loan means the lender's NOC / foreclosure letter becomes a required document.
      await trx.updateTable('acquisition.po_document_checklist').set({ required: input.loan_payoff_paise > 0 }).where('po_id', '=', poId).where('doc_type', '=', 'noc').execute();
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'po.updated', entityType: 'purchase_order', entityId: poId, after: input, meta });
    });
    return this.view(actor, poId);
  }

  async attachDocument(actor: Actor, poId: string, docType: DocType, mediaId: string, meta: RequestMeta) {
    await this.db.transaction().execute(async (trx) => {
      const po = await this.lockPo(trx, actor, poId);
      if (po.status !== 'documents_pending') throw Errors.invalidTransition(po.status, 'attach_document');
      const row = await trx.selectFrom('acquisition.po_document_checklist').select('status').where('po_id', '=', poId).where('doc_type', '=', docType).executeTakeFirst();
      if (!row) throw Errors.validation(`Unknown document type ${docType}`);
      if (row.status === 'verified') throw new AppError('INVALID_TRANSITION', 409, 'This document is already verified');
      const media = await trx.selectFrom('media.media_objects').select(['uploaded_by', 'status', 'owner_context_type']).where('id', '=', mediaId).executeTakeFirst();
      if (!media || media.uploaded_by !== actor.userId || media.status !== 'uploaded' || media.owner_context_type !== 'vehicle_document') {
        throw Errors.validation('Upload the document file first (context "vehicle_document")');
      }
      const doc = await trx
        .insertInto('vehicle.vehicle_documents')
        .values({ vehicle_id: po.vehicle_id, type: DOC_TYPE_TO_VEHICLE_DOC[docType], media_id: mediaId })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx.updateTable('media.media_objects').set({ owner_context_id: po.vehicle_id }).where('id', '=', mediaId).execute();
      await trx
        .updateTable('acquisition.po_document_checklist')
        .set({ vehicle_document_id: doc.id, status: 'uploaded', verified_by: null, verified_at: null, note: null })
        .where('po_id', '=', poId)
        .where('doc_type', '=', docType)
        .execute();
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'po.document_attached', entityType: 'purchase_order', entityId: poId, after: { doc_type: docType, media_id: mediaId }, meta });
    });
    return this.view(actor, poId);
  }

  /**
   * Verification by someone other than the uploader. When every required document is verified the
   * deal is firm: the purchase is posted to the ledger and payouts are raised for finance approval.
   */
  async verifyDocument(actor: Actor, poId: string, docType: DocType, input: { status: 'verified' | 'rejected'; note?: string }, meta: RequestMeta) {
    await this.db.transaction().execute(async (trx) => {
      const po = await this.lockPo(trx, actor, poId);
      if (po.status !== 'documents_pending') throw Errors.invalidTransition(po.status, 'verify_document');
      const row = await trx
        .selectFrom('acquisition.po_document_checklist as d')
        .innerJoin('vehicle.vehicle_documents as vd', 'vd.id', 'd.vehicle_document_id')
        .innerJoin('media.media_objects as m', 'm.id', 'vd.media_id')
        .select(['d.status', 'vd.id as vehicle_document_id', 'm.uploaded_by'])
        .where('d.po_id', '=', poId)
        .where('d.doc_type', '=', docType)
        .executeTakeFirst();
      if (!row || row.status !== 'uploaded') throw Errors.validation('Upload this document before verifying it');
      this.authz.requireSecondPerson(actor, row.uploaded_by, 'Someone other than the uploader must verify a document');
      if (input.status === 'rejected' && !input.note) throw Errors.validation('Say why the document is rejected');
      await trx
        .updateTable('acquisition.po_document_checklist')
        .set({ status: input.status, verified_by: actor.userId, verified_at: new Date(), note: input.note ?? null })
        .where('po_id', '=', poId)
        .where('doc_type', '=', docType)
        .execute();
      await trx
        .updateTable('vehicle.vehicle_documents')
        .set({ verification_status: input.status, verified_by: actor.userId, verified_at: new Date() })
        .where('id', '=', row.vehicle_document_id)
        .execute();
      await this.audit.record(trx, { actorUserId: actor.userId, action: `po.document_${input.status}`, entityType: 'purchase_order', entityId: poId, after: { doc_type: docType, note: input.note ?? null }, meta });

      const outstanding = await trx
        .selectFrom('acquisition.po_document_checklist')
        .select('doc_type')
        .where('po_id', '=', poId)
        .where('required', '=', true)
        .where('status', '<>', 'verified')
        .execute();
      if (outstanding.length === 0) await this.commitPurchase(trx, actor, poId);
    });
    return this.view(actor, poId);
  }

  private async commitPurchase(trx: Trx, actor: Actor, poId: string) {
    const po = await trx
      .selectFrom('acquisition.purchase_orders as p')
      .innerJoin('identity.parties as pt', 'pt.id', 'p.seller_party_id')
      .leftJoin('identity.users as u', 'u.id', 'pt.user_id')
      .selectAll('p')
      .select(['pt.display_name', 'u.name as user_name', 'u.phone_e164'])
      .where('p.id', '=', poId)
      .executeTakeFirstOrThrow();
    await this.transitions.apply(trx, { machine: purchaseOrderMachine, table: ['acquisition', 'purchase_orders'], id: poId, event: 'documents_verified', actorUserId: actor.userId });
    const net = po.agreed_price_paise - po.loan_payoff_paise;
    const tags = { vehicleId: po.vehicle_id, caseId: po.case_id, route: 'direct_purchase' };
    await this.ledger.post(trx, {
      entryType: 'purchase',
      sourceType: 'purchase_order',
      sourceId: poId,
      idempotencyKey: `purchase.committed:${poId}`,
      description: `${po.po_number}: vehicle purchase committed`,
      postedBy: actor.userId,
      lines: [
        { account: '1200', debit: po.agreed_price_paise, ...tags, partyId: po.seller_party_id, memo: 'Purchase price' },
        ...(net > 0 ? [{ account: '2200', credit: net, ...tags, partyId: po.seller_party_id, memo: 'Due to seller' }] : []),
        ...(po.loan_payoff_paise > 0 ? [{ account: '2210', credit: po.loan_payoff_paise, ...tags, memo: `Loan payoff: ${po.lender_name}` }] : []),
      ],
    });
    const sellerName = sellerLabel(po.display_name, po.user_name, po.phone_e164);
    if (po.loan_payoff_paise > 0) {
      await this.finance.insertPayout(trx, { purpose: 'loan_payoff', purchaseOrderId: poId, payeeName: po.lender_name!, amountPaise: po.loan_payoff_paise, createdBy: actor.userId });
    }
    if (net > 0) {
      await this.finance.insertPayout(trx, { purpose: 'seller_payment', purchaseOrderId: poId, payeePartyId: po.seller_party_id, payeeName: sellerName, amountPaise: net, createdBy: actor.userId });
    }
    await this.tasks.closeOpen(trx, poId, ['collect_documents'], actor.userId);
    await this.outbox.add(trx, { aggregateType: 'purchase_order', aggregateId: poId, eventType: 'purchase.committed', payload: { purchase_order_id: poId } });
  }

  /** Outbox handler for `payout.paid`: once every payout of the order is paid, the order is paid. */
  async onPayoutPaid(poId: string): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const po = await trx.selectFrom('acquisition.purchase_orders').select(['status', 'po_number']).where('id', '=', poId).forUpdate().executeTakeFirst();
      if (po?.status !== 'ready_for_payment') return false;
      const unpaid = await trx.selectFrom('finance.payouts').select('id').where('purchase_order_id', '=', poId).where('status', 'in', ['pending_approval', 'approved']).execute();
      if (unpaid.length) return false;
      await this.transitions.apply(trx, { machine: purchaseOrderMachine, table: ['acquisition', 'purchase_orders'], id: poId, event: 'payments_done', actorUserId: null });
      await this.tasks.create(trx, { type: 'vehicle_handover', entityType: 'purchase_order', entityId: poId, title: `${po.po_number}: seller paid, collect the car`, dueInMinutes: 24 * 60, priority: 1 });
      return true;
    });
  }

  /** Handover: car arrives at a hub → stock unit, ownership transfer, route and case completed. */
  async complete(actor: Actor, poId: string, input: { version: number; handover_km: number; hub_id: string }, meta: RequestMeta) {
    await this.db.transaction().execute(async (trx) => {
      const po = await this.lockPo(trx, actor, poId);
      const hub = await trx.selectFrom('vehicle.hubs').select('id').where('id', '=', input.hub_id).where('active', '=', true).executeTakeFirst();
      if (!hub) throw Errors.validation('Unknown hub');
      const now = new Date();
      await this.transitions.apply(trx, {
        machine: purchaseOrderMachine,
        table: ['acquisition', 'purchase_orders'],
        id: poId,
        event: 'complete',
        actorUserId: actor.userId,
        expectedVersion: input.version,
        set: { completed_at: now, handover_km: input.handover_km, hub_id: input.hub_id },
      });
      const n = (await sql<{ n: string }>`select platform.next_number('STK') as n`.execute(trx)).rows[0]!.n;
      const unit = await trx
        .insertInto('inventory.inventory_units')
        .values({ unit_number: n, vehicle_id: po.vehicle_id, purchase_order_id: poId, hub_id: input.hub_id })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.transitions.recordInitial(trx, inventoryUnitMachine.name, unit.id, 'received', actor.userId);
      await this.vehicles.transferOwnership(trx, po.vehicle_id, po.seller_party_id, TRUST_DRIVE_PARTY_ID, 'purchase_order', poId, now);
      await this.vehicles.recordOdometer(trx, po.vehicle_id, input.handover_km, 'document', poId);
      await trx.updateTable('acquisition.route_decisions').set({ status: 'succeeded', ended_at: now, ended_reason: 'purchase completed' }).where('case_id', '=', po.case_id).where('status', '=', 'active').execute();
      await this.transitions.apply(trx, {
        machine: acquisitionCaseMachine,
        table: ['acquisition', 'acquisition_cases'],
        id: po.case_id,
        event: 'route_succeeded',
        actorUserId: actor.userId,
        set: { updated_at: now, closed_at: now, closed_reason: 'purchased' },
      });
      await this.tasks.closeOpen(trx, poId, ['vehicle_handover'], actor.userId);
      await this.outbox.add(trx, { aggregateType: 'purchase_order', aggregateId: poId, eventType: 'purchase.completed', payload: { purchase_order_id: poId, inventory_unit_id: unit.id } });
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'po.completed', entityType: 'purchase_order', entityId: poId, after: { inventory_unit_id: unit.id, ...input }, meta });
    });
    return this.view(actor, poId);
  }

  /** Cancels before payment. A committed purchase is reversed in the ledger; paid money blocks cancellation. */
  async cancel(actor: Actor, poId: string, input: { version: number; reason: string }, meta: RequestMeta) {
    await this.db.transaction().execute(async (trx) => {
      const po = await this.lockPo(trx, actor, poId);
      const payouts = await trx.selectFrom('finance.payouts').select(['id', 'status']).where('purchase_order_id', '=', poId).execute();
      if (payouts.some((p) => p.status === 'paid')) {
        throw new AppError('INVALID_TRANSITION', 409, 'Money has already been paid out on this order; finance must recover it before cancelling');
      }
      await this.transitions.apply(trx, {
        machine: purchaseOrderMachine,
        table: ['acquisition', 'purchase_orders'],
        id: poId,
        event: 'cancel',
        actorUserId: actor.userId,
        expectedVersion: input.version,
        reason: input.reason,
      });
      for (const p of payouts.filter((x) => x.status !== 'cancelled')) {
        await this.transitions.apply(trx, { machine: payoutMachine, table: ['finance', 'payouts'], id: p.id, event: 'cancel', actorUserId: actor.userId, reason: input.reason });
      }
      const purchaseEntry = await trx.selectFrom('finance.journal_entries').select('id').where('idempotency_key', '=', `purchase.committed:${poId}`).executeTakeFirst();
      if (purchaseEntry) await this.ledger.reverse(trx, purchaseEntry.id, actor.userId, `PO cancelled: ${input.reason}`);
      const c = await trx.selectFrom('acquisition.acquisition_cases').select('status').where('id', '=', po.case_id).forUpdate().executeTakeFirstOrThrow();
      await this.routing.endActiveRoute(trx, actor.userId, po.case_id, c.status, 'failed', `Purchase order cancelled: ${input.reason}`);
      await this.tasks.closeOpen(trx, poId, ['collect_documents', 'vehicle_handover'], actor.userId);
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'po.cancelled', entityType: 'purchase_order', entityId: poId, after: input, meta });
    });
    return this.view(actor, poId);
  }

  async idForCase(caseId: string): Promise<string | null> {
    return (await this.db.selectFrom('acquisition.purchase_orders').select('id').where('case_id', '=', caseId).executeTakeFirst())?.id ?? null;
  }

  async view(actor: Actor, poId: string): Promise<PurchaseOrderView> {
    const po = await this.db
      .selectFrom('acquisition.purchase_orders as p')
      .innerJoin('acquisition.acquisition_cases as c', 'c.id', 'p.case_id')
      .innerJoin('vehicle.vehicles as v', 'v.id', 'p.vehicle_id')
      .innerJoin('identity.parties as pt', 'pt.id', 'p.seller_party_id')
      .leftJoin('identity.users as su', 'su.id', 'pt.user_id')
      .leftJoin('inventory.inventory_units as u', 'u.purchase_order_id', 'p.id')
      .selectAll('p')
      .select(['c.case_number', 'c.city_id', 'v.registration_normalized', 'pt.display_name', 'su.name as user_name', 'su.phone_e164', 'u.id as unit_id'])
      .where('p.id', '=', poId)
      .executeTakeFirst();
    if (!po || !this.authz.can(actor, 'acquisition.case.read', { cityId: po.city_id })) throw Errors.notFound('Purchase order');
    const docs = await this.db
      .selectFrom('acquisition.po_document_checklist as d')
      .leftJoin('vehicle.vehicle_documents as vd', 'vd.id', 'd.vehicle_document_id')
      .select(['d.doc_type', 'd.required', 'd.status', 'd.note', 'vd.media_id'])
      .where('d.po_id', '=', poId)
      .execute();
    const order = ['rc', 'insurance', 'seller_id', 'form29', 'form30', 'noc'];
    const payouts = this.authz.hasAnywhere(actor, 'finance.ledger.read') || this.authz.hasAnywhere(actor, 'acquisition.po.manage') ? await this.finance.listPayouts(actor, { purchaseOrderId: poId }) : [];
    return {
      id: po.id,
      po_number: po.po_number,
      case_id: po.case_id,
      case_number: po.case_number,
      vehicle_id: po.vehicle_id,
      registration: po.registration_normalized,
      seller_name: sellerLabel(po.display_name, po.user_name, po.phone_e164),
      agreed_price_paise: po.agreed_price_paise,
      loan_payoff_paise: po.loan_payoff_paise,
      lender_name: po.lender_name,
      net_to_seller_paise: po.agreed_price_paise - po.loan_payoff_paise,
      status: po.status,
      documents: docs
        .sort((a, b) => order.indexOf(a.doc_type) - order.indexOf(b.doc_type))
        .map((d) => ({ doc_type: d.doc_type, required: d.required, status: d.status, media_id: d.media_id, note: d.note })),
      payouts,
      inventory_unit_id: po.unit_id,
      version: po.version,
    };
  }

  private async lockPo(trx: Trx, actor: Actor, poId: string) {
    const po = await trx
      .selectFrom('acquisition.purchase_orders as p')
      .innerJoin('acquisition.acquisition_cases as c', 'c.id', 'p.case_id')
      .selectAll('p')
      .select('c.city_id')
      .where('p.id', '=', poId)
      .forUpdate('p')
      .executeTakeFirst();
    if (!po || !this.authz.can(actor, 'acquisition.case.read', { cityId: po.city_id })) throw Errors.notFound('Purchase order');
    this.authz.require(actor, 'acquisition.po.manage', { cityId: po.city_id });
    return po;
  }
}

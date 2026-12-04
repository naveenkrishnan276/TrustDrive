import { Inject, Injectable } from '@nestjs/common';
import type { RtoTransferView } from '@trust-drive/contracts';
import { RTO_DOCUMENT_LABELS, RTO_POLICY, requiredRtoDocuments, rtoOverdue, rtoResponsible, rtoSubmitBlockers, rtoTransferMachine, type RtoDocument } from '@trust-drive/domain';
import { sql } from 'kysely';
import { AppError, Errors } from '../common/errors';
import type { RequestMeta } from '../common/request-context';
import { DB, type Db, type DbOrTrx, type Trx } from '../db/database';
import type { Actor } from '../identity/actor';
import { AuthzService } from '../identity/authz.service';
import { OpsTaskService } from '../ops/ops.module';
import { AuditService } from '../platform/audit.service';
import { OutboxService } from '../platform/outbox.service';
import { TransitionService } from '../platform/transition.service';

/** Trust Drive's own party (same constant as acquisition; kept here to avoid a module cycle). */
const TRUST_DRIVE_PARTY_ID = '7d000000-0000-4000-8000-000000000001';

/**
 * RTO transfer tracking (ADR 0012). Every ownership change opens a transfer that runs until the RTO issues
 * the RC in the new owner's name. Trust Drive files its own (documents, four-eyes verification, submission,
 * new RC); dealers and private buyers file theirs and send proof of the new RC, which ops checks.
 */
@Injectable()
export class RtoTransfersService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly authz: AuthzService,
    private readonly transitions: TransitionService,
    private readonly outbox: OutboxService,
    private readonly tasks: OpsTaskService,
    private readonly audit: AuditService,
  ) {}

  /** Called inside the transaction that moves ownership. Idempotent per ownership row. */
  async open(trx: Trx, o: { vehicleId: string; ownershipId: string; fromPartyId: string; toPartyId: string; sourceType: string; sourceId: string; at: Date }): Promise<string> {
    const existing = await trx.selectFrom('vehicle.rto_transfers').select('id').where('ownership_id', '=', o.ownershipId).executeTakeFirst();
    if (existing) return existing.id;
    const to = await trx.selectFrom('identity.parties').select('type').where('id', '=', o.toPartyId).executeTakeFirstOrThrow();
    const responsible = rtoResponsible({
      source: o.sourceType,
      toIsTrustDrive: o.toPartyId === TRUST_DRIVE_PARTY_ID,
      fromIsTrustDrive: o.fromPartyId === TRUST_DRIVE_PARTY_ID,
      toIsOrganisation: to.type === 'organisation' && o.toPartyId !== TRUST_DRIVE_PARTY_ID,
    });
    let hypothecated = false;
    if (o.sourceType === 'purchase_order') {
      const po = await trx.selectFrom('acquisition.purchase_orders').select('loan_payoff_paise').where('id', '=', o.sourceId).executeTakeFirst();
      hypothecated = Number(po?.loan_payoff_paise ?? 0) > 0;
    }
    const n = (await sql<{ n: string }>`select platform.next_number('RTO') as n`.execute(trx)).rows[0]!.n;
    const row = await trx
      .insertInto('vehicle.rto_transfers')
      .values({
        transfer_number: n,
        vehicle_id: o.vehicleId,
        ownership_id: o.ownershipId,
        from_party_id: o.fromPartyId,
        to_party_id: o.toPartyId,
        source_type: o.sourceType,
        source_id: o.sourceId,
        responsible,
        hypothecated,
        due_at: new Date(o.at.getTime() + RTO_POLICY.dueDays * 86_400_000),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await this.transitions.recordInitial(trx, 'rto_transfer', row.id, 'documents_pending', null);
    await this.outbox.add(trx, { aggregateType: 'rto_transfer', aggregateId: row.id, eventType: 'rto_transfer.opened', payload: { rto_transfer_id: row.id } });
    return row.id;
  }

  // ---------------------------------------------------------------- staff
  private async lock(trx: Trx, id: string) {
    const t = await trx.selectFrom('vehicle.rto_transfers').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
    if (!t) throw Errors.notFound('RTO transfer');
    return t;
  }

  async uploadDocument(actor: Actor, id: string, docType: RtoDocument, mediaId: string, meta: RequestMeta): Promise<RtoTransferView> {
    this.authz.require(actor, 'rto.transfer.manage');
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, id);
      if (t.status !== 'documents_pending' && t.status !== 'rejected') throw Errors.invalidTransition(t.status, 'upload document');
      if (!requiredRtoDocuments({ hypothecated: t.hypothecated }).includes(docType)) throw Errors.validation(`${RTO_DOCUMENT_LABELS[docType]} is not needed for this transfer`);
      const media = await trx.selectFrom('media.media_objects').select(['status', 'owner_context_type']).where('id', '=', mediaId).executeTakeFirst();
      if (!media || media.status !== 'uploaded' || media.owner_context_type !== 'vehicle_document') throw Errors.validation('Upload the document file first');
      await trx
        .insertInto('vehicle.rto_transfer_documents')
        .values({ transfer_id: id, doc_type: docType, media_id: mediaId, uploaded_by: actor.userId })
        .onConflict((oc) =>
          oc.columns(['transfer_id', 'doc_type']).doUpdateSet({ media_id: mediaId, uploaded_by: actor.userId, status: 'uploaded', note: null, verified_by: null, verified_at: null, created_at: sql`now()` }),
        )
        .execute();
      await trx.updateTable('vehicle.rto_transfers').set({ updated_at: sql`now()` }).where('id', '=', id).execute();
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'rto.document_uploaded', entityType: 'rto_transfer', entityId: id, after: { doc_type: docType, media_id: mediaId }, meta });
    });
    return this.view(actor, id);
  }

  async verifyDocument(actor: Actor, id: string, docType: RtoDocument, input: { status: 'verified' | 'rejected'; note?: string }, meta: RequestMeta): Promise<RtoTransferView> {
    this.authz.require(actor, 'rto.transfer.manage');
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, id);
      if (t.status !== 'documents_pending' && t.status !== 'rejected') throw Errors.invalidTransition(t.status, 'verify document');
      const d = await trx.selectFrom('vehicle.rto_transfer_documents').select(['id', 'uploaded_by']).where('transfer_id', '=', id).where('doc_type', '=', docType).executeTakeFirst();
      if (!d) throw Errors.notFound('Document');
      this.authz.requireSecondPerson(actor, d.uploaded_by, 'Someone other than the uploader must check this document');
      if (input.status === 'rejected' && !input.note) throw Errors.validation('Say what is wrong with the document');
      await trx
        .updateTable('vehicle.rto_transfer_documents')
        .set({ status: input.status, note: input.note ?? null, verified_by: actor.userId, verified_at: sql`now()` })
        .where('id', '=', d.id)
        .execute();
      await this.audit.record(trx, { actorUserId: actor.userId, action: `rto.document_${input.status}`, entityType: 'rto_transfer', entityId: id, after: { doc_type: docType, note: input.note }, meta });
    });
    return this.view(actor, id);
  }

  /** Filed at the RTO. Trust Drive's transfers need every document verified first. */
  async submit(actor: Actor, id: string, input: { version: number; rto_office: string; application_number: string; fees_paise: number }, meta: RequestMeta): Promise<RtoTransferView> {
    this.authz.require(actor, 'rto.transfer.manage');
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, id);
      if (t.responsible === 'trust_drive') {
        const docs = await trx.selectFrom('vehicle.rto_transfer_documents').select(['doc_type', 'status']).where('transfer_id', '=', id).execute();
        const blockers = rtoSubmitBlockers(requiredRtoDocuments({ hypothecated: t.hypothecated }), docs);
        if (blockers.length) throw new AppError('RTO_DOCUMENTS_INCOMPLETE', 409, blockers.join('. '));
      }
      await this.transitions.apply(trx, {
        machine: rtoTransferMachine,
        table: ['vehicle', 'rto_transfers'],
        id,
        event: 'submit',
        actorUserId: actor.userId,
        expectedVersion: input.version,
        set: { rto_office: input.rto_office, application_number: input.application_number.toUpperCase(), fees_paise: input.fees_paise, submitted_at: new Date(), submitted_by: actor.userId, rejection_reason: null, updated_at: new Date() },
      });
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'rto.submitted', entityType: 'rto_transfer', entityId: id, after: input, meta });
    });
    return this.view(actor, id);
  }

  /** The new RC is issued: the ownership is now legally the new owner's. */
  async approve(actor: Actor, id: string, input: { version: number; new_rc_number: string; rc_issued_on: string; rc_media_id: string }, meta: RequestMeta): Promise<RtoTransferView> {
    this.authz.require(actor, 'rto.transfer.manage');
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, id);
      const media = await trx.selectFrom('media.media_objects').select(['status']).where('id', '=', input.rc_media_id).executeTakeFirst();
      if (!media || media.status !== 'uploaded') throw Errors.validation('Upload a copy of the new RC first');
      if (new Date(input.rc_issued_on).getTime() > Date.now()) throw Errors.validation('The RC issue date cannot be in the future');
      await this.transitions.apply(trx, {
        machine: rtoTransferMachine,
        table: ['vehicle', 'rto_transfers'],
        id,
        event: 'approve',
        actorUserId: actor.userId,
        expectedVersion: input.version,
        set: { new_rc_number: input.new_rc_number.toUpperCase(), rc_issued_on: input.rc_issued_on, rc_media_id: input.rc_media_id, approved_at: new Date(), approved_by: actor.userId, updated_at: new Date() },
      });
      await trx.updateTable('vehicle.vehicle_ownerships').set({ rto_transfer_status: 'done' }).where('id', '=', t.ownership_id).execute();
      await this.tasks.closeOpen(trx, id, ['rto_overdue', 'rto_proof_review'], actor.userId);
      await this.outbox.add(trx, { aggregateType: 'rto_transfer', aggregateId: id, eventType: 'rto_transfer.approved', payload: { rto_transfer_id: id } });
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'rto.approved', entityType: 'rto_transfer', entityId: id, after: input, meta });
    });
    return this.view(actor, id);
  }

  async reject(actor: Actor, id: string, input: { version: number; reason: string }, meta: RequestMeta): Promise<RtoTransferView> {
    this.authz.require(actor, 'rto.transfer.manage');
    await this.db.transaction().execute(async (trx) => {
      await this.lock(trx, id);
      await this.transitions.apply(trx, {
        machine: rtoTransferMachine,
        table: ['vehicle', 'rto_transfers'],
        id,
        event: 'reject',
        actorUserId: actor.userId,
        expectedVersion: input.version,
        reason: input.reason,
        set: { rejection_reason: input.reason, updated_at: new Date() },
      });
      await this.outbox.add(trx, { aggregateType: 'rto_transfer', aggregateId: id, eventType: 'rto_transfer.rejected', payload: { rto_transfer_id: id } });
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'rto.rejected', entityType: 'rto_transfer', entityId: id, after: input, meta });
    });
    return this.view(actor, id);
  }

  async command(actor: Actor, id: string, event: 'reopen' | 'cancel', input: { version: number; reason?: string }, meta: RequestMeta): Promise<RtoTransferView> {
    this.authz.require(actor, 'rto.transfer.manage');
    if (event === 'cancel' && (input.reason?.trim().length ?? 0) < 5) throw Errors.validation('Say why the transfer is cancelled');
    await this.db.transaction().execute(async (trx) => {
      await this.lock(trx, id);
      await this.transitions.apply(trx, {
        machine: rtoTransferMachine,
        table: ['vehicle', 'rto_transfers'],
        id,
        event,
        actorUserId: actor.userId,
        expectedVersion: input.version,
        reason: input.reason ?? null,
        set: { ...(event === 'cancel' ? { cancel_reason: input.reason } : {}), updated_at: new Date() },
      });
      if (event === 'cancel') await this.tasks.closeOpen(trx, id, ['rto_overdue', 'rto_proof_review'], actor.userId);
      await this.audit.record(trx, { actorUserId: actor.userId, action: `rto.${event}`, entityType: 'rto_transfer', entityId: id, after: input, meta });
    });
    return this.view(actor, id);
  }

  // ---------------------------------------------------------------- the new owner (dealer or private buyer)
  private async myParties(db: DbOrTrx, userId: string): Promise<string[]> {
    const rows = await db
      .selectFrom('identity.parties as p')
      .select('p.id')
      .where((eb) =>
        eb.or([eb('p.user_id', '=', userId), eb('p.organisation_id', 'in', eb.selectFrom('identity.organisation_members').select('organisation_id').where('user_id', '=', userId))]),
      )
      .execute();
    return rows.map((r) => r.id);
  }

  /** Transfers to the person (or their dealership), and away from them (a seller wants to know the car left their name). */
  async mine(actor: Actor): Promise<RtoTransferView[]> {
    const parties = await this.myParties(this.db, actor.userId);
    if (!parties.length) return [];
    const rows = await this.db
      .selectFrom('vehicle.rto_transfers')
      .select('id')
      .where((eb) => eb.or([eb('to_party_id', 'in', parties), eb('from_party_id', 'in', parties)]))
      .orderBy('created_at', 'desc')
      .limit(50)
      .execute();
    return Promise.all(rows.map((r) => this.build(r.id, { forParty: parties })));
  }

  /** The dealer or buyer who files the transfer sends the new RC; ops checks it and approves. */
  async submitProof(actor: Actor, id: string, input: { new_rc_number: string; rc_issued_on: string; media_id: string; application_number?: string; rto_office?: string }, meta: RequestMeta): Promise<RtoTransferView> {
    const parties = await this.myParties(this.db, actor.userId);
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, id);
      if (!parties.includes(t.to_party_id)) throw Errors.notFound('RTO transfer');
      if (t.responsible === 'trust_drive') throw new AppError('FORBIDDEN', 403, 'Trust Drive files this transfer for you');
      if (t.status !== 'documents_pending' && t.status !== 'rejected') throw Errors.invalidTransition(t.status, 'send proof');
      const media = await trx.selectFrom('media.media_objects').select(['status', 'owner_context_type', 'uploaded_by']).where('id', '=', input.media_id).executeTakeFirst();
      if (!media || media.status !== 'uploaded' || media.uploaded_by !== actor.userId) throw Errors.validation('Upload a photo or PDF of the new RC first');
      if (new Date(input.rc_issued_on).getTime() > Date.now()) throw Errors.validation('The RC issue date cannot be in the future');
      if (t.status === 'rejected') await this.transitions.apply(trx, { machine: rtoTransferMachine, table: ['vehicle', 'rto_transfers'], id, event: 'reopen', actorUserId: actor.userId });
      await this.transitions.apply(trx, {
        machine: rtoTransferMachine,
        table: ['vehicle', 'rto_transfers'],
        id,
        event: 'submit',
        actorUserId: actor.userId,
        set: {
          new_rc_number: input.new_rc_number.toUpperCase(),
          rc_issued_on: input.rc_issued_on,
          rc_media_id: input.media_id,
          application_number: input.application_number?.toUpperCase() ?? null,
          rto_office: input.rto_office ?? null,
          submitted_at: new Date(),
          submitted_by: actor.userId,
          rejection_reason: null,
          updated_at: new Date(),
        },
      });
      await this.tasks.create(trx, { type: 'rto_proof_review', entityType: 'rto_transfer', entityId: id, title: `Check the new RC for ${t.transfer_number}`, dueInMinutes: 24 * 60 });
      await this.audit.record(trx, { actorUserId: actor.userId, action: 'rto.proof_submitted', entityType: 'rto_transfer', entityId: id, after: input, meta });
    });
    return (await this.build(id, { forParty: parties }));
  }

  // ---------------------------------------------------------------- reading
  async list(actor: Actor, filter: { status?: string; overdue?: boolean; responsible?: string }): Promise<RtoTransferView[]> {
    this.authz.require(actor, 'rto.transfer.manage');
    let q = this.db.selectFrom('vehicle.rto_transfers').select('id');
    if (filter.status) q = q.where('status', '=', filter.status as 'submitted');
    else q = q.where('status', 'in', ['documents_pending', 'submitted', 'rejected']);
    if (filter.overdue) q = q.where('due_at', '<', sql<Date>`now()`).where('status', 'in', ['documents_pending', 'submitted', 'rejected']);
    if (filter.responsible) q = q.where('responsible', '=', filter.responsible as 'dealer');
    const rows = await q.orderBy('due_at').limit(200).execute();
    return Promise.all(rows.map((r) => this.build(r.id, {})));
  }

  async view(actor: Actor, id: string): Promise<RtoTransferView> {
    this.authz.require(actor, 'rto.transfer.manage');
    return this.build(id, {});
  }

  private async build(id: string, o: { forParty?: string[] }): Promise<RtoTransferView> {
    const t = await this.db
      .selectFrom('vehicle.rto_transfers as t')
      .innerJoin('vehicle.vehicles as v', 'v.id', 't.vehicle_id')
      .leftJoin('vehicle.makes as mk', 'mk.id', 'v.make_id')
      .leftJoin('vehicle.models as md', 'md.id', 'v.model_id')
      .innerJoin('identity.parties as fp', 'fp.id', 't.from_party_id')
      .innerJoin('identity.parties as tp', 'tp.id', 't.to_party_id')
      .leftJoin('identity.users as fu', 'fu.id', 'fp.user_id')
      .leftJoin('identity.users as tu', 'tu.id', 'tp.user_id')
      .leftJoin('identity.organisations as fo', 'fo.id', 'fp.organisation_id')
      .leftJoin('identity.organisations as tor', 'tor.id', 'tp.organisation_id')
      .selectAll('t')
      .select([
        'v.registration_normalized as reg',
        sql<string>`trim(concat_ws(' ', v.mfg_year::text, mk.name, md.name))`.as('car'),
        sql<string>`coalesce(fo.trade_name, fo.legal_name, fp.display_name, fu.name, 'Owner')`.as('from_name'),
        sql<string>`coalesce(tor.trade_name, tor.legal_name, tp.display_name, tu.name, 'Owner')`.as('to_name'),
      ])
      .where('t.id', '=', id)
      .executeTakeFirst();
    if (!t) throw Errors.notFound('RTO transfer');
    const docs = await this.db.selectFrom('vehicle.rto_transfer_documents').select(['doc_type', 'media_id', 'status', 'note', 'uploaded_by', 'verified_by']).where('transfer_id', '=', id).execute();
    const required = requiredRtoDocuments({ hypothecated: t.hypothecated });
    const isTd = (p: string) => p === TRUST_DRIVE_PARTY_ID;
    return {
      id: t.id,
      transfer_number: t.transfer_number,
      vehicle: { id: t.vehicle_id, registration: t.reg, title: t.car || 'Car' },
      from_name: isTd(t.from_party_id) ? 'Trust Drive' : t.from_name,
      to_name: isTd(t.to_party_id) ? 'Trust Drive' : t.to_name,
      direction: o.forParty ? (o.forParty.includes(t.to_party_id) ? 'incoming' : 'outgoing') : null,
      source_type: t.source_type,
      responsible: t.responsible,
      hypothecated: t.hypothecated,
      status: t.status,
      overdue: rtoOverdue({ status: t.status, dueAt: t.due_at }, new Date()),
      due_at: t.due_at.toISOString(),
      rto_office: t.rto_office,
      application_number: t.application_number,
      fees_paise: t.fees_paise === null ? null : Number(t.fees_paise),
      submitted_at: t.submitted_at?.toISOString() ?? null,
      new_rc_number: t.new_rc_number,
      // A Postgres date arrives as local midnight: use its local parts (toISOString would shift it a day in India).
      rc_issued_on: t.rc_issued_on
        ? t.rc_issued_on instanceof Date
          ? `${t.rc_issued_on.getFullYear()}-${String(t.rc_issued_on.getMonth() + 1).padStart(2, '0')}-${String(t.rc_issued_on.getDate()).padStart(2, '0')}`
          : String(t.rc_issued_on).slice(0, 10)
        : null,
      rc_media_id: o.forParty ? null : t.rc_media_id,
      approved_at: t.approved_at?.toISOString() ?? null,
      rejection_reason: t.rejection_reason,
      cancel_reason: t.cancel_reason,
      documents: o.forParty
        ? []
        : required.map((d) => {
            const doc = docs.find((x) => x.doc_type === d);
            return { doc_type: d, label: RTO_DOCUMENT_LABELS[d], status: doc?.status ?? 'missing', media_id: doc?.media_id ?? null, note: doc?.note ?? null, uploaded_by: doc?.uploaded_by ?? null };
          }),
      submit_blockers: t.responsible === 'trust_drive' && (t.status === 'documents_pending' || t.status === 'rejected') ? rtoSubmitBlockers(required, docs) : [],
      version: t.version,
    };
  }

  // ---------------------------------------------------------------- rules elsewhere
  /** Decision D11: listing a car we bought before its RC is in our name is allowed unless switched off. */
  async listingBlocker(db: DbOrTrx, vehicleId: string): Promise<string | null> {
    const setting = await db.selectFrom('ops.system_settings').select('value').where('key', '=', 'rto.allow_listing_before_transfer').orderBy('version', 'desc').limit(1).executeTakeFirst();
    if (setting?.value !== false) return null;
    const open = await db
      .selectFrom('vehicle.rto_transfers')
      .select('transfer_number')
      .where('vehicle_id', '=', vehicleId)
      .where('to_party_id', '=', TRUST_DRIVE_PARTY_ID)
      .where('status', '<>', 'approved')
      .where('status', '<>', 'cancelled')
      .executeTakeFirst();
    return open ? `The RC is not in Trust Drive's name yet (${open.transfer_number}); listing waits for the transfer` : null;
  }

  /** Job: overdue transfers get an ops task (ours) or a reminder to the new owner (theirs), at most every few days. */
  async remindOverdue(): Promise<number> {
    const due = await this.db
      .selectFrom('vehicle.rto_transfers')
      .select(['id', 'transfer_number', 'responsible'])
      .where('status', 'in', ['documents_pending', 'submitted', 'rejected'])
      .where('due_at', '<', sql<Date>`now()`)
      .where((eb) => eb.or([eb('last_reminder_at', 'is', null), eb('last_reminder_at', '<', sql<Date>`now() - make_interval(days => ${RTO_POLICY.reminderEveryDays})`)]))
      .limit(200)
      .execute();
    for (const d of due) {
      await this.db.transaction().execute(async (trx) => {
        await trx.updateTable('vehicle.rto_transfers').set({ last_reminder_at: sql`now()` }).where('id', '=', d.id).execute();
        const open = await trx.selectFrom('ops.ops_tasks').select('id').where('entity_id', '=', d.id).where('type', '=', 'rto_overdue').where('status', '=', 'open').executeTakeFirst();
        if (!open) await this.tasks.create(trx, { type: 'rto_overdue', entityType: 'rto_transfer', entityId: d.id, title: `RTO transfer ${d.transfer_number} is past the 30-day limit`, priority: 1, dueInMinutes: 24 * 60 });
        await this.outbox.add(trx, { aggregateType: 'rto_transfer', aggregateId: d.id, eventType: 'rto_transfer.overdue', payload: { rto_transfer_id: d.id } });
      });
    }
    return due.length;
  }
}

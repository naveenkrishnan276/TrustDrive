import { Inject, Injectable } from '@nestjs/common';
import type { MediaView, UploadSlotBody, UploadSlotResult } from '@trust-drive/contracts';
import type { Permission } from '@trust-drive/domain';
import { sql } from 'kysely';
import { DB, type Db, type DbOrTrx } from '../db/database';
import type { MediaRow } from '../db/types';
import { AppError, Errors } from '../common/errors';
import type { Actor } from '../identity/actor';
import { AuthzService } from '../identity/authz.service';
import { OutboxService } from '../platform/outbox.service';
import { STORAGE, type Storage } from './storage';

const UPLOAD_TTL_SECONDS = 600;
const DOWNLOAD_TTL_SECONDS = 300;

/** Who may view internal (non-restricted) media besides its uploader, by what it was uploaded for. */
const INTERNAL_MEDIA_READERS: Record<string, Permission[]> = {
  inspection: ['inspection.qc.review', 'inspection.job.read', 'acquisition.case.read'],
  case_submission: ['acquisition.case.read'],
};

/**
 * Direct-to-storage uploads (docs/architecture/08-api-and-flows.md §1.4):
 * slot (idempotent on client_media_id) → client PUTs bytes → complete (size + sha256 verified).
 * Everything lands in the private bucket; publishing to the public bucket happens later, after QC.
 */
@Injectable()
export class MediaService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(STORAGE) private readonly storage: Storage,
    private readonly authz: AuthzService,
    private readonly outbox: OutboxService,
  ) {}

  async createSlot(actor: Actor, body: UploadSlotBody): Promise<UploadSlotResult> {
    const sensitivity = ['vehicle_document', 'expense_invoice', 'dealer_document'].includes(body.context_type) ? 'restricted' : 'internal';
    const now = new Date();
    const key = `${body.context_type}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${body.client_media_id}`;

    const inserted = await this.db
      .insertInto('media.media_objects')
      .values({
        id: body.client_media_id,
        bucket: 'private',
        object_key: key,
        mime: body.mime,
        bytes: body.bytes,
        sha256: body.sha256,
        sensitivity,
        owner_context_type: body.context_type,
        owner_context_id: body.context_id ?? null,
        uploaded_by: actor.userId,
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .returningAll()
      .executeTakeFirst();

    const row =
      inserted ?? (await this.db.selectFrom('media.media_objects').selectAll().where('id', '=', body.client_media_id).executeTakeFirstOrThrow());
    // Idempotent retry must come from the same uploader with the same declared content.
    if (row.uploaded_by !== actor.userId) throw Errors.notFound('Media');
    if (row.sha256 !== body.sha256 || row.bytes !== body.bytes || row.mime !== body.mime) {
      throw new AppError('IDEMPOTENCY_MISMATCH', 422, 'client_media_id was already used for different content');
    }
    if (row.status !== 'pending') return { media_id: row.id, status: row.status as 'uploaded', upload: null };

    const signed = await this.storage.presignUpload('private', row.object_key, row.mime, row.bytes, row.sha256, UPLOAD_TTL_SECONDS);
    return {
      media_id: row.id,
      status: 'pending',
      upload: { method: 'PUT', url: signed.url, headers: signed.headers, expires_at: signed.expiresAt.toISOString() },
    };
  }

  async complete(actor: Actor, mediaId: string): Promise<MediaView> {
    const row = await this.getOwned(actor, mediaId);
    if (row.status !== 'pending') return this.toView(row);
    const stat = await this.storage.stat(row.bucket, row.object_key);
    if (!stat) throw new AppError('UPLOAD_INCOMPLETE', 409, 'The file has not been uploaded yet');
    if (stat.bytes !== row.bytes || (stat.sha256Hex !== null && stat.sha256Hex !== row.sha256)) {
      throw new AppError('UPLOAD_MISMATCH', 422, 'Uploaded file does not match the declared size or checksum. Upload it again.');
    }
    const updated = await this.db.transaction().execute(async (trx) => {
      const u = await trx
        .updateTable('media.media_objects')
        .set({ status: 'uploaded', uploaded_at: sql`now()`, version: sql`version + 1` })
        .where('id', '=', mediaId)
        .where('status', '=', 'pending')
        .returningAll()
        .executeTakeFirst();
      if (u) {
        await this.outbox.add(trx, {
          aggregateType: 'media',
          aggregateId: u.id,
          eventType: 'media.uploaded',
          payload: { media_id: u.id, context_type: u.owner_context_type, context_id: u.owner_context_id },
        });
      }
      return u;
    });
    return this.toView(updated ?? row);
  }

  async downloadUrl(actor: Actor, mediaId: string): Promise<{ url: string; expires_at: string }> {
    const row = await this.db.selectFrom('media.media_objects').selectAll().where('id', '=', mediaId).executeTakeFirst();
    if (!row || row.status === 'deleted' || row.status === 'pending') throw Errors.notFound('Media');
    const isOwner = row.uploaded_by === actor.userId;
    // Restricted media (documents, KYC, invoices) needs media.restricted.read. Internal media (inspection and
    // seller photos) is also readable by staff who work with its context, e.g. QC reviewing an inspection
    // (docs/architecture/06-security.md §2: QC reads inspection data).
    let allowed = isOwner || this.authz.can(actor, 'media.restricted.read');
    const contextReaders = row.sensitivity === 'restricted' ? [] : (INTERNAL_MEDIA_READERS[row.owner_context_type] ?? []);
    if (!allowed && contextReaders.some((p) => this.authz.hasAnywhere(actor, p))) {
      // City-scoped staff (e.g. a QC reviewer for one city) see only photos of cars in their city.
      const cityId = await this.contextCityId(row.id, row.owner_context_type);
      allowed = contextReaders.some((p) => this.authz.can(actor, p, cityId ? { cityId } : {}));
    }
    if (!allowed) throw Errors.notFound('Media');
    if (row.sensitivity === 'restricted' && !isOwner) {
      await this.db.insertInto('media.media_access_log').values({ media_id: row.id, user_id: actor.userId, purpose: 'download' }).execute();
    }
    const url = await this.storage.presignDownload(row.bucket, row.object_key, DOWNLOAD_TTL_SECONDS);
    return { url, expires_at: new Date(Date.now() + DOWNLOAD_TTL_SECONDS * 1000).toISOString() };
  }

  /** City of the seller case an inspection or submission photo belongs to (null if not attached yet). */
  private async contextCityId(mediaId: string, contextType: string): Promise<string | null> {
    if (contextType === 'inspection') {
      const r = await this.db
        .selectFrom('inspection.inspection_media as im')
        .innerJoin('inspection.inspections as i', 'i.id', 'im.inspection_id')
        .innerJoin('inspection.inspection_jobs as j', 'j.id', 'i.job_id')
        .innerJoin('acquisition.acquisition_cases as c', 'c.id', 'j.case_id')
        .select('c.city_id')
        .where('im.media_id', '=', mediaId)
        .executeTakeFirst();
      return r?.city_id ?? null;
    }
    if (contextType === 'case_submission') {
      const r = await this.db
        .selectFrom('acquisition.case_submissions as s')
        .innerJoin('acquisition.acquisition_cases as c', 'c.id', 's.case_id')
        .select('c.city_id')
        .where(sql<boolean>`s.media_ids @> array[${mediaId}]::uuid[]`)
        .executeTakeFirst();
      return r?.city_id ?? null;
    }
    return null;
  }

  /** Validates that media ids belong to the actor, are uploaded and have the expected context. */
  async assertUsable(db: DbOrTrx, actor: Actor, ids: string[], contextType: string): Promise<void> {
    if (ids.length === 0) return;
    const rows = await db
      .selectFrom('media.media_objects')
      .select(['id', 'uploaded_by', 'status', 'owner_context_type'])
      .where('id', 'in', ids)
      .execute();
    for (const id of ids) {
      const r = rows.find((x) => x.id === id);
      if (!r || r.uploaded_by !== actor.userId) throw Errors.validation(`Media ${id} not found`);
      if (r.status !== 'uploaded' && r.status !== 'processed') throw Errors.validation(`Media ${id} has not finished uploading`);
      if (r.owner_context_type !== contextType) throw Errors.validation(`Media ${id} was uploaded for a different purpose`);
    }
  }

  async attach(db: DbOrTrx, ids: string[], contextId: string): Promise<void> {
    if (ids.length === 0) return;
    await db.updateTable('media.media_objects').set({ owner_context_id: contextId }).where('id', 'in', ids).execute();
  }

  private async getOwned(actor: Actor, mediaId: string): Promise<MediaRow> {
    const row = await this.db.selectFrom('media.media_objects').selectAll().where('id', '=', mediaId).executeTakeFirst();
    if (!row || row.uploaded_by !== actor.userId) throw Errors.notFound('Media');
    return row;
  }

  private toView(r: MediaRow): MediaView {
    return { id: r.id, mime: r.mime, bytes: r.bytes, status: r.status, context_type: r.owner_context_type, created_at: r.created_at.toISOString() };
  }
}

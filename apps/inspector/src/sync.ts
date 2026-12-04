/**
 * Sync engine: pushes the mutation queue in order, uploads photos (slot → PUT → complete →
 * ATTACH_MEDIA), and pulls jobs/templates. Safe to run repeatedly: every step is idempotent on
 * the server (client ids), and the local queue survives app restarts.
 */
import * as Crypto from 'expo-crypto';
import * as FileSystem from 'expo-file-system/legacy';
import { api, ApiError } from './api';
import {
  enqueue,
  hasLaterPendingMutations,
  hasUnattachedMedia,
  markMutation,
  mediaToProcess,
  pendingMutations,
  saveJobs,
  saveTemplates,
  updateMedia,
  uuid,
  addMedia,
  type JobView,
  type TemplateView,
} from './store';

const MAX_BACKOFF_MS = 10 * 60_000;
const backoff = (attempts: number) => Math.min(MAX_BACKOFF_MS, 5_000 * 2 ** attempts) * (0.75 + Math.random() * 0.5);

export interface SyncReport {
  ok: boolean;
  error?: string;
  at: string;
}

let running: Promise<SyncReport> | null = null;

/** Runs one full sync pass (deduplicated if already running). */
export function syncNow(): Promise<SyncReport> {
  if (!running) running = runOnce().finally(() => (running = null));
  return running;
}

async function runOnce(): Promise<SyncReport> {
  try {
    await pushMutations();
    const attached = await processMedia();
    if (attached) await pushMutations();
    await pull();
    return { ok: true, at: new Date().toISOString() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), at: new Date().toISOString() };
  }
}

export async function pull(): Promise<void> {
  const res = await api<{ data: { device: { status: string }; jobs: JobView[]; templates: TemplateView[] } }>('/inspector/sync');
  saveTemplates(res.data.templates);
  saveJobs(res.data.jobs);
}

/**
 * Sends pending mutations in order, except that a SUBMIT is held back until it is the inspection's last
 * queued change and every photo is attached (photos taken offline are attached after Submit was pressed).
 */
async function pushMutations(): Promise<void> {
  for (;;) {
    const queue = pendingMutations(50);
    if (!queue.length) return;
    const batch = queue.filter(
      (m) => m.type !== 'SUBMIT_INSPECTION' || (!hasUnattachedMedia(m.inspection_id) && !hasLaterPendingMutations(m.inspection_id, m.seq)),
    );
    if (!batch.length) return;
    const res = await api<{ data: { results: MutationResult[] } }>('/inspector/sync/mutations', {
      method: 'POST',
      json: { mutations: batch.map((m) => JSON.parse(m.body)) },
    });
    let stop = false;
    for (const r of res.data.results) {
      if (r.status === 'applied' || r.status === 'duplicate') markMutation(r.client_mutation_id, 'sent');
      else if (r.code === 'RETRY_LATER' || r.code === 'NOT_PROCESSED') {
        markMutation(r.client_mutation_id, 'pending', r.code, r.message);
        stop = true;
      } else markMutation(r.client_mutation_id, 'rejected', r.code, describeRejection(r));
    }
    if (stop) return;
    // Loop: a SUBMIT held back above may now be the last change and go in the next batch.
  }
}

interface MutationResult {
  client_mutation_id: string;
  status: string;
  code?: string;
  message?: string;
  details?: unknown;
}

const ISSUE_TEXT: Record<string, string> = {
  CHECKIN_MISSING: 'check-in',
  IDENTITY_MISSING: 'registration seen on the car',
  ODOMETER_MISSING: 'odometer reading',
  TEST_DRIVE_MISSING: 'test drive (or a reason for skipping it)',
};

/** Turns the server's reasons (e.g. INSPECTION_INCOMPLETE details) into one line for the inspector. */
function describeRejection(r: MutationResult): string | undefined {
  if (!Array.isArray(r.details) || !r.details.length) return r.message;
  const items = (r.details as { code?: string; ref?: string }[]).map((d) => {
    const ref = d.ref?.replace(/_/g, ' ');
    switch (d.code) {
      case 'SHOT_MISSING':
        return `photo: ${ref}`;
      case 'ITEM_PHOTO_MISSING':
      case 'DAMAGE_PHOTO_MISSING':
        return `close-up photo: ${ref}`;
      case 'ANSWER_MISSING':
        return `checklist: ${ref}`;
      case 'TYRE_MISSING':
        return `tyre reading: ${ref}`;
      default:
        return (d.code && ISSUE_TEXT[d.code]) ?? [d.code?.toLowerCase().replace(/_/g, ' '), ref].filter(Boolean).join(': ');
    }
  });
  return `${r.message ?? 'Not accepted'}. Missing: ${items.join(', ')}`;
}

/** Upload pipeline. Returns true when new ATTACH_MEDIA mutations were queued. */
async function processMedia(): Promise<boolean> {
  let attached = false;
  for (const m of mediaToProcess()) {
    try {
      if (m.state === 'local' || m.state === 'slotted') {
        const slot = await api<{ data: { status: string; upload: { url: string; headers: Record<string, string> } | null } }>('/media/upload-slots', {
          method: 'POST',
          json: { client_media_id: m.id, context_type: 'inspection', mime: m.mime, bytes: m.bytes, sha256: m.sha256 },
        });
        updateMedia(m.id, { state: 'slotted' });
        if (!m.attach_queued) {
          // The server now knows the photo; it can be attached even before the bytes arrive.
          enqueue(m.inspection_id, 'ATTACH_MEDIA', { inspection_id: m.inspection_id, media_id: m.id, ...JSON.parse(m.target), captured_at: m.captured_at, ...(m.lat !== null ? { lat: m.lat, lng: m.lng } : {}) });
          updateMedia(m.id, { attach_queued: 1 });
          attached = true;
        }
        if (slot.data.upload) {
          const up = await FileSystem.uploadAsync(slot.data.upload.url, m.file_uri, {
            httpMethod: 'PUT',
            uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
            headers: slot.data.upload.headers,
          });
          if (up.status < 200 || up.status >= 300) throw new Error(`Upload failed (${up.status})`);
        }
        await api(`/media/${m.id}/complete`, { method: 'POST' });
        updateMedia(m.id, { state: 'uploaded', last_error: null });
      } else if (!m.attach_queued) {
        enqueue(m.inspection_id, 'ATTACH_MEDIA', { inspection_id: m.inspection_id, media_id: m.id, ...JSON.parse(m.target), captured_at: m.captured_at });
        updateMedia(m.id, { attach_queued: 1 });
        attached = true;
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) throw err; // offline: stop the pass
      updateMedia(m.id, { last_error: (err as Error).message, next_attempt_at: Date.now() + backoff(m.attempts), bumpAttempts: true });
    }
  }
  return attached;
}

// ---------------------------------------------------------------- capture helpers
function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Moves a freshly taken photo into the app's document directory (never purged by the OS),
 * hashes it and queues it for upload. Returns the media id.
 */
export async function storePhoto(
  inspectionId: string,
  tempUri: string,
  target: { shot_code: string } | { item_code: string } | { damage_id: string },
  location: { lat: number; lng: number } | null,
): Promise<string> {
  const id = uuid();
  const dir = `${FileSystem.documentDirectory}inspections/${inspectionId}/`;
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  const fileUri = `${dir}${id}.jpg`;
  await FileSystem.copyAsync({ from: tempUri, to: fileUri });
  const b64 = await FileSystem.readAsStringAsync(fileUri, { encoding: FileSystem.EncodingType.Base64 });
  const bytes = base64ToBytes(b64);
  const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes);
  const sha256 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  addMedia({
    id,
    inspection_id: inspectionId,
    file_uri: fileUri,
    mime: 'image/jpeg',
    bytes: bytes.length,
    sha256,
    target: JSON.stringify(target),
    captured_at: new Date().toISOString(),
    lat: location?.lat ?? null,
    lng: location?.lng ?? null,
  });
  return id;
}

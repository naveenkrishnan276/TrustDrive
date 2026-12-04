/**
 * On-device store (SQLite). Everything the inspector does is written here first, so nothing is lost
 * when the network or the app goes away. See docs/architecture/04-inspection-qc-offline.md §6.2.
 */
import * as Crypto from 'expo-crypto';
import * as SQLite from 'expo-sqlite';

export const db = SQLite.openDatabaseSync('trust-drive-inspector.db');

db.execSync(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS templates (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS inspections (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, template_id TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mutations (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    inspection_id TEXT NOT NULL,
    type TEXT NOT NULL,
    body TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',   -- pending | sent | rejected
    code TEXT, message TEXT, attempts INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS media (
    id TEXT PRIMARY KEY,
    inspection_id TEXT NOT NULL,
    file_uri TEXT NOT NULL,
    mime TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    target TEXT NOT NULL,                     -- {"shot_code"} | {"item_code"} | {"damage_id"}
    captured_at TEXT NOT NULL,
    lat REAL, lng REAL,
    state TEXT NOT NULL DEFAULT 'local',      -- local | slotted | uploaded
    attach_queued INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  );
`);

export const uuid = () => Crypto.randomUUID();

// ---------------------------------------------------------------- types mirrored from the API contracts
export type Severity = 'ok' | 'minor' | 'major' | 'na';
export interface TemplateView {
  id: string;
  code: string;
  version: number;
  sections: { code: string; label: string }[];
  items: { code: string; section: string; label: string; input_type: 'condition' | 'flag' | 'number' | 'text'; required: boolean; requires_photo_on: Severity[] }[];
  shots: { code: string; label: string; required: boolean }[];
}
export interface JobView {
  id: string;
  job_number: string;
  purpose: string;
  status: string;
  template_id: string;
  registration: string | null;
  address: string;
  scheduled_start: string;
  seller_first_name: string | null;
  inspection: { id: string; status: string } | null;
  reshoot: { target_type: 'shot' | 'item' | 'damage'; target_ref: string; reason_code: string }[];
}

/** Local working copy of an inspection (what the screens render). */
export interface LocalInspection {
  id: string;
  jobId: string;
  templateId: string;
  checkedIn: boolean;
  identity: { registration: string; vin: string; odometerKm: string };
  answers: Record<string, { answerId: string; severity: Severity | null; value: boolean | null }>;
  tyres: Record<string, string>;
  shots: Record<string, string>; // shot code → media id
  itemPhotos: Record<string, string>; // item code → media id
  notes: string;
  testDriveSkippedReason: string;
  submittedLocally: boolean;
}

// ---------------------------------------------------------------- meta
export function getMeta(key: string): string | null {
  return db.getFirstSync<{ value: string }>('SELECT value FROM meta WHERE key = ?', [key])?.value ?? null;
}
export function setMeta(key: string, value: string | null) {
  if (value === null) db.runSync('DELETE FROM meta WHERE key = ?', [key]);
  else db.runSync('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
}

// ---------------------------------------------------------------- jobs & templates
export function saveJobs(jobs: JobView[]) {
  db.withTransactionSync(() => {
    db.runSync('DELETE FROM jobs');
    for (const j of jobs) db.runSync('INSERT INTO jobs (id, data) VALUES (?, ?)', [j.id, JSON.stringify(j)]);
  });
}
export function listJobs(): JobView[] {
  return db.getAllSync<{ data: string }>('SELECT data FROM jobs').map((r) => JSON.parse(r.data) as JobView);
}
export function getJob(id: string): JobView | null {
  const r = db.getFirstSync<{ data: string }>('SELECT data FROM jobs WHERE id = ?', [id]);
  return r ? (JSON.parse(r.data) as JobView) : null;
}
export function saveTemplates(templates: TemplateView[]) {
  for (const t of templates) {
    db.runSync('INSERT INTO templates (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data', [t.id, JSON.stringify(t)]);
  }
}
export function getTemplate(id: string): TemplateView | null {
  const r = db.getFirstSync<{ data: string }>('SELECT data FROM templates WHERE id = ?', [id]);
  return r ? (JSON.parse(r.data) as TemplateView) : null;
}

// ---------------------------------------------------------------- inspections
export function getInspectionForJob(jobId: string): LocalInspection | null {
  const r = db.getFirstSync<{ data: string }>('SELECT data FROM inspections WHERE job_id = ? ORDER BY rowid DESC LIMIT 1', [jobId]);
  return r ? (JSON.parse(r.data) as LocalInspection) : null;
}
export function saveInspection(i: LocalInspection) {
  db.runSync(
    'INSERT INTO inspections (id, job_id, template_id, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data',
    [i.id, i.jobId, i.templateId, JSON.stringify(i)],
  );
}

/** Creates the local inspection (or adopts the server's id after a reinstall) and queues START. */
export function startInspection(job: JobView): LocalInspection {
  const existing = getInspectionForJob(job.id);
  if (existing) return existing;
  const i: LocalInspection = {
    id: job.inspection?.id ?? uuid(),
    jobId: job.id,
    templateId: job.template_id,
    checkedIn: false,
    identity: { registration: job.registration ?? '', vin: '', odometerKm: '' },
    answers: {},
    tyres: {},
    shots: {},
    itemPhotos: {},
    notes: '',
    testDriveSkippedReason: '',
    submittedLocally: false,
  };
  db.withTransactionSync(() => {
    saveInspection(i);
    enqueue(i.id, 'START_INSPECTION', { inspection_id: i.id, job_id: job.id, template_id: job.template_id, started_at: new Date().toISOString() });
  });
  return i;
}

// ---------------------------------------------------------------- mutation queue
export function enqueue(inspectionId: string, type: string, payload: Record<string, unknown>) {
  const id = uuid();
  db.runSync('INSERT INTO mutations (id, inspection_id, type, body) VALUES (?, ?, ?, ?)', [id, inspectionId, type, JSON.stringify({ client_mutation_id: id, type, payload })]);
}

export interface QueuedMutation {
  seq: number;
  id: string;
  inspection_id: string;
  type: string;
  body: string;
  state: string;
  code: string | null;
  message: string | null;
  attempts: number;
}
export function pendingMutations(limit = 50): QueuedMutation[] {
  return db.getAllSync<QueuedMutation>("SELECT * FROM mutations WHERE state = 'pending' ORDER BY seq LIMIT ?", [limit]);
}
export function markMutation(id: string, state: 'sent' | 'rejected' | 'pending', code?: string | null, message?: string | null) {
  db.runSync('UPDATE mutations SET state = ?, code = ?, message = ?, attempts = attempts + 1 WHERE id = ?', [state, code ?? null, message ?? null, id]);
}
export function rejectedMutations(inspectionId: string): QueuedMutation[] {
  return db.getAllSync<QueuedMutation>("SELECT * FROM mutations WHERE state = 'rejected' AND inspection_id = ? ORDER BY seq DESC LIMIT 20", [inspectionId]);
}

// ---------------------------------------------------------------- media queue
export interface LocalMedia {
  id: string;
  inspection_id: string;
  file_uri: string;
  mime: string;
  bytes: number;
  sha256: string;
  target: string;
  captured_at: string;
  lat: number | null;
  lng: number | null;
  state: 'local' | 'slotted' | 'uploaded';
  attach_queued: number;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
}
export function addMedia(m: Omit<LocalMedia, 'state' | 'attach_queued' | 'attempts' | 'next_attempt_at' | 'last_error'>) {
  db.runSync(
    'INSERT INTO media (id, inspection_id, file_uri, mime, bytes, sha256, target, captured_at, lat, lng) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [m.id, m.inspection_id, m.file_uri, m.mime, m.bytes, m.sha256, m.target, m.captured_at, m.lat, m.lng],
  );
}
export function mediaToProcess(): LocalMedia[] {
  return db.getAllSync<LocalMedia>("SELECT * FROM media WHERE (state <> 'uploaded' OR attach_queued = 0) AND next_attempt_at <= ? ORDER BY captured_at", [Date.now()]);
}
export function updateMedia(id: string, patch: Partial<Pick<LocalMedia, 'state' | 'attach_queued' | 'last_error' | 'next_attempt_at'>> & { bumpAttempts?: boolean }) {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'bumpAttempts') continue;
    sets.push(`${k} = ?`);
    params.push(v as string | number | null);
  }
  if (patch.bumpAttempts) sets.push('attempts = attempts + 1');
  if (!sets.length) return;
  db.runSync(`UPDATE media SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
}
export function getMedia(id: string): LocalMedia | null {
  return db.getFirstSync<LocalMedia>('SELECT * FROM media WHERE id = ?', [id]);
}
/** True while some photo of the inspection has not yet been registered with the server. */
export function hasUnattachedMedia(inspectionId: string): boolean {
  return !!db.getFirstSync('SELECT 1 FROM media WHERE inspection_id = ? AND attach_queued = 0', [inspectionId]);
}

/**
 * True while the inspection has changes queued after this one. A SUBMIT must reach the server last:
 * photos attached while the phone was offline are queued after the SUBMIT the inspector already pressed.
 */
export function hasLaterPendingMutations(inspectionId: string, seq: number): boolean {
  return !!db.getFirstSync("SELECT 1 FROM mutations WHERE inspection_id = ? AND state = 'pending' AND seq > ?", [inspectionId, seq]);
}

/** The most recent submission of this inspection (null if never submitted). */
export function latestSubmit(inspectionId: string): QueuedMutation | null {
  return db.getFirstSync<QueuedMutation>("SELECT * FROM mutations WHERE inspection_id = ? AND type = 'SUBMIT_INSPECTION' ORDER BY seq DESC LIMIT 1", [inspectionId]) ?? null;
}

export interface SyncCounts {
  pendingMutations: number;
  rejected: number;
  photosWaiting: number;
}
export function syncCounts(inspectionId?: string): SyncCounts {
  const where = inspectionId ? ' AND inspection_id = ?' : '';
  const p = inspectionId ? [inspectionId] : [];
  return {
    pendingMutations: db.getFirstSync<{ n: number }>(`SELECT count(*) AS n FROM mutations WHERE state = 'pending'${where}`, p)?.n ?? 0,
    rejected: db.getFirstSync<{ n: number }>(`SELECT count(*) AS n FROM mutations WHERE state = 'rejected'${where}`, p)?.n ?? 0,
    photosWaiting: db.getFirstSync<{ n: number }>(`SELECT count(*) AS n FROM media WHERE state <> 'uploaded'${where}`, p)?.n ?? 0,
  };
}

/** Removes everything (sign-out / device revoked). Callers must upload first when possible. */
export function wipe() {
  db.execSync('DELETE FROM jobs; DELETE FROM templates; DELETE FROM inspections; DELETE FROM mutations; DELETE FROM media; DELETE FROM meta;');
}

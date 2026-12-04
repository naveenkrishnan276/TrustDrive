import { createHash, randomUUID } from 'node:crypto';
import type { SyncMutation, TemplateView } from '@trust-drive/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OutboxService } from '../platform/outbox.service';
import { bootApp, login, loginStaff, migratorQuery, randomPhone, randomRegistration, type Session, type TestApp } from './helpers';

// ------------------------------------------------------------------ fixtures
interface Inspector {
  session: Session;
  deviceId: string;
}

async function makeInspector(t: TestApp): Promise<Inspector> {
  const session = await loginStaff(t, 'inspector');
  const [d] = await migratorQuery<{ id: string }>(
    `insert into identity.staff_devices (user_id, device_fingerprint, platform, status, approved_at)
     values ($1, $2, 'android', 'approved', now()) returning id`,
    [session.userId, `fp-${randomUUID()}`],
  );
  return { session, deviceId: d!.id };
}

async function qualifiedCase(t: TestApp, ops: Session) {
  const seller = await login(t, randomPhone());
  const registration = randomRegistration();
  const created = await seller
    .auth(t.http.post('/v1/me/sell-requests'))
    .set('Idempotency-Key', randomUUID())
    .send({ registration, km_driven: 42000, city_slug: 'bengaluru' })
    .expect(201);
  const caseId = created.body.data.case_id as string;
  const q = await ops.auth(t.http.post(`/v1/ops/cases/${caseId}/qualify`)).send({ version: 1 }).expect(200);
  return { caseId, registration, caseVersion: q.body.data.version as number };
}

async function scheduleJob(t: TestApp, ops: Session, caseId: string, caseVersion: number, inspectorId?: string) {
  const res = await ops
    .auth(t.http.post(`/v1/ops/cases/${caseId}/evaluation-jobs`))
    .send({
      case_version: caseVersion,
      scheduled_start: new Date(Date.now() + 3600_000).toISOString(),
      address: '12 MG Road, Bengaluru',
      ...(inspectorId ? { assignee_id: inspectorId } : {}),
    })
    .expect(201);
  return res.body.data as { id: string; version: number; status: string };
}

const now = () => new Date().toISOString();
const mut = (type: SyncMutation['type'], payload: Record<string, unknown>) => ({ client_mutation_id: randomUUID(), type, payload }) as SyncMutation;

async function push(t: TestApp, ins: Inspector, mutations: SyncMutation[], deviceId = ins.deviceId) {
  const res = await ins.session.auth(t.http.post('/v1/inspector/sync/mutations')).set('X-Device-Id', deviceId).send({ mutations }).expect(200);
  return res.body.data.results as { client_mutation_id: string; status: string; code?: string; details?: unknown }[];
}

async function pull(t: TestApp, ins: Inspector) {
  const res = await ins.session.auth(t.http.get('/v1/inspector/sync')).set('X-Device-Id', ins.deviceId).expect(200);
  return res.body.data as { jobs: { id: string; template_id: string; inspection: { id: string; status: string } | null; reshoot: { target_type: string; target_ref: string }[] }[]; templates: TemplateView[] };
}

/** Requests an upload slot for an inspection photo. Returns the media id and a function that uploads + completes it. */
async function photoSlot(t: TestApp, ins: Inspector) {
  // JPEG start-of-image marker, then unique bytes (dev storage reports the type from the first bytes).
  const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`jpeg-${randomUUID()}`)]);
  const id = randomUUID();
  const slot = await ins.session
    .auth(t.http.post('/v1/media/upload-slots'))
    .send({ client_media_id: id, context_type: 'inspection', mime: 'image/jpeg', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
    .expect(200);
  const url = new URL(slot.body.data.upload.url);
  return {
    id,
    upload: async () => {
      await t.http.put(url.pathname + url.search).set('content-type', 'image/jpeg').send(bytes).expect(200);
      await ins.session.auth(t.http.post(`/v1/media/${id}/complete`)).expect(200);
    },
  };
}

/** Builds every mutation a complete inspection needs (all "ok"), with photo slots created but NOT uploaded. */
async function fullCapture(t: TestApp, ins: Inspector, jobId: string, template: TemplateView, registration: string) {
  const inspectionId = randomUUID();
  const mutations: SyncMutation[] = [
    mut('START_INSPECTION', { inspection_id: inspectionId, job_id: jobId, template_id: template.id, started_at: now() }),
    mut('CHECK_IN', { inspection_id: inspectionId, at: now(), lat: 12.97, lng: 77.59, accuracy_m: 8 }),
    mut('SET_IDENTITY', { inspection_id: inspectionId, registration_seen: registration, odometer_km: 42100 }),
  ];
  for (const item of template.items) {
    const answer =
      item.input_type === 'flag'
        ? { severity: null, value: false }
        : item.input_type === 'condition'
          ? { severity: 'ok' }
          : { value: 'n/a' };
    mutations.push(mut('UPSERT_ANSWER', { inspection_id: inspectionId, answer_id: randomUUID(), item_code: item.code, ...answer, updated_at: now() }));
  }
  for (const position of ['fl', 'fr', 'rl', 'rr']) mutations.push(mut('UPSERT_TYRE', { inspection_id: inspectionId, position, tread_mm: 6.5 }));
  const uploads: (() => Promise<void>)[] = [];
  const shotMedia: Record<string, string> = {};
  for (const shot of template.shots.filter((s) => s.required)) {
    const p = await photoSlot(t, ins);
    uploads.push(p.upload);
    shotMedia[shot.code] = p.id;
    mutations.push(mut('ATTACH_MEDIA', { inspection_id: inspectionId, media_id: p.id, shot_code: shot.code, captured_at: now() }));
  }
  return { inspectionId, mutations, uploads, shotMedia };
}

async function drainOutbox(t: TestApp) {
  const outbox = t.app.get(OutboxService);
  while ((await outbox.dispatchBatch(t.db)) > 0) {
    /* drain */
  }
}

/** Case → job → captured, uploaded and submitted inspection. */
async function submittedInspection(t: TestApp, ops: Session) {
  const ins = await makeInspector(t);
  const c = await qualifiedCase(t, ops);
  const job = await scheduleJob(t, ops, c.caseId, c.caseVersion, ins.session.userId);
  const { templates } = await pull(t, ins);
  const cap = await fullCapture(t, ins, job.id, templates[0]!, c.registration);
  for (const u of cap.uploads) await u();
  const results = await push(t, ins, [...cap.mutations, mut('SUBMIT_INSPECTION', { inspection_id: cap.inspectionId, submitted_at: now() })]);
  expect(results.every((r) => r.status === 'applied')).toBe(true);
  return { ins, c, job, cap, template: templates[0]! };
}

// ------------------------------------------------------------------ tests
describe('inspection & QC (Phase 2)', () => {
  let t: TestApp;
  let ops: Session;
  beforeAll(async () => {
    t = await bootApp();
    ops = await loginStaff(t, 'ops');
  });
  afterAll(async () => {
    await t.close();
  });

  it('schedules an evaluation: case moves to evaluation_scheduled; one active job per case; only inspectors can be assigned', async () => {
    const c = await qualifiedCase(t, ops);
    const job = await scheduleJob(t, ops, c.caseId, c.caseVersion);
    expect(job.status).toBe('unassigned');
    const [row] = await migratorQuery<{ status: string }>(`select status from acquisition.acquisition_cases where id = $1`, [c.caseId]);
    expect(row!.status).toBe('evaluation_scheduled');

    const detail = await ops.auth(t.http.get(`/v1/ops/cases/${c.caseId}`)).expect(200);
    const dup = await ops
      .auth(t.http.post(`/v1/ops/cases/${c.caseId}/evaluation-jobs`))
      .send({ case_version: detail.body.data.version, scheduled_start: new Date(Date.now() + 7200_000).toISOString(), address: 'Somewhere 123' })
      .expect(409);
    expect(dup.body.error.code).toBe('INVALID_TRANSITION');

    const notInspector = await login(t, randomPhone());
    await ops.auth(t.http.post(`/v1/ops/inspection-jobs/${job.id}/assign`)).send({ version: job.version, inspector_id: notInspector.userId }).expect(422);
    const ins = await makeInspector(t);
    const assigned = await ops.auth(t.http.post(`/v1/ops/inspection-jobs/${job.id}/assign`)).send({ version: job.version, inspector_id: ins.session.userId }).expect(200);
    expect(assigned.body.data.status).toBe('assigned');
    const inspectors = await ops.auth(t.http.get('/v1/ops/inspectors')).expect(200);
    expect(inspectors.body.data.some((i: { id: string }) => i.id === ins.session.userId)).toBe(true);
  });

  it('requires an approved device for sync', async () => {
    const s = await loginStaff(t, 'inspector');
    const none = await s.auth(t.http.get('/v1/inspector/sync')).expect(403);
    expect(none.body.error.code).toBe('DEVICE_NOT_APPROVED');
    const reg = await s.auth(t.http.post('/v1/inspector/devices')).send({ device_fingerprint: `fp-${randomUUID()}`, platform: 'android' }).expect(201);
    const pending = await s.auth(t.http.get('/v1/inspector/sync')).set('X-Device-Id', reg.body.data.id).expect(200);
    expect(pending.body.data.device.status).toBe('pending');
    expect(pending.body.data.jobs).toEqual([]);
    const write = await s
      .auth(t.http.post('/v1/inspector/sync/mutations'))
      .set('X-Device-Id', reg.body.data.id)
      .send({ mutations: [mut('CHECK_IN', { inspection_id: randomUUID(), at: now(), lat: 1, lng: 1, accuracy_m: 1 })] })
      .expect(403);
    expect(write.body.error.code).toBe('DEVICE_NOT_APPROVED');
    const customer = await login(t, randomPhone(), 'mobile');
    await customer.auth(t.http.get('/v1/inspector/sync')).set('X-Device-Id', reg.body.data.id).expect(403);
  });

  it('offline flow: submit before photos upload → pending; uploads complete → QC → approved report → case evaluated', async () => {
    const ins = await makeInspector(t);
    const c = await qualifiedCase(t, ops);
    const job = await scheduleJob(t, ops, c.caseId, c.caseVersion, ins.session.userId);
    const p = await pull(t, ins);
    expect(p.jobs.map((j) => j.id)).toContain(job.id);
    const template = p.templates.find((x) => x.id === p.jobs[0]!.template_id)!;
    expect(template.shots.length).toBeGreaterThan(10);

    const cap = await fullCapture(t, ins, job.id, template, c.registration);
    const results = await push(t, ins, [...cap.mutations, mut('SUBMIT_INSPECTION', { inspection_id: cap.inspectionId, submitted_at: now() })]);
    expect(results.filter((r) => r.status !== 'applied')).toEqual([]);
    let [i] = await migratorQuery<{ status: string }>(`select status from inspection.inspections where id = $1`, [cap.inspectionId]);
    expect(i!.status).toBe('submitted_pending_media');

    for (const u of cap.uploads) await u();
    await drainOutbox(t);
    [i] = await migratorQuery<{ status: string }>(`select status from inspection.inspections where id = $1`, [cap.inspectionId]);
    expect(i!.status).toBe('submitted');

    const qc = await loginStaff(t, 'qc_reviewer');
    const queue = await qc.auth(t.http.get('/v1/ops/qc/queue')).expect(200);
    expect(queue.body.data.some((q: { inspection_id: string }) => q.inspection_id === cap.inspectionId)).toBe(true);
    const claimed = await qc.auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/claim`)).expect(200);
    expect(claimed.body.data.status).toBe('in_qc');
    expect(claimed.body.data.media.length).toBe(Object.keys(cap.shotMedia).length);

    // QC can open the photos. They are internal media: readable by staff who work with inspections in the
    // car's city, not by other users and not by a QC reviewer scoped to another city.
    const photo = Object.values(cap.shotMedia)[0]!;
    const link = await qc.auth(t.http.get(`/v1/media/${photo}/url`)).expect(200);
    expect(link.body.data.url).toContain('/v1/dev-storage/');
    const file = new URL(link.body.data.url);
    const download = await t.http.get(file.pathname + file.search).expect(200);
    expect(download.headers['content-type']).toBe('image/jpeg'); // the API sends nosniff: browsers need the type
    await (await login(t, randomPhone())).auth(t.http.get(`/v1/media/${photo}/url`)).expect(404);
    const [caseCity] = await migratorQuery<{ city_id: string }>(`select city_id from acquisition.acquisition_cases where id = $1`, [c.caseId]);
    const [otherCity] = await migratorQuery<{ id: string }>(`select id from vehicle.cities where id <> $1 limit 1`, [caseCity!.city_id]);
    await (await loginStaff(t, 'qc_reviewer', { type: 'city', id: caseCity!.city_id })).auth(t.http.get(`/v1/media/${photo}/url`)).expect(200);
    await (await loginStaff(t, 'qc_reviewer', { type: 'city', id: otherCity!.id })).auth(t.http.get(`/v1/media/${photo}/url`)).expect(404);

    // A second reviewer cannot take it while the lease is active.
    const qc2 = await loginStaff(t, 'qc_reviewer');
    const held = await qc2.auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/claim`)).expect(409);
    expect(held.body.error.code).toBe('QC_LEASE_HELD');

    const decision = await qc
      .auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/decision`))
      .send({ version: claimed.body.data.version, outcome: 'approved' })
      .expect(200);
    expect(decision.body.data.status).toBe('approved');
    const report = await qc.auth(t.http.get(`/v1/ops/inspection-reports/${decision.body.data.report_id}`)).expect(200);
    expect(report.body.data.overall_score).toBe(10);
    expect(report.body.data.retail_eligible).toBe(true);
    expect(report.body.data.version).toBe(1);

    const [caseRow] = await migratorQuery<{ status: string }>(`select status from acquisition.acquisition_cases where id = $1`, [c.caseId]);
    expect(caseRow!.status).toBe('evaluated');
    const odo = await migratorQuery<{ km: number; source: string }>(
      `select km, source from vehicle.vehicle_odometer_readings r join inspection.inspection_jobs j on j.vehicle_id = r.vehicle_id where j.id = $1 order by recorded_at`,
      [job.id],
    );
    expect(odo.map((o) => o.source)).toEqual(['seller', 'inspection']);
    const evaluation = await ops.auth(t.http.get(`/v1/ops/cases/${c.caseId}/evaluation`)).expect(200);
    expect(evaluation.body.data.report.id).toBe(decision.body.data.report_id);
    expect(evaluation.body.data.job.status).toBe('approved');

    // Approved inspections are read-only for the device.
    const late = await push(t, ins, [mut('SET_NOTES', { inspection_id: cap.inspectionId, notes: 'late edit' })]);
    expect(late[0]!.status).toBe('rejected');
  });

  it('replayed mutations are reported as duplicates; a reused id with different content is rejected', async () => {
    const ins = await makeInspector(t);
    const c = await qualifiedCase(t, ops);
    const job = await scheduleJob(t, ops, c.caseId, c.caseVersion, ins.session.userId);
    const { templates } = await pull(t, ins);
    const inspectionId = randomUUID();
    const start = mut('START_INSPECTION', { inspection_id: inspectionId, job_id: job.id, template_id: templates[0]!.id, started_at: now() });
    const checkin = mut('CHECK_IN', { inspection_id: inspectionId, at: now(), lat: 12.9, lng: 77.6, accuracy_m: 5 });
    expect((await push(t, ins, [start, checkin])).map((r) => r.status)).toEqual(['applied', 'applied']);
    expect((await push(t, ins, [start, checkin])).map((r) => r.status)).toEqual(['duplicate', 'duplicate']);
    const tampered = await push(t, ins, [{ ...checkin, payload: { ...checkin.payload, lat: 1 } } as SyncMutation]);
    expect(tampered[0]).toMatchObject({ status: 'rejected', code: 'IDEMPOTENCY_MISMATCH' });
    const rows = await migratorQuery(`select 1 from inspection.inspections where job_id = $1`, [job.id]);
    expect(rows).toHaveLength(1);
  });

  it('refuses incomplete submissions with the list of what is missing', async () => {
    const ins = await makeInspector(t);
    const c = await qualifiedCase(t, ops);
    const job = await scheduleJob(t, ops, c.caseId, c.caseVersion, ins.session.userId);
    const { templates } = await pull(t, ins);
    const inspectionId = randomUUID();
    const r = await push(t, ins, [
      mut('START_INSPECTION', { inspection_id: inspectionId, job_id: job.id, template_id: templates[0]!.id, started_at: now() }),
      mut('SUBMIT_INSPECTION', { inspection_id: inspectionId, submitted_at: now() }),
    ]);
    expect(r[1]).toMatchObject({ status: 'rejected', code: 'INSPECTION_INCOMPLETE' });
    const codes = (r[1]!.details as { code: string }[]).map((x) => x.code);
    expect(codes).toEqual(expect.arrayContaining(['CHECKIN_MISSING', 'ODOMETER_MISSING', 'ANSWER_MISSING', 'SHOT_MISSING', 'TYRE_MISSING']));
  });

  it('last write wins by device time: an older edit arriving late does not overwrite a newer one', async () => {
    const ins = await makeInspector(t);
    const c = await qualifiedCase(t, ops);
    const job = await scheduleJob(t, ops, c.caseId, c.caseVersion, ins.session.userId);
    const { templates } = await pull(t, ins);
    const inspectionId = randomUUID();
    const answer = (severity: string, at: number) =>
      mut('UPSERT_ANSWER', { inspection_id: inspectionId, answer_id: randomUUID(), item_code: 'battery', severity, updated_at: new Date(at).toISOString() });
    await push(t, ins, [
      mut('START_INSPECTION', { inspection_id: inspectionId, job_id: job.id, template_id: templates[0]!.id, started_at: now() }),
      answer('major', Date.now()),
      answer('ok', Date.now() - 60_000), // older edit synced later
    ]);
    const [a] = await migratorQuery<{ severity: string }>(
      `select a.severity from inspection.inspection_answers a join inspection.checklist_items i on i.id = a.item_id where a.inspection_id = $1 and i.code = 'battery'`,
      [inspectionId],
    );
    expect(a!.severity).toBe('major');
  });

  it('another device cannot write to a leased job; cancelled jobs quarantine late data instead of dropping it', async () => {
    const ins = await makeInspector(t);
    const [other] = await migratorQuery<{ id: string }>(
      `insert into identity.staff_devices (user_id, device_fingerprint, platform, status) values ($1, $2, 'ios', 'approved') returning id`,
      [ins.session.userId, `fp-${randomUUID()}`],
    );
    const c = await qualifiedCase(t, ops);
    const job = await scheduleJob(t, ops, c.caseId, c.caseVersion, ins.session.userId);
    const { templates } = await pull(t, ins);
    const inspectionId = randomUUID();
    await push(t, ins, [mut('START_INSPECTION', { inspection_id: inspectionId, job_id: job.id, template_id: templates[0]!.id, started_at: now() })]);

    const fromOther = await push(t, ins, [mut('SET_NOTES', { inspection_id: inspectionId, notes: 'from tablet' })], other!.id);
    expect(fromOther[0]).toMatchObject({ status: 'rejected', code: 'LEASE_HELD_BY_OTHER_DEVICE' });

    const current = await ops.auth(t.http.get(`/v1/ops/inspection-jobs/${job.id}`)).expect(200);
    await ops.auth(t.http.post(`/v1/ops/inspection-jobs/${job.id}/cancel`)).send({ version: current.body.data.version, reason: 'Seller rescheduled' }).expect(200);
    const late = await push(t, ins, [mut('SET_NOTES', { inspection_id: inspectionId, notes: 'written offline before cancel' })]);
    expect(late[0]).toMatchObject({ status: 'rejected', code: 'JOB_NOT_ACTIVE' });
    const q = await migratorQuery<{ reason: string }>(`select reason from inspection.inspection_quarantine where inspection_id = $1 order by created_at`, [inspectionId]);
    expect(q.map((x) => x.reason)).toEqual(['LEASE_HELD_BY_OTHER_DEVICE', 'JOB_NOT_ACTIVE']);
  });

  it('QC reshoot reopens only the targeted shot; resubmission goes back to QC', async () => {
    const { ins, cap } = await submittedInspection(t, ops);
    const qc = await loginStaff(t, 'qc_reviewer');
    const claimed = await qc.auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/claim`)).expect(200);
    await qc
      .auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/decision`))
      .send({ version: claimed.body.data.version, outcome: 'reshoot', findings: [{ target_type: 'shot', target_ref: 'front', finding: 'reshoot', reason_code: 'blurry' }] })
      .expect(200);

    const p = await pull(t, ins);
    const job = p.jobs.find((j) => j.inspection?.id === cap.inspectionId)!;
    expect(job.inspection!.status).toBe('reshoot_requested');
    expect(job.reshoot).toEqual([{ target_type: 'shot', target_ref: 'front', reason_code: 'blurry' }]);

    const locked = await push(t, ins, [mut('UPSERT_ANSWER', { inspection_id: cap.inspectionId, answer_id: randomUUID(), item_code: 'battery', severity: 'major', updated_at: now() })]);
    expect(locked[0]).toMatchObject({ status: 'rejected', code: 'ITEM_LOCKED' });

    const photo = await photoSlot(t, ins);
    await photo.upload();
    const resub = await push(t, ins, [
      mut('ATTACH_MEDIA', { inspection_id: cap.inspectionId, media_id: photo.id, shot_code: 'front', captured_at: now() }),
      mut('SUBMIT_INSPECTION', { inspection_id: cap.inspectionId, submitted_at: now() }),
    ]);
    expect(resub.map((r) => r.status)).toEqual(['applied', 'applied']);
    const again = await qc.auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/claim`)).expect(200);
    expect(again.body.data.open_findings).toEqual([]);
    await qc.auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/decision`)).send({ version: again.body.data.version, outcome: 'approved' }).expect(200);
  });

  it('QC adjustments change the report score but keep the original answer on record', async () => {
    const { cap } = await submittedInspection(t, ops);
    const qc = await loginStaff(t, 'qc_lead');
    const claimed = await qc.auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/claim`)).expect(200);
    const d = await qc
      .auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/decision`))
      .send({
        version: claimed.body.data.version,
        outcome: 'approved',
        findings: [{ target_type: 'item', target_ref: 'engine_condition', finding: 'adjust', reason_code: 'incorrect_assessment', adjusted_severity: 'major' }],
      })
      .expect(200);
    const report = await qc.auth(t.http.get(`/v1/ops/inspection-reports/${d.body.data.report_id}`)).expect(200);
    const core = report.body.data.section_scores.find((s: { code: string }) => s.code === 'core');
    expect(core.score).toBe(5.5); // 10 − 1.5 × 3
    expect(report.body.data.retail_eligible).toBe(false);
    expect(report.body.data.internal.adjustments[0]).toMatchObject({ target_ref: 'engine_condition', original_value: 'ok', adjusted_value: 'major' });
    const [ans] = await migratorQuery<{ severity: string }>(
      `select a.severity from inspection.inspection_answers a join inspection.checklist_items i on i.id = a.item_id where a.inspection_id = $1 and i.code = 'engine_condition'`,
      [cap.inspectionId],
    );
    expect(ans!.severity).toBe('ok'); // inspector's data untouched
  });

  it('four-eyes: an inspector cannot review their own inspection', async () => {
    const { ins, cap } = await submittedInspection(t, ops);
    await migratorQuery(
      `insert into identity.role_assignments (user_id, role_id, scope_type) select $1, id, 'global' from identity.roles where code = 'qc_reviewer'`,
      [ins.session.userId],
    );
    const res = await ins.session.auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/claim`)).expect(403);
    expect(res.body.error.code).toBe('FOUR_EYES_VIOLATION');
  });

  it('QC rejection cancels the job and creates an unassigned reinspection job; its approval evaluates the case', async () => {
    const { c, job, cap } = await submittedInspection(t, ops);
    const qc = await loginStaff(t, 'qc_reviewer');
    const claimed = await qc.auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/claim`)).expect(200);
    await qc
      .auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/decision`))
      .send({ version: claimed.body.data.version, outcome: 'rejected' })
      .expect(422); // notes required
    const d = await qc
      .auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/decision`))
      .send({ version: claimed.body.data.version, outcome: 'rejected', notes: 'Photos are of a different car' })
      .expect(200);
    const re = await ops.auth(t.http.get(`/v1/ops/inspection-jobs/${d.body.data.reinspection_job_id}`)).expect(200);
    expect(re.body.data).toMatchObject({ purpose: 'reinspection', status: 'unassigned', case_id: c.caseId });
    const old = await ops.auth(t.http.get(`/v1/ops/inspection-jobs/${job.id}`)).expect(200);
    expect(old.body.data.status).toBe('cancelled');

    // Reinspection by another inspector, approved → case evaluated, report v1 for this vehicle.
    const ins2 = await makeInspector(t);
    await ops.auth(t.http.post(`/v1/ops/inspection-jobs/${re.body.data.id}/assign`)).send({ version: re.body.data.version, inspector_id: ins2.session.userId }).expect(200);
    const { templates } = await pull(t, ins2);
    const cap2 = await fullCapture(t, ins2, re.body.data.id, templates[0]!, c.registration);
    for (const u of cap2.uploads) await u();
    await push(t, ins2, [...cap2.mutations, mut('SUBMIT_INSPECTION', { inspection_id: cap2.inspectionId, submitted_at: now() })]);
    const claim2 = await qc.auth(t.http.post(`/v1/ops/inspections/${cap2.inspectionId}/qc/claim`)).expect(200);
    await qc.auth(t.http.post(`/v1/ops/inspections/${cap2.inspectionId}/qc/decision`)).send({ version: claim2.body.data.version, outcome: 'approved' }).expect(200);
    const [caseRow] = await migratorQuery<{ status: string }>(`select status from acquisition.acquisition_cases where id = $1`, [c.caseId]);
    expect(caseRow!.status).toBe('evaluated');
  });

  it('flags identity mismatches and odometer readings lower than history', async () => {
    const ins = await makeInspector(t);
    const c = await qualifiedCase(t, ops); // seller said 42,000 km
    const job = await scheduleJob(t, ops, c.caseId, c.caseVersion, ins.session.userId);
    const { templates } = await pull(t, ins);
    const inspectionId = randomUUID();
    await push(t, ins, [
      mut('START_INSPECTION', { inspection_id: inspectionId, job_id: job.id, template_id: templates[0]!.id, started_at: now() }),
      mut('SET_IDENTITY', { inspection_id: inspectionId, registration_seen: 'KA01AB0001', odometer_km: 30000 }),
    ]);
    const [i] = await migratorQuery<{ flags: string[] }>(`select flags from inspection.inspections where id = $1`, [inspectionId]);
    expect(i!.flags.sort()).toEqual(['identity_mismatch', 'odometer_lower_than_history']);
  });

  it('inspection history tables are append-only for the app role', async () => {
    const { cap } = await submittedInspection(t, ops);
    const qc = await loginStaff(t, 'qc_reviewer');
    const claimed = await qc.auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/claim`)).expect(200);
    await qc.auth(t.http.post(`/v1/ops/inspections/${cap.inspectionId}/qc/decision`)).send({ version: claimed.body.data.version, outcome: 'approved' }).expect(200);
    const pg = await import('pg');
    const client = new pg.default.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await client.connect();
    try {
      await expect(client.query(`update inspection.inspection_reports set overall_score = 10`)).rejects.toThrow(/permission denied/);
      await expect(client.query(`delete from inspection.qc_reviews`)).rejects.toThrow(/permission denied/);
    } finally {
      await client.end();
    }
  });
});

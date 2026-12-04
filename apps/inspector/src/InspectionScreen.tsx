/**
 * Inspection capture screen. Every change is saved to the phone first (SQLite + queued mutation);
 * the sync engine sends it when there is network. See docs/architecture/04-inspection-qc-offline.md §2.
 */
import * as Location from 'expo-location';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Image, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { CameraModal } from './CameraModal';
import {
  enqueue,
  getMedia,
  getTemplate,
  latestSubmit,
  rejectedMutations,
  saveInspection,
  startInspection,
  syncCounts,
  uuid,
  type JobView,
  type LocalInspection,
  type Severity,
} from './store';
import { storePhoto, syncNow } from './sync';
import { Button, Card, Chip, colors, styles } from './ui';

const SEVERITY_OPTIONS: { value: Severity; label: string; tone: 'green' | 'amber' | 'red' | 'grey' }[] = [
  { value: 'ok', label: 'OK', tone: 'green' },
  { value: 'minor', label: 'Minor', tone: 'amber' },
  { value: 'major', label: 'Major', tone: 'red' },
  { value: 'na', label: 'N/A', tone: 'grey' },
];
const TYRES: { code: string; label: string }[] = [
  { code: 'fl', label: 'Front left' },
  { code: 'fr', label: 'Front right' },
  { code: 'rl', label: 'Rear left' },
  { code: 'rr', label: 'Rear right' },
  { code: 'spare', label: 'Spare (optional)' },
];

type CameraTarget = { kind: 'shot'; code: string; label: string } | { kind: 'item'; code: string; label: string };

export function InspectionScreen({ job, onBack }: { job: JobView; onBack: () => void }) {
  const template = useMemo(() => getTemplate(job.template_id), [job.template_id]);
  const [insp, setInsp] = useState<LocalInspection>(() => startInspection(job));
  const [camera, setCamera] = useState<CameraTarget | null>(null);
  const [counts, setCounts] = useState(() => syncCounts(insp.id));
  const [problems, setProblems] = useState(() => rejectedMutations(insp.id));

  // Reshoot mode: only the targets QC reopened can change.
  const reshoot = useMemo(() => new Set(job.reshoot.map((r) => `${r.target_type}:${r.target_ref}`)), [job.reshoot]);
  const reshootMode = job.inspection?.status === 'reshoot_requested';
  const locked = (type: 'shot' | 'item' | 'section', ref = '') => (reshootMode ? type === 'section' || !reshoot.has(`${type}:${ref}`) : insp.submittedLocally || job.status === 'submitted');

  const [submitRejection, setSubmitRejection] = useState<string | null>(null);
  const refreshCounts = useCallback(() => {
    setCounts(syncCounts(insp.id));
    const last = latestSubmit(insp.id);
    // Older refused submissions are history once a newer one exists; show only the latest.
    setProblems(rejectedMutations(insp.id).filter((p) => p.type !== 'SUBMIT_INSPECTION' || p.id === last?.id));
    const refused = last?.state === 'rejected' ? (last.message ?? last.code ?? 'Not accepted') : null;
    setSubmitRejection(refused);
    // The server refused the submission: unlock the form so the inspector can fix it and submit again.
    if (refused) {
      setInsp((prev) => {
        if (!prev.submittedLocally) return prev;
        const next = { ...prev, submittedLocally: false };
        saveInspection(next);
        return next;
      });
    }
  }, [insp.id]);
  useEffect(() => {
    const t = setInterval(refreshCounts, 3000);
    return () => clearInterval(t);
  }, [refreshCounts]);

  const update = (patch: Partial<LocalInspection>) => {
    const next = { ...insp, ...patch };
    saveInspection(next);
    setInsp(next);
  };
  const queue = (type: string, payload: Record<string, unknown>) => {
    enqueue(insp.id, type, { inspection_id: insp.id, ...payload });
    refreshCounts();
    void syncNow().then(refreshCounts);
  };

  if (!template) {
    return (
      <View style={[styles.screen, styles.content]}>
        <Text style={styles.error}>Checklist not downloaded yet. Connect to the internet and sync.</Text>
        <Button label="Back" variant="secondary" onPress={onBack} />
      </View>
    );
  }

  // ---------------------------------------------------------------- actions
  async function checkIn() {
    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status !== 'granted') {
      Alert.alert('Location needed', 'Check-in records where the inspection takes place.');
      return;
    }
    const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
    queue('CHECK_IN', { at: new Date().toISOString(), lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy_m: pos.coords.accuracy ?? 0 });
    update({ checkedIn: true });
  }

  function saveIdentity() {
    const km = Number(insp.identity.odometerKm.replace(/\D/g, ''));
    if (insp.identity.registration.length < 4 || !insp.identity.odometerKm) {
      Alert.alert('Missing details', 'Enter the registration number and the odometer reading.');
      return;
    }
    queue('SET_IDENTITY', { registration_seen: insp.identity.registration, odometer_km: km, ...(insp.identity.vin ? { vin_entered: insp.identity.vin } : {}) });
    Alert.alert('Saved', 'Vehicle details saved on the phone.');
  }

  function answer(code: string, change: { severity?: Severity | null; value?: boolean | null }) {
    const prev = insp.answers[code] ?? { answerId: uuid(), severity: null, value: null };
    const next = { ...prev, ...change };
    update({ answers: { ...insp.answers, [code]: next } });
    queue('UPSERT_ANSWER', { answer_id: next.answerId, item_code: code, severity: next.severity, value: next.value, updated_at: new Date().toISOString() });
  }

  async function onPhoto(uri: string) {
    if (!camera) return;
    const target = camera;
    setCamera(null);
    let location: { lat: number; lng: number } | null = null;
    try {
      const last = await Location.getLastKnownPositionAsync();
      if (last) location = { lat: last.coords.latitude, lng: last.coords.longitude };
    } catch {
      /* location is optional for photos */
    }
    const mediaId = await storePhoto(insp.id, uri, target.kind === 'shot' ? { shot_code: target.code } : { item_code: target.code }, location);
    if (target.kind === 'shot') update({ shots: { ...insp.shots, [target.code]: mediaId } });
    else update({ itemPhotos: { ...insp.itemPhotos, [target.code]: mediaId } });
    refreshCounts();
    void syncNow().then(refreshCounts);
  }

  function saveTyre(code: string) {
    const v = Number(insp.tyres[code]);
    if (!insp.tyres[code] || Number.isNaN(v)) return;
    queue('UPSERT_TYRE', { position: code, tread_mm: Math.min(20, Math.max(0, v)) });
  }

  // ---------------------------------------------------------------- local completeness (the server re-checks)
  const missing: string[] = [];
  if (!insp.checkedIn && !reshootMode) missing.push('Check-in');
  if (!insp.identity.odometerKm && !reshootMode) missing.push('Odometer');
  const requiredShots = template.shots.filter((s) => s.required && !insp.shots[s.code]);
  if (requiredShots.length && !reshootMode) missing.push(`${requiredShots.length} photo(s)`);
  const unanswered = template.items.filter((i) => {
    if (!i.required || (insp.testDriveSkippedReason && i.section === 'test_drive')) return false;
    const a = insp.answers[i.code];
    return i.input_type === 'flag' ? a?.value === null || a?.value === undefined : !a?.severity;
  });
  if (unanswered.length && !reshootMode) missing.push(`${unanswered.length} checklist item(s)`);
  const tyresMissing = ['fl', 'fr', 'rl', 'rr'].filter((p) => !insp.tyres[p]);
  if (tyresMissing.length && !reshootMode) missing.push('Tyre readings');

  function submit() {
    if (missing.length) {
      Alert.alert('Not finished', `Still missing: ${missing.join(', ')}`);
      return;
    }
    // Send the vehicle details even if "Save vehicle details" was never pressed (the server needs them).
    if (!reshootMode) {
      queue('SET_IDENTITY', {
        registration_seen: insp.identity.registration,
        odometer_km: Number(insp.identity.odometerKm),
        ...(insp.identity.vin ? { vin_entered: insp.identity.vin } : {}),
      });
    }
    if (insp.notes || insp.testDriveSkippedReason) {
      queue('SET_NOTES', { notes: insp.notes || null, test_drive_skipped_reason: insp.testDriveSkippedReason || null });
    }
    queue('SUBMIT_INSPECTION', { submitted_at: new Date().toISOString() });
    update({ submittedLocally: true });
    Alert.alert('Submitted', 'The inspection will be sent to QC as soon as all photos have uploaded.');
  }

  const thumb = (mediaId: string | undefined) => {
    const m = mediaId ? getMedia(mediaId) : null;
    return m ? <Image source={{ uri: m.file_uri }} style={{ width: 56, height: 42, borderRadius: 6 }} /> : null;
  };

  // ---------------------------------------------------------------- render
  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <Pressable onPress={onBack} accessibilityRole="button">
          <Text style={{ color: colors.greenDark, fontWeight: '700' }}>‹ Jobs</Text>
        </Pressable>
        <Card>
          <Text style={styles.title}>{job.registration ?? 'Vehicle'}</Text>
          <Text style={styles.muted}>
            {job.job_number} · {job.address}
          </Text>
          <Text style={styles.muted}>
            {counts.pendingMutations || counts.photosWaiting
              ? `Saved on phone · ${counts.pendingMutations} change(s) and ${counts.photosWaiting} photo(s) waiting to upload`
              : 'Everything synced'}
          </Text>
          {problems
            .filter((p) => p.type !== 'SUBMIT_INSPECTION')
            .map((p) => (
              <Text key={p.id} style={styles.error}>
                {p.type}: {p.message ?? p.code}
              </Text>
            ))}
        </Card>

        {submitRejection && (
          <View style={[styles.banner, { backgroundColor: colors.amberLight }]}>
            <Text style={{ color: colors.amber, fontWeight: '700' }}>Not sent to QC: the server needs more</Text>
            <Text style={{ color: colors.amber }}>{submitRejection}</Text>
            <Text style={{ color: colors.amber }}>Complete these, then press Submit again.</Text>
          </View>
        )}

        {reshootMode && (
          <View style={[styles.banner, { backgroundColor: colors.amberLight }]}>
            <Text style={{ color: colors.amber, fontWeight: '700' }}>QC asked for changes</Text>
            {job.reshoot.map((r) => (
              <Text key={`${r.target_type}:${r.target_ref}`} style={{ color: colors.amber }}>
                • {r.target_type} {r.target_ref.replace(/_/g, ' ')}: {r.reason_code.replace(/_/g, ' ')}
              </Text>
            ))}
          </View>
        )}

        <Card>
          <Text style={styles.h2}>1. Check-in & vehicle</Text>
          <Button label={insp.checkedIn ? 'Checked in ✓' : 'Check in at this location'} onPress={checkIn} disabled={insp.checkedIn || locked('section')} />
          <Text style={styles.label}>Registration on the plate</Text>
          <TextInput style={styles.input} autoCapitalize="characters" value={insp.identity.registration} editable={!locked('section')} onChangeText={(v) => update({ identity: { ...insp.identity, registration: v.toUpperCase() } })} />
          <Text style={styles.label}>VIN / chassis number (optional)</Text>
          <TextInput style={styles.input} autoCapitalize="characters" value={insp.identity.vin} editable={!locked('section')} onChangeText={(v) => update({ identity: { ...insp.identity, vin: v.toUpperCase() } })} />
          <Text style={styles.label}>Odometer (km)</Text>
          <TextInput style={styles.input} keyboardType="number-pad" value={insp.identity.odometerKm} editable={!locked('section')} onChangeText={(v) => update({ identity: { ...insp.identity, odometerKm: v.replace(/\D/g, '') } })} />
          <Button label="Save vehicle details" variant="secondary" onPress={saveIdentity} disabled={locked('section')} />
        </Card>

        <Card>
          <Text style={styles.h2}>2. Photos</Text>
          {template.shots.map((s) => {
            const done = !!insp.shots[s.code];
            return (
              <View key={s.code} style={[styles.row, { justifyContent: 'space-between' }]}>
                <View style={[styles.row, { flex: 1 }]}>
                  {thumb(insp.shots[s.code])}
                  <Text style={{ flexShrink: 1 }}>
                    {s.label}
                    {s.required ? '' : ' (optional)'}
                  </Text>
                </View>
                <Chip label={done ? 'Retake' : 'Take'} selected={done} onPress={() => setCamera({ kind: 'shot', code: s.code, label: s.label })} disabled={locked('shot', s.code)} />
              </View>
            );
          })}
        </Card>

        {template.sections.map((section) => (
          <Card key={section.code}>
            <Text style={styles.h2}>{section.label}</Text>
            {section.code === 'test_drive' && (
              <TextInput
                style={styles.input}
                placeholder="If the test drive was not possible, say why"
                value={insp.testDriveSkippedReason}
                editable={!locked('section')}
                onChangeText={(v) => update({ testDriveSkippedReason: v })}
              />
            )}
            {template.items
              .filter((i) => i.section === section.code)
              .map((item) => {
                const a = insp.answers[item.code];
                const isLocked = locked('item', item.code);
                const needsPhoto = !!a?.severity && item.requires_photo_on.includes(a.severity) && !insp.itemPhotos[item.code];
                return (
                  <View key={item.code} style={{ gap: 6, paddingVertical: 6, borderTopWidth: 1, borderTopColor: colors.line }}>
                    <Text style={styles.label}>
                      {item.label}
                      {item.required ? '' : ' (optional)'}
                    </Text>
                    <View style={styles.row}>
                      {item.input_type === 'flag'
                        ? [
                            <Chip key="no" label="No" tone="green" selected={a?.value === false} onPress={() => answer(item.code, { value: false })} disabled={isLocked} />,
                            <Chip key="yes" label="Yes" tone="red" selected={a?.value === true} onPress={() => answer(item.code, { value: true })} disabled={isLocked} />,
                          ]
                        : SEVERITY_OPTIONS.map((o) => (
                            <Chip key={o.value} label={o.label} tone={o.tone} selected={a?.severity === o.value} onPress={() => answer(item.code, { severity: o.value })} disabled={isLocked} />
                          ))}
                    </View>
                    {(needsPhoto || insp.itemPhotos[item.code]) && (
                      <View style={styles.row}>
                        {thumb(insp.itemPhotos[item.code])}
                        <Chip
                          label={insp.itemPhotos[item.code] ? 'Retake close-up' : 'Add close-up photo (required)'}
                          tone="amber"
                          selected={needsPhoto}
                          onPress={() => setCamera({ kind: 'item', code: item.code, label: item.label })}
                          disabled={isLocked}
                        />
                      </View>
                    )}
                  </View>
                );
              })}
          </Card>
        ))}

        <Card>
          <Text style={styles.h2}>Tyres (tread depth, mm)</Text>
          {TYRES.map((t) => (
            <View key={t.code} style={[styles.row, { justifyContent: 'space-between' }]}>
              <Text>{t.label}</Text>
              <TextInput
                style={[styles.input, { width: 96 }]}
                keyboardType="decimal-pad"
                value={insp.tyres[t.code] ?? ''}
                editable={!locked('section')}
                onChangeText={(v) => update({ tyres: { ...insp.tyres, [t.code]: v.replace(/[^\d.]/g, '') } })}
                onEndEditing={() => saveTyre(t.code)}
              />
            </View>
          ))}
        </Card>

        <Card>
          <Text style={styles.h2}>Notes</Text>
          <TextInput style={[styles.input, { minHeight: 96, textAlignVertical: 'top', paddingTop: 12 }]} multiline value={insp.notes} editable={!locked('section')} onChangeText={(v) => update({ notes: v })} />
        </Card>

        {!locked('section') || reshootMode ? (
          <Button label={reshootMode ? 'Send corrections to QC' : 'Submit inspection'} onPress={submit} disabled={insp.submittedLocally && !reshootMode} />
        ) : (
          <Text style={[styles.info, { textAlign: 'center' }]}>Submitted. Waiting for QC.</Text>
        )}
        {missing.length > 0 && !insp.submittedLocally && <Text style={[styles.muted, { textAlign: 'center' }]}>Still missing: {missing.join(', ')}</Text>}
      </ScrollView>
      <CameraModal visible={!!camera} title={camera?.label ?? ''} onCancel={() => setCamera(null)} onCaptured={onPhoto} />
    </View>
  );
}

# Trust Drive Inspector (Expo)

Field app for inspectors (Phase 2), built on Expo SDK 58 (React Native 0.88).

**What it does**
- Phone-OTP login (token in the Keystore/Keychain) and device registration; a supervisor approves the device.
- Jobs list (pull to refresh, auto-sync every 30 s and when the app returns to the foreground).
- Inspection capture: check-in with GPS, vehicle identity and odometer, guided in-app camera for the
  required shots, checklist by section (OK / Minor / Major / N/A, yes/no red-flag questions), close-up
  photos when a finding needs one, tyre tread depths, notes, test-drive skip reason.
- **Offline-first:** every action is saved to on-device SQLite and queued as a mutation with its own id;
  photos are copied into the app's document folder, hashed (SHA-256) and uploaded by the sync engine
  (upload slot → PUT → complete → attach). Submission waits until every photo is registered with the server.
- QC reshoots: only the items/shots QC reopened can be changed; everything else is locked.

**Status:** type-checked and bundled for Android (`npx expo export`) in this repo, but **not yet run on
a phone or emulator**. Do a device smoke test before field use. Not built yet: damage-diagram tagging
and OBD-code entry screens (the API already supports both), background upload while the app is closed,
and on-device image compression.

It is intentionally **not** part of the pnpm workspace (React Native's Metro bundler and the Next.js
app pin different React versions), so install it on its own:

```bash
cd apps/inspector
npm install
EXPO_PUBLIC_API_URL=http://<your-computer-LAN-IP>:4000 npx expo start
```

On a physical phone, also set `PUBLIC_API_BASE_URL=http://<your-computer-LAN-IP>:4000` in the repository's `.env`
and restart the API: photo upload links are built from it, and `localhost` on a phone is the phone itself
(uploads then never arrive and the submission waits forever).

Scan the QR code with Expo Go or a development build, or press `a` for an Android emulator
(the default API URL for the emulator is `http://10.0.2.2:4000`).

The inspector account needs the `inspector` role (an admin assigns it, or locally:
`pnpm db:seed-staff -- --phone 9xxxxxxxxx --role inspector`). After sign-in the device shows as
*pending* until a `qc_lead` or admin approves it (`POST /v1/ops/staff-devices/:id/approve`).

No phone handy? `pnpm --filter @trust-drive/api run simulate:inspection -- --phone 9xxxxxxxxx` plays the
same API calls the app makes.

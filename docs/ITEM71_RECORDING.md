# Item 7.1 recording environment

This is a local synthetic recording environment. It is not a hosted production deployment.

Run the administrator emulator and the employee emulator sequentially. This computer has limited RAM. Do not rebind the administrator phone as an employee device.

## Ordinary startup

From the project folder, start the employee recording phone:

```powershell
powershell -File scripts/start-item7-recording.ps1 -Phone employee
```

Start the administrator recording phone:

```powershell
powershell -File scripts/start-item7-recording.ps1 -Phone admin
```

The helper starts local Supabase if needed, the enrollment helper, the hosted administrator page when the local export exists, the selected emulator if it is not already running, and the USB reverse mappings. If the other recording emulator is running, the helper stops that emulator first. It does not reset databases, reseed the catalog, uninstall the application, or clear application data.

If the hosted administrator files are missing, run `npm run build:local`, then start the helper again. After `npm run build:android-admin`, rebuild the hosted export with `npm run build:local` before using the approval or confirmation page.

Passwords stay in the process environment. Do not write them into this file.

## Demonstration preparation

Run this only against the isolated local demonstration stack:

```powershell
$env:SYLVIA_PROVISION_PASSWORD = "<local synthetic password>"
node scripts/prepare-item7-demo.mjs
```

Preparation adds missing catalog products, sets the recording administrator display name to Sylvia, sets the recording employee display name to Marites Santos, and archives leftover test records in that isolated local database. It does not touch the Windows kiosk database.

After preparation, open each approved phone and sync so the local copy receives the catalog.

If a synthetic database reset leaves a phone with a stale local sequence, clear application data on that isolated emulator only, reinstall the recording APK, and enroll again. Do not clear the administrator phone unless that phone itself has the stale sequence.

## Synthetic demonstration workflow

1. Start the administrator recording environment and sign in as Sylvia.
2. Open Products and review the catalog.
3. Open Price and look up Kopiko Black 30g. The selling price is ₱8.00. After a clean restore, on hand is 12 pcs.
4. Start the employee recording environment and sign in as Marites Santos.
5. Clock in.
6. Start a break, then end the break.
7. Open More, Receive stock, choose Kopiko, enter a quantity and a short note, and save. Receiving needs a connection.
8. Clock out. Home should say Awaiting confirmation after the shift syncs.
9. Start the administrator recording environment. Open More, Confirm attendance, review Marites Santos, and confirm the completed shift. Hosted Attendance history can also confirm the same shift.
10. Start the employee recording environment. Home and Attendance should say Confirmed.

Use the real clock, stock, and confirmation actions. Do not type Confirmed by hand.

## Recording APK

The Item 7.1 debug APK is a separately named debug build. Earlier APKs are kept. Install with `adb install -r` so existing application data stays in place.

Current recording package: `ph.sylvias.eatery`, version `0.4.0-admin`, versionCode 6.

Path: `C:\SylviaEateryAndroid\admin\SylviasEatery-0.4.0-admin-item71-final-debug.apk`

Size: 16,566,056 bytes

SHA-256: `3B33E5D1930843BD393B7E31C7EDE61DE707D7A2A9FD8FC8F45B2E31DF5EB3FD`

Administrator emulator: `Medium_Phone_API_37.0`

Employee emulator: `Sylvia_Employee_API_37`

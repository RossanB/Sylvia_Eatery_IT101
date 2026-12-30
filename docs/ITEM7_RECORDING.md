# Item 7 recording environment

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

The helper starts local Supabase if needed, the enrollment helper, the hosted administrator page when the local export exists, the selected emulator if it is not already running, and the USB reverse mappings. If the other recording emulator is running, the helper stops that emulator first. It uses bounded waits and stops with a clear message if a required service does not become ready. It does not reset databases, reseed the catalog, uninstall the application, or clear application data.

If the hosted administrator files are missing, run `npm run build:local`, then start the helper again. After `npm run build:android-admin`, rebuild the hosted export with `npm run build:local` before using the approval page.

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

1. Start the employee recording environment.
2. Sign in as the synthetic employee and confirm Home greets Marites Santos.
3. Clock in, start a break, end the break, and clock out.
4. Open Attendance and confirm the events say recorded and awaiting confirmation.
5. Open Products, search, and open Kopiko Black 30g. Confirm the selling price is ₱8.00 and on hand is 12 pcs after a clean restore.
6. Open Price and look up Kopiko. Typed barcode lookup is available. The recording catalog has no barcodes.
7. From More, open Receive stock, Damage or spoilage, and Count stock. Receive, damage, and spoilage need a connection.
8. Start the administrator recording environment.
9. Sign in as Sylvia. Open hosted Attendance history and confirm Marites Santos appears as recorded and awaiting confirmation. Confirmation itself is later work.
10. Confirm the administrator phone still opens Sylvia's administrator Home.

## Recording APK

The Item 7 debug APK is a separately named debug build. Earlier APKs are kept. Install with `adb install -r` so existing application data stays in place.

Current recording package: `ph.sylvias.eatery`, version `0.3.0-admin`, versionCode 5.

Path: `C:\SylviaEateryAndroid\admin\SylviasEatery-0.3.0-admin-item7-debug.apk`

Size: 16,559,611 bytes

SHA-256: `F7EBF186B0A552A535CD6D69E43E87DFF84F2937DB5EFBDD3E257899E2E93B7A`

Administrator emulator: `Medium_Phone_API_37.0`

Employee emulator: `Sylvia_Employee_API_37`

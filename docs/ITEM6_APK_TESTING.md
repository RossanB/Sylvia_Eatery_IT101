# Item 6 operational administrator APK testing

This guide is for local synthetic testing of the operational administrator Android debug application. It is not a production deployment guide. Do not put passwords, pairing codes, tokens, or service-role keys in notes, screenshots, or chat.

## Packages

- Operational application: `ph.sylvias.eatery`, Sylvia's Eatery
- Feasibility application: `ph.sylvias.eatery.feasibility`

Install the operational APK as a separate application. Do not uninstall the feasibility application to make room unless the owner asks. Do not copy feasibility records into the operational application.

## Local requirements

1. Docker Desktop is running.
2. Local Supabase is running on `127.0.0.1:54321`.
3. The enrollment helper is running on `127.0.0.1:54329`.
4. The hosted administrator export is served on `127.0.0.1:4173` after `npm run build:local`.
5. The phone or emulator is connected by USB.
6. `adb reverse tcp:54321 tcp:54321` and `adb reverse tcp:54329 tcp:54329` are active.

The operational debug build talks to the local synthetic cloud through that USB reverse path. An untethered phone cannot reach this local stack.

## Build and install

Use JDK 21. Set `ANDROID_HOME` to the local Android SDK.

```text
npm run build:android-admin
```

Install the debug APK produced outside Git. APK files stay out of the application repository.

A later debug build with a higher versionCode can use `adb install -r` and should keep local records. Clearing application data or uninstalling creates a new enrollment and can destroy unsynchronized records.

## First use

1. Start local Supabase.
2. Start the enrollment helper with `npm run enroll:android`.
3. Serve the hosted administrator export.
4. Reverse ports `54321` and `54329`.
5. Open Sylvia's Eatery.
6. Sign in with the local synthetic administrator. Put the password in the process environment. Do not write it into this file.
7. Enroll the phone.
8. Approve the phone from hosted Devices. The phone cannot approve itself.
9. Open home and confirm inventory downloaded.

Staff accounts cannot use this administrator phone.

## Demonstration dataset

The isolated synthetic catalog is described in [ITEM6_DEMO_DATASET.md](ITEM6_DEMO_DATASET.md). Seed it only against local Supabase. After seeding, sync the approved phone.

## What to check

- Dashboard, inventory, product details, and price check
- Receive, count, and remove
- Offline save, pending wording, reopen, reconnect, and cloud confirmation
- Devices and pending sync
- Keyboard use on Email, Password, Count, Receive, Remove, create, and edit
- Sign out and sign in again

Physical Samsung retesting uses [ITEM6_PHYSICAL_RETEST.md](ITEM6_PHYSICAL_RETEST.md). That retest was not run during Item 6 automated acceptance.

## What this application does not include

- Staff operational screens
- Attendance confirmation
- Import staging
- Restock, closing, and POS tasks
- Checkout or payment
- Hosted production synchronization

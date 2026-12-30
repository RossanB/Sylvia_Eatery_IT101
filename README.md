<div align="center">
  <img src="public/eatery/storefront.webp" width="150" alt="Sylvia's Eatery storefront illustration" />
  <h1>Sylvia's Eatery</h1>
  <p><strong>Inventory and Employee Attendance Management System</strong></p>
  <p>Caraga State University · IT 101 · Fourth Year</p>
  <p>Android · Next.js · TypeScript · Supabase · SQLite</p>
  <p><strong>Redesign 1.4 — Academic demonstration</strong></p>
</div>

Sylvia’s Eatery helps the owner see what needs restocking and which shifts need review. Employees can look up prices, record stock movements, and track work and break times on an enrolled Android phone.

**For evaluators** — The screenshots below show both Android dashboards using synthetic shop records. The browser preview runs locally. The Android workflows require a local backend and enrolled devices.

## Project Objectives

- Help staff find selling prices quickly and help the owner identify products that need restocking.
- Keep inventory records accurate by tracking deliveries, physical counts, damage and spoilage.
- Replace paper attendance logs with shift and break records that the administrator can review and confirm.
- Make frequent tasks easy to find through role-specific dashboards, consistent navigation and clearly labeled actions.
- Let employees record attendance and stock counts during connection interruptions and synchronize them when connectivity returns.

## Application showcase

Screenshots captured from the Redesign 1.4 demonstration recordings using synthetic data.

| Administrator dashboard | Product catalog | Price checker |
| :---: | :---: | :---: |
| <img src="docs/screenshots/admin-dashboard.webp" width="240" alt="Administrator dashboard" /> | <img src="docs/screenshots/product-catalog.webp" width="240" alt="Product catalog" /> | <img src="docs/screenshots/price-checker.webp" width="240" alt="Price checker" /> |

| Employee dashboard | Attendance and breaks | Stock receiving |
| :---: | :---: | :---: |
| <img src="docs/screenshots/employee-dashboard.webp" width="240" alt="Employee dashboard" /> | <img src="docs/screenshots/attendance.webp" width="240" alt="Employee on break" /> | <img src="docs/screenshots/stock-receiving.webp" width="240" alt="Stock received confirmation" /> |

## Key features

| Administrator | Employee |
| --- | --- |
| Product browsing, search and management | Product browsing and price lookup |
| Price checking and stock monitoring | Clock-in, breaks and clock-out |
| Inventory counting and stock operations | Attendance history and confirmation status |
| Review and confirmation of completed shifts | Stock receiving with server confirmation |

## Follow a shift

1. Marites clocks in, starts a break and returns to work.
2. She receives a delivery. The stock count changes after the server accepts the receipt.
3. She clocks out. Her shift waits for review until Sylvia confirms it.
4. Marites sees the confirmed shift after synchronization.

Employee attendance and stock counts can wait for sync. Receiving, damage and spoilage require a connection.

## Technologies and Tools Used

| Area | Technologies and tools | How the project uses them |
| --- | --- | --- |
| User interface | Next.js, React, TypeScript, Tailwind CSS, Lucide | Build the administrator and employee screens with shared components, styles and icons. |
| Android app | Capacitor, Android Studio, Android SDK, JDK 21 | Package the web interface as an Android app and test both roles on emulators. |
| On-device storage | SQLite | Keep local records and queue supported offline actions for synchronization. |
| Backend | Supabase Auth, PostgreSQL | Authenticate users, enforce access rules and store shared inventory and attendance records. |
| Local development | Node.js, npm, Docker Desktop, Supabase CLI | Install dependencies, build the app and run the local demonstration backend. |
| Windows kiosk | Node.js, better-sqlite3, Drizzle ORM | Run the kiosk’s local service and manage its SQLite database. |
| Quality checks | ESLint, TypeScript, Vitest, Playwright | Check code and types, run unit tests and verify browser workflows. |

## Run the browser preview

Use Node.js 24 and npm. From this repository's root, run the following commands. If you downloaded the ZIP, extract it first and skip the first two commands.

```powershell
git clone https://github.com/RossanB/Sylvia_Eatery_IT101.git
cd Sylvia_Eatery_IT101
npm run setup
npm run catalog:public
npm run build
npm run preview
```

Open [localhost on port 4173](http://127.0.0.1:4173). This static preview is separate from the enrolled Android experience shown above. For a direct look at those screens, see the [administrator dashboard](docs/screenshots/admin-dashboard.webp) and [employee dashboard](docs/screenshots/employee-dashboard.webp).

## Android demonstration

Use Windows, Docker Desktop, local Supabase, Android Studio with Android SDK and JDK 21. The Android debug app depends on local services, USB port forwarding and device approval. Installing an APK alone will not enable sign-in.

- [Android build and device enrollment](docs/ITEM6_APK_TESTING.md)
- [Local demonstration and attendance walkthrough](docs/ITEM71_RECORDING.md)
- [Employee setup notes](docs/ITEM7_RECORDING.md)

Use a disposable local demo environment for preparation scripts. Keep credentials outside version control. Redesign 1.4 identifies the interface revision. Android package version numbers are separate.

## Source guide

| Area | Implementation |
| --- | --- |
| Interface | [Next.js routes and styles](src/app) and [React components](src/components) |
| Android | [Operational Capacitor project](android-admin) and [local storage adapters](src/adapters) |
| Backend | [Supabase migrations](supabase/migrations) and [database tests](supabase/tests) |
| Windows reference | [Kiosk service](kiosk) |
| Verification | Run `npm run typecheck` and `npm test`. The preview build also checks the public bundle and server imports. |

The project uses synthetic data for academic demonstration. Production hosting, physical-device acceptance and vendor POS integration remain outside this demonstration.

## Project team

Caraga State University · IT 101 · Fourth Year

**Neil Dompor** · Project preparation and production support  
**Adrian Labadia** · Functional testing and quality assurance  
**Bea Rossana Balajeboco** · UI and UX design

## Asset credits

See [product photo sources and CC BY-SA 4.0 attribution](public/demo-products/SOURCES.txt) and the [DM Sans license](public/eatery/DM-Sans-OFL.txt).


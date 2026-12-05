# MentorLagbe Server

Backend API for **MentorLagbe**, a smart tuition and mentorship platform that connects students with verified tutors.

The server handles authentication, tuition listings, applications, Stripe subscriptions/payments, and platform statistics. The frontend lives in a separate repository (`MentorLagbe-client`).

## Tech Stack

- **Runtime:** Node.js
- **Framework:** Express 5
- **Language:** TypeScript
- **Database:** MongoDB (Native Driver)
- **Authentication:** BetterAuth (MongoDB adapter) + JWT for protected API authorization
- **Validation:** Zod
- **Payments:** Stripe Checkout + webhooks
- **Image uploads:** ImgBB
- **Dev runner:** tsx

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create your server env file:
   ```bash
   cp .env.example .env
   ```
3. Fill in the required values in `.env` (MongoDB, BetterAuth, JWT, Stripe/ImgBB as needed).
4. Start the server:
   ```bash
   npm run dev
   ```

## Environment Variables

See `.env.example` for the full list. Important notes:

- Keep real secrets only in `.env` (never commit `.env`).
- `ADMIN_BOOTSTRAP_PASSWORD` is server-only and must never be exposed to frontend/client code or API responses.
- Stripe is **Test Mode only** in this project. Use only server-side Stripe **test** credentials (`sk_test_...`, `whsec_...` from a Test Mode webhook endpoint). Do **not** use live keys.

## Stripe (Test Mode Only)

This project supports **Stripe Test Mode only** (no Live Mode support).

- **Checkout:** `POST /api/payments/checkout` (authenticated student/tutor) creates a Stripe Checkout Session using server-side test credentials.
- **Prices (server-controlled):** Tutor Pro = `$15/month` (1500 USD cents), Student Pro = `$10/month` (1000 USD cents). The client cannot set price/amount.
- **Webhook:** `POST /api/payments/webhook` uses `express.raw()` for signature verification. Signature verification is mandatory (`STRIPE_WEBHOOK_SECRET`).
- **Test-mode enforcement:** server rejects non-test secret keys (`sk_test_...` required) and rejects webhook events where `livemode !== false`. Unverified/invalid/live-mode events never upgrade plans or create successful payment records.
- **Plan activation:** user plan/subscription state is updated only from verified Stripe webhook events (not from client redirect success alone).
- **Deployment (Test Mode):** set `STRIPE_SECRET_KEY` (test) and `STRIPE_WEBHOOK_SECRET` (test endpoint secret) in the deployed backend environment. The deployed production website can still complete a Stripe **Test** Checkout when test keys are configured.
- **Testing:** use Stripe test cards (e.g. `4242 4242 4242 4242`) and Stripe CLI/Dashboard test webhooks. No live payments are supported.

## Initial Admin Bootstrap

The project includes a **server-side admin bootstrap script** (no public admin signup API).

### Configure these variables in `.env`

```env
ADMIN_NAME=Your Admin Name
ADMIN_EMAIL=admin@example.com
ADMIN_BOOTSTRAP_PASSWORD=your_strong_admin_password
```

### How it works

- Run the script manually:
  ```bash
  npm run create-admin
  ```
- The script loads/validates the required admin env vars and connects to MongoDB.
- If an admin already exists (same configured email or another existing admin), it makes **no destructive changes** and exits safely.
- If the configured email already belongs to a non-admin user, it **refuses** to overwrite/promote it automatically.
- If no admin exists, it creates the account through BetterAuth's server-side signup flow (so password hashing/auth format stays compatible), then assigns `role=admin` and `plan=free` via trusted server-side DB update.
- A temporary bootstrap lock document is used in the `users` collection to prevent duplicate bootstrap races; it is cleaned up.
- The script never prints the admin password.

### Sign in (Admin)

- Use the configured `ADMIN_EMAIL` and `ADMIN_BOOTSTRAP_PASSWORD` on the normal sign-in flow.
- After sign-in, the account should have the `admin` role and can access admin-only APIs (protected by JWT + admin role middleware).
- **Do not publish real admin credentials in README, commits, screenshots, or GitHub issues.**

## Seed Data (AI-style connected demo data)

The seed script (`scripts/seed.ts`) creates deterministic, idempotent demo data for local/test use.

### What it seeds
- **4 Tutor users** (2 Pro, 2 Free) — created via BetterAuth signup (compatible auth records)
- **8 Student users** (Free) — created via BetterAuth signup (compatible auth records)
- **12 approved, active tuition listings** (linked to seeded tutors)
- **18 sample applications** (linked to seeded students + seeded tuitions)

### Relationships
- Each application references a real seeded tuition (`tuitionId`) and copies that tuition's `tuitionTitle`, `subject`, `monthlyFee`, and `tutorEmail`.
- Each application references a real seeded student and uses that student's `name`, `email`, and `phone`.
- Applications include mixed valid statuses (`pending`, `accepted`, `rejected`) and realistic schedules/notes.
- The same student may apply to multiple different tuitions; the same student cannot be seeded twice for the same tuition.

### Safe/idempotent behavior
- No destructive collection-wide deletes.
- Re-running the seed updates only deterministic seed records (fixed IDs/keys) and does not duplicate tutors/students/tuitions/applications.
- Existing non-seed user/application data is not overwritten/deleted.

### Run the seed
1. Configure `.env` for a local/test database (never production unless intentionally intended).
2. Set a strong `SEED_USER_PASSWORD` (min 8 chars). Demo seeded tutor/student accounts use this password for local sign-in.
3. Run:
   ```bash
   npm run seed
   ```

Demo seeded accounts use emails under `@seed.mentorlagbe.dev` (see `scripts/seed.ts`). Do not use/publish real production credentials.

## Other Scripts

- `npm run dev` — start development server
- `npm run build` — TypeScript build
- `npm run typecheck` — type check
- `npm run typecheck:seed` — type check app + scripts
- `npm run seed` — run connected seed (tutors, students, tuitions, applications)
- `npm run create-admin` — create/verify initial admin bootstrap account

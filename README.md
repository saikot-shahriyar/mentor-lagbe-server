# MentorLagbe Server

Backend API for **MentorLagbe**, a smart tuition and mentorship platform that connects students with verified tutors in Bangladesh.

The server handles authentication, tuition listings, applications, Stripe subscriptions, and platform statistics. The frontend lives in a separate repository (`MentorLagbe-client`).

## Tech Stack

- **Runtime:** Node.js
- **Framework:** Express 5
- **Language:** TypeScript
- **Database:** MongoDB (Native Driver, no Mongoose)
- **Authentication:** BetterAuth with the MongoDB adapter, plus JWT for API authorization
- **Validation:** Zod
- **Payments:** Stripe Checkout + webhooks
- **Image uploads:** ImgBB
- **Dev runner:** tsx

## Project Structure

```text
src/
├── config/       # Environment validation and MongoDB connection
├── controllers/  # Route handlers
├── lib/          # BetterAuth configuration
├── routes/       # Express routers
├── app.ts        # Express app setup
└── server.ts     # Server bootstrap
scripts/
└── seed.ts       # Idempotent database seed script
```

## Getting Started

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment variables

Copy `.env.example` to `.env` and fill in the values:

```bash
cp .env.example .env
```

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | No | Server port (default `5000`) |
| `NODE_ENV` | Yes | `development`, `test`, or `production` |
| `CLIENT_URL` | Yes | Allowed frontend origin |
| `SERVER_URL` | Yes | Public URL of this API |
| `MONGODB_URI` | Yes | MongoDB connection string |
| `DB_NAME` | Yes | Database name |
| `BETTER_AUTH_SECRET` | Yes | BetterAuth signing secret |
| `BETTER_AUTH_URL` | Yes | BetterAuth base URL |
| `JWT_SECRET` | Yes | Secret used to sign API JWTs |
| `JWT_EXPIRES_IN` | Yes | JWT lifetime (for example `1h`) |
| `STRIPE_SECRET_KEY` | No | Stripe secret key (can be empty in development) |
| `STRIPE_WEBHOOK_SECRET` | No | Stripe webhook signing secret |
| `IMGBB_API_KEY` | No | ImgBB API key for image uploads |
| `USE_CUSTOM_DNS` | No | Set to `true` to use Google DNS |
| `SEED_USER_PASSWORD` | Seed only | Password for seeded Tutor accounts |
| `SEED_ALLOW_PRODUCTION` | Seed only | Must be `true` to seed production |

Never commit real credentials. `.env` is git-ignored.

### 3. Run the development server

```bash
npm run dev
```

The API is available at `http://localhost:5000`.

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start the server in watch mode |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run the compiled server |
| `npm run typecheck` | Type-check the application source |
| `npm run typecheck:seed` | Type-check the seed script |
| `npm run seed` | Seed the database with demo data |

## Seed Database

The seed script populates the database with realistic, connected demo data so the client can be developed and reviewed without manual data entry.

### What it creates

- **4 Tutor accounts** with realistic Bangladeshi names, phone numbers, biographies, and profile images.
- **12 approved and active tuition listings** covering Mathematics, Physics, Chemistry, Biology, English, Programming, and IELTS.
- Listings span Class 8, Class 9, Class 10, SSC, HSC, O Level, and University levels.
- Listings use both **Online** and **Offline** modes across Dhanmondi, Mirpur, Uttara, Banani, Mohammadpur, Chattogram, Sylhet, and Online.
- Tutors are assigned the plan required by their listing count: Tutors with more than 2 listings receive the `pro` plan, while the others remain `free`.

All seeded listings are written with `approvalStatus: "approved"` and `isActive: true`, and each one is linked to a seeded Tutor by `tutorEmail` and `tutorName`.

| Tutor | Seed email | Plan | Listings |
| --- | --- | --- | --- |
| Rafiul Hasan | `rafiul.hasan@seed.mentorlagbe.dev` | `pro` | 5 |
| Nusrat Jahan | `nusrat.jahan@seed.mentorlagbe.dev` | `pro` | 4 |
| Tanvir Ahmed | `tanvir.ahmed@seed.mentorlagbe.dev` | `free` | 2 |
| Sadia Islam | `sadia.islam@seed.mentorlagbe.dev` | `free` | 1 |

### Configure the seed password

Seeded Tutor accounts are created through the BetterAuth signup API, so they need a password. Add a dedicated variable to `.env`:

```env
SEED_USER_PASSWORD=choose-a-strong-password
```

Requirements:

- At least 8 characters (BetterAuth's configured minimum).
- Never commit the real value. `.env.example` only contains an empty placeholder.
- The script never prints the password.

If `SEED_USER_PASSWORD` is missing, the script stops with a clear error before creating any account or connecting to the database.

### Run the seed script

```bash
npm run seed
```

The script logs its progress, including how many Tutors were created or reused and how many listings were created, updated, or left unchanged.

### Verify the seeded data

Using the API:

```bash
curl "http://localhost:5000/api/tuitions?limit=50"
```

Using `mongosh`:

```javascript
db.users.countDocuments({ email: /@seed\.mentorlagbe\.dev$/ })
db.tuitions.countDocuments({ approvalStatus: "approved", isActive: true })
```

### Idempotency and duplicate prevention

The script is safe to run multiple times:

- Tutor accounts are looked up by their seed email and reused when they already exist. Passwords, roles, names, and profile fields of existing users are never changed.
- Existing seed emails that belong to a non-Tutor account cause the script to stop instead of altering that account.
- Each tuition listing has a deterministic `_id` derived from a stable seed key, so repeated runs **update** the same documents instead of inserting duplicates.
- The script uses `updateOne(..., { upsert: true })` and never calls `deleteMany()` or clears collections.
- Unrelated users and tuition listings are never modified.

### Production safety

The script refuses to run when `NODE_ENV=production` unless `SEED_ALLOW_PRODUCTION=true` is also set. Only enable that flag when you deliberately intend to seed a production database.

> Set `NODE_ENV` explicitly in `.env`. If it is omitted, the seed script assumes `development`, which means the production guard will not apply.

> In non-production runs, if `NODE_ENV` or `JWT_SECRET` are unset, the seed script supplies temporary values so the shared environment validation can run. Those values are only used for validation and are not used to sign tokens.

## License

This project is part of the MentorLagbe platform.

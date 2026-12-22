# MentorLagbe Server

Backend API for **MentorLagbe**, a smart tuition and mentorship platform connecting students with tutors.

The server manages authentication, users, tuition listings, applications, Admin operations, and Stripe subscriptions.

**Client Repository:** [MentorLagbe Client](https://github.com/saikot-shahriyar/mentor-lagbe-client)

## Tech Stack

- Node.js, Express 5, TypeScript
- MongoDB Native Driver
- BetterAuth and JWT
- Zod
- Stripe Checkout and Webhooks
- ImgBB API

## Features

- Role-based authentication: Student, Tutor, and Admin.
- JWT-protected APIs with role-based authorization.
- Tuition creation, management, approval, and rejection.
- Student applications and Tutor applicant management.
- Admin dashboard APIs for users, platform statistics, tuitions, and transactions.
- Stripe Pro subscriptions for Students and Tutors.
- ImgBB image upload support.
- Secure Admin bootstrap and replacement scripts.

## Getting Started

### 1. Clone the repository

```bash
git clone https://github.com/saikot-shahriyar/mentor-lagbe-server.git
cd mentor-lagbe-server
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment variables

Create a `.env` file from the example:

```bash
cp .env.example .env
```

Configure the required MongoDB, BetterAuth, JWT, Stripe, ImgBB, and other environment variables.

For local development:

```env
NODE_ENV=development
```

Never commit `.env` or expose secret credentials.

### 4. Start the development server

```bash
npm run dev
```

## Database

The application uses MongoDB with four application collections:

- `users`
- `tuitions`
- `applications`
- `payments`

BetterAuth also manages its authentication-related collections.

## Admin Account

The project includes secure server-side Admin bootstrap and replacement scripts.

Configure these variables privately in `.env`:

```env
ADMIN_NAME=Admin
ADMIN_EMAIL=your-admin-email@example.com
ADMIN_BOOTSTRAP_PASSWORD=your-strong-password
```

Create an initial Admin:

```bash
npm run create-admin
```

Preview an Admin replacement:

```bash
npm run replace-admin -- --dry-run
```

Execute an Admin replacement:

```bash
npm run replace-admin
```

The replacement process uses database transactions, protects against accidental loss of the last Admin, and invalidates previous Admin tokens.

**Security:** Never publish actual Admin passwords or production credentials in this repository.

## Stripe Payments

The project currently supports **Stripe Test Mode only**.

- Tutor Pro: $15
- Student Pro: $10
- Checkout: `/api/payments/checkout`
- Webhook: `/api/payments/webhook`

Subscription activation and payment records are handled through verified Stripe webhook events.

Use Stripe test credentials and test cards. Live payments are not supported.

## Seed Data

Generate connected demo data for local or test environments:

```bash
npm run seed
```

The seed script creates:

- 4 Tutor accounts
- 8 Student accounts
- 12 approved and active tuition listings
- 18 sample applications

The script uses deterministic records and avoids deleting unrelated data.

Set `SEED_USER_PASSWORD` in `.env` before running it. Never run seed operations against production unintentionally.

## Testing

Run the automated test suite:

```bash
npm test
```

Run the real MongoDB Replica Set integration tests:

```bash
npm run test:replica
```

The replica-set tests require a separate `.env.test` configuration and use the isolated `mentorlagbe_admin_test` database. They must never target the production database.

## Available Scripts

| Command | Description |
|---|---|
| `npm run dev` | Start development server |
| `npm run build` | Build the TypeScript project |
| `npm start` | Start the production server |
| `npm run typecheck` | Check application types |
| `npm run typecheck:seed` | Check application and script types |
| `npm test` | Run automated tests |
| `npm run test:replica` | Run MongoDB Replica Set tests |
| `npm run seed` | Generate demo data |
| `npm run create-admin` | Bootstrap an Admin account |
| `npm run replace-admin` | Safely replace the Admin account |

## Environment Files

- `.env` — Local server configuration and secrets.
- `.env.test` — Isolated MongoDB Replica Set test configuration.
- `.env.example` — Example environment variable names and placeholders.

Keep all real credentials private and out of version control.

## Admin Access for Evaluation

Admin login credentials should be provided separately and securely for project evaluation.

## License

This project was developed as part of a full-stack web development assignment.
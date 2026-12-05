import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
    PORT: z.coerce.number().default(5000),
    NODE_ENV: z.string().min(1),
    CLIENT_URL: z.string().url(),
    SERVER_URL: z.string().url(),
    MONGODB_URI: z.string().min(1),
    DB_NAME: z.string().min(1),
    BETTER_AUTH_SECRET: z.string().min(1),
    BETTER_AUTH_URL: z.string().url(),
    // Legacy/unused: kept only for backward env compatibility. BetterAuth issues/verifies JWTs.
    JWT_SECRET: z.string().optional().default(""),
    JWT_EXPIRES_IN: z.string().optional().default(""),
    STRIPE_SECRET_KEY: z.string().min(0), // placeholder allowed in dev
    STRIPE_WEBHOOK_SECRET: z.string().min(0), // placeholder allowed in dev
    IMGBB_API_KEY: z.string().min(0), // placeholder allowed in dev
    USE_CUSTOM_DNS: z.enum(["true", "false"]).default("false"),
    // Seed script only. Optional so normal server startup is unaffected.
    SEED_USER_PASSWORD: z.string().optional(),
    SEED_ALLOW_PRODUCTION: z.string().optional(),
    // Admin bootstrap script only. Optional so normal server startup is unaffected.
    ADMIN_NAME: z.string().optional(),
    ADMIN_EMAIL: z.string().optional(),
    ADMIN_BOOTSTRAP_PASSWORD: z.string().optional(),
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
    console.error("Invalid environment variables:");
    console.error(result.error.flatten().fieldErrors);

    process.exit(1);
}

export const env = result.data;

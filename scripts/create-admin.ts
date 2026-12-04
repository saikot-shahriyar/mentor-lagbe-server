import "dotenv/config";

import { setServers } from "node:dns";

type SeedEnv = (typeof import("../src/config/env.js"))["env"];

type AdminBootstrapConfig = {
    name: string;
    email: string;
    password: string;
};

type ExistingUser = {
    _id: unknown;
    email?: string;
    role?: string;
    plan?: string;
};

const MINIMUM_ADMIN_PASSWORD_LENGTH = 8;
const USERS_COLLECTION = "users";

const logStep = (message: string): void => {
    console.log(`[admin-bootstrap] ${message}`);
};

const logSuccess = (message: string): void => {
    console.log(`[admin-bootstrap] OK: ${message}`);
};

const normalizeEmail = (value: string): string => value.trim().toLowerCase();

const fail = (message: string): never => {
    console.error(`[admin-bootstrap] ERROR: ${message}`);
    process.exit(1);
};

const readRequiredEnv = (value: string | undefined, field: string): string => {
    const trimmed = value?.trim();
    if (trimmed) {
        return trimmed;
    }
    return fail(`${field} is missing. Add it to your .env file before running the admin bootstrap.`);
};

const getAdminBootstrapConfig = (env: SeedEnv): AdminBootstrapConfig => {
    const name = readRequiredEnv(env.ADMIN_NAME, "ADMIN_NAME");
    const email = normalizeEmail(readRequiredEnv(env.ADMIN_EMAIL, "ADMIN_EMAIL"));
    const password = readRequiredEnv(env.ADMIN_BOOTSTRAP_PASSWORD, "ADMIN_BOOTSTRAP_PASSWORD");

    const emailLooksValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    if (!emailLooksValid) {
        fail("ADMIN_EMAIL must be a valid email address.");
    }

    if (password.length < MINIMUM_ADMIN_PASSWORD_LENGTH) {
        fail(`ADMIN_BOOTSTRAP_PASSWORD must be at least ${MINIMUM_ADMIN_PASSWORD_LENGTH} characters long.`);
    }

    return { name, email, password };
};

const configureDnsIfNeeded = (useCustomDns: boolean): void => {
    if (!useCustomDns) {
        logStep("Using system DNS servers.");
        return;
    }

    // MongoDB SRV records can fail on some local DNS resolvers. This opt-in
    // fallback uses public resolvers only when explicitly enabled.
    setServers(["8.8.8.8", "1.1.1.1"]);
    logStep("Using custom DNS fallback: 8.8.8.8, 1.1.1.1");
};

const closeDatabase = async (): Promise<void> => {
    const { mongoClient } = await import("../src/config/db.js");
    await mongoClient.close();
};

const main = async (): Promise<void> => {
    // Load env after optional DNS setup so we can also apply seed-style safety defaults.
    if (!process.env.NODE_ENV) {
        process.env.NODE_ENV = "development";
    }

    const { env } = await import("../src/config/env.js");
    const config = getAdminBootstrapConfig(env);

    logStep(`Environment: ${env.NODE_ENV}`);
    logStep(`Target admin email: ${config.email}`);
    configureDnsIfNeeded(env.USE_CUSTOM_DNS === "true");

    const { connectDB, db } = await import("../src/config/db.js");
    await connectDB();

    const users = db.collection<ExistingUser>(USERS_COLLECTION);

    const existingAdmin = await users.findOne(
        { role: "admin" },
        { projection: { _id: 1, email: 1, role: 1 } },
    );

    if (existingAdmin) {
        const existingAdminEmail = normalizeEmail(existingAdmin.email ?? "");
        if (existingAdminEmail === config.email) {
            logSuccess("Admin account already exists for the configured email. No changes were made.");
            return;
        }

        logSuccess(
            `An admin account already exists (${existingAdminEmail || "email unavailable"}). Skipping to prevent multiple initial admin accounts.`,
        );
        return;
    }

    const existingUser = await users.findOne(
        { email: config.email },
        { projection: { _id: 1, email: 1, role: 1 } },
    );

    if (existingUser) {
        fail(
            `A user with ${config.email} already exists with role "${existingUser.role ?? "unknown"}". Refusing to overwrite an existing account.`,
        );
    }

    logStep("Creating admin account through BetterAuth signup (server-side only)...");

    const { auth } = await import("../src/lib/auth.js");

    const result = await auth.api.signUpEmail({
        body: {
            name: config.name,
            email: config.email,
            password: config.password,
        },
    });

    const createdUserId = result.user?.id;
    if (!createdUserId) {
        fail("BetterAuth signup did not return a user id. Admin bootstrap aborted.");
    }

    // Trusted server-side role assignment. Do not expose admin role assignment via public signup.
    const promotion = await users.updateOne(
        { email: config.email },
        { $set: { role: "admin", plan: "free" } },
    );

    if (promotion.matchedCount === 0) {
        fail("Admin account was created but could not be promoted because the user record was not found.");
    }

    const verifiedAdmin = await users.findOne(
        { email: config.email },
        { projection: { _id: 1, email: 1, role: 1, plan: 1 } },
    );

    if (!verifiedAdmin || verifiedAdmin.role !== "admin" || verifiedAdmin.plan !== "free") {
        fail("Admin bootstrap verification failed. Check the users collection manually.");
    }

    logSuccess(`Admin account is ready for ${config.email} (role=admin, plan=free).`);
    logStep("No passwords or secrets were printed.");
};

main()
    .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "Unknown admin bootstrap error.";
        console.error(`[admin-bootstrap] ERROR: ${message}`);
        process.exitCode = 1;
    })
    .finally(async () => {
        try {
            await closeDatabase();
            logStep("Database connection closed.");
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : "Unknown close error.";
            console.error(`[admin-bootstrap] ERROR: Failed to close database connection: ${message}`);
            if (process.exitCode === 0 || process.exitCode === undefined) {
                process.exitCode = 1;
            }
        }
    });

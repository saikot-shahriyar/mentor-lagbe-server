import "dotenv/config";

import { randomUUID } from "node:crypto";
import { setServers } from "node:dns";
import { ObjectId } from "mongodb";

import {
    ADMIN_BOOTSTRAP_LOCK_ID,
    ADMIN_BOOTSTRAP_LOCK_KIND,
    isReservedAdminBootstrapLockId,
    type AdminBootstrapLockDoc,
} from "../src/lib/admin-bootstrap-lock.js";
import { ADMIN_ROLE_GUARD_ID, ADMIN_ROLE_GUARD_KIND } from "../src/lib/admin-role-guard.js";

type SeedEnv = (typeof import("../src/config/env.js"))["env"];

type AdminBootstrapConfig = {
    name: string;
    email: string;
    password: string;
};

type ExistingUser = {
    _id: ObjectId | string;
    email?: string;
    role?: string;
    plan?: string;
};

const MINIMUM_ADMIN_PASSWORD_LENGTH = 8;
const USERS_COLLECTION = "users";
const LOCK_TTL_MS = 10 * 60 * 1000;

const logStep = (message: string): void => {
    console.log(`[admin-bootstrap] ${message}`);
};

const logSuccess = (message: string): void => {
    console.log(`[admin-bootstrap] OK: ${message}`);
};

const normalizeEmail = (value: string): string => value.trim().toLowerCase();

const fail = (message: string): never => {
    throw new Error(message);
};

const readRequiredEnv = (value: string | undefined, field: string): string => {
    const trimmed = value?.trim();
    if (trimmed) {
        return trimmed;
    }
    return fail(
        `${field} is missing. Add it to your .env file before running the admin bootstrap.`,
    );
};

const getAdminBootstrapConfig = (env: SeedEnv): AdminBootstrapConfig => {
    const name = readRequiredEnv(env.ADMIN_NAME, "ADMIN_NAME");
    const email = normalizeEmail(readRequiredEnv(env.ADMIN_EMAIL, "ADMIN_EMAIL"));
    const password = readRequiredEnv(
        env.ADMIN_BOOTSTRAP_PASSWORD,
        "ADMIN_BOOTSTRAP_PASSWORD",
    );

    const emailLooksValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    if (!emailLooksValid) {
        fail("ADMIN_EMAIL must be a valid email address.");
    }

    if (password.length < MINIMUM_ADMIN_PASSWORD_LENGTH) {
        fail(
            `ADMIN_BOOTSTRAP_PASSWORD must be at least ${MINIMUM_ADMIN_PASSWORD_LENGTH} characters long.`,
        );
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

const toObjectId = (id: string): ObjectId | string => {
    return ObjectId.isValid(id) ? new ObjectId(id) : id;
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

    const { connectDB, db, mongoClient } = await import("../src/config/db.js");
    let dbConnected = false;
    let lockOwner: string | null = null;
    const users = db.collection<ExistingUser>(USERS_COLLECTION);
    const lockStore = db.collection<AdminBootstrapLockDoc>(USERS_COLLECTION);

    const releaseLock = async (): Promise<void> => {
        if (!lockOwner) {
            return;
        }

        // Delete only the reserved lock document owned by this process.
        const result = await lockStore.deleteOne({
            _id: ADMIN_BOOTSTRAP_LOCK_ID,
            kind: ADMIN_BOOTSTRAP_LOCK_KIND,
            owner: lockOwner,
        });

        if (result.deletedCount > 0) {
            logStep("Bootstrap lock released.");
        }

        lockOwner = null;
    };

    try {
        await connectDB();
        dbConnected = true;

        const reportExistingAdmin = async (): Promise<boolean> => {
            const existingAdmin = await users.findOne(
                { role: "admin" },
                { projection: { _id: 1, email: 1, role: 1 } },
            );

            if (!existingAdmin) {
                return false;
            }

            const existingAdminEmail = normalizeEmail(existingAdmin.email ?? "");
            if (existingAdminEmail === config.email) {
                logSuccess(
                    "Admin account already exists for the configured email. No changes were made.",
                );
                return true;
            }

            logSuccess(
                `An admin account already exists (${existingAdminEmail || "email unavailable"}). Skipping to prevent multiple initial admin accounts.`,
            );
            return true;
        };

        // Fast path before taking the lock.
        if (await reportExistingAdmin()) {
            return;
        }

        const owner = randomUUID();
        const now = new Date();
        const staleCutoff = new Date(now.getTime() - LOCK_TTL_MS);

        try {
            await lockStore.insertOne({
                _id: ADMIN_BOOTSTRAP_LOCK_ID,
                kind: ADMIN_BOOTSTRAP_LOCK_KIND,
                lockedAt: now,
                owner,
            });
            lockOwner = owner;
        } catch (error: unknown) {
            const code = (error as { code?: number }).code;
            if (code !== 11000) {
                throw error;
            }

            // Recover stale lock or legacy/orphan reserved control doc at same ID (no active lease).
            const staleTakeover = await lockStore.findOneAndUpdate(
                {
                    _id: ADMIN_BOOTSTRAP_LOCK_ID,
                    $or: [
                        { kind: ADMIN_BOOTSTRAP_LOCK_KIND, lockedAt: { $lt: staleCutoff } },
                        { kind: { $ne: ADMIN_BOOTSTRAP_LOCK_KIND }, owner: { $exists: false } },
                    ],
                },
                { $set: { kind: ADMIN_BOOTSTRAP_LOCK_KIND, lockedAt: new Date(), owner } },
                { returnDocument: "after" },
            );

            if (!staleTakeover) {
                const legacyGuard = await lockStore.findOneAndDelete({
                    _id: ADMIN_ROLE_GUARD_ID,
                    kind: ADMIN_ROLE_GUARD_KIND,
                    owner: { $exists: false },
                } as never);

                if (legacyGuard) {
                    try {
                        await lockStore.insertOne({
                            _id: ADMIN_BOOTSTRAP_LOCK_ID,
                            kind: ADMIN_BOOTSTRAP_LOCK_KIND,
                            lockedAt: new Date(),
                            owner,
                        });
                        lockOwner = owner;
                        logStep("Recovered a legacy admin role guard lock document.");
                    } catch (retryError: unknown) {
                        const retryCode = (retryError as { code?: number }).code;
                        if (retryCode !== 11000) {
                            throw retryError;
                        }
                        fail(
                            "Another admin bootstrap process is already running. Try again after it completes.",
                        );
                    }
                } else {
                    fail(
                        "Another admin bootstrap process is already running. Try again after it completes.",
                    );
                }
            } else {
                lockOwner = owner;
                logStep("Recovered a stale bootstrap lock.");
            }
        }

        logStep("Bootstrap lock acquired.");

        // Re-check inside the lock to close the race window.
        if (await reportExistingAdmin()) {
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

        logStep(
            "Creating admin account through BetterAuth signup (server-side only)...",
        );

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
            fail(
                "BetterAuth signup did not return a user id. Admin bootstrap aborted.",
            );
        }

        if (isReservedAdminBootstrapLockId(createdUserId)) {
            fail("Bootstrap aborted: unexpected reserved lock document id.");
        }

        const createdUserObjectId = toObjectId(createdUserId);

        // Trusted server-side role assignment. Do not expose admin role assignment via public signup.
        try {
            const promotion = await users.updateOne(
                { _id: createdUserObjectId },
                { $set: { role: "admin", plan: "free" } },
            );

            if (promotion.matchedCount === 0) {
                fail(
                    "Admin account was created but could not be promoted because the created user record was not found by id.",
                );
            }
        } catch (error: unknown) {
            const code = (error as { code?: number }).code;
            if (code === 11000) {
                // Defensive cleanup: remove only the just-created incomplete account.
                await users.deleteOne({ _id: createdUserObjectId, role: { $ne: "admin" } });
                await db.collection("account").deleteMany({ userId: createdUserId });
                await db.collection("session").deleteMany({ userId: createdUserId });
                fail(
                    "Admin promotion hit a duplicate-key constraint. The incomplete bootstrap account was cleaned up.",
                );
            }
            throw error;
        }

        const verifiedAdmin = await users.findOne(
            { _id: createdUserObjectId },
            { projection: { _id: 1, email: 1, role: 1, plan: 1 } },
        );

        if (
            !verifiedAdmin ||
            verifiedAdmin.role !== "admin" ||
            verifiedAdmin.plan !== "free"
        ) {
            fail(
                "Admin bootstrap verification failed. Check the users collection manually.",
            );
        }

        logSuccess(
            `Admin account is ready for ${config.email} (role=admin, plan=free).`,
        );
        logStep("No passwords or secrets were printed.");
    } finally {
        if (dbConnected) {
            try {
                await releaseLock();
            } catch (error: unknown) {
                const message =
                    error instanceof Error ? error.message : "Unknown lock release error.";
                console.error(
                    `[admin-bootstrap] ERROR: Failed to release bootstrap lock: ${message}`,
                );
                process.exitCode = 1;
            }

            try {
                await mongoClient.close();
                logStep("Database connection closed.");
            } catch (error: unknown) {
                const message =
                    error instanceof Error
                        ? error.message
                        : "Unknown database close error.";
                console.error(
                    `[admin-bootstrap] ERROR: Failed to close database connection: ${message}`,
                );
                process.exitCode = 1;
            }
        }
    }
};

main().catch((error: unknown) => {
    const message =
        error instanceof Error ? error.message : "Unknown admin bootstrap error.";
    console.error(`[admin-bootstrap] ERROR: ${message}`);
    process.exitCode = 1;
});

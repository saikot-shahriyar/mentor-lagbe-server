import "dotenv/config";

import { setServers } from "node:dns";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { ObjectId, type Collection, type Db } from "mongodb";

import { excludeAdminBootstrapLockFilter } from "../src/lib/admin-bootstrap-lock.js";

type SeedEnv = (typeof import("../src/config/env.js"))["env"];

type UserDoc = {
    _id: ObjectId;
    name?: string;
    email?: string;
    role?: string;
    plan?: string;
    tokenVersion?: number;
    createdAt?: unknown;
};

const TARGET_ADMIN_EMAIL = "admin@mentorlagbe.com";
const USERS_COLLECTION = "users";

const logStep = (message: string): void => {
    console.log(`[replace-admin] ${message}`);
};

const logSuccess = (message: string): void => {
    console.log(`[replace-admin] OK: ${message}`);
};

const logWarn = (message: string): void => {
    console.warn(`[replace-admin] WARNING: ${message}`);
};

const normalizeEmail = (value: string): string => value.trim().toLowerCase();

const fail = (message: string): never => {
    throw new Error(message);
};

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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

const promptForConfirmation = async (prompt: string): Promise<string> => {
    if (!input.isTTY) {
        fail(
            "Interactive confirmation is required but stdin is not a TTY. " +
            "Run this script from an interactive terminal.",
        );
    }

    const rl = createInterface({ input, output });
    try {
        return (await rl.question(prompt)).trim();
    } finally {
        rl.close();
    }
};

const confirmProductionRun = async (dbName: string): Promise<void> => {
    logWarn("You are targeting a PRODUCTION environment.");
    logWarn("This script will modify admin roles in the production database.");
    const answer = await promptForConfirmation(
        `Type the database name (${dbName}) to confirm production admin replacement: `,
    );

    if (answer !== dbName) {
        fail("Production confirmation did not match. No changes were made.");
    }
};

const confirmDevelopmentRun = async (): Promise<void> => {
    const answer = await promptForConfirmation(
        "Type YES to continue with admin replacement: ",
    );
    if (answer !== "YES") {
        fail("Confirmation was not provided. No changes were made.");
    }
};

const findTargetUser = async (
    users: Collection<UserDoc>,
    email: string,
): Promise<UserDoc | null> => {
    const normalized = normalizeEmail(email);
    return users.findOne({
        ...excludeAdminBootstrapLockFilter,
        email: { $regex: `^${escapeRegex(normalized)}$`, $options: "i" },
    });
};

const findOtherAdmins = async (
    users: Collection<UserDoc>,
    targetId: ObjectId,
): Promise<UserDoc[]> => {
    // The reserved bootstrap lock document is not an admin user; role:"admin"
    // already excludes it. Exclude the target so we only list admins to demote.
    return users
        .find({
            role: "admin",
            _id: { $ne: targetId },
        })
        .project({ _id: 1, email: 1, role: 1, tokenVersion: 1 })
        .toArray() as Promise<UserDoc[]>;
};

const logUserSummary = (label: string, user: UserDoc): void => {
    const email = typeof user.email === "string" ? user.email : "(email unavailable)";
    const role = typeof user.role === "string" ? user.role : "(role unavailable)";
    logStep(`${label}: email=${email}, role=${role}`);
};

const verifyFinalState = async (users: Collection<UserDoc>, targetId: ObjectId): Promise<void> => {
    const target = await users.findOne(
        { _id: targetId },
        { projection: { _id: 1, email: 1, role: 1, tokenVersion: 1 } },
    );

    if (!target) {
        fail("Verification failed: target account could not be found after update.");
    }
    const verifiedTarget = target as UserDoc;
    if (verifiedTarget.role !== "admin") {
        fail(`Verification failed: target account role is "${String(verifiedTarget.role)}", expected "admin".`);
    }

    const remainingAdmins = await users
        .find(
            { ...excludeAdminBootstrapLockFilter, role: "admin" },
            { projection: { _id: 1, email: 1, role: 1 } },
        )
        .toArray();

    if (remainingAdmins.length !== 1) {
        fail(
            `Verification failed: expected exactly 1 admin after replacement, found ${remainingAdmins.length}.`,
        );
    }

    const [onlyAdmin] = remainingAdmins;
    const onlyAdminId = String((onlyAdmin as { _id?: unknown })._id);
    const targetIdString = String(targetId);
    if (onlyAdminId !== targetIdString) {
        fail("Verification failed: the remaining admin is not the target account.");
    }
};

const main = async (): Promise<void> => {
    // Load env after optional DNS setup so local/dev defaults behave consistently.
    if (!process.env.NODE_ENV) {
        process.env.NODE_ENV = "development";
    }

    const { env } = await import("../src/config/env.js");
    const typedEnv: SeedEnv = env;

    configureDnsIfNeeded(typedEnv.USE_CUSTOM_DNS === "true");

    const targetEmail = normalizeEmail(TARGET_ADMIN_EMAIL);
    logStep(`Environment: ${typedEnv.NODE_ENV}`);
    logStep(`Database: ${typedEnv.DB_NAME}`);
    logStep(`Target admin email: ${targetEmail}`);
    logStep("This script will not create, delete, or modify user passwords/secrets.");

    if (typedEnv.NODE_ENV === "production") {
        await confirmProductionRun(typedEnv.DB_NAME);
    } else {
        await confirmDevelopmentRun();
    }

    const { connectDB, db, mongoClient } = await import("../src/config/db.js");
    let dbConnected = false;
    const users: Collection<UserDoc> = (db as Db).collection<UserDoc>(USERS_COLLECTION);

    try {
        await connectDB();
        dbConnected = true;

        const targetUser = await findTargetUser(users, targetEmail);
        if (!targetUser) {
            fail(
                `Target account not found for ${targetEmail}. No changes were made. ` +
                "Ensure the account has registered and signed in before running this script.",
            );
        }
        const target = targetUser as UserDoc;

        logUserSummary("Target account (current)", target);

        const otherAdmins = await findOtherAdmins(users, target._id);
        if (otherAdmins.length === 0) {
            logStep("No other admin accounts found.");
        } else {
            logStep(`Other admin account(s) to demote: ${otherAdmins.length}`);
            for (const admin of otherAdmins) {
                logUserSummary(" - Existing admin", admin);
            }
        }

        const targetIsAlreadyAdmin = target.role === "admin";
        if (targetIsAlreadyAdmin && otherAdmins.length === 0) {
            logSuccess("Target account is already the only admin. No changes were made.");
            return;
        }

        // Promote target first to avoid leaving the system without an admin.
        if (!targetIsAlreadyAdmin) {
            const promotion = await users.updateOne(
                { _id: target._id, role: { $ne: "admin" } },
                { $set: { role: "admin" }, $inc: { tokenVersion: 1 } },
            );

            if (promotion.matchedCount === 0) {
                // Re-read to handle an unlikely concurrent change safely.
                const latest = await findTargetUser(users, targetEmail);
                if (!latest || latest.role !== "admin") {
                    fail("Failed to promote the target account to admin. No demotions were performed.");
                }
                logStep("Target account was promoted concurrently.");
            } else {
                logSuccess("Target account promoted to admin (tokenVersion incremented).");
            }
        } else {
            logStep("Target account is already admin; skipping promotion.");
        }

        // Demote any other admin accounts. Exclude target so we never demote it.
        // The reserved bootstrap lock doc is not an admin, so role:"admin" already excludes it.
        const demotion = await users.updateMany(
            {
                role: "admin",
                _id: { $ne: target._id },
            },
            { $set: { role: "student" }, $inc: { tokenVersion: 1 } },
        );

        if (demotion.modifiedCount > 0) {
            logSuccess(`Demoted ${demotion.modifiedCount} other admin account(s) to student (tokenVersion incremented).`);
        } else {
            logStep("No other admin accounts required demotion.");
        }

        await verifyFinalState(users, target._id);

        logSuccess(`Admin replacement complete. ${targetEmail} is now the only admin.`);
        logStep("Previous admin JWTs are invalidated by tokenVersion mismatch (enforced by auth middleware).");
        logStep("No passwords, tokens, or secrets were printed.");
    } finally {
        if (dbConnected) {
            try {
                await mongoClient.close();
                logStep("Database connection closed.");
            } catch (error: unknown) {
                const message = error instanceof Error ? error.message : "Unknown database close error.";
                console.error(`[replace-admin] ERROR: Failed to close database connection: ${message}`);
                process.exitCode = 1;
            }
        }
    }
};

main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unknown admin replacement error.";
    console.error(`[replace-admin] ERROR: ${message}`);
    process.exitCode = 1;
});

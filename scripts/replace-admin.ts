import "dotenv/config";

import { setServers } from "node:dns";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";

import {
    executeAdminReplacement,
    validateAdminReplacementConfig,
} from "../src/lib/admin-replacement.js";

type SeedEnv = (typeof import("../src/config/env.js"))["env"];

const logStep = (message: string): void => {
    console.log(`[replace-admin] ${message}`);
};

const logSuccess = (message: string): void => {
    console.log(`[replace-admin] OK: ${message}`);
};

const logWarn = (message: string): void => {
    console.warn(`[replace-admin] WARNING: ${message}`);
};

const fail = (message: string): never => {
    throw new Error(message);
};

const configureDnsIfNeeded = (useCustomDns: boolean): void => {
    if (!useCustomDns) {
        logStep("Using system DNS servers.");
        return;
    }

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
    logWarn("This script will replace the Admin role in the production database.");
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

const main = async (): Promise<void> => {
    const dryRun = process.argv.includes("--dry-run");

    if (!process.env.NODE_ENV) {
        process.env.NODE_ENV = "development";
    }

    const { env } = await import("../src/config/env.js");
    const typedEnv: SeedEnv = env;

    // Validate target email & optional password format before connecting or prompting.
    const config = validateAdminReplacementConfig(typedEnv);

    configureDnsIfNeeded(typedEnv.USE_CUSTOM_DNS === "true");

    logStep(`Environment: ${typedEnv.NODE_ENV}`);
    logStep(`Database: ${typedEnv.DB_NAME}`);
    logStep(`Target admin email: ${config.email}`);
    logStep(`Mode: ${dryRun ? "DRY RUN (no database mutations)" : "LIVE"}`);
    logStep("No passwords, tokens, or secrets will be printed.");

    if (!dryRun) {
        if (typedEnv.NODE_ENV === "production") {
            await confirmProductionRun(typedEnv.DB_NAME);
        } else {
            await confirmDevelopmentRun();
        }
    }

    const { connectDB, db, mongoClient } = await import("../src/config/db.js");
    let dbConnected = false;

    try {
        if (dryRun) {
            logStep("Skipping index initialization in dry-run mode (read-only).");
        }
        await connectDB({ ensureIndexes: !dryRun });
        dbConnected = true;

        const result = await executeAdminReplacement({
            db,
            startSession: () => mongoClient.startSession(),
            signUpEmail: async ({ name, email, password }) => {
                // Lazy-load BetterAuth only when a new account must be created,
                // preventing background index tasks during dry-run or reuse paths.
                const { auth } = await import("../src/lib/auth.js");
                return auth.api.signUpEmail({ body: { name, email, password } });
            },
            env: typedEnv,
            dryRun,
            log: logStep,
        });

        if (result.status === "dry_run") {
            logSuccess(
                `Dry run complete for ${result.targetEmail}. ` +
                    `createdNewAccount=${String(result.createdNewAccount)}, demotedCount=${result.demotedCount}.`,
            );
            return;
        }

        if (result.status === "noop") {
            logSuccess(
                `${result.targetEmail} is already the only admin. No role changes were needed.`,
            );
            return;
        }

        logSuccess(
            `Admin replacement complete. ${result.targetEmail} is now the only admin ` +
                `(demoted=${result.demotedCount}, remainingAdmins=${result.remainingAdminCount}).`,
        );
        logStep(
            "Previous admin JWTs are invalidated by tokenVersion mismatch (enforced by auth middleware).",
        );
    } finally {
        if (dbConnected) {
            try {
                await mongoClient.close();
                logStep("Database connection closed.");
            } catch (error: unknown) {
                const message =
                    error instanceof Error ? error.message : "Unknown database close error.";
                console.error(
                    `[replace-admin] ERROR: Failed to close database connection: ${message}`,
                );
                process.exitCode = 1;
            }
        }
    }
};

main().catch((error: unknown) => {
    const message =
        error instanceof Error ? error.message : "Unknown admin replacement error.";
    console.error(`[replace-admin] ERROR: ${message}`);
    process.exitCode = 1;
});

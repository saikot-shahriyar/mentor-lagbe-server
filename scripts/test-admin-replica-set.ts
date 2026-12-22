import assert from "node:assert/strict";
import { setServers } from "node:dns";
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { MongoClient, ObjectId, type ClientSession } from "mongodb";

import {
    ADMIN_BOOTSTRAP_LOCK_ID,
    ADMIN_BOOTSTRAP_LOCK_KIND,
} from "../src/lib/admin-bootstrap-lock.js";
import {
    AdminReplacementError,
    executeAdminReplacement,
} from "../src/lib/admin-replacement.js";
import { ADMIN_ROLE_GUARD_ID } from "../src/lib/admin-role-guard.js";
import { excludeReservedUserDocsFilter } from "../src/lib/reserved-user-docs.js";

const EXPECTED_TEST_DB_NAME = "mentorlagbe_admin_test";

function loadLocalEnvFiles(): void {
    // Load .env.test first (if present) so isolated test vars don't need to live in .env,
    // then load .env for MONGODB_URI / DB_NAME comparison without overriding .env.test.
    const envTestPath = path.resolve(process.cwd(), ".env.test");
    if (fs.existsSync(envTestPath)) {
        dotenv.config({ path: envTestPath });
    }
    dotenv.config();
}

function extractClusterHost(uri: string): string | null {
    try {
        const normalized = uri.replace(/^mongodb\+srv:\/\//i, "https://").replace(/^mongodb:\/\//i, "http://");
        const parsed = new URL(normalized);
        return parsed.host.toLowerCase() || null;
    } catch {
        return null;
    }
}

function extractDbNameFromUri(uri: string): string | null {
    try {
        const normalized = uri.replace(/^mongodb\+srv:\/\//i, "https://").replace(/^mongodb:\/\//i, "http://");
        const parsed = new URL(normalized);
        const pathname = parsed.pathname.replace(/^\/+/, "").trim();
        return pathname || null;
    } catch {
        return null;
    }
}

function assertIsolatedTestEnvironment(): { replicaUri: string; dbName: string } {
    const replicaUri = process.env.TEST_MONGODB_REPLICA_URI?.trim();
    if (!replicaUri) {
        throw new Error(
            "TEST_MONGODB_REPLICA_URI is missing. Add it to .env.test (gitignored) or your shell environment.",
        );
    }

    if (!/^mongodb(\+srv)?:\/\//i.test(replicaUri)) {
        throw new Error("TEST_MONGODB_REPLICA_URI must be a valid mongodb:// or mongodb+srv:// URI.");
    }

    const prodUri = process.env.MONGODB_URI?.trim();
    if (!prodUri) {
        throw new Error(
            "MONGODB_URI is not loaded, so production isolation cannot be verified. Fail closed.",
        );
    }

    if (replicaUri === prodUri) {
        throw new Error("ABORTED: TEST_MONGODB_REPLICA_URI matches MONGODB_URI.");
    }

    const prodDbName = process.env.DB_NAME?.trim();
    if (!prodDbName) {
        throw new Error(
            "DB_NAME is not loaded, so production database isolation cannot be verified. Fail closed.",
        );
    }

    if (prodDbName === EXPECTED_TEST_DB_NAME) {
        throw new Error(
            `ABORTED: Production DB_NAME matches "${EXPECTED_TEST_DB_NAME}". Fail closed.`,
        );
    }

    const testHost = extractClusterHost(replicaUri);
    const prodHost = extractClusterHost(prodUri);
    if (!testHost || !prodHost) {
        throw new Error("ABORTED: Unable to parse cluster hostnames to verify URI format. Fail closed.");
    }

    const uriDbName = extractDbNameFromUri(replicaUri);
    if (uriDbName && uriDbName !== EXPECTED_TEST_DB_NAME) {
        throw new Error(
            `ABORTED: TEST_MONGODB_REPLICA_URI path database must be "${EXPECTED_TEST_DB_NAME}", got "${uriDbName}".`,
        );
    }

    const dbName = process.env.TEST_MONGODB_DB_NAME?.trim() || uriDbName || EXPECTED_TEST_DB_NAME;

    if (dbName !== EXPECTED_TEST_DB_NAME) {
        throw new Error(
            `ABORTED: Expected isolated test database "${EXPECTED_TEST_DB_NAME}", got "${dbName}".`,
        );
    }

    if (dbName === prodDbName) {
        throw new Error("ABORTED: Test database name matches production DB_NAME.");
    }

    return { replicaUri, dbName };
}

async function main() {
    loadLocalEnvFiles();
    const { replicaUri, dbName } = assertIsolatedTestEnvironment();

    if (process.env.USE_CUSTOM_DNS === "true") {
        setServers(["8.8.8.8", "1.1.1.1"]);
    }

    const client = new MongoClient(replicaUri);
    await client.connect();

    const db = client.db(dbName);
    const users = db.collection("users");
    const createdIds: ObjectId[] = [];

    const cleanupTestDocs = async () => {
        const idsToRemove = [
            ...createdIds,
            ADMIN_BOOTSTRAP_LOCK_ID,
            ADMIN_ROLE_GUARD_ID,
        ];
        await users.deleteMany({ _id: { $in: idsToRemove } });
        createdIds.length = 0;
    };

    try {
        // Verify the connected Atlas/local cluster is a real Replica Set.
        const hello = await db.command({ hello: 1 });
        if (!hello.setName) {
            throw new Error(
                "ABORTED: Connected MongoDB deployment is not a Replica Set (missing setName).",
            );
        }
        console.log(`[replica-test] Connected to isolated Replica Set (${String(hello.setName)}), db=${dbName}`);

        await cleanupTestDocs();

        // -----------------------------------------------------------------
        // Test A: Successful Replacement (create new Admin + demote old)
        // -----------------------------------------------------------------
        const oldAdminId = new ObjectId();
        const newAdminId = new ObjectId();
        createdIds.push(oldAdminId, newAdminId);

        await users.insertOne({
            _id: oldAdminId,
            name: "Test Old Admin",
            email: "test-old-admin@example.test",
            role: "admin",
            plan: "free",
            tokenVersion: 0,
            createdAt: new Date(),
        });

        const resA = await executeAdminReplacement({
            db,
            startSession: () => client.startSession(),
            signUpEmail: async ({ name, email }) => {
                await users.insertOne({
                    _id: newAdminId,
                    name,
                    email,
                    role: "student",
                    plan: "free",
                    tokenVersion: 0,
                    createdAt: new Date(),
                });
                return { user: { id: newAdminId.toHexString() } };
            },
            env: {
                ADMIN_NAME: "Test New Admin",
                ADMIN_EMAIL: "test-new-admin@example.test",
                ADMIN_BOOTSTRAP_PASSWORD: "TestPassword123!",
            },
        });

        assert.equal(resA.status, "replaced");
        assert.equal(resA.createdNewAccount, true);
        assert.equal(resA.demotedCount, 1);

        const adminsA = await users
            .find({ ...excludeReservedUserDocsFilter, role: "admin" })
            .toArray();
        assert.equal(adminsA.length, 1);
        assert.equal(adminsA[0]._id.toHexString(), newAdminId.toHexString());
        assert.equal(adminsA[0].tokenVersion, 1);

        const oldAdminAfterA = await users.findOne({ _id: oldAdminId });
        assert.equal(oldAdminAfterA?.role, "student");
        assert.equal(oldAdminAfterA?.tokenVersion, 1);
        console.log("PASS Test A: Successful Replacement");

        await cleanupTestDocs();

        // -----------------------------------------------------------------
        // Test B: Existing New Admin Email (password/account untouched)
        // -----------------------------------------------------------------
        const oldAdminB = new ObjectId();
        const existingTargetB = new ObjectId();
        createdIds.push(oldAdminB, existingTargetB);

        await users.insertMany([
            {
                _id: oldAdminB,
                name: "Old Admin B",
                email: "old-b@example.test",
                role: "admin",
                plan: "free",
                tokenVersion: 2,
                createdAt: new Date(),
            },
            {
                _id: existingTargetB,
                name: "Existing Student B",
                email: "existing-b@example.test",
                role: "student",
                plan: "free",
                tokenVersion: 1,
                passwordMarker: "original-hash-preserved",
                createdAt: new Date(),
            },
        ]);

        let signUpCalledB = false;
        const resB = await executeAdminReplacement({
            db,
            startSession: () => client.startSession(),
            signUpEmail: async () => {
                signUpCalledB = true;
                return { user: null };
            },
            env: { ADMIN_EMAIL: "existing-b@example.test" },
        });

        assert.equal(signUpCalledB, false);
        assert.equal(resB.status, "replaced");
        assert.equal(resB.createdNewAccount, false);

        const promotedB = await users.findOne({ _id: existingTargetB });
        assert.equal(promotedB?.role, "admin");
        assert.equal(promotedB?.tokenVersion, 2);
        assert.equal(promotedB?.passwordMarker, "original-hash-preserved");
        console.log("PASS Test B: Existing New Admin Email (password untouched)");

        await cleanupTestDocs();

        // -----------------------------------------------------------------
        // Test C: Transaction Rollback
        // -----------------------------------------------------------------
        const oldAdminC = new ObjectId();
        const targetC = new ObjectId();
        createdIds.push(oldAdminC, targetC);

        await users.insertMany([
            {
                _id: oldAdminC,
                name: "Old Admin C",
                email: "old-c@example.test",
                role: "admin",
                plan: "free",
                tokenVersion: 5,
                createdAt: new Date(),
            },
            {
                _id: targetC,
                name: "Target C",
                email: "target-c@example.test",
                role: "student",
                plan: "free",
                tokenVersion: 0,
                createdAt: new Date(),
            },
        ]);

        const failingSession = (): ClientSession => {
            const real = client.startSession();
            const origWithTx = real.withTransaction.bind(real);
            real.withTransaction = async (fn) => {
                return origWithTx(async (s) => {
                    await fn(s);
                    throw new Error("Injected post-update failure");
                });
            };
            return real;
        };

        await assert.rejects(
            () =>
                executeAdminReplacement({
                    db,
                    startSession: failingSession,
                    signUpEmail: async () => ({ user: null }),
                    env: { ADMIN_EMAIL: "target-c@example.test" },
                }),
            (e: unknown) => e instanceof AdminReplacementError,
        );

        const oldAfterC = await users.findOne({ _id: oldAdminC });
        const targetAfterC = await users.findOne({ _id: targetC });
        assert.equal(oldAfterC?.role, "admin");
        assert.equal(oldAfterC?.tokenVersion, 5);
        assert.equal(targetAfterC?.role, "student");
        assert.equal(targetAfterC?.tokenVersion, 0);
        console.log("PASS Test C: Transaction Rollback");

        await cleanupTestDocs();

        // -----------------------------------------------------------------
        // Test D: Unsupported Transaction Fails Safely
        // -----------------------------------------------------------------
        const oldAdminD = new ObjectId();
        const targetD = new ObjectId();
        createdIds.push(oldAdminD, targetD);

        await users.insertMany([
            {
                _id: oldAdminD,
                name: "Old Admin D",
                email: "old-d@example.test",
                role: "admin",
                plan: "free",
                tokenVersion: 0,
            },
            {
                _id: targetD,
                name: "Target D",
                email: "target-d@example.test",
                role: "student",
                plan: "free",
                tokenVersion: 0,
            },
        ]);

        const unsupportedSession = (): ClientSession =>
            ({
                async withTransaction() {
                    throw new Error(
                        "Transaction numbers are only allowed on a replica set member or mongos",
                    );
                },
                async endSession() {
                    return;
                },
            }) as unknown as ClientSession;

        await assert.rejects(
            () =>
                executeAdminReplacement({
                    db,
                    startSession: unsupportedSession,
                    signUpEmail: async () => ({ user: null }),
                    env: { ADMIN_EMAIL: "target-d@example.test" },
                }),
            (e: unknown) =>
                e instanceof AdminReplacementError &&
                /requires MongoDB transaction support/i.test(e.message),
        );

        assert.equal((await users.findOne({ _id: oldAdminD }))?.role, "admin");
        assert.equal((await users.findOne({ _id: targetD }))?.role, "student");
        console.log("PASS Test D: Unsupported Transaction Fails Safely");

        await cleanupTestDocs();

        // -----------------------------------------------------------------
        // Test E: Locking & Concurrency
        // -----------------------------------------------------------------
        const oldAdminE = new ObjectId();
        const targetE1 = new ObjectId();
        const targetE2 = new ObjectId();
        createdIds.push(oldAdminE, targetE1, targetE2);

        await users.insertMany([
            {
                _id: oldAdminE,
                name: "Old Admin E",
                email: "old-e@example.test",
                role: "admin",
                plan: "free",
                tokenVersion: 0,
            },
            {
                _id: targetE1,
                name: "Target E1",
                email: "target-e1@example.test",
                role: "student",
                plan: "free",
                tokenVersion: 0,
            },
            {
                _id: targetE2,
                name: "Target E2",
                email: "target-e2@example.test",
                role: "student",
                plan: "free",
                tokenVersion: 0,
            },
        ]);

        const [r1, r2] = await Promise.allSettled([
            executeAdminReplacement({
                db,
                startSession: () => client.startSession(),
                signUpEmail: async () => ({ user: null }),
                env: { ADMIN_EMAIL: "target-e1@example.test" },
            }),
            executeAdminReplacement({
                db,
                startSession: () => client.startSession(),
                signUpEmail: async () => ({ user: null }),
                env: { ADMIN_EMAIL: "target-e2@example.test" },
            }),
        ]);

        const fulfilledCount = [r1, r2].filter((r) => r.status === "fulfilled").length;
        const rejectedCount = [r1, r2].filter((r) => r.status === "rejected").length;
        assert.equal(fulfilledCount, 1);
        assert.equal(rejectedCount, 1);

        const adminsE = await users
            .find({ ...excludeReservedUserDocsFilter, role: "admin" })
            .toArray();
        assert.equal(adminsE.length, 1);
        const lockRemaining = await users.findOne({
            _id: ADMIN_BOOTSTRAP_LOCK_ID,
            kind: ADMIN_BOOTSTRAP_LOCK_KIND,
        });
        assert.equal(lockRemaining, null);
        console.log("PASS Test E: Locking & Concurrency");

        await cleanupTestDocs();

        // -----------------------------------------------------------------
        // Test F: Dry-run (no DB mutations, no lock acquired)
        // -----------------------------------------------------------------
        const oldAdminF = new ObjectId();
        createdIds.push(oldAdminF);

        await users.insertOne({
            _id: oldAdminF,
            name: "Old Admin F",
            email: "old-f@example.test",
            role: "admin",
            plan: "free",
            tokenVersion: 0,
        });

        let signUpCalledF = false;
        const resF = await executeAdminReplacement({
            db,
            startSession: () => client.startSession(),
            signUpEmail: async () => {
                signUpCalledF = true;
                return { user: null };
            },
            env: {
                ADMIN_NAME: "Dry Run Admin",
                ADMIN_EMAIL: "dry-run-f@example.test",
                ADMIN_BOOTSTRAP_PASSWORD: "StrongPassword123",
            },
            dryRun: true,
        });

        assert.equal(signUpCalledF, false);
        assert.equal(resF.status, "dry_run");
        assert.equal(resF.createdNewAccount, true);
        assert.equal(resF.demotedCount, 1);
        assert.equal(
            await users.countDocuments({ ...excludeReservedUserDocsFilter, _id: { $in: createdIds } }),
            1,
        );
        assert.equal(await users.findOne({ _id: ADMIN_BOOTSTRAP_LOCK_ID }), null);
        console.log("PASS Test F: Dry-run");

        await cleanupTestDocs();

        // -----------------------------------------------------------------
        // Test G: Non-sparse unique email index (production-like) does not conflict
        // -----------------------------------------------------------------
        try {
            await users.dropIndex("users_email_uidx");
        } catch {
            // ignore if absent
        }
        await users.createIndex(
            { email: 1 },
            { unique: true, name: "users_email_uidx" },
        );

        const oldAdminG = new ObjectId();
        const targetG = new ObjectId();
        createdIds.push(oldAdminG, targetG);

        await users.insertMany([
            {
                _id: oldAdminG,
                name: "Old Admin G",
                email: "old-g@example.test",
                role: "admin",
                plan: "free",
                tokenVersion: 0,
                createdAt: new Date(),
            },
            {
                _id: targetG,
                name: "Target G",
                email: "target-g@example.test",
                role: "student",
                plan: "free",
                tokenVersion: 0,
                createdAt: new Date(),
            },
        ]);

        const resG = await executeAdminReplacement({
            db,
            startSession: () => client.startSession(),
            signUpEmail: async () => {
                throw new Error("signUpEmail must not be called for existing target");
            },
            env: { ADMIN_EMAIL: "target-g@example.test" },
        });

        assert.equal(resG.status, "replaced");
        assert.equal(resG.createdNewAccount, false);
        assert.equal(await users.findOne({ _id: ADMIN_BOOTSTRAP_LOCK_ID }), null);
        assert.equal(await users.findOne({ _id: ADMIN_ROLE_GUARD_ID }), null);
        const adminsG = await users
            .find({ ...excludeReservedUserDocsFilter, role: "admin" }, { projection: { _id: 1 } })
            .toArray();
        assert.equal(adminsG.length, 1);
        assert.equal(adminsG[0]._id.toHexString(), targetG.toHexString());
        console.log("PASS Test G: Non-sparse unique email index");

        await cleanupTestDocs();

        // -----------------------------------------------------------------
        // Test H: Mismatched/stolen lock owner fails safely inside transaction
        // -----------------------------------------------------------------
        const oldAdminH = new ObjectId();
        const targetH = new ObjectId();
        createdIds.push(oldAdminH, targetH);

        await users.insertMany([
            {
                _id: oldAdminH,
                name: "Old Admin H",
                email: "old-h@example.test",
                role: "admin",
                plan: "free",
                tokenVersion: 3,
                createdAt: new Date(),
            },
            {
                _id: targetH,
                name: "Target H",
                email: "target-h@example.test",
                role: "student",
                plan: "free",
                tokenVersion: 1,
                createdAt: new Date(),
            },
        ]);

        const stolenLockSession = (): ClientSession => {
            const real = client.startSession();
            const origWithTx = real.withTransaction.bind(real);
            real.withTransaction = async (fn) => {
                return origWithTx(async (s) => {
                    // Simulate lock theft after tx starts but before role changes.
                    await users.updateOne(
                        { _id: ADMIN_BOOTSTRAP_LOCK_ID, kind: ADMIN_BOOTSTRAP_LOCK_KIND },
                        { $set: { owner: "stolen-by-other-process" } },
                        { session: s },
                    );
                    return fn(s);
                });
            };
            return real;
        };

        await assert.rejects(
            () =>
                executeAdminReplacement({
                    db,
                    startSession: stolenLockSession,
                    signUpEmail: async () => ({ user: null }),
                    env: { ADMIN_EMAIL: "target-h@example.test" },
                }),
            (e: unknown) =>
                e instanceof AdminReplacementError &&
                /lock was lost|owned by another process/i.test(e.message),
        );

        assert.equal((await users.findOne({ _id: oldAdminH }))?.role, "admin");
        assert.equal((await users.findOne({ _id: oldAdminH }))?.tokenVersion, 3);
        assert.equal((await users.findOne({ _id: targetH }))?.role, "student");
        assert.equal((await users.findOne({ _id: targetH }))?.tokenVersion, 1);
        assert.equal(await users.findOne({ _id: ADMIN_BOOTSTRAP_LOCK_ID }), null);
        console.log("PASS Test H: Mismatched lock owner fails safely");

        console.log("\n8/8 Real MongoDB Replica Set tests passed.");
    } finally {
        await cleanupTestDocs().catch(() => {});
        try {
            await users.dropIndex("users_email_uidx");
        } catch {
            // ignore
        }
        await client.close();
    }
}

main().catch((err) => {
    const message = err instanceof Error ? err.message : "Unknown replica set test error.";
    console.error(`[replica-test] FAILED: ${message}`);
    process.exit(1);
});

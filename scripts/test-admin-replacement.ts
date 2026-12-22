import assert from "node:assert/strict";
import { ObjectId, type ClientSession, type Db } from "mongodb";

import {
    ADMIN_BOOTSTRAP_LOCK_ID,
    ADMIN_BOOTSTRAP_LOCK_KIND,
} from "../src/lib/admin-bootstrap-lock.js";
import { ADMIN_ROLE_GUARD_ID } from "../src/lib/admin-role-guard.js";
import {
    AdminReplacementError,
    executeAdminReplacement,
    type ReplacementUserDoc,
    validateAdminReplacementConfig,
} from "../src/lib/admin-replacement.js";

// Ensure env schema can load in test-only environments without a real .env file.
process.env.NODE_ENV ??= "test";
process.env.CLIENT_URL ??= "http://localhost:3000";
process.env.SERVER_URL ??= "http://localhost:5000";
process.env.MONGODB_URI ??= "mongodb://localhost:27017/mentorlagbe_test";
process.env.DB_NAME ??= "mentorlagbe_test";
process.env.BETTER_AUTH_SECRET ??= "test-secret-only-not-production";
process.env.BETTER_AUTH_URL ??= "http://localhost:5000";
process.env.STRIPE_SECRET_KEY ??= "";
process.env.STRIPE_WEBHOOK_SECRET ??= "";
process.env.IMGBB_API_KEY ??= "";

type StoredDoc = Record<string, unknown> & { _id: ObjectId };

function matchesFilter(doc: StoredDoc, filter: Record<string, unknown>): boolean {
    for (const [key, cond] of Object.entries(filter)) {
        if (key === "$and" && Array.isArray(cond)) {
            if (!cond.every((sub) => matchesFilter(doc, sub as Record<string, unknown>))) return false;
            continue;
        }
        if (key === "$or" && Array.isArray(cond)) {
            if (!cond.some((sub) => matchesFilter(doc, sub as Record<string, unknown>))) return false;
            continue;
        }
        const val = doc[key];
        if (cond && typeof cond === "object" && !(cond instanceof ObjectId) && !(cond instanceof Date)) {
            const c = cond as Record<string, unknown>;
            if ("$ne" in c) {
                const target = c.$ne;
                if (val instanceof ObjectId && target instanceof ObjectId) {
                    if (val.equals(target)) return false;
                } else if (val === target) {
                    return false;
                }
            }
            if ("$nin" in c && Array.isArray(c.$nin)) {
                const hit = c.$nin.some((item) =>
                    val instanceof ObjectId && item instanceof ObjectId ? val.equals(item) : val === item,
                );
                if (hit) return false;
            }
            if ("$lt" in c) {
                if (!(val instanceof Date) || !(c.$lt instanceof Date) || val.getTime() >= c.$lt.getTime()) {
                    return false;
                }
            }
            if ("$exists" in c) {
                const exists = Object.prototype.hasOwnProperty.call(doc, key) && val !== undefined;
                if (exists !== Boolean(c.$exists)) return false;
            }
            if ("$regex" in c && typeof c.$regex === "string") {
                const flags = typeof c.$options === "string" ? c.$options : "";
                const re = new RegExp(c.$regex, flags);
                if (typeof val !== "string" || !re.test(val)) return false;
            }
            continue;
        }
        if (val instanceof ObjectId && cond instanceof ObjectId) {
            if (!val.equals(cond)) return false;
        } else if (val !== cond) {
            return false;
        }
    }
    return true;
}

function applyUpdate(doc: StoredDoc, update: Record<string, unknown>, isInsert = false): void {
    if (update.$set && typeof update.$set === "object") {
        Object.assign(doc, update.$set);
    }
    if (isInsert && update.$setOnInsert && typeof update.$setOnInsert === "object") {
        for (const [k, v] of Object.entries(update.$setOnInsert)) {
            if (!(k in doc)) doc[k] = v;
        }
    }
    if (update.$inc && typeof update.$inc === "object") {
        for (const [k, v] of Object.entries(update.$inc)) {
            const cur = typeof doc[k] === "number" ? (doc[k] as number) : 0;
            doc[k] = cur + (v as number);
        }
    }
}

function cloneDocs(docs: StoredDoc[]): StoredDoc[] {
    return docs.map((d) => ({ ...d }));
}

function createInMemoryHarness(
    initialUsers: StoredDoc[],
    opts?: { failInTransaction?: boolean; unsupportedTx?: boolean; uniqueEmailIndex?: boolean },
) {
    let docs: StoredDoc[] = cloneDocs(initialUsers);

    const assertUniqueEmail = (candidate: StoredDoc, ignoreId?: ObjectId): void => {
        if (!opts?.uniqueEmailIndex) return;
        const candidateEmail = Object.prototype.hasOwnProperty.call(candidate, "email")
            ? (candidate as { email?: unknown }).email
            : undefined;
        const key = candidateEmail === undefined ? null : candidateEmail;
        for (const d of docs) {
            if (ignoreId && d._id.equals(ignoreId)) continue;
            const existingEmail = Object.prototype.hasOwnProperty.call(d, "email")
                ? (d as { email?: unknown }).email
                : undefined;
            const existingKey = existingEmail === undefined ? null : existingEmail;
            if (existingKey === key) {
                const err = new Error(
                    `E11000 duplicate key error collection: users index: users_email_uidx dup key: { email: ${String(key)} }`,
                ) as Error & { code?: number };
                err.code = 11000;
                throw err;
            }
        }
    };

    const collection = {
        async findOne(filter: Record<string, unknown>) {
            const found = docs.find((d) => matchesFilter(d, filter));
            return found ? { ...found } : null;
        },
        find(filter: Record<string, unknown>) {
            return {
                async toArray() {
                    return docs.filter((d) => matchesFilter(d, filter)).map((d) => ({ ...d }));
                },
            };
        },
        async insertOne(doc: StoredDoc) {
            if (docs.some((d) => d._id.equals(doc._id))) {
                const err = new Error("E11000 duplicate key error") as Error & { code?: number };
                err.code = 11000;
                throw err;
            }
            assertUniqueEmail(doc);
            docs.push({ ...doc });
            return { acknowledged: true, insertedId: doc._id };
        },
        async findOneAndUpdate(
            filter: Record<string, unknown>,
            update: Record<string, unknown>,
        ) {
            const idx = docs.findIndex((d) => matchesFilter(d, filter));
            if (idx === -1) return null;
            applyUpdate(docs[idx], update, false);
            return { ...docs[idx] };
        },
        async updateOne(
            filter: Record<string, unknown>,
            update: Record<string, unknown>,
            options?: { upsert?: boolean },
        ) {
            const idx = docs.findIndex((d) => matchesFilter(d, filter));
            if (idx === -1) {
                if (options?.upsert && filter._id instanceof ObjectId) {
                    const created: StoredDoc = { _id: filter._id };
                    applyUpdate(created, update, true);
                    assertUniqueEmail(created);
                    docs.push(created);
                    return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
                }
                return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
            }
            const before = { ...docs[idx] };
            applyUpdate(docs[idx], update, false);
            try {
                assertUniqueEmail(docs[idx], docs[idx]._id);
            } catch (err) {
                docs[idx] = before;
                throw err;
            }
            return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
        },
        async updateMany(filter: Record<string, unknown>, update: Record<string, unknown>) {
            let modifiedCount = 0;
            for (const d of docs) {
                if (matchesFilter(d, filter)) {
                    applyUpdate(d, update, false);
                    modifiedCount += 1;
                }
            }
            if (opts?.failInTransaction) {
                throw new Error("Simulated mid-transaction failure");
            }
            return { matchedCount: modifiedCount, modifiedCount };
        },
        async deleteOne(filter: Record<string, unknown>) {
            const idx = docs.findIndex((d) => matchesFilter(d, filter));
            if (idx === -1) return { deletedCount: 0 };
            docs.splice(idx, 1);
            return { deletedCount: 1 };
        },
        async findOneAndDelete(filter: Record<string, unknown>) {
            const idx = docs.findIndex((d) => matchesFilter(d, filter));
            if (idx === -1) return null;
            const [deleted] = docs.splice(idx, 1);
            return { ...deleted };
        },
    };

    const db = {
        collection: (name: string) => {
            assert.equal(name, "users");
            return collection;
        },
    } as unknown as Db;

    const startSession = (): ClientSession =>
        ({
            async withTransaction(fn: () => Promise<void>) {
                if (opts?.unsupportedTx) {
                    throw new Error("Transaction numbers are only allowed on a replica set member or mongos");
                }
                const snapshot = cloneDocs(docs);
                try {
                    await fn();
                } catch (err) {
                    docs = snapshot; // rollback
                    throw err;
                }
            },
            async endSession() {
                return;
            },
        }) as unknown as ClientSession;

    return {
        db,
        startSession,
        getDocs: () => docs,
    };
}

type TestCase = { name: string; run: () => Promise<void> };
const tests: TestCase[] = [];
const test = (name: string, run: () => Promise<void>) => tests.push({ name, run });

test("1. Missing ADMIN_EMAIL is rejected", async () => {
    assert.throws(
        () => validateAdminReplacementConfig({ ADMIN_EMAIL: "" }),
        (e: unknown) => e instanceof AdminReplacementError && /ADMIN_EMAIL is missing/i.test(e.message),
    );
});

test("2. Invalid email and short password are rejected", async () => {
    assert.throws(
        () => validateAdminReplacementConfig({ ADMIN_EMAIL: "not-an-email" }),
        (e: unknown) => e instanceof AdminReplacementError && /valid email/i.test(e.message),
    );
    assert.throws(
        () =>
            validateAdminReplacementConfig({
                ADMIN_EMAIL: "newadmin@mentorlagbe.com",
                ADMIN_BOOTSTRAP_PASSWORD: "short",
            }),
        (e: unknown) => e instanceof AdminReplacementError && /at least 8 characters/i.test(e.message),
    );
});

test("3. Missing ADMIN_NAME or password rejected when creating new account", async () => {
    const oldAdminId = new ObjectId();
    const h = createInMemoryHarness([
        { _id: oldAdminId, email: "admin@mentorlagbe.com", role: "admin", tokenVersion: 0 },
    ]);
    await assert.rejects(
        () =>
            executeAdminReplacement({
                db: h.db,
                startSession: h.startSession,
                signUpEmail: async () => ({ user: { id: new ObjectId().toHexString() } }),
                env: { ADMIN_EMAIL: "new@mentorlagbe.com", ADMIN_BOOTSTRAP_PASSWORD: "StrongPassword123" },
            }),
        (e: unknown) => e instanceof AdminReplacementError && /ADMIN_NAME is missing/i.test(e.message),
    );
});

test("4. New target account created via BetterAuth, old admin demoted, tokenVersion incremented, 1 admin remains", async () => {
    const oldAdminId = new ObjectId();
    const newAdminId = new ObjectId();
    const h = createInMemoryHarness([
        { _id: oldAdminId, email: "admin@mentorlagbe.com", role: "admin", plan: "free", tokenVersion: 2 },
    ]);

    let signUpCalls = 0;
    const result = await executeAdminReplacement({
        db: h.db,
        startSession: h.startSession,
        signUpEmail: async ({ name, email, password }) => {
            signUpCalls += 1;
            assert.equal(name, "New Admin");
            assert.equal(email, "newadmin@mentorlagbe.com");
            assert.equal(password, "StrongPass123!");
            await h.db.collection("users").insertOne({
                _id: newAdminId,
                name,
                email,
                role: "student",
                plan: "free",
                tokenVersion: 0,
            } as unknown as ReplacementUserDoc);
            return { user: { id: newAdminId.toHexString() } };
        },
        env: {
            ADMIN_NAME: "New Admin",
            ADMIN_EMAIL: "NewAdmin@MentorLagbe.com",
            ADMIN_BOOTSTRAP_PASSWORD: "StrongPass123!",
        },
    });

    assert.equal(signUpCalls, 1);
    assert.equal(result.status, "replaced");
    assert.equal(result.createdNewAccount, true);
    assert.equal(result.demotedCount, 1);
    assert.equal(result.remainingAdminCount, 1);

    const oldAdmin = h.getDocs().find((d) => d._id.equals(oldAdminId))!;
    const newAdmin = h.getDocs().find((d) => d._id.equals(newAdminId))!;
    assert.equal(oldAdmin.role, "student");
    assert.equal(oldAdmin.tokenVersion, 3);
    assert.equal(newAdmin.role, "admin");
    assert.equal(newAdmin.tokenVersion, 1);
});

test("5. Existing student account promoted without calling signUpEmail (password untouched)", async () => {
    const oldAdminId = new ObjectId();
    const existingStudentId = new ObjectId();
    const h = createInMemoryHarness([
        { _id: oldAdminId, email: "admin@mentorlagbe.com", role: "admin", tokenVersion: 0 },
        { _id: existingStudentId, email: "newadmin@mentorlagbe.com", role: "student", tokenVersion: 1 },
    ]);

    let signUpCalled = false;
    const result = await executeAdminReplacement({
        db: h.db,
        startSession: h.startSession,
        signUpEmail: async () => {
            signUpCalled = true;
            return { user: { id: new ObjectId().toHexString() } };
        },
        env: { ADMIN_EMAIL: "newadmin@mentorlagbe.com" },
    });

    assert.equal(signUpCalled, false);
    assert.equal(result.status, "replaced");
    assert.equal(result.createdNewAccount, false);
    assert.equal(result.demotedCount, 1);

    const oldAdmin = h.getDocs().find((d) => d._id.equals(oldAdminId))!;
    const promoted = h.getDocs().find((d) => d._id.equals(existingStudentId))!;
    assert.equal(oldAdmin.role, "student");
    assert.equal(oldAdmin.tokenVersion, 1);
    assert.equal(promoted.role, "admin");
    assert.equal(promoted.tokenVersion, 2);
});

test("6. Failed transaction rolls back all role changes (no partial state)", async () => {
    const oldAdminId = new ObjectId();
    const studentId = new ObjectId();
    const h = createInMemoryHarness(
        [
            { _id: oldAdminId, email: "admin@mentorlagbe.com", role: "admin", tokenVersion: 0 },
            { _id: studentId, email: "newadmin@mentorlagbe.com", role: "student", tokenVersion: 0 },
        ],
        { failInTransaction: true },
    );

    await assert.rejects(
        () =>
            executeAdminReplacement({
                db: h.db,
                startSession: h.startSession,
                signUpEmail: async () => ({ user: null }),
                env: { ADMIN_EMAIL: "newadmin@mentorlagbe.com" },
            }),
        (e: unknown) => e instanceof AdminReplacementError && /rolled back/i.test(e.message),
    );

    assert.equal(h.getDocs().find((d) => d._id.equals(oldAdminId))!.role, "admin");
    assert.equal(h.getDocs().find((d) => d._id.equals(studentId))!.role, "student");
});

test("7. Unsupported transactions fail safely without falling back to unsafe updates", async () => {
    const oldAdminId = new ObjectId();
    const studentId = new ObjectId();
    const h = createInMemoryHarness(
        [
            { _id: oldAdminId, email: "admin@mentorlagbe.com", role: "admin", tokenVersion: 0 },
            { _id: studentId, email: "newadmin@mentorlagbe.com", role: "student", tokenVersion: 0 },
        ],
        { unsupportedTx: true },
    );

    await assert.rejects(
        () =>
            executeAdminReplacement({
                db: h.db,
                startSession: h.startSession,
                signUpEmail: async () => ({ user: null }),
                env: { ADMIN_EMAIL: "newadmin@mentorlagbe.com" },
            }),
        (e: unknown) => e instanceof AdminReplacementError && /requires MongoDB transaction support/i.test(e.message),
    );

    assert.equal(h.getDocs().find((d) => d._id.equals(oldAdminId))!.role, "admin");
    assert.equal(h.getDocs().find((d) => d._id.equals(studentId))!.role, "student");
});

test("8. Concurrent replacement rejected by lock, repeated replacement is idempotent noop", async () => {
    const adminId = new ObjectId();
    const hLocked = createInMemoryHarness([
        { _id: ADMIN_BOOTSTRAP_LOCK_ID, kind: ADMIN_BOOTSTRAP_LOCK_KIND, lockedAt: new Date(), owner: "other" } as unknown as StoredDoc,
        { _id: adminId, email: "newadmin@mentorlagbe.com", role: "admin", tokenVersion: 1 },
    ]);

    await assert.rejects(
        () =>
            executeAdminReplacement({
                db: hLocked.db,
                startSession: hLocked.startSession,
                signUpEmail: async () => ({ user: null }),
                env: { ADMIN_EMAIL: "newadmin@mentorlagbe.com" },
            }),
        (e: unknown) => e instanceof AdminReplacementError && /already running/i.test(e.message),
    );

    const hIdempotent = createInMemoryHarness([
        { _id: adminId, email: "newadmin@mentorlagbe.com", role: "admin", tokenVersion: 1 },
    ]);
    const res = await executeAdminReplacement({
        db: hIdempotent.db,
        startSession: hIdempotent.startSession,
        signUpEmail: async () => ({ user: null }),
        env: { ADMIN_EMAIL: "newadmin@mentorlagbe.com" },
    });
    assert.equal(res.status, "noop");
    assert.equal(hIdempotent.getDocs().find((d) => d._id.equals(adminId))!.tokenVersion, 1);
});

test("9. verifyAdmin rejects non-admin and unauthenticated requests", async () => {
    const { verifyAdmin } = await import("../src/middlewares/auth.middleware.js");

    const makeRes = () => {
        const out = { statusCode: 200, body: null as unknown };
        return {
            out,
            res: {
                status(code: number) {
                    out.statusCode = code;
                    return this;
                },
                json(payload: unknown) {
                    out.body = payload;
                    return this;
                },
            },
        };
    };

    // Unauthenticated
    const r1 = makeRes();
    let next1 = false;
    verifyAdmin({} as never, r1.res as never, () => {
        next1 = true;
    });
    assert.equal(next1, false);
    assert.equal(r1.out.statusCode, 401);

    // Student role
    const r2 = makeRes();
    let next2 = false;
    verifyAdmin({ user: { sub: new ObjectId().toHexString(), role: "student" } } as never, r2.res as never, () => {
        next2 = true;
    });
    assert.equal(next2, false);
    assert.equal(r2.out.statusCode, 403);

    // Admin role
    const r3 = makeRes();
    let next3 = false;
    verifyAdmin({ user: { sub: new ObjectId().toHexString(), role: "admin" } } as never, r3.res as never, () => {
        next3 = true;
    });
    assert.equal(next3, true);
    assert.equal(r3.out.statusCode, 200);
});

test("10. Public signup hook rejects admin role and allows student/tutor", async () => {
    const { auth } = await import("../src/lib/auth.js");
    const hook = auth.options.databaseHooks?.user?.create?.before;
    assert.ok(hook, "BetterAuth user.create.before hook must exist");

    const callHook = hook as unknown as (user: Record<string, unknown>) => Promise<unknown>;

    await assert.rejects(
        () => callHook({ role: "admin", email: "evil@example.com", name: "Evil" }),
        /Invalid role/i,
    );

    const allowed = await callHook({ role: "student", email: "ok@example.com", name: "Ok", plan: "pro" });
    assert.equal((allowed as { data: { role: string; plan: string } }).data.role, "student");
    assert.equal((allowed as { data: { role: string; plan: string } }).data.plan, "free");
});

test("11. Dry-run previews replacement without mutating database or leaving locks", async () => {
    const oldAdminId = new ObjectId();
    const h = createInMemoryHarness([
        { _id: oldAdminId, email: "admin@mentorlagbe.com", role: "admin", tokenVersion: 0 },
    ]);

    let signUpCalled = false;
    let startSessionCalled = false;
    const res = await executeAdminReplacement({
        db: h.db,
        startSession: () => {
            startSessionCalled = true;
            return h.startSession();
        },
        signUpEmail: async () => {
            signUpCalled = true;
            return { user: { id: new ObjectId().toHexString() } };
        },
        env: {
            ADMIN_NAME: "New Admin",
            ADMIN_EMAIL: "newadmin@mentorlagbe.com",
            ADMIN_BOOTSTRAP_PASSWORD: "StrongPassword123",
        },
        dryRun: true,
    });

    assert.equal(signUpCalled, false);
    assert.equal(startSessionCalled, false);
    assert.equal(res.status, "dry_run");
    assert.equal(res.createdNewAccount, true);
    assert.equal(res.demotedCount, 1);
    assert.equal(h.getDocs().length, 1);
    assert.equal(h.getDocs()[0].role, "admin");
    assert.equal(h.getDocs()[0].tokenVersion, 0);
    assert.equal(
        h.getDocs().some((d) => (d as { kind?: string }).kind === ADMIN_BOOTSTRAP_LOCK_KIND),
        false,
    );
});

test("11b. Dry-run performs zero write operations (no insert/update/delete/lock)", async () => {
    const oldAdminId = new ObjectId();
    let writeCount = 0;
    const docs: StoredDoc[] = [
        { _id: oldAdminId, email: "admin@mentorlagbe.com", role: "admin", tokenVersion: 0 },
    ];

    const collection = {
        async findOne(filter: Record<string, unknown>) {
            const found = docs.find((d) => matchesFilter(d, filter));
            return found ? { ...found } : null;
        },
        find(filter: Record<string, unknown>) {
            return {
                async toArray() {
                    return docs.filter((d) => matchesFilter(d, filter)).map((d) => ({ ...d }));
                },
            };
        },
        async insertOne() {
            writeCount += 1;
            throw new Error("insertOne must not be called in dry-run");
        },
        async findOneAndUpdate() {
            writeCount += 1;
            throw new Error("findOneAndUpdate must not be called in dry-run");
        },
        async updateOne() {
            writeCount += 1;
            throw new Error("updateOne must not be called in dry-run");
        },
        async updateMany() {
            writeCount += 1;
            throw new Error("updateMany must not be called in dry-run");
        },
        async deleteOne() {
            writeCount += 1;
            throw new Error("deleteOne must not be called in dry-run");
        },
    };

    const db = {
        collection: (name: string) => {
            assert.equal(name, "users");
            return collection;
        },
    } as unknown as Db;

    const res = await executeAdminReplacement({
        db,
        startSession: () => {
            throw new Error("startSession must not be called in dry-run");
        },
        signUpEmail: async () => {
            throw new Error("signUpEmail must not be called in dry-run");
        },
        env: {
            ADMIN_NAME: "New Admin",
            ADMIN_EMAIL: "newadmin@mentorlagbe.com",
            ADMIN_BOOTSTRAP_PASSWORD: "StrongPassword123",
        },
        dryRun: true,
    });

    assert.equal(res.status, "dry_run");
    assert.equal(writeCount, 0);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].role, "admin");
    assert.equal(docs[0].tokenVersion, 0);
});

test("11c. Replacement succeeds under non-sparse unique users.email index (no second missing-email reserved doc)", async () => {
    const oldAdmin = {
        _id: new ObjectId(),
        name: "Old Admin",
        email: "old@example.com",
        role: "admin",
        tokenVersion: 0,
    } as StoredDoc;
    const newId = new ObjectId();
    let signUpCalled = false;

    const h = createInMemoryHarness([oldAdmin], { uniqueEmailIndex: true });
    const result = await executeAdminReplacement({
        db: h.db,
        startSession: h.startSession,
        signUpEmail: async ({ name, email }) => {
            signUpCalled = true;
            h.getDocs().push({
                _id: newId,
                name,
                email,
                role: "student",
                plan: "free",
                tokenVersion: 0,
                createdAt: new Date(),
            });
            return { user: { id: newId.toHexString() } };
        },
        env: {
            ADMIN_NAME: "New Admin",
            ADMIN_EMAIL: "new@example.com",
            ADMIN_BOOTSTRAP_PASSWORD: "StrongPassword123",
        },
    });

    assert.equal(signUpCalled, true);
    assert.equal(result.status, "replaced");
    assert.equal(result.createdNewAccount, true);
    assert.equal(result.demotedCount, 1);

    // No lock/guard/orphan reserved docs remain, and only one missing-email doc was never persisted.
    assert.equal(
        h.getDocs().some((d) => (d as { kind?: string }).kind === ADMIN_BOOTSTRAP_LOCK_KIND),
        false,
    );
    assert.equal(
        h.getDocs().some((d) => (d as { _id: ObjectId })._id.equals(ADMIN_ROLE_GUARD_ID)),
        false,
    );
});

test("11d. Mismatched lock owner inside transaction fails safely and rolls back role changes", async () => {
    const oldAdmin = {
        _id: new ObjectId(),
        name: "Old Admin",
        email: "old@example.com",
        role: "admin",
        tokenVersion: 2,
    } as StoredDoc;
    const target = {
        _id: new ObjectId(),
        name: "Target Student",
        email: "target@example.com",
        role: "student",
        tokenVersion: 1,
    } as StoredDoc;

    const h = createInMemoryHarness([oldAdmin, target], { uniqueEmailIndex: true });
    const originalStart = h.startSession;
    const startSession = (): ClientSession => {
        const real = originalStart();
        const orig = (real as unknown as { withTransaction: (fn: () => Promise<void>) => Promise<void> }).withTransaction.bind(real);
        (real as unknown as { withTransaction: (fn: () => Promise<void>) => Promise<void> }).withTransaction = async (fn: () => Promise<void>) => {
            return orig(async () => {
                // Simulate lock theft after tx start: change owner.
                const lock = h.getDocs().find((d) => (d as { kind?: string }).kind === ADMIN_BOOTSTRAP_LOCK_KIND) as
                    | (StoredDoc & { owner?: string })
                    | undefined;
                if (lock) {
                    lock.owner = "stolen-by-other-process";
                }
                await fn();
            });
        };
        return real;
    };

    await assert.rejects(
        () =>
            executeAdminReplacement({
                db: h.db,
                startSession,
                signUpEmail: async () => ({ user: null }),
                env: { ADMIN_EMAIL: "target@example.com" },
            }),
        (e: unknown) => e instanceof AdminReplacementError && /lock was lost|owned by another process/i.test(e.message),
    );

    const oldAfter = h.getDocs().find((d) => d._id.equals(oldAdmin._id)) as StoredDoc & { role: string; tokenVersion: number };
    const targetAfter = h.getDocs().find((d) => d._id.equals(target._id)) as StoredDoc & { role: string; tokenVersion: number };
    assert.equal(oldAfter.role, "admin");
    assert.equal(oldAfter.tokenVersion, 2);
    assert.equal(targetAfter.role, "student");
    assert.equal(targetAfter.tokenVersion, 1);
    assert.equal(
        h.getDocs().some((d) => (d as { kind?: string }).kind === ADMIN_BOOTSTRAP_LOCK_KIND),
        false,
    );
});

test("11e. Acquire lock recovers when legacy orphan guard doc blocks non-sparse unique email index", async () => {
    const oldAdmin = {
        _id: new ObjectId(),
        name: "Old Admin",
        email: "old@example.com",
        role: "admin",
        tokenVersion: 0,
    } as StoredDoc;
    const target = {
        _id: new ObjectId(),
        name: "Target",
        email: "target@example.com",
        role: "student",
        tokenVersion: 0,
    } as StoredDoc;
    const legacyGuard = { _id: ADMIN_ROLE_GUARD_ID, kind: "admin_role_guard", createdAt: new Date(), updatedAt: new Date() } as StoredDoc;

    const h = createInMemoryHarness([oldAdmin, target, legacyGuard], { uniqueEmailIndex: true });
    const result = await executeAdminReplacement({
        db: h.db,
        startSession: h.startSession,
        signUpEmail: async () => ({ user: null }),
        env: { ADMIN_EMAIL: "target@example.com" },
    });

    assert.equal(result.status, "replaced");
    assert.equal(h.getDocs().some((d) => d._id.equals(ADMIN_ROLE_GUARD_ID)), false);
    assert.equal(h.getDocs().some((d) => (d as { kind?: string }).kind === ADMIN_BOOTSTRAP_LOCK_KIND), false);
});

test("12. verifyToken rejects missing/malformed Authorization header with 401", async () => {
    const { verifyToken } = await import("../src/middlewares/auth.middleware.js");

    const makeRes = () => {
        const out = { statusCode: 200, body: null as unknown };
        return {
            out,
            res: {
                status(code: number) {
                    out.statusCode = code;
                    return this;
                },
                json(payload: unknown) {
                    out.body = payload;
                    return this;
                },
            },
        };
    };

    const r1 = makeRes();
    let next1 = false;
    await verifyToken({ headers: {} } as never, r1.res as never, () => {
        next1 = true;
    });
    assert.equal(next1, false);
    assert.equal(r1.out.statusCode, 401);

    const r2 = makeRes();
    let next2 = false;
    await verifyToken({ headers: { authorization: "Basic abc" } } as never, r2.res as never, () => {
        next2 = true;
    });
    assert.equal(next2, false);
    assert.equal(r2.out.statusCode, 401);
});

async function main() {
    let passed = 0;
    for (const t of tests) {
        await t.run();
        passed += 1;
        console.log(`PASS ${t.name}`);
    }
    console.log(`\n${passed}/${tests.length} tests passed`);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

import assert from "node:assert/strict";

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

type TestCase = { name: string; run: () => Promise<void> };
const tests: TestCase[] = [];
const test = (name: string, run: () => Promise<void>) => tests.push({ name, run });

test("dry-run connect path skips index initialization (connectDB ensureIndexes=false)", async () => {
    const dbMod = await import("../src/config/db.js");
    dbMod.__resetConnectionStateForTests();

    let connectCalls = 0;
    let createIndexCalls = 0;

    const originalConnect = dbMod.mongoClient.connect.bind(dbMod.mongoClient);
    const originalCollection = dbMod.db.collection.bind(dbMod.db);

    (dbMod.mongoClient as unknown as { connect: () => Promise<unknown> }).connect = async () => {
        connectCalls += 1;
        return dbMod.mongoClient;
    };
    (dbMod.db as unknown as { collection: unknown }).collection = ((name: string) => {
        void name;
        return {
            async createIndex() {
                createIndexCalls += 1;
                return "mock-index";
            },
        };
    }) as unknown;

    try {
        await dbMod.connectDB({ ensureIndexes: false });

        assert.equal(connectCalls, 1, "dry-run should connect to MongoDB");
        assert.equal(createIndexCalls, 0, "dry-run must not create or modify indexes");
    } finally {
        (dbMod.mongoClient as unknown as { connect: unknown }).connect = originalConnect;
        (dbMod.db as unknown as { collection: unknown }).collection = originalCollection;
        dbMod.__resetConnectionStateForTests();
    }
});

test("live connect path preserves index initialization (connectDB default)", async () => {
    const dbMod = await import("../src/config/db.js");
    dbMod.__resetConnectionStateForTests();

    let connectCalls = 0;
    const createIndexCalls: string[] = [];

    const originalConnect = dbMod.mongoClient.connect.bind(dbMod.mongoClient);
    const originalCollection = dbMod.db.collection.bind(dbMod.db);

    (dbMod.mongoClient as unknown as { connect: () => Promise<unknown> }).connect = async () => {
        connectCalls += 1;
        return dbMod.mongoClient;
    };
    (dbMod.db as unknown as { collection: unknown }).collection = ((name: string) => ({
        async createIndex(_keys: unknown, options?: { name?: string }) {
            createIndexCalls.push(`${name}:${options?.name ?? "unnamed"}`);
            return options?.name ?? "unnamed";
        },
    })) as unknown;

    try {
        await dbMod.connectDB();

        assert.equal(connectCalls, 1, "live path should connect to MongoDB");
        assert.deepEqual(createIndexCalls, [
            "applications:uniq_tuitionId_studentEmail",
            "payments:uniq_payments_transactionId",
        ]);
    } finally {
        (dbMod.mongoClient as unknown as { connect: unknown }).connect = originalConnect;
        (dbMod.db as unknown as { collection: unknown }).collection = originalCollection;
        dbMod.__resetConnectionStateForTests();
    }
});

test("live connect path with explicit ensureIndexes=true preserves index initialization", async () => {
    const dbMod = await import("../src/config/db.js");
    dbMod.__resetConnectionStateForTests();

    let createIndexCalls = 0;
    const originalConnect = dbMod.mongoClient.connect.bind(dbMod.mongoClient);
    const originalCollection = dbMod.db.collection.bind(dbMod.db);

    (dbMod.mongoClient as unknown as { connect: () => Promise<unknown> }).connect = async () => {
        return dbMod.mongoClient;
    };
    (dbMod.db as unknown as { collection: unknown }).collection = ((() => ({
        async createIndex() {
            createIndexCalls += 1;
            return "ok";
        },
    })) as unknown);

    try {
        await dbMod.connectDB({ ensureIndexes: true });
        assert.equal(createIndexCalls, 2);
    } finally {
        (dbMod.mongoClient as unknown as { connect: unknown }).connect = originalConnect;
        (dbMod.db as unknown as { collection: unknown }).collection = originalCollection;
        dbMod.__resetConnectionStateForTests();
    }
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

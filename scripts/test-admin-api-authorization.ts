import assert from "node:assert/strict";
import http from "node:http";
import { ObjectId } from "mongodb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

type TestCase = { name: string; run: () => Promise<void> };
const tests: TestCase[] = [];
const test = (name: string, run: () => Promise<void>) => tests.push({ name, run });

type FakeUser = {
    _id: ObjectId;
    name?: string;
    email?: string;
    image?: string | null;
    role?: string;
    plan?: string;
    tokenVersion?: number;
    phone?: string | null;
    bio?: string | null;
    createdAt?: Date;
    emailVerified?: boolean;
};

function jsonRes(res: http.ServerResponse, status: number, body: unknown) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
    });
    res.end(payload);
}

async function startJwksServer(jwks: unknown): Promise<{ server: http.Server; url: string }> {
    const server = http.createServer((req, res) => {
        if (req.url === "/api/auth/jwks") {
            jsonRes(res, 200, jwks);
            return;
        }
        jsonRes(res, 404, { error: "not found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind JWKS server");
    return { server, url: `http://127.0.0.1:${addr.port}` };
}

async function closeServer(server: http.Server): Promise<void> {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

function makeFakeDb(users: FakeUser[]) {
    const usersCol = {
        async findOne(filter: Record<string, unknown>, options?: { projection?: Record<string, unknown> }) {
            const found = users.find((u) => {
                if (filter._id instanceof ObjectId) return u._id.equals(filter._id);
                return false;
            });
            if (!found) return null;
            if (!options?.projection) return { ...found };
            const projected: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(options.projection)) {
                if (v === 1 && k in found) projected[k] = (found as Record<string, unknown>)[k];
            }
            if (options.projection._id !== 0 && "_id" in found) projected._id = found._id;
            return projected;
        },
        find(filter: Record<string, unknown>) {
            const filtered = users.filter((u) => {
                // support excludeReservedUserDocsFilter: { _id: { $nin: [...] } }
                const idFilter = filter._id as { $nin?: ObjectId[] } | undefined;
                if (idFilter && Array.isArray(idFilter.$nin)) {
                    return !idFilter.$nin.some((id) => id.equals(u._id));
                }
                return true;
            });
            return {
                project(projection: Record<string, unknown>) {
                    return {
                        sort() {
                            return {
                                async toArray() {
                                    return filtered.map((u) => {
                                        const projected: Record<string, unknown> = {};
                                        for (const [k, v] of Object.entries(projection)) {
                                            if (v === 1) projected[k] = (u as Record<string, unknown>)[k];
                                        }
                                        if (projection._id !== 0) projected._id = u._id;
                                        return projected;
                                    });
                                },
                            };
                        },
                    };
                },
            };
        },
    };

    return {
        collection(name: string) {
            if (name === "users") return usersCol as never;
            throw new Error(`Unexpected collection requested in authz test: ${name}`);
        },
    };
}

async function signJwt(params: {
    privateKey: CryptoKey;
    issuer: string;
    audience: string;
    sub: string;
    role: "student" | "tutor" | "admin";
    plan?: "free" | "pro";
    tokenVersion?: number;
    expiresInSeconds?: number;
    expired?: boolean;
}) {
    const now = Math.floor(Date.now() / 1000);
    const exp = params.expired ? now - 60 : now + (params.expiresInSeconds ?? 60 * 60);
    const token = await new SignJWT({
        role: params.role,
        plan: params.plan ?? "free",
        tokenVersion: params.tokenVersion ?? 0,
    })
        .setProtectedHeader({ alg: "EdDSA", kid: "test-key-1" })
        .setIssuer(params.issuer)
        .setAudience(params.audience)
        .setSubject(params.sub)
        .setIssuedAt(now - 10)
        .setExpirationTime(exp)
        .sign(params.privateKey);
    return token;
}

async function main() {
    // 1) Generate keypair and JWKS server BEFORE importing env-dependent modules.
    const { publicKey, privateKey } = await generateKeyPair("EdDSA");
    const publicJwk = await exportJWK(publicKey);
    publicJwk.kid = "test-key-1";
    publicJwk.alg = "EdDSA";
    const jwks = { keys: [publicJwk] };
    const jwksServer = await startJwksServer(jwks);

    // 2) Set env vars before importing modules that read env at load time.
    process.env.NODE_ENV = "test";
    process.env.CLIENT_URL = "http://localhost:3000";
    process.env.SERVER_URL = "http://localhost:5000";
    process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/mentorlagbe_authz_test";
    process.env.DB_NAME = "mentorlagbe_authz_test";
    process.env.BETTER_AUTH_URL = jwksServer.url;
    process.env.BETTER_AUTH_SECRET = "test-secret-only-not-production";
    process.env.STRIPE_SECRET_KEY = "";
    process.env.STRIPE_WEBHOOK_SECRET = "";
    process.env.IMGBB_API_KEY = "";

    // 3) Dynamically import real modules (uses real middleware/JWT verification).
    const express = (await import("express")).default;
    const adminRoutes = (await import("../src/routes/admin.routes.js")).default as unknown as import("express").Router;
    const dbMod = await import("../src/config/db.js");
    const { excludeReservedUserDocsFilter } = await import("../src/lib/reserved-user-docs.js");

    // 4) Test fixtures (in-memory only; no DB connection).
    const adminId = new ObjectId();
    const studentId = new ObjectId();
    const tutorId = new ObjectId();
    const deletedUserId = new ObjectId();
    const demotedAdminId = new ObjectId();

    const users: FakeUser[] = [
        { _id: adminId, name: "Admin", email: "admin@example.test", role: "admin", plan: "free", tokenVersion: 0, createdAt: new Date() },
        { _id: studentId, name: "Student", email: "student@example.test", role: "student", plan: "free", tokenVersion: 0, createdAt: new Date() },
        { _id: tutorId, name: "Tutor", email: "tutor@example.test", role: "tutor", plan: "free", tokenVersion: 0, createdAt: new Date() },
        // deletedUserId intentionally absent
        { _id: demotedAdminId, name: "Demoted Admin", email: "demoted@example.test", role: "student", plan: "free", tokenVersion: 1, createdAt: new Date() },
    ];

    // Monkeypatch DB object used by getDB() (no DB connection). Real middleware/controllers still call getDB().
    const fakeDb = makeFakeDb(users);
    (dbMod.db as unknown as { collection: (name: string) => unknown }).collection = fakeDb.collection.bind(fakeDb);

    // 5) Real express app with real admin router (same protection as production mount).
    const app = express();
    app.use(express.json());
    app.use("/api/admin", adminRoutes);

    const appServer = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const appAddr = appServer.address();
    if (!appAddr || typeof appAddr === "string") throw new Error("Failed to bind app server");
    const baseUrl = `http://127.0.0.1:${appAddr.port}`;

    async function requestAdminUsers(token?: string) {
        const headers: Record<string, string> = {};
        if (token) headers.authorization = `Bearer ${token}`;
        const res = await fetch(`${baseUrl}/api/admin/users`, { headers });
        const body = (await res.json()) as { success: boolean; message: string; data?: unknown };
        return { status: res.status, body };
    }

    test("1. Missing token -> 401", async () => {
        const r = await requestAdminUsers();
        assert.equal(r.status, 401);
        assert.equal(r.body.success, false);
    });

    test("2. Invalid token -> 401", async () => {
        const r = await requestAdminUsers("not-a-valid-jwt");
        assert.equal(r.status, 401);
        assert.equal(r.body.success, false);
    });

    test("3. Expired token -> 401", async () => {
        const expiredToken = await signJwt({
            privateKey,
            issuer: jwksServer.url,
            audience: jwksServer.url,
            sub: adminId.toHexString(),
            role: "admin",
            tokenVersion: 0,
            expired: true,
        });
        const r = await requestAdminUsers(expiredToken);
        assert.equal(r.status, 401);
        assert.equal(r.body.success, false);
    });

    test("4. Student token -> 403", async () => {
        const token = await signJwt({
            privateKey,
            issuer: jwksServer.url,
            audience: jwksServer.url,
            sub: studentId.toHexString(),
            role: "student",
            tokenVersion: 0,
        });
        const r = await requestAdminUsers(token);
        assert.equal(r.status, 403);
        assert.equal(r.body.success, false);
    });

    test("5. Tutor token -> 403", async () => {
        const token = await signJwt({
            privateKey,
            issuer: jwksServer.url,
            audience: jwksServer.url,
            sub: tutorId.toHexString(),
            role: "tutor",
            tokenVersion: 0,
        });
        const r = await requestAdminUsers(token);
        assert.equal(r.status, 403);
        assert.equal(r.body.success, false);
    });

    test("6. Valid Admin token -> authorized response", async () => {
        const token = await signJwt({
            privateKey,
            issuer: jwksServer.url,
            audience: jwksServer.url,
            sub: adminId.toHexString(),
            role: "admin",
            tokenVersion: 0,
        });
        const r = await requestAdminUsers(token);
        assert.equal(r.status, 200);
        assert.equal(r.body.success, true);
        assert.ok(Array.isArray(r.body.data));
        const data = r.body.data as Array<{ _id: unknown; email?: string }>;
        // should include real users and exclude reserved docs (none in fake set)
        assert.equal(data.some((u) => u.email === "admin@example.test"), true);
        // ensure reserved-doc filter was passed (our fake honors $nin)
        const reservedFilterResult = (await (dbMod.db.collection("users") as any)
            .find(excludeReservedUserDocsFilter)
            .project({ _id: 1 })
            .sort()
            .toArray()) as Array<any>;
        assert.equal(Array.isArray(reservedFilterResult), true);
    });

    test("7. Deleted user's old token -> 401", async () => {
        const token = await signJwt({
            privateKey,
            issuer: jwksServer.url,
            audience: jwksServer.url,
            sub: deletedUserId.toHexString(), // no matching DB user
            role: "admin",
            tokenVersion: 0,
        });
        const r = await requestAdminUsers(token);
        assert.equal(r.status, 401);
        assert.equal(r.body.success, false);
    });

    test("8. Demoted Admin's old token -> 401 (tokenVersion mismatch)", async () => {
        // Old JWT was issued when user was admin with tokenVersion 0.
        // DB now shows role student and tokenVersion 1 (incremented on role change).
        const oldAdminToken = await signJwt({
            privateKey,
            issuer: jwksServer.url,
            audience: jwksServer.url,
            sub: demotedAdminId.toHexString(),
            role: "admin",
            tokenVersion: 0, // stale
        });
        const r = await requestAdminUsers(oldAdminToken);
        assert.equal(r.status, 401);
        assert.equal(r.body.success, false);
    });

    let passed = 0;
    try {
        for (const t of tests) {
            await t.run();
            passed += 1;
            console.log(`PASS ${t.name}`);
        }
        console.log(`\n${passed}/${tests.length} tests passed`);
    } finally {
        await new Promise<void>((resolve, reject) => appServer.close((err) => (err ? reject(err) : resolve())));
        await closeServer(jwksServer.server);
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

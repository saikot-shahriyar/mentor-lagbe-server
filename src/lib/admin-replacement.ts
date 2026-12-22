import { randomUUID } from "node:crypto";
import { MongoServerError, ObjectId, type ClientSession, type Collection, type Db } from "mongodb";

import {
    ADMIN_BOOTSTRAP_LOCK_ID,
    ADMIN_BOOTSTRAP_LOCK_KIND,
    type AdminBootstrapLockDoc,
} from "./admin-bootstrap-lock.js";
import { ADMIN_ROLE_GUARD_ID, ADMIN_ROLE_GUARD_KIND } from "./admin-role-guard.js";
import { excludeReservedUserDocsFilter, isReservedUserDocId } from "./reserved-user-docs.js";

export const MINIMUM_ADMIN_PASSWORD_LENGTH = 8;
export const LOCK_TTL_MS = 10 * 60 * 1000;
const USERS_COLLECTION = "users";

export type AdminReplacementEnv = {
    ADMIN_NAME?: string;
    ADMIN_EMAIL?: string;
    ADMIN_BOOTSTRAP_PASSWORD?: string;
};

export type AdminReplacementConfig = {
    email: string;
    name?: string;
    password?: string;
};

export type ReplacementUserDoc = {
    _id: ObjectId;
    name?: string;
    email?: string;
    role?: string;
    plan?: string;
    tokenVersion?: number;
    createdAt?: unknown;
};

export type SignUpEmailFn = (input: {
    name: string;
    email: string;
    password: string;
}) => Promise<{ user?: { id?: string } | null }>;

export type StartSessionFn = () => ClientSession;

export type AdminReplacementResult = {
    status: "replaced" | "noop" | "dry_run";
    targetEmail: string;
    targetUserId: string;
    createdNewAccount: boolean;
    demotedCount: number;
    remainingAdminCount: number;
};

export class AdminReplacementError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "AdminReplacementError";
    }
}

export function normalizeEmail(value: string): string {
    return value.trim().toLowerCase();
}

export function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function validateAdminReplacementConfig(
    env: AdminReplacementEnv,
): AdminReplacementConfig {
    const rawEmail = env.ADMIN_EMAIL?.trim();
    if (!rawEmail) {
        throw new AdminReplacementError(
            "ADMIN_EMAIL is missing. Add it to your .env file before running admin replacement.",
        );
    }

    const email = normalizeEmail(rawEmail);
    const emailLooksValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    if (!emailLooksValid) {
        throw new AdminReplacementError("ADMIN_EMAIL must be a valid email address.");
    }

    const name = env.ADMIN_NAME?.trim() || undefined;
    const password = env.ADMIN_BOOTSTRAP_PASSWORD?.trim() || undefined;

    if (password !== undefined && password.length < MINIMUM_ADMIN_PASSWORD_LENGTH) {
        throw new AdminReplacementError(
            `ADMIN_BOOTSTRAP_PASSWORD must be at least ${MINIMUM_ADMIN_PASSWORD_LENGTH} characters long.`,
        );
    }

    return { email, name, password };
}

export function validateNewAccountCredentials(config: AdminReplacementConfig): {
    name: string;
    email: string;
    password: string;
} {
    if (!config.name) {
        throw new AdminReplacementError(
            "ADMIN_NAME is missing. It is required when creating a new admin account.",
        );
    }

    if (!config.password) {
        throw new AdminReplacementError(
            "ADMIN_BOOTSTRAP_PASSWORD is missing. It is required when creating a new admin account.",
        );
    }

    if (config.password.length < MINIMUM_ADMIN_PASSWORD_LENGTH) {
        throw new AdminReplacementError(
            `ADMIN_BOOTSTRAP_PASSWORD must be at least ${MINIMUM_ADMIN_PASSWORD_LENGTH} characters long.`,
        );
    }

    return {
        name: config.name,
        email: config.email,
        password: config.password,
    };
}

export function isTransactionNotSupportedError(error: unknown): boolean {
    if (error instanceof MongoServerError) {
        if (error.code === 20) return true;
    }
    const message = error instanceof Error ? error.message : "";
    return (
        message.includes("Transaction numbers are only allowed on a replica set member or mongos") ||
        message.includes("Transaction support is not available")
    );
}

async function findUserByEmail(
    users: Collection<ReplacementUserDoc>,
    email: string,
    session?: ClientSession,
): Promise<ReplacementUserDoc | null> {
    const normalized = normalizeEmail(email);
    return users.findOne(
        {
            ...excludeReservedUserDocsFilter,
            email: { $regex: `^${escapeRegex(normalized)}$`, $options: "i" },
        },
        session ? { session } : undefined,
    );
}

async function acquireLock(
    lockStore: Collection<AdminBootstrapLockDoc>,
    owner: string,
): Promise<void> {
    const now = new Date();
    const staleCutoff = new Date(now.getTime() - LOCK_TTL_MS);

    try {
        await lockStore.insertOne({
            _id: ADMIN_BOOTSTRAP_LOCK_ID,
            kind: ADMIN_BOOTSTRAP_LOCK_KIND,
            lockedAt: now,
            owner,
        });
    } catch (error: unknown) {
        const code = (error as { code?: number }).code;
        if (code !== 11000) {
            throw error;
        }

        // Recover a stale lock, or a legacy/orphan reserved control doc left at the
        // same reserved ID (no active lock lease). Never take over an active lock.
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
            // Defensive: a legacy role-guard doc at the old reserved ID has no email.
            // Under a non-sparse unique users.email index that blocks inserting the
            // lock doc (also no email). Only remove an orphan guard doc (no lock owner).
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
                    return;
                } catch (retryError: unknown) {
                    const retryCode = (retryError as { code?: number }).code;
                    if (retryCode !== 11000) {
                        throw retryError;
                    }
                }
            }

            throw new AdminReplacementError(
                "Another admin bootstrap or replacement process is already running. Try again after it completes.",
            );
        }
    }
}

async function releaseLock(
    lockStore: Collection<AdminBootstrapLockDoc>,
    owner: string,
): Promise<void> {
    await lockStore.deleteOne({
        _id: ADMIN_BOOTSTRAP_LOCK_ID,
        kind: ADMIN_BOOTSTRAP_LOCK_KIND,
        owner,
    });
}

export async function executeAdminReplacement(params: {
    db: Db;
    startSession: StartSessionFn;
    signUpEmail: SignUpEmailFn;
    env: AdminReplacementEnv;
    dryRun?: boolean;
    log?: (message: string) => void;
}): Promise<AdminReplacementResult> {
    const { db, startSession, signUpEmail, env, dryRun = false, log = () => {} } = params;
    const config = validateAdminReplacementConfig(env);
    const users = db.collection<ReplacementUserDoc>(USERS_COLLECTION);
    const lockStore = db.collection<AdminBootstrapLockDoc>(USERS_COLLECTION);

    if (dryRun) {
        const existingTarget = await findUserByEmail(users, config.email);
        const currentAdmins = await users
            .find(
                { ...excludeReservedUserDocsFilter, role: "admin" },
                { projection: { _id: 1, email: 1, role: 1 } },
            )
            .toArray();

        if (!existingTarget) {
            validateNewAccountCredentials(config);
            log(`[dry-run] Target account ${config.email} does not exist and would be created via BetterAuth.`);
        } else {
            log(`[dry-run] Target account ${config.email} already exists (role=${existingTarget.role ?? "unknown"}); password will NOT be modified.`);
        }

        const toDemote = existingTarget
            ? currentAdmins.filter((a) => !a._id.equals(existingTarget._id))
            : currentAdmins;
        log(`[dry-run] Admin accounts to demote to student: ${toDemote.length}`);

        return {
            status: "dry_run",
            targetEmail: config.email,
            targetUserId: existingTarget ? existingTarget._id.toHexString() : "pending-creation",
            createdNewAccount: !existingTarget,
            demotedCount: toDemote.length,
            remainingAdminCount: 1,
        };
    }

    const owner = randomUUID();
    await acquireLock(lockStore, owner);
    log("Replacement lock acquired.");

    try {
        let createdNewAccount = false;
        let targetUser = await findUserByEmail(users, config.email);

        if (!targetUser) {
            const creds = validateNewAccountCredentials(config);
            log(`Target account ${config.email} not found. Creating via BetterAuth signup...`);

            const signUpResult = await signUpEmail({
                name: creds.name,
                email: creds.email,
                password: creds.password,
            });

            const createdId = signUpResult.user?.id;
            if (!createdId || !ObjectId.isValid(createdId) || isReservedUserDocId(createdId)) {
                throw new AdminReplacementError(
                    "BetterAuth signup did not return a valid user id. Admin replacement aborted.",
                );
            }

            createdNewAccount = true;
            targetUser = await users.findOne({
                $and: [excludeReservedUserDocsFilter, { _id: new ObjectId(createdId) }],
            });

            if (!targetUser) {
                throw new AdminReplacementError(
                    "Created user account could not be found in users collection.",
                );
            }
            log("New account created via BetterAuth (password hashed securely, initial role=student).");
        } else {
            log(`Existing account found for ${config.email} (role=${targetUser.role ?? "unknown"}). Existing password will NOT be modified.`);
        }

        const targetId = targetUser._id;
        let outcomeStatus: "replaced" | "noop" = "replaced";
        let demotedCount = 0;

        const session = startSession();
        try {
            await session.withTransaction(async () => {
                // Serialize admin role transitions by asserting the already-acquired
                // replacement/bootstrap lock doc inside the transaction.
                // Reusing this lock (instead of upserting a second reserved doc)
                // avoids E11000 on non-sparse unique users.email indexes because
                // reserved docs intentionally have no email field.
                const lockAssert = await users.updateOne(
                    {
                        _id: ADMIN_BOOTSTRAP_LOCK_ID,
                        kind: ADMIN_BOOTSTRAP_LOCK_KIND,
                        owner,
                    },
                    { $set: { lockedAt: new Date() } },
                    { session },
                );

                if (lockAssert.matchedCount !== 1) {
                    throw new AdminReplacementError(
                        "Admin replacement lock was lost or is owned by another process. No role changes were made.",
                    );
                }

                const lockedTarget = await users.findOne(
                    { $and: [excludeReservedUserDocsFilter, { _id: targetId }] },
                    { session },
                );

                if (!lockedTarget) {
                    throw new AdminReplacementError(
                        "Target account disappeared before role replacement could complete.",
                    );
                }

                const otherAdmins = await users
                    .find(
                        {
                            $and: [
                                excludeReservedUserDocsFilter,
                                { role: "admin", _id: { $ne: targetId } },
                            ],
                        },
                        { projection: { _id: 1, email: 1, role: 1 }, session },
                    )
                    .toArray();

                if (lockedTarget.role === "admin" && otherAdmins.length === 0) {
                    outcomeStatus = "noop";
                    demotedCount = 0;
                    return;
                }

                if (lockedTarget.role !== "admin") {
                    const promo = await users.updateOne(
                        { _id: targetId, role: { $ne: "admin" } },
                        { $set: { role: "admin" }, $inc: { tokenVersion: 1 } },
                        { session },
                    );
                    if (promo.matchedCount !== 1) {
                        throw new AdminReplacementError(
                            "Failed to promote target account to admin inside transaction.",
                        );
                    }
                }

                const demotion = await users.updateMany(
                    {
                        $and: [
                            excludeReservedUserDocsFilter,
                            { role: "admin", _id: { $ne: targetId } },
                        ],
                    },
                    { $set: { role: "student" }, $inc: { tokenVersion: 1 } },
                    { session },
                );
                demotedCount = demotion.modifiedCount;

                const remainingAdmins = await users
                    .find(
                        { ...excludeReservedUserDocsFilter, role: "admin" },
                        { projection: { _id: 1 }, session },
                    )
                    .toArray();

                if (
                    remainingAdmins.length !== 1 ||
                    !remainingAdmins[0]._id.equals(targetId)
                ) {
                    throw new AdminReplacementError(
                        `Verification failed inside transaction: expected 1 admin (${targetId.toHexString()}), found ${remainingAdmins.length}.`,
                    );
                }

                outcomeStatus = "replaced";
            });
        } catch (error: unknown) {
            if (isTransactionNotSupportedError(error)) {
                throw new AdminReplacementError(
                    "Admin replacement requires MongoDB transaction support (replica set or mongos). No role changes were made." +
                        (createdNewAccount
                            ? " Note: the new student account was created; you can retry after enabling transactions."
                            : ""),
                );
            }
            if (error instanceof AdminReplacementError) {
                throw error;
            }
            const msg = error instanceof Error ? error.message : "Unknown transaction error.";
            throw new AdminReplacementError(
                `Admin replacement transaction failed and was rolled back: ${msg}` +
                    (createdNewAccount
                        ? " Note: the new student account remains as a student; you can safely retry."
                        : ""),
            );
        } finally {
            await session.endSession();
        }

        return {
            status: outcomeStatus,
            targetEmail: config.email,
            targetUserId: targetId.toHexString(),
            createdNewAccount,
            demotedCount,
            remainingAdminCount: 1,
        };
    } finally {
        await releaseLock(lockStore, owner);
        log("Replacement lock released.");
    }
}

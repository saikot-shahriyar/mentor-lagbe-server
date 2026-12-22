import type { NextFunction, Request, Response } from "express";
import { MongoServerError, ObjectId } from "mongodb";
import { z } from "zod";

import { getDB, mongoClient } from "../config/db.js";
import { ADMIN_BOOTSTRAP_LOCK_ID } from "../lib/admin-bootstrap-lock.js";
import { ADMIN_ROLE_GUARD_KIND } from "../lib/admin-role-guard.js";
import {
    excludeReservedUserDocsFilter,
    isReservedUserDocId,
} from "../lib/reserved-user-docs.js";

const USER_ROLES = ["student", "tutor", "admin"] as const;
type UserRole = (typeof USER_ROLES)[number];

const TUITION_APPROVAL_STATUSES = ["pending", "approved", "rejected"] as const;
type TuitionApprovalStatus = (typeof TUITION_APPROVAL_STATUSES)[number];

const objectIdParamSchema = z.string().refine((value) => ObjectId.isValid(value), {
    message: "Invalid id.",
});

const updateUserRoleSchema = z.object({
    role: z.enum(USER_ROLES),
});

const updateTuitionStatusSchema = z.object({
    status: z.enum(TUITION_APPROVAL_STATUSES),
});

const tuitionsQuerySchema = z.object({
    status: z.enum(TUITION_APPROVAL_STATUSES).optional(),
});

type UserDocument = {
    _id: ObjectId;
    name?: string;
    email?: string;
    image?: string | null;
    role?: string;
    phone?: string | null;
    bio?: string | null;
    plan?: string;
    createdAt?: Date | string;
    emailVerified?: boolean;
};

type TuitionDocument = {
    _id: ObjectId;
    title?: string;
    subject?: string;
    classLevel?: string;
    mode?: string;
    location?: string;
    monthlyFee?: number;
    daysPerWeek?: number;
    bannerImage?: string;
    description?: string;
    tutorName?: string;
    tutorEmail?: string;
    approvalStatus?: string;
    isActive?: boolean;
    createdAt?: Date | string;
};

type PaymentDocument = {
    _id: ObjectId;
    userEmail?: string;
    userName?: string;
    userRole?: string;
    planName?: string;
    amount?: number;
    currency?: string;
    transactionId?: string;
    stripeSessionId?: string;
    paymentStatus?: string;
    paidAt?: Date | string;
    createdAt?: Date | string;
};

const SAFE_USER_PROJECTION = {
    _id: 1,
    name: 1,
    email: 1,
    image: 1,
    role: 1,
    phone: 1,
    bio: 1,
    plan: 1,
    createdAt: 1,
    emailVerified: 1,
} as const;

function parseObjectId(id: string): ObjectId | null {
    if (!ObjectId.isValid(id)) return null;
    return new ObjectId(id);
}

function sendValidationError(res: Response, message: string): void {
    res.status(400).json({ success: false, message });
}

function isPaidPaymentStatus(status: unknown): boolean {
    if (typeof status !== "string") return false;
    const normalized = status.trim().toLowerCase();
    return normalized === "paid" || normalized === "completed" || normalized === "succeeded";
}

export async function getAdminUsers(
    _req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const db = getDB();
        const users = await db
            .collection<UserDocument>("users")
            .find(excludeReservedUserDocsFilter)
            .project(SAFE_USER_PROJECTION)
            .sort({ createdAt: -1 })
            .toArray();

        res.json({
            success: true,
            message: "Users fetched successfully.",
            data: users,
        });
    } catch (error) {
        next(error);
    }
}

export async function getAdminUserById(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const idResult = objectIdParamSchema.safeParse(req.params.id);
        if (!idResult.success) {
            sendValidationError(res, "Invalid user id.");
            return;
        }

        if (isReservedUserDocId(idResult.data)) {
            res.status(404).json({ success: false, message: "User not found." });
            return;
        }

        const objectId = parseObjectId(idResult.data);
        if (!objectId) {
            sendValidationError(res, "Invalid user id.");
            return;
        }

        const db = getDB();
        const user = await db
            .collection<UserDocument>("users")
            .findOne({ _id: objectId }, { projection: SAFE_USER_PROJECTION });

        if (!user) {
            res.status(404).json({ success: false, message: "User not found." });
            return;
        }

        res.json({
            success: true,
            message: "User fetched successfully.",
            data: user,
        });
    } catch (error) {
        next(error);
    }
}

type RoleUpdateOutcome =
    | { status: "ok"; user: UserDocument }
    | { status: "noop"; user: UserDocument }
    | { status: "not_found" }
    | { status: "last_admin" }
    | { status: "conflict" };

function isTransactionNotSupported(error: unknown): boolean {
    if (!(error instanceof MongoServerError)) return false;
    // Common codes/messages when transactions are unavailable (standalone mongod).
    if (error.code === 20) return true; // IllegalOperation
    const message = typeof error.message === "string" ? error.message : "";
    return (
        message.includes("Transaction numbers are only allowed on a replica set member or mongos") ||
        message.includes("Transaction support is not available")
    );
}

function isRetryableTransactionError(error: unknown): boolean {
    if (!(error instanceof MongoServerError)) return false;
    const hasTransientLabel =
        typeof (error as MongoServerError & { hasErrorLabel?: (label: string) => boolean }).hasErrorLabel ===
            "function" &&
        (error as MongoServerError & { hasErrorLabel: (label: string) => boolean }).hasErrorLabel(
            "TransientTransactionError",
        );
    if (hasTransientLabel) return true;
    // WriteConflict can surface if the driver exhausted retries.
    return error.code === 112;
}

export async function updateAdminUserRole(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const idResult = objectIdParamSchema.safeParse(req.params.id);
        if (!idResult.success) {
            sendValidationError(res, "Invalid user id.");
            return;
        }

        const bodyResult = updateUserRoleSchema.safeParse(req.body);
        if (!bodyResult.success) {
            sendValidationError(res, "Invalid role. Allowed roles: student, tutor, admin.");
            return;
        }

        if (isReservedUserDocId(idResult.data)) {
            res.status(404).json({ success: false, message: "User not found." });
            return;
        }

        const targetObjectId = parseObjectId(idResult.data);
        if (!targetObjectId) {
            sendValidationError(res, "Invalid user id.");
            return;
        }

        const currentUserId = req.user?.sub;
        if (typeof currentUserId === "string" && currentUserId === idResult.data) {
            res.status(400).json({
                success: false,
                message: "You cannot change your own role.",
            });
            return;
        }

        const db = getDB();
        const newRole: UserRole = bodyResult.data.role;
        const session = mongoClient.startSession();

        const outcomeRef: { current: RoleUpdateOutcome } = { current: { status: "conflict" } };
        try {
            await session.withTransaction(async () => {
                const users = db.collection<UserDocument>("users");

                // Serialize admin role changes by contending on a single shared reserved
                // control document in users. Reuse the bootstrap-lock ID so this never
                // inserts a second missing-email reserved doc under the non-sparse unique
                // users.email index. Only set kind on insert to avoid clobbering an active
                // replacement/bootstrap lock.
                await users.updateOne(
                    { _id: ADMIN_BOOTSTRAP_LOCK_ID },
                    {
                        $set: { updatedAt: new Date() },
                        $setOnInsert: {
                            kind: ADMIN_ROLE_GUARD_KIND,
                            createdAt: new Date(),
                        },
                    },
                    { upsert: true, session },
                );

                const targetUser = await users.findOne(
                    { _id: targetObjectId },
                    { projection: { _id: 1, role: 1 }, session },
                );

                if (!targetUser) {
                    outcomeRef.current = { status: "not_found" };
                    return;
                }

                const currentRole = targetUser.role;

                if (currentRole === newRole) {
                    const existing = await users.findOne(
                        { _id: targetObjectId },
                        { projection: SAFE_USER_PROJECTION, session },
                    );
                    if (!existing) {
                        outcomeRef.current = { status: "not_found" };
                        return;
                    }
                    outcomeRef.current = { status: "noop", user: existing };
                    return;
                }

                // Protect last remaining admin from demotion.
                if (currentRole === "admin" && newRole !== "admin") {
                    const anotherAdmin = await users.findOne(
                        {
                            role: "admin",
                            _id: { $ne: targetObjectId },
                        },
                        { projection: { _id: 1 }, session },
                    );

                    if (!anotherAdmin) {
                        outcomeRef.current = { status: "last_admin" };
                        return;
                    }
                }

                // Atomically update role and revoke existing JWTs by incrementing tokenVersion.
                // Include currentRole in filter to avoid racing updates.
                const updated = await users.findOneAndUpdate(
                    { _id: targetObjectId, role: currentRole },
                    { $set: { role: newRole }, $inc: { tokenVersion: 1 } },
                    { returnDocument: "after", projection: SAFE_USER_PROJECTION, session },
                );

                if (!updated) {
                    outcomeRef.current = { status: "conflict" };
                    return;
                }

                outcomeRef.current = { status: "ok", user: updated as UserDocument };
            });
        } finally {
            await session.endSession();
        }

        if (outcomeRef.current.status === "not_found") {
            res.status(404).json({ success: false, message: "User not found." });
            return;
        }

        if (outcomeRef.current.status === "last_admin") {
            res.status(400).json({
                success: false,
                message: "Cannot demote the last remaining admin.",
            });
            return;
        }

        if (outcomeRef.current.status === "noop") {
            res.json({
                success: true,
                message: "User role is already up to date.",
                data: outcomeRef.current.user,
            });
            return;
        }

        if (outcomeRef.current.status === "conflict") {
            res.status(409).json({
                success: false,
                message: "User role changed concurrently. Please retry.",
            });
            return;
        }

        res.json({
            success: true,
            message: "User role updated successfully.",
            data: outcomeRef.current.user,
        });
    } catch (error) {
        if (isTransactionNotSupported(error)) {
            res.status(503).json({
                success: false,
                message:
                    "Admin role changes require MongoDB transaction support (replica set or mongos).",
            });
            return;
        }

        if (isRetryableTransactionError(error)) {
            res.status(409).json({
                success: false,
                message: "User role changed concurrently. Please retry.",
            });
            return;
        }

        next(error);
    }
}

export async function getAdminTuitions(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const queryResult = tuitionsQuerySchema.safeParse({
            status: typeof req.query.status === "string" ? req.query.status : undefined,
        });
        if (!queryResult.success) {
            sendValidationError(res, "Invalid status filter. Use pending, approved, or rejected.");
            return;
        }

        const filter: { approvalStatus?: TuitionApprovalStatus } = {};
        if (queryResult.data.status) {
            filter.approvalStatus = queryResult.data.status;
        }

        const db = getDB();
        const tuitions = await db
            .collection<TuitionDocument>("tuitions")
            .find(filter)
            .sort({ createdAt: -1 })
            .toArray();

        res.json({
            success: true,
            message: "Tuitions fetched successfully.",
            data: tuitions,
        });
    } catch (error) {
        next(error);
    }
}

export async function updateAdminTuitionStatus(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const idResult = objectIdParamSchema.safeParse(req.params.id);
        if (!idResult.success) {
            sendValidationError(res, "Invalid tuition id.");
            return;
        }

        const bodyResult = updateTuitionStatusSchema.safeParse(req.body);
        if (!bodyResult.success) {
            sendValidationError(res, "Invalid status. Allowed values: pending, approved, rejected.");
            return;
        }

        const tuitionId = parseObjectId(idResult.data);
        if (!tuitionId) {
            sendValidationError(res, "Invalid tuition id.");
            return;
        }

        const db = getDB();
        const tuitions = db.collection<TuitionDocument>("tuitions");
        const existing = await tuitions.findOne(
            { _id: tuitionId },
            { projection: { _id: 1 } },
        );

        if (!existing) {
            res.status(404).json({ success: false, message: "Tuition not found." });
            return;
        }

        const updated = await tuitions.findOneAndUpdate(
            { _id: tuitionId },
            { $set: { approvalStatus: bodyResult.data.status } },
            { returnDocument: "after" },
        );

        if (!updated) {
            res.status(404).json({ success: false, message: "Tuition not found." });
            return;
        }

        res.json({
            success: true,
            message: `Tuition ${bodyResult.data.status} successfully.`,
            data: updated,
        });
    } catch (error) {
        next(error);
    }
}

export async function getAdminStats(
    _req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const db = getDB();
        const users = db.collection<UserDocument>("users");
        const tuitions = db.collection<TuitionDocument>("tuitions");
        const payments = db.collection<PaymentDocument>("payments");

        const [totalUsers, totalStudents, totalTutors, pendingTuitions, approvedTuitions, revenueAgg] =
            await Promise.all([
                users.countDocuments(excludeReservedUserDocsFilter),
                users.countDocuments({ role: "student" }),
                users.countDocuments({ role: "tutor" }),
                tuitions.countDocuments({ approvalStatus: "pending" }),
                tuitions.countDocuments({ approvalStatus: "approved" }),
                payments
                    .aggregate<{
                        _id: string;
                        totalAmount: number;
                        count: number;
                    }>([
                        {
                            $addFields: {
                                normalizedPaymentStatus: {
                                    $toLower: { $ifNull: ["$paymentStatus", ""] },
                                },
                                normalizedCurrency: {
                                    $toUpper: { $ifNull: ["$currency", "USD"] },
                                },
                            },
                        },
                        {
                            $match: {
                                normalizedPaymentStatus: { $in: ["paid", "completed", "succeeded"] },
                            },
                        },
                        {
                            $group: {
                                _id: "$normalizedCurrency",
                                totalAmount: { $sum: { $ifNull: ["$amount", 0] } },
                                count: { $sum: 1 },
                            },
                        },
                        { $sort: { _id: 1 } },
                    ])
                    .toArray(),
            ]);

        const revenueByCurrency = revenueAgg.map((item) => ({
            currency: item._id,
            totalAmount: item.totalAmount,
            paymentCount: item.count,
        }));

        const usdRevenue = revenueByCurrency.find((r) => r.currency === "USD");
        const totalStripeRevenue =
            revenueByCurrency.length === 0
                ? 0
                : revenueByCurrency.length === 1
                    ? revenueByCurrency[0].totalAmount
                    : usdRevenue?.totalAmount ?? null;

        res.json({
            success: true,
            message: "Admin statistics fetched successfully.",
            data: {
                totalUsers,
                totalStudents,
                totalTutors,
                pendingTuitions,
                approvedTuitions,
                totalStripeRevenue,
                revenueByCurrency,
            },
        });
    } catch (error) {
        next(error);
    }
}

export async function getAdminTransactions(
    _req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const db = getDB();
        const payments = await db
            .collection<PaymentDocument>("payments")
            .find({})
            .sort({ paidAt: -1, createdAt: -1, _id: -1 })
            .toArray();

        const data = payments.map((p) => ({
            _id: p._id,
            userName: p.userName ?? "",
            userEmail: p.userEmail ?? "",
            userRole: p.userRole ?? "",
            planName: p.planName ?? "",
            amount: p.amount ?? 0,
            currency: p.currency ?? "USD",
            transactionId: p.transactionId ?? "",
            stripeSessionId: p.stripeSessionId ?? "",
            paymentStatus: p.paymentStatus ?? "",
            paidAt: p.paidAt ?? p.createdAt ?? null,
        }));

        res.json({
            success: true,
            message: "Transactions fetched successfully.",
            data,
        });
    } catch (error) {
        next(error);
    }
}

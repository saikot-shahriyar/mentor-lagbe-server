import type { NextFunction, Request, Response } from "express";
import { ObjectId, type Document } from "mongodb";
import { z } from "zod";

import { getDB } from "../config/db.js";
import { ImageUploadError, uploadImageToImgBB } from "../lib/imgbb.js";

type UserDoc = {
    _id: ObjectId;
    name?: string;
    email?: string;
    image?: string | null;
    role?: "student" | "tutor" | "admin" | string;
    phone?: string | null;
    bio?: string | null;
    plan?: "free" | "pro" | string;
    bookmarkedTuitionIds?: ObjectId[];
    createdAt?: Date | string;
    emailVerified?: boolean;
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

const FREE_BOOKMARK_LIMIT = 5;

const bookmarkParamsSchema = z.object({
    tuitionId: z.string().trim().refine((value) => ObjectId.isValid(value), {
        message: "Invalid tuition id.",
    }),
});

const bookmarkBodySchema = z.object({
    tuitionId: z.string().trim().min(1, "tuitionId is required.").refine((value) => ObjectId.isValid(value), {
        message: "Invalid tuition id.",
    }),
}).strict();

const BOOKMARKED_TUITION_PROJECTION = {
    _id: 1,
    title: 1,
    subject: 1,
    classLevel: 1,
    mode: 1,
    location: 1,
    monthlyFee: 1,
    daysPerWeek: 1,
    bannerImage: 1,
    description: 1,
    tutorName: 1,
    tutorEmail: 1,
    approvalStatus: 1,
    isActive: 1,
    createdAt: 1,
} as const;

type TuitionSummaryDoc = {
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

const updateProfileSchema = z.object({
    name: z.string().trim().min(2).max(80),
    phone: z.string().trim().max(30).optional().default(""),
    bio: z.string().trim().max(500).optional().default(""),
    image: z.string().trim().url().max(1000).optional().or(z.literal("")),
}).strict();

function getAuthUserId(req: Request): string | null {
    const sub = req.user?.sub;
    return typeof sub === "string" && sub.trim() ? sub : null;
}

function toObjectId(value: string): ObjectId | null {
    if (!ObjectId.isValid(value)) return null;
    return new ObjectId(value);
}

async function getAuthenticatedUser(req: Request): Promise<UserDoc | null> {
    const userId = getAuthUserId(req);
    if (!userId) return null;
    const objectId = toObjectId(userId);
    if (!objectId) return null;

    const db = getDB();
    return db.collection<UserDoc>("users").findOne({ _id: objectId }, { projection: SAFE_USER_PROJECTION });
}

function validatePhone(phone: string): string | null {
    if (!phone) return null;
    if (phone.length < 6) return "Phone number must be at least 6 characters.";
    if (!/^[0-9+()\-\s]+$/.test(phone)) return "Phone number contains invalid characters.";
    return null;
}

function getBookmarkLimit(plan: unknown): number | null {
    return plan === "pro" ? null : FREE_BOOKMARK_LIMIT;
}

function normalizeBookmarkedIds(value: unknown): ObjectId[] {
    if (!Array.isArray(value)) return [];
    return value.filter((id): id is ObjectId => id instanceof ObjectId);
}

function toPublicTuitionSummary(tuition: TuitionSummaryDoc) {
    const { tutorEmail: _tutorEmail, ...rest } = tuition;
    return rest;
}

export async function getMyProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const user = await getAuthenticatedUser(req);
        if (!user) {
            res.status(404).json({ success: false, message: "User not found." });
            return;
        }
        res.json({ success: true, message: "Profile fetched successfully.", data: user });
    } catch (error) {
        next(error);
    }
}

export async function updateMyProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const userId = getAuthUserId(req);
        const objectId = userId ? toObjectId(userId) : null;
        if (!objectId) {
            res.status(401).json({ success: false, message: "Unauthorized." });
            return;
        }

        const parsed = updateProfileSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Invalid profile data." });
            return;
        }

        const phone = parsed.data.phone?.trim() ?? "";
        const phoneError = validatePhone(phone);
        if (phoneError) {
            res.status(400).json({ success: false, message: phoneError });
            return;
        }

        const setData: Partial<UserDoc> = {
            name: parsed.data.name.trim(),
            phone: phone || null,
            bio: (parsed.data.bio ?? "").trim() || null,
        };

        // Optional image URL update (only if provided as non-empty value)
        if (typeof parsed.data.image === "string" && parsed.data.image.trim()) {
            setData.image = parsed.data.image.trim();
        }

        const db = getDB();
        const updated = await db.collection<UserDoc>("users").findOneAndUpdate(
            { _id: objectId },
            { $set: setData },
            { returnDocument: "after", projection: SAFE_USER_PROJECTION },
        );

        if (!updated) {
            res.status(404).json({ success: false, message: "User not found." });
            return;
        }

        res.json({ success: true, message: "Profile updated successfully.", data: updated });
    } catch (error) {
        next(error);
    }
}

export async function uploadMyProfileImage(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const userId = getAuthUserId(req);
        const objectId = userId ? toObjectId(userId) : null;
        if (!objectId) {
            res.status(401).json({ success: false, message: "Unauthorized." });
            return;
        }

        const file = req.file;
        if (!file) {
            res.status(400).json({ success: false, message: "Image file is required." });
            return;
        }

        const imageUrl = await uploadImageToImgBB({
            buffer: file.buffer,
            mimetype: file.mimetype,
            originalname: file.originalname,
            size: file.size,
        });

        const db = getDB();
        const updated = await db.collection<UserDoc>("users").findOneAndUpdate(
            { _id: objectId },
            { $set: { image: imageUrl } },
            { returnDocument: "after", projection: SAFE_USER_PROJECTION },
        );

        if (!updated) {
            res.status(404).json({ success: false, message: "User not found." });
            return;
        }

        res.json({
            success: true,
            message: "Profile image updated successfully.",
            data: { imageUrl, user: updated },
        });
    } catch (error) {
        if (error instanceof ImageUploadError) {
            res.status(error.status).json({ success: false, message: error.message });
            return;
        }
        next(error);
    }
}

export async function getMyBookmarks(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const userId = getAuthUserId(req);
        const objectId = userId ? toObjectId(userId) : null;
        if (!objectId) {
            res.status(401).json({ success: false, message: "Unauthorized." });
            return;
        }

        const db = getDB();
        const user = await db.collection<UserDoc>("users").findOne(
            { _id: objectId },
            { projection: { _id: 1, role: 1, plan: 1, bookmarkedTuitionIds: 1 } },
        );

        if (!user || user.role !== "student") {
            res.status(403).json({ success: false, message: "Forbidden: student account required." });
            return;
        }

        const bookmarkedIds = normalizeBookmarkedIds(user.bookmarkedTuitionIds);
        let bookmarkedTuitions: ReturnType<typeof toPublicTuitionSummary>[] = [];
        let effectiveIds = bookmarkedIds;

        if (bookmarkedIds.length > 0) {
            // Fetch referenced tuitions so we can safely prune missing/unavailable records.
            const allReferenced = await db.collection<TuitionSummaryDoc>("tuitions")
                .find(
                    { _id: { $in: bookmarkedIds } },
                    { projection: BOOKMARKED_TUITION_PROJECTION },
                )
                .toArray();

            const referencedById = new Map(allReferenced.map((t) => [t._id.toHexString(), t]));
            const unavailableIds = bookmarkedIds.filter((id) => {
                const tuition = referencedById.get(id.toHexString());
                return !tuition || tuition.approvalStatus !== "approved" || tuition.isActive !== true;
            });

            if (unavailableIds.length > 0) {
                // Safe self-heal: remove IDs for deleted/unavailable tuitions so stale records don't block users.
                await db.collection<UserDoc>("users").updateOne(
                    { _id: objectId, role: "student" },
                    { $pull: { bookmarkedTuitionIds: { $in: unavailableIds } } as unknown as Document },
                );
                const unavailableSet = new Set(unavailableIds.map((id) => id.toHexString()));
                effectiveIds = bookmarkedIds.filter((id) => !unavailableSet.has(id.toHexString()));
            }

            bookmarkedTuitions = effectiveIds
                .map((id) => referencedById.get(id.toHexString()))
                .filter((t): t is TuitionSummaryDoc => Boolean(t && t.approvalStatus === "approved" && t.isActive === true))
                .map(toPublicTuitionSummary);
        }

        res.json({
            success: true,
            message: "Bookmarked tuitions fetched successfully.",
            data: {
                bookmarks: bookmarkedTuitions,
                bookmarkCount: bookmarkedTuitions.length,
                plan: user.plan === "pro" ? "pro" : "free",
                limit: getBookmarkLimit(user.plan),
            },
        });
    } catch (error) {
        next(error);
    }
}

export async function addMyBookmark(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const userId = getAuthUserId(req);
        const authObjectId = userId ? toObjectId(userId) : null;
        if (!authObjectId) {
            res.status(401).json({ success: false, message: "Unauthorized." });
            return;
        }

        const parsed = bookmarkBodySchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Invalid bookmark request." });
            return;
        }

        const tuitionObjectId = new ObjectId(parsed.data.tuitionId);
        const db = getDB();

        const [user, tuition] = await Promise.all([
            db.collection<UserDoc>("users").findOne(
                { _id: authObjectId },
                { projection: { _id: 1, role: 1, plan: 1, bookmarkedTuitionIds: 1 } },
            ),
            db.collection<TuitionSummaryDoc>("tuitions").findOne(
                { _id: tuitionObjectId },
                { projection: { _id: 1, approvalStatus: 1, isActive: 1 } },
            ),
        ]);

        if (!user || user.role !== "student") {
            res.status(403).json({ success: false, message: "Forbidden: student account required." });
            return;
        }

        if (!tuition || tuition.approvalStatus !== "approved" || tuition.isActive !== true) {
            res.status(404).json({ success: false, message: "Tuition not found or not available for bookmarking." });
            return;
        }

        const currentIds = normalizeBookmarkedIds(user.bookmarkedTuitionIds);
        const alreadyBookmarked = currentIds.some((id) => id.equals(tuitionObjectId));
        if (alreadyBookmarked) {
            res.status(409).json({
                success: false,
                message: "This tuition is already bookmarked.",
                data: {
                    bookmarkCount: currentIds.length,
                    plan: user.plan === "pro" ? "pro" : "free",
                    limit: getBookmarkLimit(user.plan),
                },
            });
            return;
        }

        const limit = getBookmarkLimit(user.plan);
        const isPro = user.plan === "pro";

        // Atomic guard: enforce limit and prevent duplicates at write time to avoid race bypass.
        const filter: Document = {
            _id: authObjectId,
            role: "student",
            bookmarkedTuitionIds: { $ne: tuitionObjectId },
        };
        if (!isPro) {
            filter.$and = [
                {
                    $or: [
                        { bookmarkedTuitionIds: { $exists: false } },
                        { bookmarkedTuitionIds: { $size: 0 } },
                        { bookmarkedTuitionIds: { $size: 1 } },
                        { bookmarkedTuitionIds: { $size: 2 } },
                        { bookmarkedTuitionIds: { $size: 3 } },
                        { bookmarkedTuitionIds: { $size: 4 } },
                    ],
                },
            ];
        }

        const updateResult = await db.collection<UserDoc>("users").updateOne(
            filter,
            {
                $addToSet: { bookmarkedTuitionIds: tuitionObjectId },
            },
        );

        if (updateResult.matchedCount === 1) {
            const nextCount = currentIds.length + 1;
            res.status(201).json({
                success: true,
                message: "Tuition bookmarked successfully.",
                data: {
                    tuitionId: tuitionObjectId.toHexString(),
                    bookmarked: true,
                    bookmarkCount: nextCount,
                    plan: isPro ? "pro" : "free",
                    limit,
                },
            });
            return;
        }

        // Re-read to return a precise, safe reason (race/conflict/limit/duplicate).
        const latest = await db.collection<UserDoc>("users").findOne(
            { _id: authObjectId },
            { projection: { _id: 1, role: 1, plan: 1, bookmarkedTuitionIds: 1 } },
        );

        if (!latest || latest.role !== "student") {
            res.status(403).json({ success: false, message: "Forbidden: student account required." });
            return;
        }

        const latestIds = normalizeBookmarkedIds(latest.bookmarkedTuitionIds);
        const latestIsPro = latest.plan === "pro";
        const latestLimit = getBookmarkLimit(latest.plan);
        const latestAlreadyBookmarked = latestIds.some((id) => id.equals(tuitionObjectId));

        if (latestAlreadyBookmarked) {
            res.status(409).json({
                success: false,
                message: "This tuition is already bookmarked.",
                data: {
                    bookmarkCount: latestIds.length,
                    plan: latestIsPro ? "pro" : "free",
                    limit: latestLimit,
                },
            });
            return;
        }

        if (!latestIsPro && latestIds.length >= FREE_BOOKMARK_LIMIT) {
            res.status(403).json({
                success: false,
                message: "Free plan limit reached. You can bookmark up to 5 tuitions. Upgrade to Pro for unlimited bookmarks.",
                data: {
                    bookmarkCount: latestIds.length,
                    plan: "free",
                    limit: FREE_BOOKMARK_LIMIT,
                },
            });
            return;
        }

        res.status(409).json({
            success: false,
            message: "Could not save bookmark due to a concurrent update. Please try again.",
        });
    } catch (error) {
        next(error);
    }
}

export async function removeMyBookmark(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const userId = getAuthUserId(req);
        const authObjectId = userId ? toObjectId(userId) : null;
        if (!authObjectId) {
            res.status(401).json({ success: false, message: "Unauthorized." });
            return;
        }

        const params = bookmarkParamsSchema.safeParse(req.params);
        if (!params.success) {
            res.status(400).json({ success: false, message: "Invalid tuition id." });
            return;
        }

        const tuitionObjectId = new ObjectId(params.data.tuitionId);
        const db = getDB();

        const user = await db.collection<UserDoc>("users").findOne(
            { _id: authObjectId },
            { projection: { _id: 1, role: 1, plan: 1, bookmarkedTuitionIds: 1 } },
        );

        if (!user || user.role !== "student") {
            res.status(403).json({ success: false, message: "Forbidden: student account required." });
            return;
        }

        const currentIds = normalizeBookmarkedIds(user.bookmarkedTuitionIds);
        const wasBookmarked = currentIds.some((id) => id.equals(tuitionObjectId));

        if (wasBookmarked) {
            await db.collection<UserDoc>("users").updateOne(
                { _id: authObjectId, role: "student" },
                { $pull: { bookmarkedTuitionIds: tuitionObjectId } },
            );
        }

        const nextCount = wasBookmarked ? Math.max(0, currentIds.length - 1) : currentIds.length;
        res.json({
            success: true,
            message: wasBookmarked ? "Bookmark removed successfully." : "Bookmark was not found.",
            data: {
                tuitionId: tuitionObjectId.toHexString(),
                bookmarked: false,
                removed: wasBookmarked,
                bookmarkCount: nextCount,
                plan: user.plan === "pro" ? "pro" : "free",
                limit: getBookmarkLimit(user.plan),
            },
        });
    } catch (error) {
        next(error);
    }
}

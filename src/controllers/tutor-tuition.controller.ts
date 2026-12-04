import type { NextFunction, Request, Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { getDB, mongoClient } from "../config/db.js";
import { ImageUploadError, uploadImageToImgBB } from "../lib/imgbb.js";

const ALLOWED_MODES = ["Online", "Offline"] as const;
type TuitionMode = (typeof ALLOWED_MODES)[number];

const TUITION_SORT = { createdAt: -1 as const };

const objectIdSchema = z.string().refine((value) => ObjectId.isValid(value), {
    message: "Invalid tuition id.",
});

const tuitionBaseSchema = z.object({
    title: z.string().trim().min(3).max(120),
    subject: z.string().trim().min(2).max(80),
    classLevel: z.string().trim().min(1).max(80),
    mode: z.enum(ALLOWED_MODES),
    location: z.string().trim().min(2).max(120),
    monthlyFee: z.coerce.number().finite().positive().max(1000000),
    daysPerWeek: z.coerce.number().int().min(1).max(7),
    description: z.string().trim().min(10).max(3000),
    bannerImage: z.string().trim().url().max(1000),
});

const createTuitionSchema = tuitionBaseSchema;

const updateTuitionSchema = tuitionBaseSchema.partial().refine(
    (value) => Object.keys(value).length > 0,
    { message: "At least one field is required for update." },
);

const statusSchema = z.object({
    isActive: z.boolean(),
});

type TutorUser = {
    _id: ObjectId;
    name?: string;
    email?: string;
    role?: string;
    plan?: string;
};

type TuitionDocument = {
    _id: ObjectId;
    title: string;
    subject: string;
    classLevel: string;
    mode: TuitionMode;
    location: string;
    monthlyFee: number;
    daysPerWeek: number;
    bannerImage: string;
    description: string;
    tutorName: string;
    tutorEmail: string;
    approvalStatus: "pending" | "approved" | "rejected";
    isActive: boolean;
    createdAt: Date;
};

function getAuthUserId(req: Request): string | null {
    const sub = req.user?.sub;
    return typeof sub === "string" && sub.trim() ? sub : null;
}

function toObjectId(id: string): ObjectId | null {
    if (!ObjectId.isValid(id)) return null;
    return new ObjectId(id);
}

function sendValidationError(res: Response, error: z.ZodError): void {
    res.status(400).json({
        success: false,
        message: error.issues[0]?.message ?? "Invalid request data.",
    });
}

async function getAuthenticatedTutor(req: Request): Promise<TutorUser | null> {
    const userId = getAuthUserId(req);
    if (!userId) return null;

    const objectId = toObjectId(userId);
    if (!objectId) return null;

    const db = getDB();
    const user = await db.collection<TutorUser>("users").findOne(
        { _id: objectId },
        { projection: { _id: 1, name: 1, email: 1, role: 1, plan: 1 } },
    );

    if (!user) return null;
    if (user.role !== "tutor") return null;
    if (typeof user.email !== "string" || !user.email.trim()) return null;

    return user;
}

function normalizeTuitionInput(input: z.infer<typeof tuitionBaseSchema>) {
    return {
        title: input.title.trim(),
        subject: input.subject.trim(),
        classLevel: input.classLevel.trim(),
        mode: input.mode,
        location: input.location.trim(),
        monthlyFee: Number(input.monthlyFee),
        daysPerWeek: Number(input.daysPerWeek),
        description: input.description.trim(),
        bannerImage: input.bannerImage.trim(),
    };
}

export async function uploadTuitionImage(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const tutor = await getAuthenticatedTutor(req);
        if (!tutor) {
            res.status(403).json({
                success: false,
                message: "Forbidden: tutor account required.",
            });
            return;
        }

        const file = req.file;
        if (!file) {
            res.status(400).json({
                success: false,
                message: "Image file is required.",
            });
            return;
        }

        const imageUrl = await uploadImageToImgBB({
            buffer: file.buffer,
            mimetype: file.mimetype,
            originalname: file.originalname,
            size: file.size,
        });

        res.status(201).json({
            success: true,
            message: "Image uploaded successfully.",
            data: { imageUrl },
        });
    } catch (error) {
        if (error instanceof ImageUploadError) {
            res.status(error.status).json({
                success: false,
                message: error.message,
            });
            return;
        }
        next(error);
    }
}

export async function createTuition(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const tutor = await getAuthenticatedTutor(req);
        if (!tutor) {
            res.status(403).json({
                success: false,
                message: "Forbidden: tutor account required.",
            });
            return;
        }

        const parsed = createTuitionSchema.safeParse(req.body);
        if (!parsed.success) {
            sendValidationError(res, parsed.error);
            return;
        }

        const db = getDB();
        const tuitions = db.collection<TuitionDocument>("tuitions");
        const tutorEmail = tutor.email!.trim().toLowerCase();
        const tutorName = (tutor.name || "Tutor").trim() || "Tutor";
        const tuitionData = normalizeTuitionInput(parsed.data);

        const document: TuitionDocument = {
            _id: new ObjectId(),
            ...tuitionData,
            tutorName,
            tutorEmail,
            approvalStatus: "pending",
            isActive: true,
            createdAt: new Date(),
        };

        // Free tutors are limited to 2 posts. Use a transaction for atomic count+insert.
        if (tutor.plan !== "pro") {
            const session = mongoClient.startSession();
            try {
                let limitReached = false;
                await session.withTransaction(async () => {
                    const existingCount = await tuitions.countDocuments(
                        { tutorEmail },
                        { session },
                    );

                    if (existingCount >= 2) {
                        limitReached = true;
                        return;
                    }

                    await tuitions.insertOne(document, { session });
                });

                if (limitReached) {
                    res.status(403).json({
                        success: false,
                        message:
                            "Free plan limit reached. You can post up to 2 tuitions. Upgrade to Pro for unlimited posts.",
                    });
                    return;
                }
            } finally {
                await session.endSession();
            }
        } else {
            await tuitions.insertOne(document);
        }

        res.status(201).json({
            success: true,
            message: "Tuition created successfully and is pending admin approval.",
            data: document,
        });
    } catch (error) {
        next(error);
    }
}

export async function getMyTuitions(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const tutor = await getAuthenticatedTutor(req);
        if (!tutor) {
            res.status(403).json({
                success: false,
                message: "Forbidden: tutor account required.",
            });
            return;
        }

        const db = getDB();
        const tutorEmail = tutor.email!.trim().toLowerCase();
        const tuitions = await db
            .collection<TuitionDocument>("tuitions")
            .find({ tutorEmail })
            .sort(TUITION_SORT)
            .toArray();

        res.json({
            success: true,
            message: "Tutor tuitions fetched successfully.",
            data: tuitions,
        });
    } catch (error) {
        next(error);
    }
}

export async function getMyTuitionById(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const tutor = await getAuthenticatedTutor(req);
        if (!tutor) {
            res.status(403).json({
                success: false,
                message: "Forbidden: tutor account required.",
            });
            return;
        }

        const idResult = objectIdSchema.safeParse(req.params.id);
        if (!idResult.success) {
            res.status(400).json({ success: false, message: "Invalid tuition id." });
            return;
        }

        const db = getDB();
        const tutorEmail = tutor.email!.trim().toLowerCase();
        const tuition = await db.collection<TuitionDocument>("tuitions").findOne({
            _id: new ObjectId(idResult.data),
            tutorEmail,
        });

        if (!tuition) {
            res.status(404).json({
                success: false,
                message: "Tuition not found.",
            });
            return;
        }

        res.json({
            success: true,
            message: "Tuition fetched successfully.",
            data: tuition,
        });
    } catch (error) {
        next(error);
    }
}

export async function updateTuition(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const tutor = await getAuthenticatedTutor(req);
        if (!tutor) {
            res.status(403).json({
                success: false,
                message: "Forbidden: tutor account required.",
            });
            return;
        }

        const idResult = objectIdSchema.safeParse(req.params.id);
        if (!idResult.success) {
            res.status(400).json({ success: false, message: "Invalid tuition id." });
            return;
        }

        const parsed = updateTuitionSchema.safeParse(req.body);
        if (!parsed.success) {
            sendValidationError(res, parsed.error);
            return;
        }

        const db = getDB();
        const tuitions = db.collection<TuitionDocument>("tuitions");
        const tutorEmail = tutor.email!.trim().toLowerCase();
        const tuitionId = new ObjectId(idResult.data);

        const existing = await tuitions.findOne(
            { _id: tuitionId, tutorEmail },
            { projection: { _id: 1, approvalStatus: 1 } },
        );

        if (!existing) {
            res.status(404).json({
                success: false,
                message: "Tuition not found.",
            });
            return;
        }

        // Only allow explicitly provided editable fields (mass-assignment protection).
        const setData: Partial<TuitionDocument> = {};
        if (parsed.data.title !== undefined) setData.title = parsed.data.title.trim();
        if (parsed.data.subject !== undefined) setData.subject = parsed.data.subject.trim();
        if (parsed.data.classLevel !== undefined) setData.classLevel = parsed.data.classLevel.trim();
        if (parsed.data.mode !== undefined) setData.mode = parsed.data.mode;
        if (parsed.data.location !== undefined) setData.location = parsed.data.location.trim();
        if (parsed.data.monthlyFee !== undefined) setData.monthlyFee = Number(parsed.data.monthlyFee);
        if (parsed.data.daysPerWeek !== undefined) setData.daysPerWeek = Number(parsed.data.daysPerWeek);
        if (parsed.data.description !== undefined) setData.description = parsed.data.description.trim();
        if (parsed.data.bannerImage !== undefined) setData.bannerImage = parsed.data.bannerImage.trim();

        // If an approved listing is edited, return it to pending so admin re-reviews content.
        if (existing.approvalStatus === "approved") {
            setData.approvalStatus = "pending";
        }

        const updateResult = await tuitions.findOneAndUpdate(
            { _id: tuitionId, tutorEmail },
            { $set: setData },
            { returnDocument: "after" },
        );

        if (!updateResult) {
            res.status(404).json({
                success: false,
                message: "Tuition not found.",
            });
            return;
        }

        res.json({
            success: true,
            message:
                existing.approvalStatus === "approved"
                    ? "Tuition updated successfully and sent for admin re-approval."
                    : "Tuition updated successfully.",
            data: updateResult,
        });
    } catch (error) {
        next(error);
    }
}

export async function deleteTuition(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const tutor = await getAuthenticatedTutor(req);
        if (!tutor) {
            res.status(403).json({
                success: false,
                message: "Forbidden: tutor account required.",
            });
            return;
        }

        const idResult = objectIdSchema.safeParse(req.params.id);
        if (!idResult.success) {
            res.status(400).json({ success: false, message: "Invalid tuition id." });
            return;
        }

        const db = getDB();
        const tutorEmail = tutor.email!.trim().toLowerCase();
        const result = await db.collection<TuitionDocument>("tuitions").deleteOne({
            _id: new ObjectId(idResult.data),
            tutorEmail,
        });

        if (result.deletedCount === 0) {
            res.status(404).json({
                success: false,
                message: "Tuition not found.",
            });
            return;
        }

        res.json({
            success: true,
            message: "Tuition deleted successfully.",
        });
    } catch (error) {
        next(error);
    }
}

export async function updateTuitionStatus(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const tutor = await getAuthenticatedTutor(req);
        if (!tutor) {
            res.status(403).json({
                success: false,
                message: "Forbidden: tutor account required.",
            });
            return;
        }

        const idResult = objectIdSchema.safeParse(req.params.id);
        if (!idResult.success) {
            res.status(400).json({ success: false, message: "Invalid tuition id." });
            return;
        }

        const parsed = statusSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({
                success: false,
                message: "isActive must be a boolean.",
            });
            return;
        }

        const db = getDB();
        const tutorEmail = tutor.email!.trim().toLowerCase();
        const result = await db.collection<TuitionDocument>("tuitions").findOneAndUpdate(
            { _id: new ObjectId(idResult.data), tutorEmail },
            { $set: { isActive: parsed.data.isActive } },
            { returnDocument: "after" },
        );

        if (!result) {
            res.status(404).json({
                success: false,
                message: "Tuition not found.",
            });
            return;
        }

        res.json({
            success: true,
            message: parsed.data.isActive
                ? "Tuition activated successfully."
                : "Tuition closed successfully.",
            data: result,
        });
    } catch (error) {
        next(error);
    }
}

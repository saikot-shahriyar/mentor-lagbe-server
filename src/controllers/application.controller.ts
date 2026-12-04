import type { NextFunction, Request, Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { getDB } from "../config/db.js";

const objectIdSchema = z.string().refine((value) => ObjectId.isValid(value), {
    message: "Invalid tuition id.",
});

const applySchema = z.object({
    tuitionId: objectIdSchema,
    studentPhone: z.string().trim().min(6).max(30),
    preferredSchedule: z.string().trim().min(3).max(200),
    studentNote: z.string().trim().max(1000).optional().default(""),
});

type AuthUserDoc = {
    _id: ObjectId;
    name?: string;
    email?: string;
    role?: string;
};

type TuitionDoc = {
    _id: ObjectId;
    title?: string;
    subject?: string;
    monthlyFee?: number;
    tutorEmail?: string;
    approvalStatus?: string;
    isActive?: boolean;
};

export type ApplicationDocument = {
    _id: ObjectId;
    tuitionId: string;
    tuitionTitle: string;
    subject: string;
    monthlyFee: number;
    tutorEmail: string;
    studentName: string;
    studentEmail: string;
    studentPhone: string;
    preferredSchedule: string;
    studentNote: string;
    status: "pending";
    appliedAt: Date;
};

function getAuthUserId(req: Request): string | null {
    const sub = req.user?.sub;
    return typeof sub === "string" && sub.trim() ? sub : null;
}

function toObjectId(value: string): ObjectId | null {
    if (!ObjectId.isValid(value)) return null;
    return new ObjectId(value);
}

function sendValidationError(res: Response, message: string): void {
    res.status(400).json({ success: false, message });
}

function isDuplicateKeyError(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === 11000
    );
}

async function getAuthenticatedStudent(req: Request): Promise<AuthUserDoc | null> {
    const userId = getAuthUserId(req);
    if (!userId) return null;
    const objectId = toObjectId(userId);
    if (!objectId) return null;

    const db = getDB();
    const user = await db.collection<AuthUserDoc>("users").findOne(
        { _id: objectId },
        { projection: { _id: 1, name: 1, email: 1, role: 1 } },
    );

    if (!user) return null;
    if (user.role !== "student") return null;
    if (typeof user.email !== "string" || !user.email.trim()) return null;
    if (typeof user.name !== "string" || !user.name.trim()) return null;
    return user;
}

export async function createApplication(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const student = await getAuthenticatedStudent(req);
        if (!student) {
            res.status(403).json({
                success: false,
                message: "Forbidden: valid student account required.",
            });
            return;
        }

        const parsed = applySchema.safeParse(req.body);
        if (!parsed.success) {
            sendValidationError(res, parsed.error.issues[0]?.message ?? "Invalid request data.");
            return;
        }

        const tuitionObjectId = toObjectId(parsed.data.tuitionId);
        if (!tuitionObjectId) {
            sendValidationError(res, "Invalid tuition id.");
            return;
        }

        const db = getDB();
        const tuition = await db.collection<TuitionDoc>("tuitions").findOne(
            { _id: tuitionObjectId },
            {
                projection: {
                    _id: 1,
                    title: 1,
                    subject: 1,
                    monthlyFee: 1,
                    tutorEmail: 1,
                    approvalStatus: 1,
                    isActive: 1,
                },
            },
        );

        if (!tuition || tuition.approvalStatus !== "approved" || tuition.isActive !== true) {
            res.status(404).json({
                success: false,
                message: "Tuition not found or not available for application.",
            });
            return;
        }

        const tuitionTitle = typeof tuition.title === "string" ? tuition.title.trim() : "";
        const subject = typeof tuition.subject === "string" ? tuition.subject.trim() : "";
        const tutorEmail = typeof tuition.tutorEmail === "string" ? tuition.tutorEmail.trim().toLowerCase() : "";
        const monthlyFee = typeof tuition.monthlyFee === "number" && Number.isFinite(tuition.monthlyFee)
            ? tuition.monthlyFee
            : NaN;

        if (!tuitionTitle || !subject || !tutorEmail || !Number.isFinite(monthlyFee)) {
            res.status(500).json({
                success: false,
                message: "Tuition data is incomplete. Please contact support.",
            });
            return;
        }

        const application: ApplicationDocument = {
            _id: new ObjectId(),
            tuitionId: tuitionObjectId.toHexString(),
            tuitionTitle,
            subject,
            monthlyFee,
            tutorEmail,
            studentName: student.name!.trim(),
            studentEmail: student.email!.trim().toLowerCase(),
            studentPhone: parsed.data.studentPhone.trim(),
            preferredSchedule: parsed.data.preferredSchedule.trim(),
            studentNote: (parsed.data.studentNote ?? "").trim(),
            status: "pending",
            appliedAt: new Date(),
        };

        try {
            await db.collection<ApplicationDocument>("applications").insertOne(application);
        } catch (error) {
            if (isDuplicateKeyError(error)) {
                res.status(409).json({
                    success: false,
                    message: "You have already applied for this tuition.",
                });
                return;
            }
            throw error;
        }

        res.status(201).json({
            success: true,
            message: "Application submitted successfully.",
            data: application,
        });
    } catch (error) {
        next(error);
    }
}

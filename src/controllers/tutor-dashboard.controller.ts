import type { NextFunction, Request, Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { getDB } from "../config/db.js";

type AuthUserDoc = {
    _id: ObjectId;
    name?: string;
    email?: string;
    role?: string;
    plan?: "free" | "pro" | string;
};

type ApplicationDoc = {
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
    status: "pending" | "accepted" | "rejected";
    appliedAt: Date;
};

const updateStatusSchema = z.object({
    status: z.enum(["accepted", "rejected"]),
});

function getAuthUserId(req: Request): string | null {
    const sub = req.user?.sub;
    return typeof sub === "string" && sub.trim() ? sub : null;
}

function toObjectId(value: string): ObjectId | null {
    if (!ObjectId.isValid(value)) return null;
    return new ObjectId(value);
}

function normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
}

async function getAuthenticatedTutor(req: Request): Promise<AuthUserDoc | null> {
    const userId = getAuthUserId(req);
    if (!userId) return null;
    const objectId = toObjectId(userId);
    if (!objectId) return null;

    const db = getDB();
    const user = await db.collection<AuthUserDoc>("users").findOne(
        { _id: objectId },
        { projection: { _id: 1, name: 1, email: 1, role: 1, plan: 1 } },
    );

    if (!user) return null;
    if (user.role !== "tutor") return null;
    if (typeof user.email !== "string" || !user.email.trim()) return null;
    return user;
}

export async function getTutorOverview(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const tutor = await getAuthenticatedTutor(req);
        if (!tutor) {
            res.status(403).json({ success: false, message: "Forbidden: valid tutor account required." });
            return;
        }

        const tutorEmail = normalizeEmail(tutor.email!);
        const db = getDB();

        const [totalTuitionsPosted, activeApprovedTuitions, totalApplicantsReceived, user] = await Promise.all([
            db.collection("tuitions").countDocuments({ tutorEmail }),
            db.collection("tuitions").countDocuments({ tutorEmail, approvalStatus: "approved", isActive: true }),
            db.collection("applications").countDocuments({ tutorEmail }),
            db.collection<AuthUserDoc>("users").findOne({ _id: tutor._id }, { projection: { plan: 1 } }),
        ]);

        res.json({
            success: true,
            message: "Tutor overview fetched successfully.",
            data: {
                totalTuitionsPosted,
                activeApprovedTuitions,
                totalApplicantsReceived,
                currentPlan: user?.plan === "pro" ? "pro" : "free",
            },
        });
    } catch (error) {
        next(error);
    }
}

export async function getTutorApplicants(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const tutor = await getAuthenticatedTutor(req);
        if (!tutor) {
            res.status(403).json({ success: false, message: "Forbidden: valid tutor account required." });
            return;
        }

        const tutorEmail = normalizeEmail(tutor.email!);
        const db = getDB();
        const applications = await db
            .collection<ApplicationDoc>("applications")
            .find({ tutorEmail })
            .project({
                _id: 1,
                tuitionId: 1,
                tuitionTitle: 1,
                studentName: 1,
                studentEmail: 1,
                studentPhone: 1,
                preferredSchedule: 1,
                studentNote: 1,
                status: 1,
                appliedAt: 1,
                subject: 1,
                monthlyFee: 1,
            })
            .sort({ appliedAt: -1, _id: -1 })
            .toArray();

        res.json({
            success: true,
            message: "Tutor applicants fetched successfully.",
            data: applications,
        });
    } catch (error) {
        next(error);
    }
}

export async function updateTutorApplicationStatus(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const tutor = await getAuthenticatedTutor(req);
        if (!tutor) {
            res.status(403).json({ success: false, message: "Forbidden: valid tutor account required." });
            return;
        }

        const rawId = req.params.id;
        const id = typeof rawId === "string" ? rawId : "";
        if (!ObjectId.isValid(id)) {
            res.status(400).json({ success: false, message: "Invalid application id." });
            return;
        }

        const parsed = updateStatusSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ success: false, message: "Invalid status. Allowed values: accepted, rejected." });
            return;
        }

        const tutorEmail = normalizeEmail(tutor.email!);
        const db = getDB();
        const applications = db.collection<ApplicationDoc>("applications");
        const filter = { _id: new ObjectId(id), tutorEmail };

        // Atomic ownership + pending check prevents concurrent double-processing.
        const updated = await applications.findOneAndUpdate(
            { ...filter, status: "pending" },
            { $set: { status: parsed.data.status } },
            { returnDocument: "after" },
        );

        if (updated) {
            res.json({
                success: true,
                message: `Application ${parsed.data.status} successfully.`,
                data: updated,
            });
            return;
        }

        const existing = await applications.findOne(filter, { projection: { _id: 1, status: 1 } });
        if (!existing) {
            res.status(404).json({ success: false, message: "Application not found." });
            return;
        }

        res.status(409).json({
            success: false,
            message: "Only pending applications can be updated.",
        });
    } catch (error) {
        next(error);
    }
}

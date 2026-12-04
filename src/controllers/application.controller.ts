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
    plan?: "free" | "pro" | string;
};

type TuitionDoc = {
    _id: ObjectId;
    title?: string;
    subject?: string;
    monthlyFee?: number;
    tutorEmail?: string;
    tutorName?: string;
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
    status: "pending" | "accepted" | "rejected";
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
        { projection: { _id: 1, name: 1, email: 1, role: 1, plan: 1 } },
    );

    if (!user) return null;
    if (user.role !== "student") return null;
    if (typeof user.email !== "string" || !user.email.trim()) return null;
    if (typeof user.name !== "string" || !user.name.trim()) return null;
    return user;
}

function normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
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
            studentEmail: normalizeEmail(student.email!),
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

export async function getMyApplications(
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

        const studentEmail = normalizeEmail(student.email!);
        const db = getDB();
        const applications = await db
            .collection<ApplicationDocument>("applications")
            .find({ studentEmail })
            .sort({ appliedAt: -1, _id: -1 })
            .toArray();

        // Enrich with tutorName for UI display (applications collection doesn't store tutorName).
        const tutorEmails = [...new Set(applications.map((a) => a.tutorEmail).filter(Boolean))];
        const tuitionIds = [...new Set(applications.map((a) => a.tuitionId).filter(Boolean))]
            .map((id) => toObjectId(id))
            .filter((id): id is ObjectId => id !== null);

        const [tutors, tuitions] = await Promise.all([
            tutorEmails.length
                ? db.collection<{ email?: string; name?: string }>("users")
                    .find({ email: { $in: tutorEmails } }, { projection: { _id: 0, email: 1, name: 1 } })
                    .toArray()
                : Promise.resolve([]),
            tuitionIds.length
                ? db.collection<{ _id: ObjectId; tutorName?: string; tutorEmail?: string }>("tuitions")
                    .find({ _id: { $in: tuitionIds } }, { projection: { _id: 1, tutorName: 1, tutorEmail: 1 } })
                    .toArray()
                : Promise.resolve([]),
        ]);

        const tutorNameByEmail = new Map<string, string>();
        for (const t of tutors) {
            if (typeof t.email === "string" && typeof t.name === "string" && t.name.trim()) {
                tutorNameByEmail.set(t.email.toLowerCase(), t.name.trim());
            }
        }
        const tuitionById = new Map(tuitions.map((t) => [t._id.toHexString(), t]));

        const data = applications.map((app) => {
            const tuition = tuitionById.get(app.tuitionId);
            const tutorName =
                (typeof tuition?.tutorName === "string" && tuition.tutorName.trim()) ||
                tutorNameByEmail.get(app.tutorEmail) ||
                "Tutor";
            return { ...app, tutorName };
        });

        res.json({
            success: true,
            message: "Applications fetched successfully.",
            data,
        });
    } catch (error) {
        next(error);
    }
}

export async function getMyApplicationsOverview(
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

        const studentEmail = normalizeEmail(student.email!);
        const db = getDB();

        const [totalAppliedTuitions, acceptedApplications, pendingApplications, user] = await Promise.all([
            db.collection<ApplicationDocument>("applications").countDocuments({ studentEmail }),
            db.collection<ApplicationDocument>("applications").countDocuments({ studentEmail, status: "accepted" }),
            db.collection<ApplicationDocument>("applications").countDocuments({ studentEmail, status: "pending" }),
            db.collection<AuthUserDoc>("users").findOne(
                { _id: student._id },
                { projection: { plan: 1 } },
            ),
        ]);

        const plan = user?.plan === "pro" ? "pro" : "free";

        res.json({
            success: true,
            message: "Student overview fetched successfully.",
            data: {
                totalAppliedTuitions,
                acceptedApplications,
                pendingApplications,
                currentPlan: plan,
            },
        });
    } catch (error) {
        next(error);
    }
}

export async function cancelMyPendingApplication(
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

        const rawId = req.params.id;
        const id = typeof rawId === "string" ? rawId : "";
        if (!ObjectId.isValid(id)) {
            res.status(400).json({ success: false, message: "Invalid application id." });
            return;
        }

        const studentEmail = normalizeEmail(student.email!);
        const db = getDB();
        const applications = db.collection<ApplicationDocument>("applications");
        const filter = { _id: new ObjectId(id), studentEmail };

        // Atomic ownership + status check: only pending application owned by student can be deleted.
        const deleted = await applications.findOneAndDelete({ ...filter, status: "pending" });
        if (deleted) {
            res.json({
                success: true,
                message: "Application cancelled successfully.",
                data: { _id: deleted._id },
            });
            return;
        }

        const existing = await applications.findOne(filter, { projection: { _id: 1, status: 1 } });
        if (!existing) {
            res.status(404).json({
                success: false,
                message: "Application not found.",
            });
            return;
        }

        res.status(409).json({
            success: false,
            message: "Only pending applications can be cancelled.",
        });
    } catch (error) {
        next(error);
    }
}

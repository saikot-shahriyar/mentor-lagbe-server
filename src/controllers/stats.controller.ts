import type { NextFunction, Request, Response } from "express";
import { getDB } from "../config/db.js";

/**
 * Public endpoint: returns real aggregate platform statistics
 * from the existing MongoDB collections without fabricating values.
 */
export async function getPlatformStats(
    _req: Request,
    res: Response,
    next: NextFunction,
) {
    try {
        const db = getDB();

        const [
            totalTutors,
            totalStudents,
            activeTuitions,
            totalTuitions,
            acceptedApplications,
        ] = await Promise.all([
            db.collection("users").countDocuments({ role: "tutor" }),
            db.collection("users").countDocuments({ role: "student" }),
            db
                .collection("tuitions")
                .countDocuments({ approvalStatus: "approved", isActive: true }),
            db
                .collection("tuitions")
                .countDocuments({ approvalStatus: "approved" }),
            db.collection("applications").countDocuments({ status: "accepted" }),
        ]);

        res.json({
            success: true,
            message: "Platform statistics fetched successfully",
            data: {
                totalTutors,
                totalStudents,
                activeTuitions,
                totalTuitions,
                acceptedApplications,
            },
        });
    } catch (error) {
        next(error);
    }
}

import type { NextFunction, Request, Response } from "express";
import { getDB } from "../config/db.js";

const MAX_LIMIT = 50;

/**
 * Public endpoint: returns the latest approved and active tuition listings.
 * Defaults to 6 items for the Home Page Featured Tuitions section.
 */
export async function getPublicTuitions(
    req: Request,
    res: Response,
    next: NextFunction,
) {
    try {
        const parsedLimit = Number(req.query.limit);
        const limit =
            Number.isFinite(parsedLimit) && parsedLimit > 0
                ? Math.min(Math.floor(parsedLimit), MAX_LIMIT)
                : undefined;

        const db = getDB();
        const tuitions = limit
            ? await db
                  .collection("tuitions")
                  .find({ approvalStatus: "approved", isActive: true })
                  .sort({ createdAt: -1 })
                  .limit(limit)
                  .toArray()
            : await db
                  .collection("tuitions")
                  .find({ approvalStatus: "approved", isActive: true })
                  .sort({ createdAt: -1 })
                  .toArray();

        res.json({
            success: true,
            message: "Approved tuitions fetched successfully",
            data: tuitions,
        });
    } catch (error) {
        next(error);
    }
}

import type { NextFunction, Request, Response } from "express";
import type { Document } from "mongodb";
import { getDB } from "../config/db.js";

const MAX_LIMIT = 50;
const MAX_SEARCH_LENGTH = 100;

const escapeRegex = (value: string): string =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Public endpoint: returns the latest approved and active tuition listings.
 * Supports an optional `search` query parameter that matches tuition titles
 * and subjects case-insensitively (partial words allowed).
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

        const rawSearch =
            typeof req.query.search === "string" ? req.query.search : "";
        const search = rawSearch.trim().slice(0, MAX_SEARCH_LENGTH);

        const filter: Document = {
            approvalStatus: "approved",
            isActive: true,
        };

        if (search) {
            filter.$or = [
                { title: { $regex: escapeRegex(search), $options: "i" } },
                { subject: { $regex: escapeRegex(search), $options: "i" } },
            ];
        }

        const db = getDB();
        const tuitions = limit
            ? await db
                  .collection("tuitions")
                  .find(filter)
                  .sort({ createdAt: -1 })
                  .limit(limit)
                  .toArray()
            : await db
                  .collection("tuitions")
                  .find(filter)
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

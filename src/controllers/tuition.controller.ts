import type { NextFunction, Request, Response } from "express";
import type { Document } from "mongodb";
import { getDB } from "../config/db.js";

const MAX_LIMIT = 50;
const MAX_SEARCH_LENGTH = 100;
const MAX_FILTER_LENGTH = 100;

const ALLOWED_MODES = {
    online: "Online",
    offline: "Offline",
} as const;

const escapeRegex = (value: string): string =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const normalizeQueryString = (value: unknown, maxLength: number): string =>
    typeof value === "string" ? value.trim().slice(0, maxLength) : "";

/**
 * Public endpoint: returns the latest approved and active tuition listings.
 * Supports optional `search` (title/subject), `subject`, `classLevel`, and `mode`
 * query parameters combined with AND logic, plus optional `limit`.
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

        const search = normalizeQueryString(
            req.query.search,
            MAX_SEARCH_LENGTH,
        );
        const subject = normalizeQueryString(
            req.query.subject,
            MAX_FILTER_LENGTH,
        );
        const classLevel = normalizeQueryString(
            req.query.classLevel,
            MAX_FILTER_LENGTH,
        );
        const rawMode = normalizeQueryString(req.query.mode, MAX_FILTER_LENGTH);

        let normalizedMode: "Online" | "Offline" | undefined;
        if (rawMode) {
            const matchedMode =
                ALLOWED_MODES[
                    rawMode.toLowerCase() as keyof typeof ALLOWED_MODES
                ];
            if (!matchedMode) {
                res.status(400).json({
                    success: false,
                    message:
                        "Invalid mode filter. Allowed values are Online or Offline.",
                });
                return;
            }
            normalizedMode = matchedMode;
        }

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

        if (subject) {
            filter.subject = {
                $regex: `^${escapeRegex(subject)}$`,
                $options: "i",
            };
        }

        if (classLevel) {
            filter.classLevel = {
                $regex: `^${escapeRegex(classLevel)}$`,
                $options: "i",
            };
        }

        if (normalizedMode) {
            filter.mode = normalizedMode;
        }

        const db = getDB();
        const cursor = db
            .collection("tuitions")
            .find(filter)
            .sort({ createdAt: -1 });

        const tuitions = limit
            ? await cursor.limit(limit).toArray()
            : await cursor.toArray();

        res.json({
            success: true,
            message: "Approved tuitions fetched successfully",
            data: tuitions,
        });
    } catch (error) {
        next(error);
    }
}

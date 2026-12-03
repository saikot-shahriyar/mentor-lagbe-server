import type { NextFunction, Request, Response } from "express";
import type { Document } from "mongodb";
import { getDB } from "../config/db.js";

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 9;
const MAX_LIMIT = 50;
const MAX_PAGE = 10000;
const MAX_SEARCH_LENGTH = 100;
const MAX_FILTER_LENGTH = 100;

const ALLOWED_MODES = {
    online: "Online",
    offline: "Offline",
} as const;

const POSITIVE_INT_REGEX = /^[1-9]\d*$/;

const escapeRegex = (value: string): string =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const normalizeQueryString = (value: unknown, maxLength: number): string =>
    typeof value === "string" ? value.trim().slice(0, maxLength) : "";

const parsePositiveIntParam = (value: unknown): number | null => {
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.trim();
    if (!POSITIVE_INT_REGEX.test(trimmed)) {
        return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        return null;
    }
    return parsed;
};

/**
 * Public endpoint: returns approved and active tuition listings with
 * server-side search, filtering (subject, classLevel, mode), and pagination.
 */
export async function getPublicTuitions(
    req: Request,
    res: Response,
    next: NextFunction,
) {
    try {
        let page = DEFAULT_PAGE;
        if (req.query.page !== undefined) {
            const parsedPage = parsePositiveIntParam(req.query.page);
            if (parsedPage === null || parsedPage > MAX_PAGE) {
                res.status(400).json({
                    success: false,
                    message: `Invalid page parameter. Must be an integer between 1 and ${MAX_PAGE}.`,
                });
                return;
            }
            page = parsedPage;
        }

        let limit = DEFAULT_LIMIT;
        if (req.query.limit !== undefined) {
            const parsedLimit = parsePositiveIntParam(req.query.limit);
            if (parsedLimit === null) {
                res.status(400).json({
                    success: false,
                    message:
                        "Invalid limit parameter. Must be a positive integer.",
                });
                return;
            }
            limit = Math.min(parsedLimit, MAX_LIMIT);
        }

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

        const skip = (page - 1) * limit;
        const db = getDB();
        const collection = db.collection("tuitions");

        const [totalItems, tuitions] = await Promise.all([
            collection.countDocuments(filter),
            collection
                .find(filter)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .toArray(),
        ]);

        const totalPages = Math.ceil(totalItems / limit);

        res.json({
            success: true,
            message: "Approved tuitions fetched successfully",
            data: tuitions,
            pagination: {
                currentPage: page,
                limit,
                totalItems,
                totalPages,
                hasPreviousPage: page > 1,
                hasNextPage: page < totalPages,
            },
        });
    } catch (error) {
        next(error);
    }
}

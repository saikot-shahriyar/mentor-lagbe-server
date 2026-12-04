import type { NextFunction, Request, Response } from "express";
import { ObjectId, type Document } from "mongodb";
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

const PUBLIC_TUTOR_PROJECTION = {
    _id: 0,
    name: 1,
    image: 1,
    bio: 1,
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

/**
 * Public endpoint: returns details for a single approved and active tuition.
 * Includes safe public tutor profile fields (no email/auth/private data).
 */
export async function getPublicTuitionById(
    req: Request,
    res: Response,
    next: NextFunction,
) {
    try {
        const rawId = req.params.id;
        const id = typeof rawId === "string" ? rawId : "";
        if (!ObjectId.isValid(id)) {
            res.status(400).json({
                success: false,
                message: "Invalid tuition id.",
            });
            return;
        }

        const db = getDB();
        const tuition = await db.collection("tuitions").findOne({
            _id: new ObjectId(id),
            approvalStatus: "approved",
            isActive: true,
        });

        if (!tuition) {
            res.status(404).json({
                success: false,
                message: "Tuition not found.",
            });
            return;
        }

        let tutor: { name?: string; image?: string | null; bio?: string | null } | null = null;
        const tutorEmail = typeof tuition.tutorEmail === "string" ? tuition.tutorEmail.trim().toLowerCase() : "";
        if (tutorEmail) {
            tutor = await db.collection("users").findOne(
                { email: tutorEmail },
                { projection: PUBLIC_TUTOR_PROJECTION },
            ) as { name?: string; image?: string | null; bio?: string | null } | null;
        }

        const { tutorEmail: _privateTutorEmail, ...publicTuition } = tuition as Record<string, unknown>;

        res.json({
            success: true,
            message: "Tuition details fetched successfully",
            data: {
                ...publicTuition,
                tutor: {
                    name: tutor?.name ?? (typeof tuition.tutorName === "string" ? tuition.tutorName : undefined),
                    image: tutor?.image ?? null,
                    bio: tutor?.bio ?? null,
                },
            },
        });
    } catch (error) {
        next(error);
    }
}

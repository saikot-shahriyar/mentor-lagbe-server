import type { NextFunction, Request, Response } from "express";
import { ObjectId } from "mongodb";

import { getDB } from "../config/db.js";
import { verifyAuthJwt } from "../lib/jwt-verifier.js";

export type AuthRole = "student" | "tutor" | "admin";

const AUTHORIZATION_SCHEME = "Bearer ";
const ALLOWED_ROLES = new Set<AuthRole>(["student", "tutor", "admin"]);

function getBearerToken(authorizationHeader: string | undefined): string | null {
    if (typeof authorizationHeader !== "string") {
        return null;
    }

    if (!authorizationHeader.startsWith(AUTHORIZATION_SCHEME)) {
        return null;
    }

    const token = authorizationHeader.slice(AUTHORIZATION_SCHEME.length).trim();
    if (!token) {
        return null;
    }

    // Reject obviously malformed values (e.g. extra auth scheme segments).
    if (token.includes(" ")) {
        return null;
    }

    return token;
}

function unauthorized(res: Response): void {
    res.status(401).json({
        success: false,
        message: "Unauthorized: valid authentication token required.",
    });
}

function forbidden(res: Response): void {
    res.status(403).json({
        success: false,
        message: "Forbidden: insufficient permissions.",
    });
}

function normalizeTokenVersion(value: unknown): number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function toObjectId(value: string): ObjectId | null {
    return ObjectId.isValid(value) ? new ObjectId(value) : null;
}

/**
 * Verifies a BetterAuth-issued JWT from `Authorization: Bearer <token>`.
 * Also enforces DB-backed tokenVersion revocation and uses DB role as authority.
 */
export async function verifyToken(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    const token = getBearerToken(req.headers.authorization);

    if (!token) {
        unauthorized(res);
        return;
    }

    try {
        const verifiedPayload = await verifyAuthJwt(token);
        const userId = typeof verifiedPayload.sub === "string" ? verifiedPayload.sub : "";
        const objectId = toObjectId(userId);
        if (!objectId) {
            unauthorized(res);
            return;
        }

        const db = getDB();
        const dbUser = await db.collection<{
            _id: ObjectId;
            role?: string;
            plan?: string;
            tokenVersion?: number;
        }>("users").findOne(
            { _id: objectId },
            { projection: { _id: 1, role: 1, plan: 1, tokenVersion: 1 } },
        );

        if (!dbUser) {
            unauthorized(res);
            return;
        }

        const tokenVersionFromJwt = normalizeTokenVersion(verifiedPayload.tokenVersion);
        const tokenVersionFromDb = normalizeTokenVersion(dbUser.tokenVersion);
        if (tokenVersionFromJwt !== tokenVersionFromDb) {
            unauthorized(res);
            return;
        }

        const role = typeof dbUser.role === "string" && ALLOWED_ROLES.has(dbUser.role as AuthRole)
            ? (dbUser.role as AuthRole)
            : undefined;
        const plan = dbUser.plan === "pro" ? "pro" : dbUser.plan === "free" ? "free" : undefined;

        req.user = {
            ...verifiedPayload,
            role,
            plan,
            tokenVersion: tokenVersionFromDb,
        };
        next();
    } catch {
        // Do not expose token or verification internals.
        unauthorized(res);
    }
}

function requireRole(role: AuthRole) {
    return (req: Request, res: Response, next: NextFunction): void => {
        const user = req.user;

        if (!user) {
            unauthorized(res);
            return;
        }

        if (user.role !== role) {
            forbidden(res);
            return;
        }

        next();
    };
}

export const verifyStudent = requireRole("student");
export const verifyTutor = requireRole("tutor");
export const verifyAdmin = requireRole("admin");

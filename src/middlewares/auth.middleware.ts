import type { NextFunction, Request, Response } from "express";

import { verifyAuthJwt } from "../lib/jwt-verifier.js";

export type AuthRole = "student" | "tutor" | "admin";

const AUTHORIZATION_SCHEME = "Bearer ";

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

/**
 * Verifies a BetterAuth-issued JWT from `Authorization: Bearer <token>`.
 * Attaches the verified payload to `req.user` on success.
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
        req.user = verifiedPayload;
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

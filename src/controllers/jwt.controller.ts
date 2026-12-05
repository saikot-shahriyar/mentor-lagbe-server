import type { Request, Response } from "express";

/**
 * Legacy endpoint disabled.
 * The application uses BetterAuth-issued JWTs (/api/auth/token + JWKS verification).
 * This prevents a parallel weaker token path.
 */
export async function issueJwt(_req: Request, res: Response) {
    res.status(410).json({
        success: false,
        message: "This endpoint is disabled. Use the BetterAuth token flow.",
    });
}
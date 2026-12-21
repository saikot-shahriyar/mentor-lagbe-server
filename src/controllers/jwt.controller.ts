import type { Request, Response } from "express";

export async function issueJwt(_req: Request, res: Response) {
    res.status(410).json({
        success: false,
        message: "This endpoint is disabled. Use the BetterAuth token flow.",
    });
}
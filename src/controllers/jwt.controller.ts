import type { Request, Response } from "express";
import jwt from "jsonwebtoken";
import { fromNodeHeaders } from "better-auth/node";
import { auth } from "../lib/auth.js";
import { env } from "../config/env.js";

export async function issueJwt(req: Request, res: Response) {
    const session = await auth.api.getSession({
        headers: fromNodeHeaders(req.headers),
    });

    if (!session) {
        res.status(401).json({ success: false, message: "Unauthorized" });
        return;
    }

    const user = session.user as typeof session.user & { role?: string };

    const token = jwt.sign(
        { email: user.email, role: user.role ?? "student" },
        env.JWT_SECRET,
        {
            subject: user.id,
            expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions["expiresIn"],
        },
    );

    res.json({ success: true, message: "JWT issued", data: { token } });
}
import type { NextFunction, Request, Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { getDB } from "../config/db.js";
import { ImageUploadError, uploadImageToImgBB } from "../lib/imgbb.js";

type UserDoc = {
    _id: ObjectId;
    name?: string;
    email?: string;
    image?: string | null;
    role?: "student" | "tutor" | "admin" | string;
    phone?: string | null;
    bio?: string | null;
    plan?: "free" | "pro" | string;
    createdAt?: Date | string;
    emailVerified?: boolean;
};

const SAFE_USER_PROJECTION = {
    _id: 1,
    name: 1,
    email: 1,
    image: 1,
    role: 1,
    phone: 1,
    bio: 1,
    plan: 1,
    createdAt: 1,
    emailVerified: 1,
} as const;

const updateProfileSchema = z.object({
    name: z.string().trim().min(2).max(80),
    phone: z.string().trim().max(30).optional().default(""),
    bio: z.string().trim().max(500).optional().default(""),
    image: z.string().trim().url().max(1000).optional().or(z.literal("")),
}).strict();

function getAuthUserId(req: Request): string | null {
    const sub = req.user?.sub;
    return typeof sub === "string" && sub.trim() ? sub : null;
}

function toObjectId(value: string): ObjectId | null {
    if (!ObjectId.isValid(value)) return null;
    return new ObjectId(value);
}

async function getAuthenticatedUser(req: Request): Promise<UserDoc | null> {
    const userId = getAuthUserId(req);
    if (!userId) return null;
    const objectId = toObjectId(userId);
    if (!objectId) return null;

    const db = getDB();
    return db.collection<UserDoc>("users").findOne({ _id: objectId }, { projection: SAFE_USER_PROJECTION });
}

function validatePhone(phone: string): string | null {
    if (!phone) return null;
    if (phone.length < 6) return "Phone number must be at least 6 characters.";
    if (!/^[0-9+()\-\s]+$/.test(phone)) return "Phone number contains invalid characters.";
    return null;
}

export async function getMyProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const user = await getAuthenticatedUser(req);
        if (!user) {
            res.status(404).json({ success: false, message: "User not found." });
            return;
        }
        res.json({ success: true, message: "Profile fetched successfully.", data: user });
    } catch (error) {
        next(error);
    }
}

export async function updateMyProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const userId = getAuthUserId(req);
        const objectId = userId ? toObjectId(userId) : null;
        if (!objectId) {
            res.status(401).json({ success: false, message: "Unauthorized." });
            return;
        }

        const parsed = updateProfileSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Invalid profile data." });
            return;
        }

        const phone = parsed.data.phone?.trim() ?? "";
        const phoneError = validatePhone(phone);
        if (phoneError) {
            res.status(400).json({ success: false, message: phoneError });
            return;
        }

        const setData: Partial<UserDoc> = {
            name: parsed.data.name.trim(),
            phone: phone || null,
            bio: (parsed.data.bio ?? "").trim() || null,
        };

        // Optional image URL update (only if provided as non-empty value)
        if (typeof parsed.data.image === "string" && parsed.data.image.trim()) {
            setData.image = parsed.data.image.trim();
        }

        const db = getDB();
        const updated = await db.collection<UserDoc>("users").findOneAndUpdate(
            { _id: objectId },
            { $set: setData },
            { returnDocument: "after", projection: SAFE_USER_PROJECTION },
        );

        if (!updated) {
            res.status(404).json({ success: false, message: "User not found." });
            return;
        }

        res.json({ success: true, message: "Profile updated successfully.", data: updated });
    } catch (error) {
        next(error);
    }
}

export async function uploadMyProfileImage(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const userId = getAuthUserId(req);
        const objectId = userId ? toObjectId(userId) : null;
        if (!objectId) {
            res.status(401).json({ success: false, message: "Unauthorized." });
            return;
        }

        const file = req.file;
        if (!file) {
            res.status(400).json({ success: false, message: "Image file is required." });
            return;
        }

        const imageUrl = await uploadImageToImgBB({
            buffer: file.buffer,
            mimetype: file.mimetype,
            originalname: file.originalname,
            size: file.size,
        });

        const db = getDB();
        const updated = await db.collection<UserDoc>("users").findOneAndUpdate(
            { _id: objectId },
            { $set: { image: imageUrl } },
            { returnDocument: "after", projection: SAFE_USER_PROJECTION },
        );

        if (!updated) {
            res.status(404).json({ success: false, message: "User not found." });
            return;
        }

        res.json({
            success: true,
            message: "Profile image updated successfully.",
            data: { imageUrl, user: updated },
        });
    } catch (error) {
        if (error instanceof ImageUploadError) {
            res.status(error.status).json({ success: false, message: error.message });
            return;
        }
        next(error);
    }
}

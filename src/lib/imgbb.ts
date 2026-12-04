import { env } from "../config/env.js";

const IMGBB_UPLOAD_URL = "https://api.imgbb.com/1/upload";
const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const ALLOWED_IMAGE_MIME_TYPES = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
]);

export const ALLOWED_IMAGE_EXTENSIONS = new Set([
    ".jpg",
    ".jpeg",
    ".png",
    ".webp",
    ".gif",
]);

export class ImageUploadError extends Error {
    status: number;

    constructor(message: string, status = 400) {
        super(message);
        this.name = "ImageUploadError";
        this.status = status;
    }
}

interface ImgBBUploadResponse {
    success?: boolean;
    data?: {
        url?: string;
        display_url?: string;
    };
    error?: {
        message?: string;
    };
}

export function getMaxImageBytes(): number {
    return DEFAULT_MAX_IMAGE_BYTES;
}

export function isAllowedImageMimeType(mimeType: string): boolean {
    return ALLOWED_IMAGE_MIME_TYPES.has(mimeType.toLowerCase());
}

export async function uploadImageToImgBB(
    file: { buffer: Buffer; mimetype: string; originalname: string; size: number },
): Promise<string> {
    const apiKey = env.IMGBB_API_KEY?.trim();
    if (!apiKey) {
        throw new ImageUploadError("Image upload is not configured.", 500);
    }

    if (!file) {
        throw new ImageUploadError("Image file is required.", 400);
    }

    if (!isAllowedImageMimeType(file.mimetype)) {
        throw new ImageUploadError(
            "Invalid image type. Allowed types: JPG, PNG, WEBP, GIF.",
            400,
        );
    }

    if (file.size <= 0 || file.size > DEFAULT_MAX_IMAGE_BYTES) {
        throw new ImageUploadError("Image size must be between 1 byte and 5MB.", 400);
    }

    const base64Image = file.buffer.toString("base64");
    const body = new URLSearchParams();
    body.set("key", apiKey);
    body.set("image", base64Image);
    body.set("name", file.originalname.replace(/\.[^.]+$/, "").slice(0, 100) || "tuition-banner");

    let response: Response;
    try {
        response = await fetch(IMGBB_UPLOAD_URL, {
            method: "POST",
            body,
        });
    } catch {
        throw new ImageUploadError("Failed to upload image. Please try again.", 502);
    }

    let payload: ImgBBUploadResponse | null = null;
    try {
        payload = (await response.json()) as ImgBBUploadResponse;
    } catch {
        payload = null;
    }

    if (!response.ok || !payload?.success) {
        const message = payload?.error?.message || "Image upload failed.";
        throw new ImageUploadError(message, 502);
    }

    const imageUrl = payload.data?.display_url || payload.data?.url;
    if (!imageUrl) {
        throw new ImageUploadError("Image upload failed: missing image URL.", 502);
    }

    return imageUrl;
}

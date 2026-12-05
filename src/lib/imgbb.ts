import { env } from "../config/env.js";
import {
    ALLOWED_IMAGE_MIME_TYPES,
    ImageUploadError,
    MAX_IMAGE_BYTES,
    validateImageUpload,
} from "./image-validation.js";

const IMGBB_UPLOAD_URL = "https://api.imgbb.com/1/upload";

export { ALLOWED_IMAGE_MIME_TYPES, ImageUploadError, MAX_IMAGE_BYTES };
export const ALLOWED_IMAGE_EXTENSIONS = new Set([
    ".jpg",
    ".jpeg",
    ".png",
    ".webp",
    ".gif",
]);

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
    return MAX_IMAGE_BYTES;
}

export function isAllowedImageMimeType(mimeType: string): boolean {
    const normalized = mimeType.trim().toLowerCase();
    return ALLOWED_IMAGE_MIME_TYPES.has(normalized === "image/jpg" ? "image/jpeg" : normalized);
}

export async function uploadImageToImgBB(
    file: { buffer: Buffer; mimetype: string; originalname: string; size: number },
): Promise<string> {
    // Validate actual file content before any external upload/API key use.
    const validated = await validateImageUpload(file);

    const apiKey = env.IMGBB_API_KEY?.trim();
    if (!apiKey) {
        throw new ImageUploadError("Image upload is not configured.", 500);
    }

    const base64Image = validated.buffer.toString("base64");
    const body = new URLSearchParams();
    body.set("key", apiKey);
    body.set("image", base64Image);
    body.set("name", `upload.${validated.detectedExtension}`);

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

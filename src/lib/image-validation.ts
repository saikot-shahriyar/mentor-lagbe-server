import { fileTypeFromBuffer } from "file-type";
import sharp from "sharp";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 10_000;
export const MAX_IMAGE_PIXELS = 25_000_000;

export const ALLOWED_IMAGE_MIME_TYPES = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
]);

const ALLOWED_DETECTED_MIME_TO_EXT: Record<string, "jpg" | "png" | "webp" | "gif"> = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
};

const ALLOWED_SHARP_FORMATS = new Set(["jpeg", "png", "webp", "gif"]);

export class ImageUploadError extends Error {
    status: number;

    constructor(message: string, status = 400) {
        super(message);
        this.name = "ImageUploadError";
        this.status = status;
    }
}

export interface ValidatedImageUpload {
    buffer: Buffer;
    detectedMimeType: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
    detectedExtension: "jpg" | "png" | "webp" | "gif";
    size: number;
    width: number;
    height: number;
}

function normalizeDeclaredMimeType(mimeType: string): string {
    const normalized = mimeType.trim().toLowerCase();
    if (normalized === "image/jpg") return "image/jpeg";
    return normalized;
}

function failUnsupported(): never {
    throw new ImageUploadError(
        "Unsupported image format. Allowed formats: JPG, PNG, WEBP, GIF.",
        400,
    );
}

export async function validateImageUpload(file: {
    buffer: Buffer;
    mimetype: string;
    originalname?: string;
    size: number;
}): Promise<ValidatedImageUpload> {
    if (!file) {
        throw new ImageUploadError("Image file is required.", 400);
    }

    if (!Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
        throw new ImageUploadError("Image file is required.", 400);
    }

    if (file.size <= 0 || file.size > MAX_IMAGE_BYTES || file.buffer.length > MAX_IMAGE_BYTES) {
        throw new ImageUploadError("Image size must be between 1 byte and 5MB.", 400);
    }

    const declaredMimeType = normalizeDeclaredMimeType(file.mimetype || "");
    if (!ALLOWED_IMAGE_MIME_TYPES.has(declaredMimeType)) {
        failUnsupported();
    }

    let detected;
    try {
        detected = await fileTypeFromBuffer(file.buffer);
    } catch {
        throw new ImageUploadError("Invalid or corrupted image file.", 400);
    }

    const detectedMimeType = detected?.mime?.toLowerCase();
    if (!detectedMimeType || !(detectedMimeType in ALLOWED_DETECTED_MIME_TO_EXT)) {
        failUnsupported();
    }

    if (detectedMimeType !== declaredMimeType) {
        throw new ImageUploadError(
            "Uploaded file content does not match the declared image type.",
            400,
        );
    }

    let metadata: sharp.Metadata;
    try {
        const image = sharp(file.buffer, {
            animated: true,
            limitInputPixels: MAX_IMAGE_PIXELS,
            sequentialRead: true,
        });
        metadata = await image.metadata();
        // Force actual decode to reject truncated/corrupted files that still expose metadata.
        await image.clone().stats();
    } catch (error) {
        if (error instanceof Error && /pixel limit|Input image exceeds pixel limit/i.test(error.message)) {
            throw new ImageUploadError(
                `Image dimensions exceed the allowed limit (${MAX_IMAGE_DIMENSION}x${MAX_IMAGE_DIMENSION} max, ${MAX_IMAGE_PIXELS.toLocaleString("en-US")} pixels max).`,
                400,
            );
        }
        throw new ImageUploadError("Invalid or corrupted image file.", 400);
    }

    const format = (metadata.format || "").toLowerCase();
    if (!ALLOWED_SHARP_FORMATS.has(format)) {
        failUnsupported();
    }

    // Ensure decoded format agrees with detected bytes.
    const expectedFormat = detectedMimeType === "image/jpeg" ? "jpeg" : detectedMimeType.replace("image/", "");
    if (format !== expectedFormat) {
        throw new ImageUploadError("Invalid or corrupted image file.", 400);
    }

    const width = metadata.width ?? 0;
    const pageHeight = metadata.pageHeight ?? metadata.height ?? 0;
    const height = metadata.height ?? 0;
    const effectiveHeight = pageHeight > 0 ? pageHeight : height;
    if (!Number.isInteger(width) || !Number.isInteger(effectiveHeight) || width <= 0 || effectiveHeight <= 0) {
        throw new ImageUploadError("Invalid or corrupted image file.", 400);
    }

    if (width > MAX_IMAGE_DIMENSION || effectiveHeight > MAX_IMAGE_DIMENSION) {
        throw new ImageUploadError(
            `Image dimensions exceed the allowed limit (${MAX_IMAGE_DIMENSION}x${MAX_IMAGE_DIMENSION} max).`,
            400,
        );
    }

    const totalPixels = width * effectiveHeight;
    if (!Number.isFinite(totalPixels) || totalPixels <= 0 || totalPixels > MAX_IMAGE_PIXELS) {
        throw new ImageUploadError(
            `Image dimensions exceed the allowed limit (${MAX_IMAGE_PIXELS.toLocaleString("en-US")} pixels max).`,
            400,
        );
    }

    return {
        buffer: file.buffer,
        detectedMimeType: detectedMimeType as ValidatedImageUpload["detectedMimeType"],
        detectedExtension: ALLOWED_DETECTED_MIME_TO_EXT[detectedMimeType],
        size: file.size,
        width,
        height: effectiveHeight,
    };
}

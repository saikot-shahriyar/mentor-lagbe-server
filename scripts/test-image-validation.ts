import assert from "node:assert/strict";
import sharp from "sharp";

import { uploadImageToImgBB } from "../src/lib/imgbb.js";
import { ImageUploadError, MAX_IMAGE_BYTES, validateImageUpload } from "../src/lib/image-validation.js";

type TestCase = { name: string; run: () => Promise<void> };

const tests: TestCase[] = [];

function test(name: string, run: () => Promise<void>) {
    tests.push({ name, run });
}

async function makeImage(format: "jpeg" | "png" | "webp" | "gif", opts?: { width?: number; height?: number }) {
    const width = opts?.width ?? 64;
    const height = opts?.height ?? 64;
    const base = sharp({
        create: {
            width,
            height,
            channels: 4,
            background: { r: 20, g: 120, b: 220, alpha: 1 },
        },
    });
    if (format === "jpeg") return base.jpeg({ quality: 80 }).toBuffer();
    if (format === "png") return base.png().toBuffer();
    if (format === "webp") return base.webp({ quality: 80 }).toBuffer();
    return base.gif().toBuffer();
}

async function expectReject(promise: Promise<unknown>, messagePart: string) {
    try {
        await promise;
        assert.fail("Expected rejection but resolved");
    } catch (error) {
        assert(error instanceof ImageUploadError, `Expected ImageUploadError, got: ${String(error)}`);
        assert.match(error.message, new RegExp(messagePart, "i"));
    }
}

test("valid jpeg accepted", async () => {
    const buffer = await makeImage("jpeg");
    const r = await validateImageUpload({ buffer, mimetype: "image/jpeg", originalname: "a.jpg", size: buffer.length });
    assert.equal(r.detectedMimeType, "image/jpeg");
    assert.equal(r.detectedExtension, "jpg");
});

test("valid png accepted", async () => {
    const buffer = await makeImage("png");
    const r = await validateImageUpload({ buffer, mimetype: "image/png", originalname: "a.png", size: buffer.length });
    assert.equal(r.detectedMimeType, "image/png");
});

test("valid webp accepted", async () => {
    const buffer = await makeImage("webp");
    const r = await validateImageUpload({ buffer, mimetype: "image/webp", originalname: "a.webp", size: buffer.length });
    assert.equal(r.detectedMimeType, "image/webp");
});

test("valid gif accepted", async () => {
    const buffer = await makeImage("gif");
    const r = await validateImageUpload({ buffer, mimetype: "image/gif", originalname: "a.gif", size: buffer.length });
    assert.equal(r.detectedMimeType, "image/gif");
});

test("jpeg bytes with png mimetype rejected", async () => {
    const buffer = await makeImage("jpeg");
    await expectReject(
        validateImageUpload({ buffer, mimetype: "image/png", originalname: "fake.png", size: buffer.length }),
        "does not match",
    );
});

test("executable-like bytes renamed jpg rejected", async () => {
    const buffer = Buffer.from("MZ\x90\x00\x03\x00\x00\x00" + "A".repeat(128));
    await expectReject(
        validateImageUpload({ buffer, mimetype: "image/jpeg", originalname: "evil.jpg", size: buffer.length }),
        "Unsupported image format|Invalid or corrupted",
    );
});

test("html renamed png rejected", async () => {
    const buffer = Buffer.from("<!doctype html><html><script>alert(1)</script></html>");
    await expectReject(
        validateImageUpload({ buffer, mimetype: "image/png", originalname: "x.png", size: buffer.length }),
        "Unsupported image format|Invalid or corrupted",
    );
});

test("random bytes with image mimetype rejected", async () => {
    const buffer = Buffer.alloc(256, 7);
    await expectReject(
        validateImageUpload({ buffer, mimetype: "image/jpeg", originalname: "x.jpg", size: buffer.length }),
        "Unsupported image format|Invalid or corrupted",
    );
});

test("corrupted/truncated image rejected", async () => {
    const buffer = await makeImage("png");
    const truncated = buffer.subarray(0, Math.floor(buffer.length / 2));
    await expectReject(
        validateImageUpload({ buffer: truncated, mimetype: "image/png", originalname: "bad.png", size: truncated.length }),
        "Invalid or corrupted|does not match|Unsupported",
    );
});

test("oversized file rejected before decode/upload", async () => {
    const buffer = Buffer.alloc(MAX_IMAGE_BYTES + 1, 0xff);
    await expectReject(
        validateImageUpload({ buffer, mimetype: "image/jpeg", originalname: "big.jpg", size: buffer.length }),
        "Image size",
    );
});

test("image exceeding dimension limit rejected", async () => {
    const buffer = await makeImage("png", { width: 10001, height: 10 });
    await expectReject(
        validateImageUpload({ buffer, mimetype: "image/png", originalname: "wide.png", size: buffer.length }),
        "dimensions exceed",
    );
});

test("invalid file never reaches ImgBB (fetch would fail if called)", async () => {
    const originalFetch = globalThis.fetch;
    let called = 0;
    globalThis.fetch = (async () => {
        called += 1;
        throw new Error("fetch should not be called");
    }) as typeof fetch;
    try {
        const buffer = Buffer.from("not an image");
        await assert.rejects(
            () => uploadImageToImgBB({ buffer, mimetype: "image/jpeg", originalname: "x.jpg", size: buffer.length }),
            (error: unknown) => error instanceof ImageUploadError,
        );
        assert.equal(called, 0);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

async function main() {
    let passed = 0;
    for (const t of tests) {
        await t.run();
        passed += 1;
        console.log(`PASS ${t.name}`);
    }
    console.log(`\n${passed}/${tests.length} tests passed`);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});

import { Router } from "express";
import multer, { MulterError } from "multer";
import type { NextFunction, Request, Response } from "express";

import { getPublicTuitionById, getPublicTuitions } from "../controllers/tuition.controller.js";
import {
    createTuition,
    deleteTuition,
    getMyTuitionById,
    getMyTuitions,
    updateTuition,
    updateTuitionStatus,
    uploadTuitionImage,
} from "../controllers/tutor-tuition.controller.js";
import { verifyToken, verifyTutor } from "../middlewares/auth.middleware.js";

const router = Router();

const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 5 * 1024 * 1024, // 5MB
        files: 1,
    },
});

function handleImageUpload(req: Request, res: Response, next: NextFunction): void {
    upload.single("image")(req, res, (err: unknown) => {
        if (!err) {
            next();
            return;
        }

        if (err instanceof MulterError) {
            if (err.code === "LIMIT_FILE_SIZE") {
                res.status(400).json({
                    success: false,
                    message: "Image size must be 5MB or less.",
                });
                return;
            }

            res.status(400).json({
                success: false,
                message: "Invalid image upload request.",
            });
            return;
        }

        next(err);
    });
}

// Public
router.get("/", getPublicTuitions);

// Tutor-only (protected)
router.post(
    "/upload-image",
    verifyToken,
    verifyTutor,
    handleImageUpload,
    uploadTuitionImage,
);
router.post("/", verifyToken, verifyTutor, createTuition);
router.get("/my-tuitions", verifyToken, verifyTutor, getMyTuitions);
router.get("/my-tuitions/:id", verifyToken, verifyTutor, getMyTuitionById);

// Public tuition details (must be after /my-tuitions routes)
router.get("/:id", getPublicTuitionById);

router.patch("/:id/status", verifyToken, verifyTutor, updateTuitionStatus);
router.patch("/:id", verifyToken, verifyTutor, updateTuition);
router.delete("/:id", verifyToken, verifyTutor, deleteTuition);

export default router;

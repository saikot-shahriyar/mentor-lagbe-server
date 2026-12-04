import { Router } from "express";
import multer, { MulterError } from "multer";
import type { NextFunction, Request, Response } from "express";

import { getMyProfile, updateMyProfile, uploadMyProfileImage } from "../controllers/user.controller.js";
import { verifyToken } from "../middlewares/auth.middleware.js";

const router = Router();

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});

function handleImageUpload(req: Request, res: Response, next: NextFunction): void {
    upload.single("image")(req, res, (err: unknown) => {
        if (!err) return next();
        if (err instanceof MulterError) {
            if (err.code === "LIMIT_FILE_SIZE") {
                res.status(400).json({ success: false, message: "Image size must be 5MB or less." });
                return;
            }
            res.status(400).json({ success: false, message: "Invalid image upload request." });
            return;
        }
        next(err);
    });
}

router.use(verifyToken);
router.get("/me", getMyProfile);
router.patch("/me", updateMyProfile);
router.post("/me/image", handleImageUpload, uploadMyProfileImage);

export default router;

import { Router } from "express";

import {
    getTutorApplicants,
    getTutorOverview,
    updateTutorApplicationStatus,
} from "../controllers/tutor-dashboard.controller.js";
import { verifyToken, verifyTutor } from "../middlewares/auth.middleware.js";

const router = Router();

router.get("/me/overview", verifyToken, verifyTutor, getTutorOverview);
router.get("/applicants", verifyToken, verifyTutor, getTutorApplicants);
router.patch("/applications/:id/status", verifyToken, verifyTutor, updateTutorApplicationStatus);

export default router;

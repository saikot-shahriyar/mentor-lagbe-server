import { Router } from "express";

import {
    cancelMyPendingApplication,
    createApplication,
    getMyApplications,
    getMyApplicationsOverview,
} from "../controllers/application.controller.js";
import { verifyStudent, verifyToken } from "../middlewares/auth.middleware.js";

const router = Router();

router.post("/", verifyToken, verifyStudent, createApplication);
router.get("/me/overview", verifyToken, verifyStudent, getMyApplicationsOverview);
router.get("/me", verifyToken, verifyStudent, getMyApplications);
router.delete("/:id", verifyToken, verifyStudent, cancelMyPendingApplication);

export default router;

import { Router } from "express";

import { createApplication } from "../controllers/application.controller.js";
import { verifyStudent, verifyToken } from "../middlewares/auth.middleware.js";

const router = Router();

router.post("/", verifyToken, verifyStudent, createApplication);

export default router;

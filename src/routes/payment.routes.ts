import { Router } from "express";

import { createCheckoutSession, verifyCheckoutSession } from "../controllers/payment.controller.js";
import { verifyToken } from "../middlewares/auth.middleware.js";

const router = Router();

router.use(verifyToken);
router.post("/checkout", createCheckoutSession);
router.post("/verify-session", verifyCheckoutSession);

export default router;

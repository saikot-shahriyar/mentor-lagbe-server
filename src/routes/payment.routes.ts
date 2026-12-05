import { Router } from "express";

import { createCheckoutSession } from "../controllers/payment.controller.js";
import { verifyToken } from "../middlewares/auth.middleware.js";

const router = Router();

router.use(verifyToken);
router.post("/checkout", createCheckoutSession);

export default router;

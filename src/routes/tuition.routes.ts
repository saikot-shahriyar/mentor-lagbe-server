import { Router } from "express";
import { getPublicTuitions } from "../controllers/tuition.controller.js";

const router = Router();

router.get("/", getPublicTuitions);

export default router;

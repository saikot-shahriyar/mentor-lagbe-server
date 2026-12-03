import { Router } from "express";
import { issueJwt } from "../controllers/jwt.controller.js";

const router = Router();
router.post("/", issueJwt);

export default router;
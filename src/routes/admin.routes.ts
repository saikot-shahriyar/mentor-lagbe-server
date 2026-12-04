import { Router } from "express";

import {
    getAdminStats,
    getAdminTransactions,
    getAdminTuitions,
    getAdminUserById,
    getAdminUsers,
    updateAdminTuitionStatus,
    updateAdminUserRole,
} from "../controllers/admin.controller.js";
import { verifyAdmin, verifyToken } from "../middlewares/auth.middleware.js";

const router = Router();

// All admin endpoints require a valid JWT + admin role.
router.use(verifyToken, verifyAdmin);

router.get("/users", getAdminUsers);
router.get("/users/:id", getAdminUserById);
router.patch("/users/:id/role", updateAdminUserRole);

router.get("/tuitions", getAdminTuitions);
router.patch("/tuitions/:id/status", updateAdminTuitionStatus);

router.get("/stats", getAdminStats);
router.get("/transactions", getAdminTransactions);

export default router;

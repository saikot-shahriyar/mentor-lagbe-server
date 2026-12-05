import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import { toNodeHandler } from "better-auth/node";
import { env } from "./config/env.js";
import { auth } from "./lib/auth.js";
import adminRoutes from "./routes/admin.routes.js";
import applicationRoutes from "./routes/application.routes.js";
import jwtRoutes from "./routes/jwt.routes.js";
import paymentRoutes from "./routes/payment.routes.js";
import { handleStripeWebhook } from "./controllers/payment.controller.js";
import statsRoutes from "./routes/stats.routes.js";
import tuitionRoutes from "./routes/tuition.routes.js";
import tutorRoutes from "./routes/tutor.routes.js";
import userRoutes from "./routes/user.routes.js";

const app = express();

app.use(
    cors({
        origin: env.CLIENT_URL,
        credentials: true,
    }),
);

// BetterAuth MUST come before express.json()
app.all("/api/auth/*splat", toNodeHandler(auth));

// Stripe webhook needs the raw request body for signature verification.
app.post("/api/payments/webhook", express.raw({ type: "application/json" }), handleStripeWebhook);

app.use(express.json());

app.get("/", (_req, res) => {
    res.json({ success: true, message: "MentorLagbe API is running" });
});

app.get("/api/health", (_req, res) => {
    res.json({ success: true, message: "Server is healthy" });
});

app.use("/api/jwt", jwtRoutes);
app.use("/api/tuitions", tuitionRoutes);
app.use("/api/stats", statsRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/applications", applicationRoutes);
app.use("/api/tutor", tutorRoutes);
app.use("/api/users", userRoutes);
app.use("/api/payments", paymentRoutes);

app.use((_req, res) => {
    res.status(404).json({ success: false, message: "Route not found" });
});

app.use(
    (
        err: Error & { status?: number; statusCode?: number },
        _req: Request,
        res: Response,
        next: NextFunction,
    ) => {
        const status = err.status ?? err.statusCode ?? 500;
        if (res.headersSent) {
            next(err);
            return;
        }
        res.status(status).json({
            success: false,
            message: status >= 500 ? "Internal server error" : err.message,
        });
    },
);

export default app;
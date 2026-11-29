import express from "express";
import cors from "cors";
import { env } from "./config/env.js";

const app = express();

app.use(
    cors({
        origin: env.CLIENT_URL,
        credentials: true,
    })
);

app.use(express.json());

app.get("/", (_req, res) => {
    res.json({
        success: true,
        message: "MentorLagbe API is running",
    });
});

app.get("/api/health", (_req, res) => {
    res.status(200).json({
        success: true,
        message: "Server is healthy",
    });
});

export default app;

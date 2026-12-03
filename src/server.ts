import app from "./app.js";
import { connectDB } from "./config/db.js";
import { env } from "./config/env.js";
import { setServers } from "node:dns";

if (env.USE_CUSTOM_DNS === "true") {
    setServers(["8.8.8.8", "8.8.4.4"]);
}

async function startServer() {
    try {
        await connectDB();

        app.listen(env.PORT, () => {
            console.log(
                `MentorLagbe server running on port ${env.PORT}`
            );
        });
    } catch (error) {
        console.error("Failed to start server:", error);

        process.exit(1);
    }
}

startServer();

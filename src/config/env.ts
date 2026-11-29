import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
    PORT: z.coerce.number().default(5000),

    CLIENT_URL: z.string().url(),

    MONGODB_URI: z.string().min(1),

    DB_NAME: z.string().min(1),
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
    console.error("Invalid environment variables:");
    console.error(result.error.flatten().fieldErrors);

    process.exit(1);
}

export const env = result.data;

import { MongoClient, Db } from "mongodb";
import { env } from "./env.js";

const client = new MongoClient(env.MONGODB_URI);

let database: Db | null = null;

export async function connectDB(): Promise<Db> {
    if (database) {
        return database;
    }

    await client.connect();

    database = client.db(env.DB_NAME);

    console.log(`MongoDB connected: ${env.DB_NAME}`);

    return database;
}

export function getDB(): Db {
    if (!database) {
        throw new Error(
            "Database is not connected. Call connectDB() first."
        );
    }

    return database;
}

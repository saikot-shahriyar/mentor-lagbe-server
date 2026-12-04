import { MongoClient, Db } from "mongodb";
import { env } from "./env.js";

export const mongoClient = new MongoClient(env.MONGODB_URI);
export const db: Db = mongoClient.db(env.DB_NAME);

let connected = false;
let indexesEnsured = false;

export async function ensureDbIndexes(database: Db = db): Promise<void> {
    if (indexesEnsured) return;

    try {
        await database.collection("applications").createIndex(
            { tuitionId: 1, studentEmail: 1 },
            {
                unique: true,
                name: "uniq_tuitionId_studentEmail",
            },
        );
        indexesEnsured = true;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
            `Failed to ensure applications unique index (tuitionId+studentEmail). ` +
            `No data was deleted. Resolve duplicate/conflicting index state manually, then restart. ${message}`,
        );
    }
}

export async function connectDB(): Promise<Db> {
    if (!connected) {
        await mongoClient.connect();
        connected = true;
        console.log(`MongoDB connected: ${env.DB_NAME}`);
    }

    await ensureDbIndexes(db);
    return db;
}

export function getDB(): Db {
    return db;
}
import { MongoClient, Db } from "mongodb";
import { env } from "./env.js";

export const mongoClient = new MongoClient(env.MONGODB_URI);
export const db: Db = mongoClient.db(env.DB_NAME);

let connected = false;

export async function connectDB(): Promise<Db> {
    if (!connected) {
        await mongoClient.connect();
        connected = true;
        console.log(`MongoDB connected: ${env.DB_NAME}`);
    }

    return db;
}

export function getDB(): Db {
    return db;
}
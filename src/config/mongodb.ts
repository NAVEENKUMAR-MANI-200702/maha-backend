import { MongoClient, ClientSession, Db, Document } from "mongodb";
import { env } from "./env";
let client: MongoClient | undefined;
let connecting: Promise<Db> | undefined;
export function getDatabase(): Promise<Db> {
    if (connecting)
        return connecting;
    if (!env.MONGODB_URI)
        throw new Error("MONGODB_URI is required. Configure an isolated MongoDB database before starting the API.");
    const uri = env.MONGODB_URI;
    if (env.NODE_ENV === "production" && !uri.startsWith("mongodb+srv://") && !/[?&]tls=true(?:&|$)/.test(uri)) {
        throw new Error("Production MongoDB connections require TLS");
    }
    client = new MongoClient(uri, {
        maxPoolSize: env.MONGODB_MAX_POOL_SIZE,
        minPoolSize: 0,
        maxIdleTimeMS: 60000,
        waitQueueTimeoutMS: 10000,
        serverSelectionTimeoutMS: 10000,
        connectTimeoutMS: 10000,
        socketTimeoutMS: 30000,
        retryWrites: true,
        ignoreUndefined: true,
    });
    const attemptClient = client;
    connecting = attemptClient.connect().then(value => value.db(env.MONGODB_DB_NAME)).catch(() => {
        connecting = undefined;
        void attemptClient.close();
        client = undefined;
        throw new Error("MongoDB connection failed");
    });
    return connecting;
}
export async function collection<T extends Document = Document>(name: string) {
    return (await getDatabase()).collection<T>(name);
}
export async function withTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    await getDatabase();
    const session = client!.startSession();
    try {
        return await session.withTransaction(() => work(session), {
            readConcern: { level: "snapshot" }, writeConcern: { w: "majority" },
            readPreference: "primary", maxCommitTimeMS: 10000,
        });
    }
    finally {
        await session.endSession();
    }
}
export async function closeDatabase() {
    const current = client;
    client = undefined;
    connecting = undefined;
    await current?.close();
}

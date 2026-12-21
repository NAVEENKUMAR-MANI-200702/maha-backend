import { closeDatabase, getDatabase } from "../../src/config/mongodb";
import { initializeMongoSchema } from "../../src/models/mongoSchema";
async function main() {
    try {
        const db = await getDatabase();
        const topology = await db.command({ hello: 1 });
        if (!topology.setName && topology.msg !== "isdbgrid")
            throw new Error("A MongoDB replica set or sharded cluster is required for transactions");
        await initializeMongoSchema();
        console.log("MongoDB validators and indexes are ready");
    }
    finally {
        await closeDatabase();
    }
}
void main().catch(() => {
    console.error("MongoDB setup failed. Check the target, credentials, replica set and schema permissions.");
    process.exitCode = 1;
});

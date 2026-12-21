import { createApp } from "./app";
import { env } from "./config/env";
import { closeDatabase, getDatabase } from "./config/mongodb";

async function main() {
 await (await getDatabase()).command({ ping: 1 });
 const server = createApp().listen(env.PORT, () => console.log("Mahaas API listening", { port: env.PORT, database: "mongodb" }));
 let stopping = false;
 const stop = () => {
  if(stopping)return;
  stopping=true;
  const timer=setTimeout(()=>{ process.exitCode=1; server.closeAllConnections(); },10_000);
  timer.unref();
  server.close(()=>{void closeDatabase().finally(()=>clearTimeout(timer));});
 };
 process.once("SIGINT",stop);
 process.once("SIGTERM",stop);
}
void main().catch(()=>{console.error("API startup failed. Check the database configuration.");process.exitCode=1;});

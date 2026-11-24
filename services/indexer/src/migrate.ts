/** npm run migrate: applies migrations/*.sql to DATABASE_URL. */
import { Db } from "./db.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const db = new Db(url, 1);
const applied = await db.migrate();
console.log(applied.length ? `applied ${applied.join(", ")}` : "schema up to date");
await db.close();

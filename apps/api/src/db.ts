import { createDb } from "@harbor/db";
import { env } from "./env.js";

export const { db, sql } = createDb(env.databaseUrl);

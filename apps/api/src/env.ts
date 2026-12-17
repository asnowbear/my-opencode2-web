import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function loadEnvFile() {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    const file = resolve(dir, ".env");
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq === -1) continue;
        const key = trimmed.slice(0, eq);
        const value = trimmed.slice(eq + 1);
        if (!process.env[key]) process.env[key] = value;
      }
      return;
    }
    dir = dirname(dir);
  }
}

loadEnvFile();

export const env = {
  databaseUrl: process.env.DATABASE_URL ?? "postgres://harbor:harbor@127.0.0.1:5432/harbor",
  harborPort: Number(process.env.HARBOR_PORT ?? 8787),
  opencodePort: Number(process.env.OPENCODE_PORT ?? 4096),
  opencodePassword: process.env.OPENCODE_SERVER_PASSWORD ?? "harbor-dev",
  opencodeBin: process.env.OPENCODE_BIN,
  authSecret: process.env.HARBOR_AUTH_SECRET || "harbor-dev",
};

export const opencodeBaseUrl = `http://127.0.0.1:${env.opencodePort}`;

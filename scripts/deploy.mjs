// Deploys with wrangler.local.jsonc (your own domain and settings) when it exists.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const config = existsSync("wrangler.local.jsonc") ? ["--config", "wrangler.local.jsonc"] : [];
const run = spawnSync("wrangler", ["deploy", ...config, ...process.argv.slice(2)], { stdio: "inherit", shell: true });
process.exit(run.status ?? 1);

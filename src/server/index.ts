import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { FingerprintWorkbenchStore } from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..", "..");
const defaultDbPath = path.join(repoRoot, "data", "fingerprint-workbench.sqlite3");

const dbPath = process.env.FP_WORKBENCH_DB || defaultDbPath;
const port = Number(process.env.PORT || 4310);
const host = process.env.HOST || "127.0.0.1";
const clientDistDir = path.join(repoRoot, "dist", "client");

const store = new FingerprintWorkbenchStore(dbPath);
const app = createApp(store, clientDistDir);

const server = app.listen(port, host, () => {
  console.log(`Fingerprint Release Workbench listening at http://${host}:${port}`);
  console.log(`SQLite WAL database: ${dbPath}`);
});

function shutdown() {
  server.close(() => {
    store.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

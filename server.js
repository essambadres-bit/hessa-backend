// Node adapter for the Hessa backend. Zero dependencies. Node 18+.
// Env: PORT, DATA_DIR, LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createApp } from "./core.js";

class FileStore {
  constructor(dir) {
    this.file = path.join(dir, "db.json");
    this.data = new Map();
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(this.file)) {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8") || "{}");
      for (const [k, v] of Object.entries(raw)) this.data.set(k, v);
    }
  }
  flush() {
    const obj = {};
    for (const [k, v] of this.data) if (v !== null && v !== undefined) obj[k] = v;
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, this.file);
  }
  async get(k) { return this.data.has(k) ? this.data.get(k) : null; }
  async put(k, v) {
    if (v === null || v === undefined) this.data.delete(k);
    else this.data.set(k, v);
    this.flush();
  }
  async list(prefix) {
    const out = [];
    for (const [k, v] of this.data) if (k.startsWith(prefix) && v) out.push({ key: k, value: v });
    return out;
  }
}

const port = Number(process.env.PORT || 8080);
const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
const app = createApp({ store: new FileStore(dataDir), config: process.env });

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  const body = req.method === "GET" ? {} : await readBody(req);
  const result = await app.handle({ method: req.method, path: url.pathname, token, body });
  res.writeHead(result.status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  });
  res.end(JSON.stringify(result.body));
});

server.listen(port, () => {
  console.log("hessa backend listening on " + port + " (data: " + dataDir + ")");
});

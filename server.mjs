import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";

const ROOT = process.cwd();
const DATA_DIR = join(ROOT, "data");
const UPLOAD_DIR = join(DATA_DIR, "uploads");
const DB_FILE = join(DATA_DIR, "db.json");
const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || 8765);
const MAX_JSON_BYTES = 100 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

const MIME_TYPES = new Map([
  [".css", "text/css; charset=utf-8"],
  [".gif", "image/gif"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".pdf", "application/pdf"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".txt", "text/plain; charset=utf-8"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);

await mkdir(UPLOAD_DIR, { recursive: true });
let database = {};
try {
  database = JSON.parse(await readFile(DB_FILE, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

let pendingWrite = Promise.resolve();
function persistDatabase() {
  const snapshot = JSON.stringify(database, null, 2);
  const temporary = `${DB_FILE}.${randomUUID()}.tmp`;
  pendingWrite = pendingWrite.then(async () => {
    await writeFile(temporary, snapshot, "utf8");
    await rename(temporary, DB_FILE);
  });
  return pendingWrite;
}

function splitPath(value) {
  return String(value || "").split("/").filter(Boolean);
}

function readPath(root, path) {
  let value = root;
  for (const part of splitPath(path)) {
    if (value == null || typeof value !== "object") return null;
    value = value[part];
  }
  return value === undefined ? null : value;
}

function writePath(root, path, value) {
  const parts = splitPath(path);
  if (!parts.length) {
    database = value && typeof value === "object" ? value : {};
    return;
  }

  let current = root;
  for (const part of parts.slice(0, -1)) {
    if (!current[part] || typeof current[part] !== "object") current[part] = {};
    current = current[part];
  }
  const last = parts.at(-1);
  if (value === null) delete current[last];
  else current[last] = value;
}

function updatePath(path, values) {
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new Error("Update data must be an object.");
  }

  const entries = Object.entries(values);
  if (!entries.length) return;

  for (const [relativePath, value] of entries) {
    const target = [path, relativePath].filter(Boolean).join("/");
    if (relativePath.includes("/")) {
      writePath(database, target, value);
    } else {
      const existing = readPath(database, path);
      const merged = existing && typeof existing === "object" ? { ...existing } : {};
      if (value === null) delete merged[relativePath];
      else merged[relativePath] = value;
      writePath(database, path, merged);
    }
  }
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_JSON_BYTES) throw Object.assign(new Error("Request is too large."), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function safeName(value) {
  const name = basename(String(value || "file")).replace(/[^a-zA-Z0-9._-]+/g, "_");
  return name && name !== "." ? name.slice(0, 180) : "file";
}

async function saveUpload(request, response, url) {
  const folder = safeName(url.searchParams.get("folder") || "files");
  const name = safeName(url.searchParams.get("name") || "file");
  const id = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const directory = join(UPLOAD_DIR, folder, id);
  await mkdir(directory, { recursive: true });
  const filePath = join(directory, name);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_UPLOAD_BYTES) {
      json(response, 413, { error: "Files must be smaller than 100 MB." });
      return;
    }
    chunks.push(chunk);
  }
  await writeFile(filePath, Buffer.concat(chunks));
  const storagePath = `${folder}/${id}/${name}`;
  json(response, 201, {
    downloadURL: `/uploads/${encodeURIComponent(folder)}/${encodeURIComponent(id)}/${encodeURIComponent(name)}`,
    storagePath,
    mimeType: request.headers["content-type"] || "application/octet-stream",
    name: url.searchParams.get("name") || name,
    size,
  });
}

async function serveUpload(response, pathname) {
  let parts;
  try {
    parts = pathname.slice("/uploads/".length).split("/").map(decodeURIComponent);
  } catch {
    json(response, 400, { error: "Invalid file path." });
    return;
  }
  if (!parts.length || parts.some(part => !part || part === "." || part === ".." || part.includes("\\"))) {
    json(response, 400, { error: "Invalid file path." });
    return;
  }

  const filePath = resolve(UPLOAD_DIR, ...parts);
  if (!filePath.startsWith(resolve(UPLOAD_DIR) + sep)) {
    json(response, 400, { error: "Invalid file path." });
    return;
  }

  try {
    const fileInfo = await stat(filePath);
    response.writeHead(200, {
      "Content-Type": MIME_TYPES.get(extname(filePath).toLowerCase()) || "application/octet-stream",
      "Content-Length": fileInfo.size,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    });
    createReadStream(filePath).pipe(response);
  } catch {
    json(response, 404, { error: "File not found." });
  }
}

async function serveStatic(response, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    json(response, 400, { error: "Invalid path." });
    return;
  }
  const requested = decoded === "/" ? "/index.html" : decoded;
  const filePath = resolve(ROOT, `.${requested}`);
  if (!filePath.startsWith(resolve(ROOT) + sep)) {
    json(response, 403, { error: "Forbidden." });
    return;
  }
  const relative = filePath.slice(resolve(ROOT).length + 1).split(sep);
  if (relative.some(part => part.startsWith(".")) || relative[0] === "data") {
    json(response, 404, { error: "Not found." });
    return;
  }

  try {
    const fileInfo = await stat(filePath);
    if (!fileInfo.isFile()) {
      json(response, 404, { error: "Not found." });
      return;
    }
    response.writeHead(200, {
      "Content-Type": MIME_TYPES.get(extname(filePath).toLowerCase()) || "application/octet-stream",
      "Content-Length": fileInfo.size,
      "Cache-Control": filePath.endsWith("index.html") ? "no-store" : "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
    });
    createReadStream(filePath).pipe(response);
  } catch {
    json(response, 404, { error: "Not found." });
  }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  try {
    if (pathname === "/api/health" && request.method === "GET") {
      json(response, 200, { ok: true, storage: "local-pc", database: "data/db.json" });
      return;
    }

    if (pathname === "/api/data" && request.method === "GET") {
      json(response, 200, readPath(database, url.searchParams.get("path")));
      return;
    }
    if (pathname === "/api/data" && request.method === "PUT") {
      const body = await readJson(request);
      writePath(database, body.path, body.value);
      await persistDatabase();
      json(response, 200, { ok: true });
      return;
    }
    if (pathname === "/api/data" && request.method === "PATCH") {
      const body = await readJson(request);
      updatePath(String(body.path || ""), body.value);
      await persistDatabase();
      json(response, 200, { ok: true });
      return;
    }
    if (pathname === "/api/data" && request.method === "DELETE") {
      writePath(database, url.searchParams.get("path"), null);
      await persistDatabase();
      json(response, 200, { ok: true });
      return;
    }
    if (pathname === "/api/backup" && request.method === "GET") {
      json(response, 200, { format: "bsn2a-local-backup-v1", exportedAt: new Date().toISOString(), collections: database });
      return;
    }
    if (pathname === "/api/backup" && request.method === "POST") {
      const body = await readJson(request);
      const collections = body?.collections || body;
      if (!collections || typeof collections !== "object" || Array.isArray(collections)) {
        json(response, 400, { error: "Backup must contain a collections object." });
        return;
      }
      database = collections;
      await persistDatabase();
      json(response, 200, { ok: true, collections: Object.keys(database).length });
      return;
    }
    if (pathname === "/api/uploads" && request.method === "POST") {
      await saveUpload(request, response, url);
      return;
    }
    if (pathname.startsWith("/uploads/") && request.method === "GET") {
      await serveUpload(response, pathname);
      return;
    }
    if (pathname === "/api/ai" && request.method === "POST") {
      await readJson(request);
      json(response, 503, { error: "Local AI is not configured yet. Notes, schedules, and file storage work locally; AI can be connected to an on-device model later." });
      return;
    }
    if (request.method === "GET" || request.method === "HEAD") {
      await serveStatic(response, pathname);
      return;
    }
    json(response, 405, { error: "Method not allowed." });
  } catch (error) {
    const status = Number(error.status) || 500;
    json(response, status, { error: status === 500 ? "Local server error." : error.message });
    if (status === 500) console.error(error);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`BSN 2A Notes is running on this PC: http://${HOST}:${PORT}`);
  console.log(`Data is stored locally in: ${DB_FILE}`);
  console.log("This server listens on this PC only. Press Ctrl+C to stop it.");
});

process.on("SIGINT", () => server.close(() => process.exit(0)));
process.on("SIGTERM", () => server.close(() => process.exit(0)));


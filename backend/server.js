import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import multer from "multer";
import { Server as SocketIOServer } from "socket.io";
import { AccessToken } from "livekit-server-sdk";

const BACKEND_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(BACKEND_DIR, "..");
// Keep all private chat data outside the public website/repository folder.
const PRIVATE_DATA_ROOT = path.join(path.dirname(APP_ROOT), "BSN2A_PRIVATE_DATA");
const DATA_DIR = PRIVATE_DATA_ROOT;
const UPLOAD_DIR = path.join(PRIVATE_DATA_ROOT, "private-files");
const ENV_FILE = path.join(BACKEND_DIR, ".env");

function loadEnvFile() {
  if (!fs.existsSync(ENV_FILE)) return;
  for (const line of fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const splitAt = trimmed.indexOf("=");
    if (splitAt < 1) continue;
    const key = trimmed.slice(0, splitAt).trim();
    const value = trimmed.slice(splitAt + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
    if (!process.env[key]) process.env[key] = value;
  }
}
loadEnvFile();

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const TRIO_PASSWORD = process.env.TRIO_PASSWORD || "";
const SESSION_SECRET = process.env.TRIO_SESSION_SECRET || "";
const LIVEKIT_URL = (process.env.LIVEKIT_URL || "").trim();
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || "";
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || "";
const LIVEKIT_ROOM_NAME = "bsn2a-trio";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MESSAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 4000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;

if (!TRIO_PASSWORD || TRIO_PASSWORD.startsWith("replace-")) {
  console.error("Missing TRIO_PASSWORD. Create backend/.env before starting the server.");
  process.exit(1);
}
if (SESSION_SECRET.length < 32 || SESSION_SECRET.startsWith("replace-")) {
  console.error("TRIO_SESSION_SECRET must be a private random value of at least 32 characters.");
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, "bsn2a.sqlite"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS trio_sessions (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS trio_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    text TEXT,
    file_id TEXT,
    file_name TEXT,
    file_size INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_trio_messages_created_at ON trio_messages(created_at);
  CREATE INDEX IF NOT EXISTS idx_trio_sessions_expires_at ON trio_sessions(expires_at);
`);

// Add image MIME metadata without deleting existing messages or uploaded files.
const trioMessageColumns = db.prepare("PRAGMA table_info(trio_messages)").all();
if (!trioMessageColumns.some(column => column.name === "file_mime_type")) {
  db.exec("ALTER TABLE trio_messages ADD COLUMN file_mime_type TEXT");
}

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));
app.use(express.urlencoded({ extended: false, limit: "32kb" }));

const server = http.createServer(app);
const io = new SocketIOServer(server, {
  maxHttpBufferSize: 64 * 1024,
  serveClient: true
});

const loginAttempts = new Map();
function clientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || "unknown").slice(0, 100);
}
function checkLoginRateLimit(ip) {
  const now = Date.now();
  const current = (loginAttempts.get(ip) || []).filter(time => time > now - LOGIN_WINDOW_MS);
  if (current.length >= LOGIN_MAX_ATTEMPTS) {
    loginAttempts.set(ip, current);
    return false;
  }
  current.push(now);
  loginAttempts.set(ip, current);
  return true;
}
function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function signSession(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", SESSION_SECRET).update(encoded).digest("base64url");
  return encoded + "." + signature;
}
function readCookie(header, name) {
  for (const piece of String(header || "").split(";")) {
    const index = piece.indexOf("=");
    if (index < 0) continue;
    if (piece.slice(0, index).trim() === name) {
      try { return decodeURIComponent(piece.slice(index + 1).trim()); }
      catch { return ""; }
    }
  }
  return "";
}
function verifySessionToken(token) {
  if (!token || token.length > 4096) return null;
  const [encoded, signature] = token.split(".");
  if (!encoded || !signature) return null;
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(encoded).digest();
  let supplied;
  try { supplied = Buffer.from(signature, "base64url"); } catch { return null; }
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")); } catch { return null; }
  if (!payload?.sid || !payload?.exp || payload.exp <= Date.now()) return null;
  const session = db.prepare("SELECT id, display_name, expires_at FROM trio_sessions WHERE id = ?").get(payload.sid);
  if (!session || session.expires_at <= Date.now()) return null;
  return { id: session.id, displayName: session.display_name };
}
function requireTrio(req, res, next) {
  const token = readCookie(req.headers.cookie, "trio_session");
  const session = verifySessionToken(token);
  if (!session) return res.status(401).json({ error: "Trio login required." });
  req.trioSession = session;
  next();
}
function setSessionCookie(res, token, maxAgeSeconds) {
  const secure = process.env.NODE_ENV === "production" || res.req?.secure;
  res.setHeader("Set-Cookie",
    "trio_session=" + encodeURIComponent(token) +
    "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" + maxAgeSeconds +
    (secure ? "; Secure" : "")
  );
}
function clearSessionCookie(res) {
  res.setHeader("Set-Cookie", "trio_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0" +
    ((process.env.NODE_ENV === "production" || res.req?.secure) ? "; Secure" : "")
  );
}

const insertMessage = db.prepare(`
  INSERT INTO trio_messages
  (id, session_id, display_name, text, file_id, file_name, file_size, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);
const insertFileMessage = db.prepare(`
  INSERT INTO trio_messages
  (id, session_id, display_name, text, file_id, file_name, file_size, file_mime_type, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const SAFE_INLINE_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
function detectInlineImageMime(filePath) {
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, "r");
    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(descriptor, header, 0, header.length, 0);
    const bytes = header.subarray(0, bytesRead);
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))) return "image/png";
    if (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a") return "image/gif";
    if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
    return "";
  } catch {
    return "";
  } finally {
    if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch {} }
  }
}

// Backfill safe previews for photos uploaded before MIME metadata was added.
const oldImageRows = db.prepare("SELECT id, file_id FROM trio_messages WHERE file_id IS NOT NULL AND file_mime_type IS NULL").all();
const saveImageMime = db.prepare("UPDATE trio_messages SET file_mime_type = ? WHERE id = ?");
for (const row of oldImageRows) {
  if (!/^[0-9a-f-]{36}$/i.test(row.file_id || "")) continue;
  const detectedMime = detectInlineImageMime(path.join(UPLOAD_DIR, row.file_id));
  if (detectedMime) saveImageMime.run(detectedMime, row.id);
}
function publicMessage(row) {
  return {
    id: row.id,
    displayName: row.display_name,
    text: row.text || "",
    fileId: row.file_id || "",
    fileName: row.file_name || "",
    fileSize: Number(row.file_size || 0),
    fileMimeType: row.file_mime_type || "",
    createdAt: Number(row.created_at)
  };
}
function recentMessages() {
  return db.prepare(
    "SELECT * FROM trio_messages WHERE created_at > ? ORDER BY created_at DESC LIMIT 300"
  ).all(Date.now() - MESSAGE_TTL_MS).reverse().map(publicMessage);
}

app.get("/api/health", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, service: "BSN 2A A16 backend", trio: true });
});

app.post("/api/trio/login", (req, res) => {
  res.set("Cache-Control", "no-store");
  const ip = clientIp(req);
  if (!checkLoginRateLimit(ip)) {
    return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
  }
  const displayName = String(req.body?.displayName || "").trim().replace(/[<>\u0000-\u001f]/g, "").slice(0, 40);
  const password = String(req.body?.password || "");
  if (!displayName || displayName.length < 1 || password.length > 256 || !safeEqual(password, TRIO_PASSWORD)) {
    return res.status(401).json({ error: "The Trio password was not accepted." });
  }
  loginAttempts.delete(ip);
  const now = Date.now();
  const sessionId = crypto.randomUUID();
  const expiresAt = now + SESSION_TTL_MS;
  db.prepare("INSERT INTO trio_sessions (id, display_name, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .run(sessionId, displayName, now, expiresAt);
  const token = signSession({ sid: sessionId, exp: expiresAt });
  setSessionCookie(res, token, Math.floor(SESSION_TTL_MS / 1000));
  res.json({ ok: true, displayName });
});

app.post("/api/trio/logout", requireTrio, (req, res) => {
  db.prepare("DELETE FROM trio_sessions WHERE id = ?").run(req.trioSession.id);
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get("/api/trio/me", requireTrio, (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, displayName: req.trioSession.displayName });
});

app.get("/api/trio/messages", requireTrio, (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ messages: recentMessages() });
});

// Issue a short-lived, room-scoped LiveKit token. The API secret never leaves this server.
app.post("/api/trio/call/token", requireTrio, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET ||
      LIVEKIT_API_KEY.startsWith("replace-") || LIVEKIT_API_SECRET.startsWith("replace-")) {
    return res.status(503).json({ error: "Video calling is not configured yet. Add your LiveKit credentials to backend/.env." });
  }
  if (!/^wss:\/\//i.test(LIVEKIT_URL)) {
    return res.status(503).json({ error: "LIVEKIT_URL must be the secure WebSocket URL beginning with wss://." });
  }
  try {
    const accessToken = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
      identity: "trio-" + req.trioSession.id,
      name: req.trioSession.displayName,
      ttl: "15m"
    });
    accessToken.addGrant({
      roomJoin: true,
      room: LIVEKIT_ROOM_NAME,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true
    });
    return res.json({ serverUrl: LIVEKIT_URL, token: await accessToken.toJwt(), room: LIVEKIT_ROOM_NAME });
  } catch (error) {
    console.error("Could not create LiveKit access token:", error.message);
    return res.status(503).json({ error: "The video-call service could not issue an access token." });
  }
});

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, UPLOAD_DIR),
    filename: (_req, _file, callback) => callback(null, crypto.randomUUID())
  }),
  limits: { fileSize: MAX_FILE_BYTES, files: 1 }
});

app.post("/api/trio/upload", requireTrio, upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Choose a file first." });
  const fileId = req.file.filename;
  const originalName = path.basename(req.file.originalname || "attachment").replace(/[\u0000-\u001f]/g, "").slice(0, 120) || "attachment";
  const now = Date.now();
  const id = crypto.randomUUID();
  const inlineImageMime = detectInlineImageMime(req.file.path);
  insertFileMessage.run(
    id,
    req.trioSession.id,
    req.trioSession.displayName,
    null,
    fileId,
    originalName,
    req.file.size,
    inlineImageMime || null,
    now
  );
  const row = db.prepare("SELECT * FROM trio_messages WHERE id = ?").get(id);
  const message = publicMessage(row);
  io.emit("trio:message", message);
  res.status(201).json({ message });
});

app.get("/api/trio/files/:id", requireTrio, (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).end();
  const row = db.prepare("SELECT file_id, file_name, file_mime_type FROM trio_messages WHERE id = ? AND file_id IS NOT NULL").get(req.params.id);
  if (!row) return res.status(404).json({ error: "This attachment may have expired." });
  const filePath = path.join(UPLOAD_DIR, row.file_id);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: "File not found." });

  // Only signature-verified raster images are shown inline. All other files
  // keep the safer attachment/download behavior.
  if (SAFE_INLINE_IMAGE_MIMES.has(row.file_mime_type || "")) {
    res.set({
      "Content-Type": row.file_mime_type,
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, no-store"
    });
    return res.sendFile(filePath);
  }
  return res.download(filePath, row.file_name || "attachment");
});

// Every authenticated Trio member may remove any message or attachment.
app.delete("/api/trio/messages/:id", requireTrio, (req, res) => {
  const id = String(req.params.id || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: "Invalid message ID." });
  const row = db.prepare("SELECT file_id FROM trio_messages WHERE id = ?").get(id);
  if (!row) return res.status(404).json({ error: "That message was already deleted." });

  db.prepare("DELETE FROM trio_messages WHERE id = ?").run(id);
  if (row.file_id && /^[0-9a-f-]{36}$/i.test(row.file_id)) {
    try { fs.unlinkSync(path.join(UPLOAD_DIR, row.file_id)); }
    catch (error) { if (error.code !== "ENOENT") console.warn("Could not remove deleted Trio attachment:", error.message); }
  }
  io.emit("trio:deleted", { id });
  res.json({ ok: true, id });
});

// Clear the entire conversation and all uploaded files for every member.
app.delete("/api/trio/messages", requireTrio, (_req, res) => {
  const deletedMessages = Number(db.prepare("SELECT COUNT(*) AS count FROM trio_messages").get().count || 0);
  const rows = db.prepare("SELECT file_id FROM trio_messages WHERE file_id IS NOT NULL").all();
  db.prepare("DELETE FROM trio_messages").run();
  let deletedFiles = 0;
  for (const row of rows) {
    if (!/^[0-9a-f-]{36}$/i.test(row.file_id || "")) continue;
    try { fs.unlinkSync(path.join(UPLOAD_DIR, row.file_id)); deletedFiles++; }
    catch (error) { if (error.code !== "ENOENT") console.warn("Could not remove cleared Trio attachment:", error.message); }
  }
  io.emit("trio:cleared");
  res.json({ ok: true, deletedMessages, deletedFiles });
});

io.use((socket, next) => {
  const token = readCookie(socket.handshake.headers.cookie, "trio_session");
  const session = verifySessionToken(token);
  if (!session) return next(new Error("Trio login required."));
  socket.data.trioSession = session;
  next();
});

io.on("connection", socket => {
  socket.emit("trio:history", recentMessages());
  socket.on("trio:call-invite", (payload, acknowledge) => {
    const mode = payload?.mode === "audio" ? "audio" : "video";
    socket.broadcast.emit("trio:incoming-call", {
      from: socket.data.trioSession.displayName,
      mode
    });
    acknowledge?.({ ok: true });
  });
  socket.on("trio:send", (payload, acknowledge) => {
    const text = String(payload?.text || "").trim();
    if (!text) return acknowledge?.({ ok: false, error: "Write a message first." });
    if (text.length > MAX_MESSAGE_CHARS) return acknowledge?.({ ok: false, error: "Messages must be 4,000 characters or fewer." });
    const session = socket.data.trioSession;
    const id = crypto.randomUUID();
    const now = Date.now();
    insertMessage.run(id, session.id, session.displayName, text, null, null, null, now);
    const row = db.prepare("SELECT * FROM trio_messages WHERE id = ?").get(id);
    const message = publicMessage(row);
    io.emit("trio:message", message);
    acknowledge?.({ ok: true });
  });
});

function cleanupExpiredContent() {
  const cutoff = Date.now() - MESSAGE_TTL_MS;
  const oldFiles = db.prepare(
    "SELECT file_id FROM trio_messages WHERE file_id IS NOT NULL AND created_at <= ?"
  ).all(cutoff);
  for (const row of oldFiles) {
    if (row.file_id && /^[0-9a-f-]{36}$/i.test(row.file_id)) {
      try { fs.unlinkSync(path.join(UPLOAD_DIR, row.file_id)); } catch (error) {
        if (error.code !== "ENOENT") console.warn("Could not remove expired Trio file:", error.message);
      }
    }
  }
  const deletedMessages = db.prepare("DELETE FROM trio_messages WHERE created_at <= ?").run(cutoff).changes;
  const deletedSessions = db.prepare("DELETE FROM trio_sessions WHERE expires_at <= ?").run(Date.now()).changes;
  return { deletedMessages, deletedFiles: oldFiles.length, deletedSessions };
}
cleanupExpiredContent();
setInterval(() => {
  try {
    const result = cleanupExpiredContent();
    if (result.deletedMessages || result.deletedFiles) console.log("Trio 30-day cleanup:", result);
  } catch (error) {
    console.error("Trio cleanup failed:", error);
  }
}, 60 * 60 * 1000).unref();

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof multer.MulterError) {
    const status = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    return res.status(status).json({
      error: status === 413 ? "Files must be 15 MB or smaller." : "The file upload could not be processed."
    });
  }
  console.error("Backend request failed:", error);
  res.status(500).json({ error: "The server could not complete that request." });
});

app.use((req, res, next) => {
  const pathname = decodeURIComponent(req.path);
  if (pathname.startsWith("/backend") || pathname.startsWith("/.git") || pathname.startsWith("/private-files") || pathname.startsWith("/data")) {
    return res.status(404).end();
  }
  next();
});
app.use(express.static(APP_ROOT, { dotfiles: "deny", index: "index.html", fallthrough: true }));
app.use((req, res) => {
  res.status(404).send("Not found");
});

server.listen(PORT, HOST, () => {
  console.log("BSN 2A website + Trio backend listening on http://" + HOST + ":" + PORT);
  console.log("Website files: " + APP_ROOT);
  console.log("SQLite database: " + path.join(DATA_DIR, "bsn2a.sqlite"));
  console.log("Trio uploads: " + UPLOAD_DIR);
  console.log("30-day cleanup: enabled (runs hourly)");
});

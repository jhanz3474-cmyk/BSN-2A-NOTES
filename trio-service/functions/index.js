import { createHash } from "node:crypto";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getDatabase } from "firebase-admin/database";
import { getStorage } from "firebase-admin/storage";
import { defineSecret } from "firebase-functions/params";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";

initializeApp();

const ROOM_PASSWORD = defineSecret("TRIO_ROOM_PASSWORD");
const REGION = "asia-southeast1";
const MAX_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MESSAGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 15 * 1024 * 1024;

function requireTrioMember(request) {
  if (!request.auth || request.auth.token.trio !== true) {
    throw new HttpsError("unauthenticated", "Trio room access is required.");
  }
  if (process.env.GCLOUD_PROJECT === "bsn-2a-notes") {
    throw new HttpsError("failed-precondition", "The Trio service must use its own Firebase project.");
  }
}

function requestIp(request) {
  const forwarded = request.rawRequest?.headers?.["x-forwarded-for"];
  const value = (Array.isArray(forwarded) ? forwarded[0] : forwarded) || request.rawRequest?.ip || "unknown";
  return String(value).split(",")[0].trim().slice(0, 100);
}

async function enforcePasswordAttemptLimit(ip) {
  const key = createHash("sha256").update(ip || "unknown").digest("hex");
  const attemptRef = getDatabase().ref("_trioAuthAttempts/" + key);
  const now = Date.now();
  const snapshot = await attemptRef.get();
  const recent = (snapshot.val()?.hits || []).filter(value => Number(value) > now - ATTEMPT_WINDOW_MS);

  if (recent.length >= MAX_ATTEMPTS) {
    throw new HttpsError("resource-exhausted", "Too many attempts. Try again later.");
  }
  await attemptRef.set({ hits: [...recent, now], updatedAt: now });
  return attemptRef;
}

export const enterTrioRoom = onCall(
  { region: REGION, secrets: [ROOM_PASSWORD], enforceAppCheck: true, maxInstances: 5 },
  async request => {
    if (process.env.GCLOUD_PROJECT === "bsn-2a-notes") {
      throw new HttpsError("failed-precondition", "Do not deploy the Trio service to the BSN 2A production project.");
    }

    const displayName = typeof request.data?.displayName === "string" ? request.data.displayName.trim().slice(0, 40) : "";
    const deviceId = typeof request.data?.deviceId === "string" ? request.data.deviceId : "";
    const password = typeof request.data?.password === "string" ? request.data.password : "";

    if (!displayName || !/^[A-Za-z0-9_-]{16,64}$/.test(deviceId) || !password) {
      throw new HttpsError("invalid-argument", "A display name, device ID, and password are required.");
    }

    const attemptRef = await enforcePasswordAttemptLimit(requestIp(request));
    const expected = ROOM_PASSWORD.value();
    if (!expected || password.length > 256 || password !== expected) {
      throw new HttpsError("permission-denied", "The room password was not accepted.");
    }

    await attemptRef.remove();
    const uid = "trio-" + deviceId;
    const customToken = await getAuth().createCustomToken(uid, { trio: true });
    return { customToken };
  }
);

export const getTrioFileUrl = onCall(
  { region: REGION, enforceAppCheck: true, maxInstances: 5 },
  async request => {
    requireTrioMember(request);
    const path = typeof request.data?.path === "string" ? request.data.path : "";
    if (!path.startsWith("trio-files/") || path.includes("..") || path.split("/").length !== 3) {
      throw new HttpsError("invalid-argument", "Invalid Trio file path.");
    }

    const file = getStorage().bucket().file(path);
    const [exists] = await file.exists();
    if (!exists) throw new HttpsError("not-found", "This attachment no longer exists.");

    const [metadata] = await file.getMetadata();
    if (Number(metadata.size || 0) > MAX_FILE_BYTES) {
      throw new HttpsError("failed-precondition", "This attachment exceeds the Trio file limit.");
    }
    const createdAt = Date.parse(metadata.timeCreated || "");
    if (!Number.isFinite(createdAt) || createdAt <= Date.now() - MESSAGE_RETENTION_MS) {
      await file.delete({ ignoreNotFound: true });
      throw new HttpsError("not-found", "This attachment has expired.");
    }

    const [url] = await file.getSignedUrl({
      version: "v4",
      action: "read",
      expires: Date.now() + 10 * 60 * 1000,
      responseDisposition: "attachment"
    });
    return { url };
  }
);

export const cleanupExpiredTrioContent = onSchedule(
  { schedule: "every 1 hours", timeZone: "Asia/Manila", region: REGION, maxInstances: 1 },
  async () => {
    if (process.env.GCLOUD_PROJECT === "bsn-2a-notes") {
      throw new Error("Refusing to run Trio cleanup in the BSN 2A production project.");
    }

    const cutoff = Date.now() - MESSAGE_RETENTION_MS;
    const messagesRef = getDatabase().ref("trioChat/messages");
    const oldMessages = await messagesRef.orderByChild("createdAt").endAt(cutoff).get();
    const removals = {};
    oldMessages.forEach(child => { removals[child.key] = null; });
    if (Object.keys(removals).length) await messagesRef.update(removals);

    const bucket = getStorage().bucket();
    const [files] = await bucket.getFiles({ prefix: "trio-files/" });
    const expired = files.filter(file => {
      const created = Date.parse(file.metadata?.timeCreated || "");
      return Number.isFinite(created) && created <= cutoff;
    });
    await Promise.all(expired.map(file => file.delete({ ignoreNotFound: true })));

    const attemptsRef = getDatabase().ref("_trioAuthAttempts");
    const attempts = await attemptsRef.get();
    const staleAttempts = {};
    attempts.forEach(child => {
      if (Number(child.val()?.updatedAt || 0) <= Date.now() - ATTEMPT_WINDOW_MS * 2) {
        staleAttempts[child.key] = null;
      }
    });
    if (Object.keys(staleAttempts).length) await attemptsRef.update(staleAttempts);

    return {
      deletedMessages: Object.keys(removals).length,
      deletedFiles: expired.length
    };
  }
);

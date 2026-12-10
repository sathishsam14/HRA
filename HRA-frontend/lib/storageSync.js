// lib/storageSync.js
// Server-only helper that pulls pending ingested files from Python (/api/storage/pending-sync),
// imports RACE rows & file metadata into PostgreSQL, and acknowledges back (/api/storage/ack-sync)
// so Python moves Current Race files to processed/ only AFTER PostgreSQL confirms rows were saved.

import db from "./db.js";
import { getPythonApiUrl, getPythonHeaders } from "./pythonApi.js";
import { importFile } from "./import/index.js";
import { invalidateServerCache } from "./serverCache.js";
import { safeWriteAuditLog, sanitizeAuditErrorMessage, AUDIT_ACTIONS } from "./auditLog.js";

let inFlightSyncPromise = null;
let lastFetchNowAt = 0;
let lastStorageErrKey = "";
let lastStorageErrAt = 0;
const FETCH_COOLDOWN_MS = 45000;
const STORAGE_ERR_DEDUP_MS = 60000;

async function logStorageSyncError(key, reason, details, userId = null) {
  const now = Date.now();
  if (lastStorageErrKey === key && now - lastStorageErrAt < STORAGE_ERR_DEDUP_MS) {
    return;
  }
  lastStorageErrKey = key;
  lastStorageErrAt = now;
  const safeErr = sanitizeAuditErrorMessage(reason);
  await safeWriteAuditLog({
    userId: typeof userId === "number" ? userId : null,
    action: AUDIT_ACTIONS.ERROR,
    entity: "StorageSync",
    entityId: String(details?.fileName || key).slice(0, 180),
    reason: safeErr,
    after: {
      scope: "Storage/ingestion failure",
      ...details,
      message: safeErr,
    },
  });
}

export function resetStorageFetchCooldown() {
  lastFetchNowAt = 0;
  lastStorageErrKey = "";
  lastStorageErrAt = 0;
}

export async function applyBackendPendingItemsToDb(items, userId = null) {
  if (!Array.isArray(items) || items.length === 0) {
    return { acks: [], dbResults: [] };
  }

  const acks = [];
  const dbResults = [];

  for (const item of items) {
    const fileName = String(item.fileName || "unknown");
    const fileType = String(item.fileType || "UNKNOWN").toUpperCase();
    const sha256 = String(item.sha256 || "");
    const size = Number(item.size || 0);
    const status = String(item.status || "PROCESSED");

    try {
      if (status === "FAILED") {
        if (sha256) {
          await db.uploadedFile.upsert({
            where: {
              name_size_hash: { name: fileName, size, hash: sha256 },
            },
            update: {
              fileType,
              status: "FAILED",
              errorText: item.errorText || "Validation failed",
              uploadedBy: typeof userId === "number" ? userId : null,
              uploadedAt: new Date(),
            },
            create: {
              name: fileName,
              size,
              hash: sha256,
              fileType,
              status: "FAILED",
              errorText: item.errorText || "Validation failed",
              uploadedBy: typeof userId === "number" ? userId : null,
            },
          });
          acks.push({ sha256, status: "PROCESSED" });
        }
        const safeErr = sanitizeAuditErrorMessage(item.errorText || "Validation failed");
        await safeWriteAuditLog({
          userId: typeof userId === "number" ? userId : null,
          action: AUDIT_ACTIONS.ERROR,
          entity: "StorageSync",
          entityId: fileName,
          reason: safeErr,
          after: {
            scope: "Storage/ingestion failure",
            fileName,
            fileType,
            message: safeErr,
          },
        });
        dbResults.push({ fileName, fileType, status: "FAILED", error: item.errorText });
        continue;
      }

      if (fileType === "RACE" && item.contentBase64) {
        const buffer = Buffer.from(item.contentBase64, "base64");
        const importRes = await importFile({
          fileName,
          buffer,
          fileType: "RACE",
          uploadedBy: typeof userId === "number" ? userId : null,
          source: "STORAGE",
        });

        const finalStatus = importRes.success ? "PROCESSED" : "FAILED";
        if (!importRes.success && sha256) {
          await db.uploadedFile.upsert({
            where: {
              name_size_hash: { name: fileName, size: buffer.length, hash: sha256 },
            },
            update: {
              fileType: "RACE",
              status: "FAILED",
              errorText: importRes.message || "DB import failed",
              uploadedBy: typeof userId === "number" ? userId : null,
              uploadedAt: new Date(),
            },
            create: {
              name: fileName,
              size: buffer.length,
              hash: sha256,
              fileType: "RACE",
              status: "FAILED",
              errorText: importRes.message || "DB import failed",
              uploadedBy: typeof userId === "number" ? userId : null,
            },
          });
        }

        if (sha256) {
          acks.push({ sha256, status: finalStatus });
        }
        dbResults.push({
          fileName,
          fileType: "RACE",
          status: finalStatus,
          savedRows: importRes.savedRows || 0,
          message: importRes.message,
        });
        continue;
      }

      if (sha256) {
        await db.uploadedFile.upsert({
          where: {
            name_size_hash: { name: fileName, size, hash: sha256 },
          },
          update: {
            fileType,
            status: "PROCESSED",
            errorText: null,
            uploadedBy: typeof userId === "number" ? userId : null,
            uploadedAt: new Date(),
          },
          create: {
            name: fileName,
            size,
            hash: sha256,
            fileType,
            status: "PROCESSED",
            uploadedBy: typeof userId === "number" ? userId : null,
          },
        });
        acks.push({ sha256, status: "PROCESSED" });
      }
      await safeWriteAuditLog({
        userId: typeof userId === "number" ? userId : null,
        action: AUDIT_ACTIONS.FILE_IMPORT,
        entity: fileType,
        entityId: fileName,
        reason: `Imported ${fileType} file from storage`,
        after: {
          fileName,
          fileType,
          source: "STORAGE",
        },
      });
      dbResults.push({ fileName, fileType, status: "PROCESSED" });
    } catch (err) {
      const safeErr = sanitizeAuditErrorMessage(err);
      await safeWriteAuditLog({
        userId: typeof userId === "number" ? userId : null,
        action: AUDIT_ACTIONS.ERROR,
        entity: "StorageSync",
        entityId: fileName,
        reason: safeErr,
        after: {
          scope: "Storage/ingestion failure",
          fileName,
          fileType,
          message: safeErr,
        },
      });
      dbResults.push({ fileName, fileType, status: "FAILED", error: err.message });
    }
  }

  return { acks, dbResults };
}

export async function acknowledgeBackendSync(pythonUrl, acks) {
  if (!Array.isArray(acks) || acks.length === 0) return;
  try {
    await fetch(`${pythonUrl}/api/storage/ack-sync`, {
      method: "POST",
      headers: getPythonHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ acks }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {}
}

/**
 * Triggers Python backend storage fetch (/api/storage/fetch-now), pulls pending items
 * (/api/storage/pending-sync), imports them into PostgreSQL, and acknowledges saved items
 * back to Python. Coalesces concurrent calls safely.
 */
export async function syncPendingBackendToDb(userId = null, options = {}) {
  if (inFlightSyncPromise) {
    return inFlightSyncPromise;
  }

  inFlightSyncPromise = (async () => {
    const pythonUrl = getPythonApiUrl();
    let fetchChanged = false;
    try {
      const now = Date.now();
      const forceFetch = Boolean(options?.forceFetch);
      const checkCurrentRaceOnly = Boolean(options?.checkCurrentRaceOnly);
      const shouldRunFetch = forceFetch || lastFetchNowAt === 0 || now - lastFetchNowAt >= FETCH_COOLDOWN_MS;
      if (shouldRunFetch) {
        try {
          const fetchUrl = checkCurrentRaceOnly
            ? `${pythonUrl}/api/storage/fetch-now?check_current_race=1`
            : `${pythonUrl}/api/storage/fetch-now`;
          const fetchRes = await fetch(fetchUrl, {
            method: "POST",
            headers: getPythonHeaders(),
            cache: "no-store",
            signal: AbortSignal.timeout(12000),
          });
          if (fetchRes.ok) {
            const fetchJson = await fetchRes.json().catch(() => ({}));
            if (!fetchJson?.fast_check) {
              lastFetchNowAt = Date.now();
            }
            if (fetchJson?.saved > 0 || fetchJson?.master_changed || fetchJson?.reports_changed) {
              fetchChanged = true;
            }
          } else {
            await logStorageSyncError(
              `fetch-now-http-${fetchRes.status}`,
              `Storage fetch failed (HTTP ${fetchRes.status})`,
              { operation: "fetch-now", status: fetchRes.status },
              userId
            );
          }
        } catch (fetchErr) {
          await logStorageSyncError(
            "fetch-now-network",
            fetchErr,
            { operation: "fetch-now" },
            userId
          );
          // Non-fatal if storage fetch temporarily fails; still drain pending-sync
        }
      }

      const pendingRes = await fetch(`${pythonUrl}/api/storage/pending-sync`, {
        headers: getPythonHeaders(),
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      });
      if (!pendingRes.ok) {
        await logStorageSyncError(
          `pending-sync-http-${pendingRes.status}`,
          `Storage pending-sync failed (HTTP ${pendingRes.status})`,
          { operation: "pending-sync", status: pendingRes.status },
          userId
        );
        return { synced: 0, hasNewStorageData: fetchChanged, error: `HTTP ${pendingRes.status}` };
      }

      const pendingJson = await pendingRes.json().catch(() => ({}));
      const items = pendingJson.items || [];
      if (items.length === 0) {
        return { synced: 0, hasNewStorageData: fetchChanged, dbResults: [] };
      }

      const { acks, dbResults } = await applyBackendPendingItemsToDb(items, userId);
      if (acks.length > 0) {
        await acknowledgeBackendSync(pythonUrl, acks);
        invalidateServerCache();
      }
      return {
        synced: acks.length,
        hasNewStorageData: Boolean(acks.length > 0 || fetchChanged),
        dbResults,
      };
    } catch (err) {
      await logStorageSyncError("pending-sync-error", err, { operation: "pending-sync" }, userId);
      return { synced: 0, hasNewStorageData: fetchChanged, error: err.message };
    } finally {
      inFlightSyncPromise = null;
    }
  })();

  return inFlightSyncPromise;
}

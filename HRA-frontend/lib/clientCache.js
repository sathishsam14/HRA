// lib/clientCache.js
// Shared in-memory + sessionStorage stale-while-revalidate client cache,
// scoped per user (id + role) and wiped on logout or user switch.

const memoryCache = new Map();
const SWR_PREFIX = "hra_swr_";
const ACTIVE_USER_KEY = "hra_swr_active_user";

export function getUserCacheSignature(user) {
  if (!user || user.id === undefined || user.id === null || !user.role) {
    return null;
  }
  return `u${user.id}_${String(user.role).toUpperCase()}`;
}

export function buildUserCacheKey(user, scope, suffix = "") {
  const sig = getUserCacheSignature(user);
  if (!sig || !scope) return null;
  return `${SWR_PREFIX}${sig}_${scope}${suffix ? `_${suffix}` : ""}`;
}

export function getCachedEntry(key) {
  if (!key) return null;

  const mem = memoryCache.get(key);
  if (mem && mem.data !== undefined) {
    return mem;
  }

  if (typeof window === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.data !== undefined) {
      const entry = {
        data: parsed.data,
        updatedAt: parsed.updatedAt || parsed.timestamp || Date.now(),
      };
      memoryCache.set(key, entry);
      return entry;
    }
  } catch {
    // Ignore storage read/parse failures
  }
  return null;
}

export function setCachedEntry(key, data) {
  if (!key) return Date.now();
  const updatedAt = Date.now();
  const entry = { data, updatedAt };
  memoryCache.set(key, entry);

  if (typeof window !== "undefined") {
    try {
      sessionStorage.setItem(key, JSON.stringify(entry));
    } catch {
      // Ignore quota errors; in-memory cache still works across routes
    }
  }
  return updatedAt;
}

export function removeCachedEntry(key) {
  if (!key) return;
  memoryCache.delete(key);
  if (typeof window !== "undefined") {
    try {
      sessionStorage.removeItem(key);
    } catch {}
  }
}

export function invalidateCacheByPrefix(prefixes) {
  const list = Array.isArray(prefixes) ? prefixes : [prefixes];
  for (const key of Array.from(memoryCache.keys())) {
    if (list.some((p) => key.startsWith(p))) {
      memoryCache.delete(key);
    }
  }

  if (typeof window === "undefined") return;
  try {
    const keysToRemove = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && list.some((p) => k.startsWith(p))) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach((k) => sessionStorage.removeItem(k));
  } catch {}
}

export function invalidateAllScreenCaches() {
  memoryCache.clear();
  invalidateCacheByPrefix([SWR_PREFIX, "hra_cache_rating_", "hra_cache_mis_"]);
}

export function clearActiveUserCache() {
  invalidateAllScreenCaches();
  if (typeof window !== "undefined") {
    try {
      sessionStorage.removeItem(ACTIVE_USER_KEY);
    } catch {}
  }
}

export function syncCacheWithUser(user) {
  const nextSig = getUserCacheSignature(user);
  if (!nextSig) {
    clearActiveUserCache();
    return;
  }

  if (typeof window === "undefined") return;
  try {
    const prevSig = sessionStorage.getItem(ACTIVE_USER_KEY);
    if (prevSig && prevSig !== nextSig) {
      invalidateAllScreenCaches();
    } else if (!prevSig) {
      // Clear any leftover keys not belonging to the newly signed-in user
      for (const key of Array.from(memoryCache.keys())) {
        if (!key.startsWith(`${SWR_PREFIX}${nextSig}_`)) {
          memoryCache.delete(key);
        }
      }
      const staleKeys = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (
          k &&
          (k.startsWith(SWR_PREFIX) || k.startsWith("hra_cache_rating_") || k.startsWith("hra_cache_mis_")) &&
          !k.startsWith(`${SWR_PREFIX}${nextSig}_`)
        ) {
          staleKeys.push(k);
        }
      }
      staleKeys.forEach((k) => sessionStorage.removeItem(k));
    }
    sessionStorage.setItem(ACTIVE_USER_KEY, nextSig);
  } catch {}
}

export function formatUpdatedTime(ts) {
  if (!ts) return "";
  try {
    const d = new Date(ts);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleTimeString("en-IN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    });
  } catch {
    return "";
  }
}

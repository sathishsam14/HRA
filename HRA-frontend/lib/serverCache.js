import db from "./db.js";

const memoryCache = new Map();
let lastVersionCheck = 0;
let cachedDataVersion = "v_initial";

// Memoized for 1.5s to avoid repeating DB aggregate queries on concurrent requests.
async function getDataVersion() {
  const now = Date.now();
  if (now - lastVersionCheck < 1500 && cachedDataVersion !== "v_initial") {
    return cachedDataVersion;
  }

  try {
    const [fileStats, decisionStats, raceStats, generateStats] = await Promise.all([
      db.uploadedFile.aggregate({
        _max: { id: true, uploadedAt: true },
        _count: { id: true },
      }),
      db.decision.aggregate({
        _max: { id: true, decidedAt: true },
        _count: { id: true },
      }),
      db.race.aggregate({
        _max: { id: true },
        _count: { id: true },
      }),
      db.auditLog.aggregate({
        where: { action: "GENERATE_RATINGS" },
        _max: { id: true },
        _count: { id: true },
      }),
    ]);

    const maxFile = fileStats._max.id ?? 0;
    const fileCount = fileStats._count.id ?? 0;
    const maxDec = decisionStats._max.id ?? 0;
    const decCount = decisionStats._count.id ?? 0;
    const maxRace = raceStats._max.id ?? 0;
    const raceCount = raceStats._count.id ?? 0;
    const maxGen = generateStats._max.id ?? 0;
    const genCount = generateStats._count.id ?? 0;

    cachedDataVersion = `v_${maxFile}_${fileCount}_${maxDec}_${decCount}_${maxRace}_${raceCount}_${maxGen}_${genCount}`;
    lastVersionCheck = now;
    return cachedDataVersion;
  } catch (err) {
    console.warn("Could not determine DB data version for cache:", err.message);
    return `v_fallback_${Date.now()}`;
  }
}

export async function getCachedData(namespace, paramsKey, fetchFn) {
  const currentVersion = await getDataVersion();
  const fullKey = `${namespace}::${paramsKey}`;

  const cached = memoryCache.get(fullKey);
  if (cached && cached.version === currentVersion) {
    return cached.data;
  }

  // Not in cache or stale version -> fetch from DB
  const freshData = await fetchFn();
  if (freshData && freshData._skipCache) {
    const { _skipCache, ...cleanData } = freshData;
    return cleanData;
  }

  memoryCache.set(fullKey, {
    version: currentVersion,
    timestamp: Date.now(),
    data: freshData,
  });

  return freshData;
}

export function invalidateServerCache() {
  memoryCache.clear();
  lastVersionCheck = 0;
  cachedDataVersion = `v_${Date.now()}`;
}

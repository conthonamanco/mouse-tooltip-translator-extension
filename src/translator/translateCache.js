// Two layer cache for translation results.
//
// The background service worker is shut down after a short idle time, which used
// to throw the whole in-memory cache away. Results are therefore also kept in
// IndexedDB. chrome.storage is deliberately not used: Setting loads every stored
// key and reacts to every storage change.
const DB_NAME = "mttTranslateCache";
const STORE = "translations";
const MEMORY_MAX = 2000; // entries
const DISK_MAX = 5000; // entries
const MAX_AGE = 1000 * 60 * 60 * 24 * 30; // 30 days
const DISK_READ_TIMEOUT = 300; // ms, a slow disk must never hold a tooltip back
const PRUNE_EVERY = 200; // writes

const memory = new Map(); // key -> result, oldest first
const inflight = new Map(); // key -> promise, so equal requests share one call
let dbPromise = null;
let writeCount = 0;

// persist: false keeps the text off the disk (incognito tabs)
export async function getCached(keyParts, request, { persist = true } = {}) {
  const key = JSON.stringify(keyParts);
  if (memory.has(key)) {
    const result = memory.get(key);
    remember(key, result); // move to the newest position
    return result;
  }
  if (inflight.has(key)) {
    return await inflight.get(key);
  }
  const promise = load(key, request, persist);
  inflight.set(key, promise);
  try {
    return await promise;
  } finally {
    inflight.delete(key);
  }
}

async function load(key, request, persist) {
  const stored = persist ? await readDisk(key) : undefined;
  if (stored) {
    remember(key, stored);
    return stored;
  }
  const result = await request();
  // failures are never cached
  if (result) {
    remember(key, result);
    if (persist && result.targetText) {
      writeDisk(key, result); // not awaited, the answer is ready
    }
  }
  return result;
}

function remember(key, result) {
  memory.delete(key);
  memory.set(key, result);
  if (memory.size > MEMORY_MAX) {
    memory.delete(memory.keys().next().value);
  }
}

export async function clearCache() {
  memory.clear();
  await runDb("readwrite", (store) => store.clear());
}

// disk ======================================================================
// every disk problem (blocked storage, quota, private mode) just means "no cache"

function openDb() {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("no indexedDB"));
  }
  dbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result
        .createObjectStore(STORE, { keyPath: "key" })
        .createIndex("time", "time");
    };
    request.onsuccess = () => {
      request.result.onclose = () => (dbPromise = null);
      resolve(request.result);
    };
    request.onerror = () => {
      dbPromise = null;
      reject(request.error);
    };
  });
  return dbPromise;
}

async function runDb(mode, fn) {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = fn(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch (error) {
    return undefined;
  }
}

async function readDisk(key) {
  const row = await Promise.race([
    runDb("readonly", (store) => store.get(key)),
    new Promise((resolve) => setTimeout(resolve, DISK_READ_TIMEOUT)),
  ]);
  return row && Date.now() - row.time < MAX_AGE ? row.result : undefined;
}

async function writeDisk(key, result) {
  await runDb("readwrite", (store) =>
    store.put({ key, result, time: Date.now() })
  );
  // the first write after each worker start prunes too
  if (writeCount++ % PRUNE_EVERY === 0) {
    await prune();
  }
}

async function prune() {
  const count = (await runDb("readonly", (store) => store.count())) || 0;
  let excess = count - DISK_MAX;
  const expired = Date.now() - MAX_AGE;
  await runDb("readwrite", (store) => {
    const cursorRequest = store.index("time").openCursor(); // oldest first
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (cursor && (excess-- > 0 || cursor.value.time < expired)) {
        cursor.delete();
        cursor.continue();
      }
    };
  });
}

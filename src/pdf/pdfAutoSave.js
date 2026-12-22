// Auto save for the bundled PDF.js viewer: after a highlight / text note /
// drawing / form edit, the annotated PDF is written straight over the original
// local file through the File System Access API.
//
// A web page can never turn a file:// url into a writable file, so the user has
// to grant access once: either to a folder (every PDF below it is then covered)
// or to a single PDF. The granted handles are kept in IndexedDB.
//
// Every write regenerates the file from the bytes PDF.js loaded plus ALL current
// edits, so repeated saves never pile up duplicated annotations.
import delay from "delay";

import SettingUtil from "/src/util/setting_util.js";
import * as i18n from "/src/util/i18n.js";

const CHECK_DELAY = 700; // ms of quiet after user input before saving
const DB_NAME = "mttPdfAutoSave";
const DB_STORE = "handles";
const DIR_KEY = "dirs";
const WRITE = { mode: "readwrite" };

var app; // PDFViewerApplication
var session = null; // auto save state of the currently opened document
var pendingHandle = null; // handle (promise) of a file being opened by picker/drop
var checkTimer = null;
var ui = null;

const msg = (text) => i18n.getMessage(text.replace(/ /g, "_")) || text;

export function initPdfAutoSave() {
  // needs file pickers (Chromium), and they are blocked inside cross-origin
  // frames, which is how web PDFs are shown
  if (!window.showOpenFilePicker || window.top !== window) {
    return;
  }
  document.addEventListener("webviewerloaded", () => {
    app = window.PDFViewerApplication;
    app.initializedPromise.then(setup);
  });
}

async function setup() {
  app.eventBus.on("documentloaded", () => startSession(app.pdfDocument));
  wrapViewerSave();
  addEditListener();
  addDropListener();
  addOpenFileListener();
  try {
    const setting = await SettingUtil.loadSetting();
    await i18n.loadUiLanguage(setting["uiLanguage"]);
  } catch (e) {
    console.log(e);
  }
  addUi();
}

// session ====================================================================

async function startSession(doc) {
  const s = (session = {
    doc,
    handle: null, // writable file handle, once access is granted
    candidates: [], // remembered handles that still need a permission prompt
    savedHash: "", // edit state that is on disk ("" = no edits)
    disk: null, // {lastModified, size} of the file as we last saw it
    status: "off",
    queue: Promise.resolve(),
  });
  const opened = pendingHandle;
  pendingHandle = null;
  render();
  try {
    const handle = await opened;
    if (handle?.kind === "file") {
      s.candidates = [handle];
    } else if (getLocalUrl()) {
      s.candidates = await getRememberedHandles(getLocalUrl());
    }
    // reconnect silently when the browser still remembers the permission
    for (const candidate of s.candidates) {
      if ((await candidate.queryPermission(WRITE)) === "granted") {
        if (await connect(s, candidate)) break;
      }
    }
  } catch (e) {
    console.log(e);
  }
  render();
}

// file:// url of the opened document, null when it came from somewhere else
function getLocalUrl() {
  const url = new URLSearchParams(window.location.search).get("file") || "";
  // app.url is a blob: url once another file was opened in this viewer
  return /^file:\/\//i.test(url) && /^file:/i.test(app.url) ? url : null;
}

function getPathSegments(url) {
  return url
    .replace(/^file:\/+/i, "")
    .replace(/[?#].*$/, "")
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch (e) {
        return segment;
      }
    });
}

// attach a granted file/folder handle, only if it really is the opened PDF
async function connect(s, handle) {
  const file =
    handle.kind === "directory" ? await findInDir(handle, getLocalUrl()) : handle;
  if (!file || !(await isSameContent(s.doc, file))) {
    return false;
  }
  if ((await file.queryPermission(WRITE)) !== "granted") {
    return false;
  }
  s.disk = await readDiskState(file);
  s.originalSize = s.disk.size;
  s.handle = file;
  s.status = "on";
  render();
  flush(s); // write edits made before access was granted
  return true;
}

// a folder handle only knows its own name, so match it against every folder in
// the file path and walk down from there
async function findInDir(dir, url) {
  if (!url) return null;
  const segments = getPathSegments(url);
  const dirName = dir.name.replace(/[\\/]/g, "").toLowerCase();
  for (let i = segments.length - 2; i >= 0; i--) {
    if (segments[i].toLowerCase() !== dirName) continue;
    try {
      let current = dir;
      for (const name of segments.slice(i + 1, -1)) {
        current = await current.getDirectoryHandle(name);
      }
      return await current.getFileHandle(segments[segments.length - 1]);
    } catch (e) {
      // same folder name elsewhere in the path, keep looking
    }
  }
  return null;
}

async function isSameContent(doc, handle) {
  const file = await handle.getFile();
  const loaded = await doc.getData();
  if (file.size !== loaded.length) return false;
  const disk = new Uint8Array(await file.arrayBuffer());
  return disk.every((byte, i) => byte === loaded[i]);
}

async function readDiskState(handle) {
  const { lastModified, size } = await handle.getFile();
  return { lastModified, size };
}

// saving =====================================================================

// Fingerprint of all edits. PDF.js only reports the first modification (moving,
// recoloring or retyping an existing editor is not signaled), so compare the
// serialized edits instead of relying on its modified flag.
function getEditHash(s) {
  return s.doc.annotationStorage.serializable.hash;
}

function isDirty(s) {
  try {
    return !!s && getEditHash(s) !== s.savedHash;
  } catch (e) {
    return false; // document already destroyed
  }
}

// one write at a time; resolves true when everything is on disk
function flush(s) {
  s.queue = s.queue.then(() => writeEdits(s));
  return s.queue;
}

async function writeEdits(s) {
  if (!s.handle || s.status === "conflict") {
    return !isDirty(s);
  }
  try {
    // the user may keep editing while a write is running, so check again after
    // each one; bounded, the next edit event picks up whatever is left
    for (let i = 0; i < 5 && isDirty(s); i++) {
      s.status = "saving";
      render();
      const hash = getEditHash(s);
      // no edits left (all undone or deleted) -> put the original bytes back
      const data =
        hash === "" ? await s.doc.getData() : await s.doc.saveDocument();
      // edits are appended to the original, anything shorter is broken
      if (!data || data.length < s.originalSize) {
        throw new Error("unexpected PDF data");
      }
      const disk = await readDiskState(s.handle);
      if (
        disk.lastModified !== s.disk.lastModified ||
        disk.size !== s.disk.size
      ) {
        s.status = "conflict";
        render();
        return false;
      }
      await writeFile(s.handle, data);
      s.disk = await readDiskState(s.handle);
      s.savedHash = hash;
    }
    s.status = "on";
    render();
    if (isDirty(s)) return false;
    s.doc.annotationStorage.resetModified();
    return true;
  } catch (e) {
    console.log(e);
    s.status = "error";
    s.error = e;
    render();
    return false;
  }
}

// createWritable writes to a temp file and swaps it in on close(), so an
// interrupted save never leaves a half written PDF
async function writeFile(handle, data) {
  const writable = await handle.createWritable();
  try {
    await writable.write(data);
  } catch (e) {
    await writable.abort().catch(() => {});
    throw e;
  }
  await writable.close();
}

async function onEdited() {
  const s = session;
  if (!isDirty(s)) return;
  if (s.handle) {
    flush(s);
    return;
  }
  // first edit on a remembered file: the click that made the edit still counts
  // as a user gesture, so the browser prompt can be shown right away
  if (s.candidates.length && !s.asked && navigator.userActivation?.isActive) {
    s.asked = true;
    if (await requestAccess(s)) return;
  }
  if (!s.dismissed) {
    showPanel();
  }
}

async function requestAccess(s) {
  for (const candidate of s.candidates) {
    try {
      if ((await candidate.requestPermission(WRITE)) !== "granted") continue;
      if (await connect(s, candidate)) return true;
    } catch (e) {
      console.log(e); // no user gesture left
    }
  }
  return false;
}

function scheduleCheck() {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(onEdited, CHECK_DELAY);
}

function addEditListener() {
  // capture phase: PDF.js editors stop propagation of their own events
  for (const type of ["pointerup", "keyup", "input", "change", "drop"]) {
    window.addEventListener(type, scheduleCheck, true);
  }
  // undo/redo and editor add/remove
  app.eventBus.on("annotationeditorstateschanged", scheduleCheck);

  const flushNow = () => {
    if (session?.handle && isDirty(session)) flush(session);
  };
  window.addEventListener("blur", flushNow);
  document.addEventListener("visibilitychange", flushNow);
  window.addEventListener("beforeunload", (evt) => {
    if (session?.handle && isDirty(session)) {
      flush(session);
      evt.preventDefault();
      evt.returnValue = "";
    }
  });
}

// viewer hooks ===============================================================

// Save button / Ctrl+S and opening another file go to the original file too;
// PDF.js would download a copy instead. Falls back to that when writing fails.
function wrapViewerSave() {
  const save = app.save.bind(app);
  const close = app.close.bind(app);
  app.save = async () => {
    if (session?.handle && (await flush(session))) return;
    return save();
  };
  app.close = async () => {
    const s = session;
    if (s?.handle && isDirty(s) && !(await flush(s))) {
      await save();
    }
    await close();
    if (session === s) session = null;
  };
}

// remember the handle of a dropped file, PDF.js opens the file itself
function addDropListener() {
  window.addEventListener(
    "drop",
    (evt) => {
      const item = evt.dataTransfer?.items?.[0];
      if (
        item?.type === "application/pdf" &&
        app.appConfig.mainContainer.contains(evt.target)
      ) {
        pendingHandle = item.getAsFileSystemHandle?.()?.catch(() => null);
      }
    },
    true
  );
}

// "Open File": the plain file input gives a read only file, use the picker
async function addOpenFileListener() {
  while (!app._openFileInput) {
    await delay(50);
  }
  const input = app._openFileInput;
  input.click = async () => {
    const handle = await pickPdf();
    if (!handle) return;
    const file = await handle.getFile();
    pendingHandle = handle;
    app.open({ url: URL.createObjectURL(file), originalUrl: file.name });
  };
}

async function pickPdf() {
  try {
    const [handle] = await window.showOpenFilePicker({
      id: "mttPdf",
      types: [{ description: "PDF", accept: { "application/pdf": [".pdf"] } }],
    });
    return handle;
  } catch (e) {
    return null; // cancelled
  }
}

// remembered handles =========================================================

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(DB_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function runDb(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(DB_STORE, mode);
      const request = fn(transaction.objectStore(DB_STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

const getFileKey = (url) => getPathSegments(url).join("/").toLowerCase();

async function getRememberedHandles(url) {
  const file = await runDb("readonly", (store) => store.get(getFileKey(url)));
  const dirs = (await runDb("readonly", (store) => store.get(DIR_KEY))) || [];
  const segments = getPathSegments(url).map((name) => name.toLowerCase());
  const matchingDirs = dirs.filter((dir) =>
    segments.slice(0, -1).includes(dir.name.replace(/[\\/]/g, "").toLowerCase())
  );
  return [file, ...matchingDirs].filter(Boolean);
}

async function rememberHandle(handle) {
  if (handle.kind === "file") {
    await runDb("readwrite", (store) =>
      store.put(handle, getFileKey(getLocalUrl()))
    );
    return;
  }
  const dirs = (await runDb("readonly", (store) => store.get(DIR_KEY))) || [];
  for (const dir of dirs) {
    if (await dir.isSameEntry(handle)) return;
  }
  await runDb("readwrite", (store) => store.put([handle, ...dirs], DIR_KEY));
}

// ui =========================================================================

async function chooseAccess(kind) {
  const s = session;
  if (!s) return;
  let handle = null;
  if (kind === "directory") {
    try {
      handle = await window.showDirectoryPicker({ id: "mttPdfDir", ...WRITE });
    } catch (e) {
      return; // cancelled
    }
  } else {
    handle = await pickPdf();
  }
  if (!handle || s !== session) return;
  try {
    if ((await handle.requestPermission(WRITE)) !== "granted") return;
    if (await connect(s, handle)) {
      if (getLocalUrl()) await rememberHandle(handle);
      hidePanel();
      return;
    }
  } catch (e) {
    console.log(e);
  }
  showPanel(
    kind === "directory"
      ? msg("This PDF is not in the chosen folder")
      : msg("The chosen file is not the PDF you are viewing")
  );
}

async function onStatusClick() {
  const s = session;
  if (!s) return;
  if (s.status === "conflict") {
    const text = msg("This PDF was changed by another program");
    if (window.confirm(`${text}. ${msg("Overwrite")}?`)) {
      s.disk = await readDiskState(s.handle);
      s.status = "on";
      flush(s);
    }
  } else if (s.handle) {
    flush(s); // retry after an error
  } else if (!(await requestAccess(s))) {
    ui.panel.hidden ? showPanel() : hidePanel();
  }
}

function addUi() {
  const style = document.createElement("style");
  style.textContent = `
    #mttPdfSaveStatus { all: unset; box-sizing: border-box; cursor: pointer;
      padding: 0 8px; margin: 0 4px; height: 24px; line-height: 24px;
      border-radius: 12px; font: message-box; font-size: 12px; line-height: 24px;
      white-space: nowrap; color: #fff; background: #757575; }
    #mttPdfSaveStatus:focus-visible { outline: 2px solid #0a84ff; }
    #mttPdfSaveStatus[data-status="on"] { background: #2e7d32; }
    #mttPdfSaveStatus[data-status="saving"] { background: #1565c0; }
    #mttPdfSaveStatus[data-status="error"],
    #mttPdfSaveStatus[data-status="conflict"] { background: #c62828; }
    #mttPdfSavePanel { position: fixed; top: 44px; right: 12px; z-index: 100000;
      width: 300px; padding: 14px; border-radius: 8px; font: message-box;
      font-size: 13px; line-height: 1.45; color: #222; background: #fff;
      box-shadow: 0 2px 14px rgb(0 0 0 / 0.35); }
    #mttPdfSavePanel[hidden] { display: none; }
    #mttPdfSavePanel p { margin: 0 0 10px; }
    #mttPdfSavePanel p:empty { display: none; }
    #mttPdfSavePanel .mttError { color: #c62828; }
    #mttPdfSavePanel button { display: block; width: 100%; margin-top: 6px;
      padding: 7px; border: 1px solid #bbb; border-radius: 6px; font: inherit;
      color: #222; background: #f3f3f3; cursor: pointer; }
    #mttPdfSavePanel button.mttPrimary { color: #fff; background: #1565c0;
      border-color: #1565c0; }`;
  document.head.append(style);

  const status = document.createElement("button");
  status.id = "mttPdfSaveStatus";
  status.type = "button";
  status.addEventListener("click", onStatusClick);
  document.getElementById("toolbarViewerRight")?.prepend(status);

  const panel = document.createElement("div");
  panel.id = "mttPdfSavePanel";
  panel.hidden = true;
  const text = document.createElement("p");
  text.textContent = msg(
    "Allow access once and your edits are written straight into the original PDF"
  );
  const error = document.createElement("p");
  error.className = "mttError";
  const addButton = (label, onClick, className = "") => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = msg(label);
    button.addEventListener("click", onClick);
    return button;
  };
  const dirButton = addButton(
    "Choose the folder of this PDF",
    () => chooseAccess("directory"),
    "mttPrimary"
  );
  panel.append(
    text,
    error,
    dirButton,
    addButton("Choose only this PDF", () => chooseAccess("file")),
    addButton("Not now", () => {
      if (session) session.dismissed = true;
      hidePanel();
    })
  );
  document.body.append(panel);
  ui = { status, panel, error, dirButton };
  render();
}

function showPanel(error = "") {
  if (!ui) return;
  ui.error.textContent = error;
  // a folder can only be matched when the path of the PDF is known
  ui.dirButton.hidden = !getLocalUrl();
  ui.dirButton.style.display = getLocalUrl() ? "" : "none";
  ui.panel.hidden = false;
}

function hidePanel() {
  if (ui) ui.panel.hidden = true;
}

function render() {
  if (!ui) return;
  const status = session?.status || "off";
  const label = {
    off: msg("Auto Save Off"),
    on: session?.savedHash ? msg("Saved") : msg("Auto Save On"),
    saving: msg("Saving"),
    error: msg("Save failed"),
    conflict: msg("File changed"),
  }[status];
  ui.status.hidden = !session;
  ui.status.dataset.status = status;
  ui.status.textContent = label;
  ui.status.title =
    status === "error"
      ? String(session.error?.message || session.error)
      : status === "conflict"
        ? msg("This PDF was changed by another program")
        : msg("PDF Auto Save");
  if (status !== "off") hidePanel();
}

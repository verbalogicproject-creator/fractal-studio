const { app, BrowserWindow, dialog, ipcMain, Menu, session } = require("electron");
const { fork } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { createReadStream, createWriteStream, existsSync, mkdirSync, realpathSync } = require("node:fs");
const { open, readFile, rename, rm, stat, writeFile } = require("node:fs/promises");
const { basename, dirname, extname, join, resolve } = require("node:path");
const { pipeline } = require("node:stream/promises");
const { parseArgs } = require("node:util");

app.setName("Fractal DAW");
const scriptIndex = process.defaultApp
  ? process.argv.findIndex((arg, index) => index > 0 && resolve(arg) === app.getAppPath())
  : 0;
const args = process.argv.slice(scriptIndex + 1).filter(arg => !/^--(?:inspect|remote-debugging-port)=/.test(arg));
const { values: options } = parseArgs({ args, options: {
  binary: { type: "string" }, assets: { type: "string" }, data: { type: "string" },
  "library-root": { type: "string" }, "stretch-worklet": { type: "string" },
  "music-donor": { type: "string" }, "music-models": { type: "string" },
  backend: { type: "string", default: "pulseaudio" }, promb: { type: "boolean" }, mcp: { type: "boolean" },
} });
const bundled = join(__dirname, "../../runtime");
const packagedBinary = join(bundled, "fractal_project");
if (existsSync(packagedBinary)) {
  options.binary ??= packagedBinary;
  options.assets ??= join(bundled, "composer");
}
const appData = app.getPath("userData");
const data = resolve(options.data ?? join(appData, "projects"));
mkdirSync(data, { recursive: true, mode: 0o700 });
const profile = join(appData, "desktop", createHash("sha256").update(realpathSync(data)).digest("hex"));
mkdirSync(profile, { recursive: true, mode: 0o700 });
app.setPath("userData", profile);
const recentFile = join(data, "desktop-recent.json");
const workspaceFile = join(data, "desktop-workspace.json");
const token = randomUUID();
let child, origin, window, pendingFileAction = false;
let recent = [];

function startComposer() {
  if (!options.binary || !options.assets) throw new Error("Supply --binary and --assets.");
  const args = ["--port", "0", "--data", data, "--backend", options.backend,
    "--kick-curves", "--samples", "--mix-effects", "--space3d", "--fm"];
  for (const name of ["binary", "assets", "library-root", "stretch-worklet", "music-donor", "music-models"]) {
    if (options[name]) args.push(`--${name}`, resolve(options[name]));
  }
  if (options.mcp) args.push("--mcp");
  if (options.promb) args.push("--promb");
  child = fork(join(__dirname, "../../tools/composer-server.mjs"), args, {
    execArgv: [], env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", FRACTAL_DESKTOP_TOKEN: token },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  return new Promise((ready, fail) => {
    const timer = setTimeout(() => fail(new Error("Composer timed out during startup.")), 15000);
    child.once("message", ({ origin }) => {
      clearTimeout(timer);
      if (/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) ready(origin);
      else fail(new Error("Composer returned an invalid local address."));
    });
    child.once("error", error => { clearTimeout(timer); fail(error); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (!origin) fail(new Error(`Composer stopped during startup (${code}).`));
      else if (window && !window.isDestroyed()) {
        dialog.showErrorBox("Fractal DAW", "Composer stopped. Reopen Fractal to recover the last saved project.");
        app.quit();
      }
    });
  });
}

async function request(path, body) {
  const headers = { "X-Fractal-Desktop": token };
  let response;
  if (body === undefined) response = await fetch(origin + path, { headers });
  else {
    headers.Origin = origin;
    response = await fetch(origin + path, { method: "POST", headers, body, duplex: "half" });
  }
  if (!response.ok) throw new Error((await response.json()).message ?? "Composer request failed.");
  return response;
}

async function atomicFile(path, write) {
  const partial = join(dirname(path), `.fractal-${randomUUID()}.tmp`);
  try {
    await write(partial);
    const file = await open(partial, "r+");
    try { await file.sync(); } finally { await file.close(); }
    await rename(partial, path);
  } finally { await rm(partial, { force: true }); }
}

function buildMenu() {
  const action = (name, index) => () => window?.webContents.send("fractal:file-action", name, index);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "File", submenu: [
      { label: "New Project", accelerator: "CmdOrCtrl+N", click: action("new") },
      { label: "Open Project…", accelerator: "CmdOrCtrl+O", click: action("open") },
      { label: "Open Recent", enabled: recent.length > 0, submenu: recent.map((path, index) => ({
        label: basename(path), toolTip: path, click: action("recent", index),
      })) },
      { type: "separator" },
      { label: "Save", accelerator: "CmdOrCtrl+S", click: action("save") },
      { label: "Save As…", accelerator: "CmdOrCtrl+Shift+S", click: action("saveAs") },
      { label: "Export WAV…", click: action("export") },
      { type: "separator" }, { role: "quit" },
    ] },
    { role: "editMenu" },
  ]));
}

async function remember(path) {
  recent = [path, ...recent.filter(item => item !== path)].slice(0, 8);
  try {
    await atomicFile(recentFile, partial => writeFile(partial, JSON.stringify(recent), { flag: "wx", mode: 0o600 }));
  } catch (error) { console.error("Could not store recent projects:", error.code); }
  buildMenu();
}

async function openProject(path) {
  if (!path) return { completed: false };
  const suffix = extname(path).toLowerCase();
  const info = await stat(path);
  if (!info.isFile()) throw new Error("Choose a project file.");
  if (suffix === ".fractal") {
    await (await request("/api/open-bundle", createReadStream(path))).json();
  } else if (suffix === ".json" && info.size <= 4 * 1024 * 1024) {
    await (await request("/api/open", JSON.stringify({ archive: await readFile(path, "utf8") }))).json();
  } else throw new Error("Choose a .fractal project or a session JSON file within the preview size limit.");
  await remember(path);
  return { completed: true };
}

async function saveProject() {
  const { project } = await (await request("/api/state")).json();
  const name = project.name.replace(/[^\p{L}\p{N} ._-]/gu, "_").replace(/^[. ]+|[. ]+$/g, "") || "Composition";
  const { filePath } = await dialog.showSaveDialog(window, {
    defaultPath: join(app.getPath("documents"), name + ".fractal"),
    filters: [{ name: "Fractal project", extensions: ["fractal"] }],
  });
  if (!filePath) return { completed: false };
  const response = await request("/api/bundle");
  await atomicFile(filePath, partial => pipeline(response.body, createWriteStream(partial, { flags: "wx" })));
  await remember(filePath);
  return { completed: true };
}

async function exportWav(range) {
  if (range !== undefined && (!range || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end))) {
    throw new Error("Invalid export range.");
  }
  const { filePath } = await dialog.showSaveDialog(window, {
    defaultPath: range ? "Fractal-range.wav" : "Fractal-composition.wav",
    filters: [{ name: "WAV audio", extensions: ["wav"] }],
  });
  if (!filePath) return { completed: false };
  const { url } = await (await request("/api/export", JSON.stringify({ range }))).json();
  if (!/^\/export\/export-(?:range-)?[a-f0-9-]+\.wav$/.test(url)) throw new Error("Invalid render response.");
  const response = await request(url);
  await atomicFile(filePath, partial => pipeline(response.body, createWriteStream(partial, { flags: "wx" })));
  return { completed: true };
}

function requireRenderer(event) {
  if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== origin + "/") {
    throw new Error("Invalid desktop action origin.");
  }
}

function registerFileActions() {
  let saveLayout = Promise.resolve();
  ipcMain.handle("fractal:load-workspace", async event => {
    requireRenderer(event);
    try {
      if ((await stat(workspaceFile)).size > 16384) return null;
      return JSON.parse(await readFile(workspaceFile, "utf8"));
    } catch { return null; }
  });
  ipcMain.handle("fractal:save-workspace", async (event, layout) => {
    requireRenderer(event);
    if (!layout || typeof layout !== "object" || layout.version !== 1) throw new Error("Invalid workspace layout.");
    const contents = JSON.stringify(layout);
    if (Buffer.byteLength(contents) > 16384) throw new Error("Workspace layout is too large.");
    const write = saveLayout.then(() => atomicFile(workspaceFile, partial => writeFile(partial, contents, { flag: "wx", mode: 0o600 })));
    saveLayout = write.catch(() => {});
    await write;
  });
  const handle = (name, perform) => ipcMain.handle(`fractal:${name}`, async (event, input) => {
    requireRenderer(event);
    if (pendingFileAction) return { completed: false };
    pendingFileAction = true;
    try { return await perform(input); } finally { pendingFileAction = false; }
  });
  handle("open-project", async () => {
    const { filePaths } = await dialog.showOpenDialog(window, {
      properties: ["openFile"], filters: [{ name: "Fractal project", extensions: ["fractal", "json"] }],
    });
    return openProject(filePaths[0]);
  });
  handle("open-recent", async index => {
    if (!Number.isInteger(index) || !recent[index]) throw new Error("Recent project unavailable.");
    return openProject(recent[index]);
  });
  handle("save-project", saveProject);
  handle("export-wav", exportWav);
  handle("relink-wav", async () => {
    const { filePaths } = await dialog.showOpenDialog(window, {
      properties: ["openFile"], filters: [{ name: "WAV audio", extensions: ["wav"] }],
    });
    if (!filePaths[0]) return { completed: false };
    const info = await stat(filePaths[0]);
    if (!info.isFile()) throw new Error("Choose a WAV file.");
    await (await request("/api/relink", createReadStream(filePaths[0]))).json();
    return { completed: true };
  });
}

async function launch() {
  try {
    const paths = JSON.parse(await readFile(recentFile, "utf8"));
    if (Array.isArray(paths)) recent = paths.filter(path => typeof path === "string").slice(0, 8);
  } catch (error) { if (error.code !== "ENOENT") console.error("Could not load recent projects:", error.code); }
  origin = await startComposer();
  const desktopSession = session.fromPartition("fractal-desktop");
  desktopSession.setPermissionRequestHandler((_contents, _permission, decide) => decide(false));
  desktopSession.setPermissionCheckHandler(() => false);
  desktopSession.webRequest.onBeforeRequest((details, decide) => {
    const url = new URL(details.url);
    decide({ cancel: !["blob:", "data:"].includes(url.protocol) && url.origin !== origin });
  });
  desktopSession.webRequest.onBeforeSendHeaders({ urls: [origin + "/*"] }, ({ requestHeaders }, decide) => {
    decide({ requestHeaders: { ...requestHeaders, "X-Fractal-Desktop": token } });
  });
  window = new BrowserWindow({
    width: 1440, height: 940, minWidth: 800, minHeight: 580, backgroundColor: "#192025",
    webPreferences: { session: desktopSession, preload: join(__dirname, "preload.cjs"),
      contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("will-frame-navigate", (event) => event.preventDefault());
  buildMenu();
  registerFileActions();
  await window.loadURL(origin + "/");
}

app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => {
  if (child?.connected) child.disconnect();
  child?.kill("SIGTERM");
});
if (app.requestSingleInstanceLock()) {
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.whenReady().then(launch).catch(error => {
    dialog.showErrorBox("Fractal DAW", error.message);
    app.quit();
  });
} else app.quit();

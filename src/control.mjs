import { createServer } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  readFileSync,
  appendFileSync,
  statSync,
  mkdirSync,
  chmodSync,
  lstatSync,
  unlinkSync,
  writeFileSync,
  renameSync,
  existsSync,
  copyFileSync,
  constants,
  readdirSync, rmSync, openSync, fstatSync, readSync, ftruncateSync, writeSync, closeSync,
} from "node:fs";
import { totalmem } from "node:os";
import { deviceReserve } from "./resources.mjs";
import { dirname, join } from "node:path";
import { connect } from "node:net";
import { defaults, validate, migrateSettings, validBundleID, PolicyError } from "./policy.mjs";

export function configEnvelope(settings, apps) {
  if (!Array.isArray(apps) || apps.length > 100 ||
      apps.some(id => !validBundleID(id) && (typeof id !== "string" || !/^[a-zA-Z0-9.-]{1,240}$/.test(id))))
    throw new PolicyError(400, "Invalid application list");
  return { schema: 1, settings, associatedApps: [...new Set(apps)] };
}

export function validateEnvelope(input, total = totalmem()) {
  if (Buffer.byteLength(input) > 65536) throw new PolicyError(413, "Configuration exceeds 64 KiB");
  const value = JSON.parse(input);
  if (!value || value.schema !== 1 || !value.settings || Object.keys(value).some(key =>
    !["schema", "settings", "associatedApps"].includes(key)))
    throw new PolicyError(400, "Unsupported configuration file");
  const settings = migrateSettings(value.settings);
  // Only portable policy is imported. Profiles, secrets and local hardware
  // readings never cross machines. Keep custom reserves within physical RAM.
  if (settings.reserveGiB * 1024 ** 3 >= total * 0.5) settings.reserveGiB = deviceReserve(total);
  return configEnvelope(settings, value.associatedApps);
}

export function settingsStore(dir, autocomplete = defaults().autocomplete, initial = defaults()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "settings.json");
  let config = existsSync(path)
    ? migrateSettings(JSON.parse(readFileSync(path, "utf8")))
    : validate({ ...initial, autocomplete });
  const store = {
    get: () => config,
    save(value) {
      validate(value);
      if (existsSync(path))
        copyFileSync(path, path + "." + process.hrtime.bigint() + ".bak", constants.COPYFILE_EXCL);
      const tmp = path + "." + randomUUID() + ".tmp";
      writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
      config = value;
      try { rotatePrivateBackups(dir, /^settings\.json\.\d+\.bak$/, 10, { keepOldest: true }); }
      catch { /* Rotation cannot invalidate a successfully written setting. */ }
    },
  };
  if (existsSync(path) && !JSON.parse(readFileSync(path, "utf8")).workMode) store.save(config);
  return store;
}

export function rotatePrivateBackups(dir, pattern, retain, { preserve = [], keepOldest = false, marker } = {}) {
  const items = readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (!pattern.test(entry.name) || (marker ? !entry.isDirectory() : !entry.isFile())) return [];
    const path = join(dir, entry.name);
    if (marker && !existsSync(join(path, marker))) return [];
    return [{ path, at: statSync(path).mtimeMs }];
  }).sort((a, b) => a.at - b.at || a.path.localeCompare(b.path));
  const keep = new Set([...preserve, ...items.slice(-retain).map(item => item.path)]);
  if (keepOldest && items.length) keep.add(items[0].path);
  for (const { path } of items) {
    if (keep.has(path)) continue;
    if (marker) rmSync(path, { recursive: true });
    else unlinkSync(path);
  }
}

export function trimProcessLog(path, limit = 2 * 1024 ** 2) {
  let fd;
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size <= limit) return;
    fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
    const current = fstatSync(fd);
    if (!current.isFile() || current.ino !== info.ino || current.size <= limit) return;
    const tail = Buffer.alloc(limit / 4);
    const count = readSync(fd, tail, 0, tail.length, current.size - tail.length);
    const line = tail.subarray(0, count).indexOf(10) + 1;
    // launchd keeps this file open for append. Keep its inode across trimming.
    ftruncateSync(fd, 0);
    writeSync(fd, tail, line, count - line, 0);
  } catch { /* Logs are optional. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

export async function controlServer(socket, api) {
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  if (existsSync(socket)) {
    if (!lstatSync(socket).isSocket()) throw new Error("Control path occupied");
    const live = await new Promise((resolve, reject) => {
      const s = connect(socket);
      s.once("connect", () => {
        s.destroy();
        resolve(true);
      });
      s.once("error", (e) => (e.code === "ECONNREFUSED" ? resolve(false) : reject(e)));
    });
    if (live) throw new Error("Scheduler already running");
    unlinkSync(socket);
  }
  const server = createServer(async (req, res) => {
    try {
      if (req.headers.origin) throw new PolicyError(403, "Browser management access disabled");
      let data = "";
      for await (const chunk of req) {
        if (data.length + chunk.length > 65536) throw new PolicyError(413, "Settings too large");
        data += chunk;
      }
      const body = data ? JSON.parse(data) : {};
      const fn = api[req.method + " " + req.url];
      if (typeof fn !== "function") throw new PolicyError(404, "Unknown control operation");
      const out = await fn(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(e.status ?? 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  chmodSync(socket, 0o600);
  return server;
}

export function activityLog(dir) {
  const path = join(dir, "activity.jsonl");
  const limit = 512 * 1024;
  let size = existsSync(path) ? statSync(path).size : 0;
  return {
    previous: () => [path + ".1", path].flatMap(file =>
      existsSync(file) && statSync(file).size <= 2 * limit
        ? readFileSync(file, "utf8")
            .trim()
            .split("\n")
            .slice(-120)
            .flatMap((line) => {
              try {
                return [JSON.parse(line)];
              } catch {
                return [];
              }
            })
        : []).slice(-120),
    write(line) {
      const bytes = Buffer.byteLength(line) + 1;
      if (bytes > limit / 4) return;
      if (size + bytes > limit) {
        renameSync(path, path + ".1");
        size = 0;
      }
      appendFileSync(path, line + "\n", { mode: 0o600 });
      size += bytes;
    },
    clear() {
      for (const f of [path, path + ".1"]) if (existsSync(f)) unlinkSync(f);
      size = 0;
    },
  };
}

// One atomic marker spans the cases where the gateway exits mid-load. It does
// not include any input, output, credentials or runtime paths.
export function allocationGuard(dir) {
  const path = join(dir, "pending-allocation.json");
  return {
    read() {
      try {
        if (statSync(path).size > 4096) return { corrupt: true };
        const row = JSON.parse(readFileSync(path, "utf8"));
        if (typeof row.name === "string" && row.name.length <= 256) return row;
        return { corrupt: true };
      } catch (error) {
        if (error.code !== "ENOENT") return { corrupt: true };
      }
    },
    mark(row) {
      const tmp = path + "." + process.pid + ".tmp";
      writeFileSync(tmp, JSON.stringify(row), { mode: 0o600 });
      renameSync(tmp, path);
    },
    clear() {
      try { unlinkSync(path); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    },
  };
}

export function callerRegistry(dir) {
  const file = join(dir, "local-callers.json");
  const tokens = new Map();
  const digest = token => createHash("sha256").update(token).digest("hex");
  try {
    if (statSync(file).size <= 64 * 1024) {
      const entries = JSON.parse(readFileSync(file, "utf8"));
      for (const [app, hash] of Object.entries(entries))
        if (validBundleID(app) && /^[a-f0-9]{64}$/u.test(hash)) tokens.set(app, hash);
    }
  } catch { /* Start without registered callers. */ }
  function save(updated) {
    const tmp = file + "." + randomUUID() + ".tmp";
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(updated)), { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
    tokens.clear();
    for (const [app, hash] of updated) tokens.set(app, hash);
  }
  return {
    identify(token) {
      if (typeof token !== "string" || !/^ors_[\w-]{32}$/u.test(token)) return undefined;
      const hash = digest(token);
      return [...tokens].find(([, value]) => value === hash)?.[0];
    },
    create(app) {
      if (!validBundleID(app) || (!tokens.has(app) && tokens.size >= 100))
        throw new PolicyError(400, "Invalid application identifier");
      const token = "ors_" + randomBytes(24).toString("base64url");
      save(new Map(tokens).set(app, digest(token)));
      return token;
    },
    remove(app) {
      if (!validBundleID(app)) throw new PolicyError(400, "Invalid application identifier");
      const updated = new Map(tokens);
      updated.delete(app);
      save(updated);
    },
  };
}

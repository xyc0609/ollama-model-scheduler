import { createServer } from "node:http";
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
} from "node:fs";
import { dirname, join } from "node:path";
import { connect } from "node:net";
import { defaults, validate, migrateSettings, PolicyError } from "./policy.mjs";

export function settingsStore(dir, autocomplete = defaults().autocomplete) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "settings.json");
  let config = existsSync(path)
    ? migrateSettings(JSON.parse(readFileSync(path, "utf8")))
    : validate({ ...defaults(), autocomplete });
  const store = {
    get: () => config,
    save(value) {
      validate(value);
      if (existsSync(path))
        copyFileSync(path, path + "." + process.hrtime.bigint() + ".bak", constants.COPYFILE_EXCL);
      const tmp = path + "." + process.pid + ".tmp";
      writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, path);
      config = value;
    },
  };
  if (existsSync(path) && !JSON.parse(readFileSync(path, "utf8")).workMode) store.save(config);
  return store;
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
  let size = existsSync(path) ? statSync(path).size : 0;
  return {
    previous: () =>
      existsSync(path)
        ? readFileSync(path, "utf8")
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
        : [],
    write(line) {
      if (size > 512 * 1024) {
        renameSync(path, path + ".1");
        size = 0;
      }
      appendFileSync(path, line + "\n", { mode: 0o600 });
      size += Buffer.byteLength(line) + 1;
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
        if (statSync(path).size > 4096) return;
        const row = JSON.parse(readFileSync(path, "utf8"));
        if (typeof row.name === "string" && row.name.length <= 256) return row;
      } catch { /* A fresh profile has no interrupted allocation. */ }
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

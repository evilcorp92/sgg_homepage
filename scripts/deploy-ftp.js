import * as ftp from "basic-ftp";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CACHE_FILE = path.resolve(__dirname, "../.deploy-manifest.json");
const REMOTE_MANIFEST_PATH = "/.deploy-manifest.json";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getFileHash(filePath) {
  const content = fs.readFileSync(filePath);
  return crypto.createHash("md5").update(content).digest("hex");
}

function getRetryOptions() {
  return {
    connectTimeoutMs: parseInt(process.env.FTP_CONNECT_TIMEOUT_MS || "30000", 10),
    transferTimeoutMs: parseInt(process.env.FTP_TIMEOUT_MS || "60000", 10),
    maxRetries: parseInt(process.env.FTP_CONNECT_RETRIES || "5", 10),
    operationMaxRetries: parseInt(process.env.FTP_OPERATION_RETRIES || "3", 10),
    retryBaseDelayMs: parseInt(process.env.FTP_RETRY_DELAY_MS || "5000", 10),
    operationRetryDelayMs: parseInt(process.env.FTP_OPERATION_RETRY_DELAY_MS || "2000", 10),
    verbose: process.env.FTP_VERBOSE === "true"
  };
}

export async function connectWithRetry(ftpConfig, opts = {}) {
  const defaults = getRetryOptions();
  const maxRetries = opts.maxRetries ?? defaults.maxRetries;
  const connectTimeoutMs = opts.connectTimeoutMs ?? defaults.connectTimeoutMs;
  const transferTimeoutMs = opts.transferTimeoutMs ?? defaults.transferTimeoutMs;
  const retryBaseDelayMs = opts.retryBaseDelayMs ?? defaults.retryBaseDelayMs;
  const verbose = opts.verbose ?? defaults.verbose;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const client = new ftp.Client(connectTimeoutMs);
    client.ftp.verbose = verbose;
    try {
      console.log(`Connecting to FTP server ${ftpConfig.host} (attempt ${attempt}/${maxRetries})...`);
      await client.access(ftpConfig);
      client.ftp.timeout = transferTimeoutMs;
      console.log("Connected successfully!");
      return client;
    } catch (err) {
      try { client.close(); } catch {}
      // Fail fast on authentication errors to avoid fail2ban/IP lockout
      if (err?.code === 530 || err?.code === 532) {
        throw err;
      }
      if (attempt === maxRetries) {
        throw err;
      }
      const delayMs = Math.min(retryBaseDelayMs * attempt, 30000);
      console.warn(`[Connect Retry ${attempt}/${maxRetries}] Connection failed (${err.message}). Retrying in ${(delayMs / 1000).toFixed(1)}s...`);
      await sleep(delayMs);
    }
  }
}

async function reconnectClient(clientRef, ftpConfig, opts = {}) {
  try { clientRef.client?.close(); } catch {}
  clientRef.client = await connectWithRetry(ftpConfig, opts);
}

export async function downloadManifestWithRetry(clientRef, ftpConfig, cacheFile, remotePath, opts = {}) {
  const defaults = getRetryOptions();
  const maxRetries = opts.operationMaxRetries ?? defaults.operationMaxRetries;
  const operationRetryDelayMs = opts.operationRetryDelayMs ?? defaults.operationRetryDelayMs;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      if (!clientRef.client || clientRef.client.closed) {
        await reconnectClient(clientRef, ftpConfig, opts);
      }
      await clientRef.client.downloadTo(cacheFile, remotePath);
      return true;
    } catch (err) {
      try {
        if (fs.existsSync(cacheFile)) fs.unlinkSync(cacheFile);
      } catch {}
      if (err?.code === 550) {
        return false;
      }
      if (attempt === maxRetries) {
        throw err;
      }
      const delayMs = operationRetryDelayMs * attempt;
      console.warn(`[Manifest Retry ${attempt}/${maxRetries}] Retrying manifest download after error: ${err.message}`);
      await sleep(delayMs);
      await reconnectClient(clientRef, ftpConfig, opts);
    }
  }
}

export async function uploadWithRetry(clientRef, ftpConfig, fullPath, remoteDir, fileName, opts = {}) {
  const defaults = getRetryOptions();
  const maxRetries = opts.operationMaxRetries ?? defaults.operationMaxRetries;
  const operationRetryDelayMs = opts.operationRetryDelayMs ?? defaults.operationRetryDelayMs;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      if (!clientRef.client || clientRef.client.closed) {
        await reconnectClient(clientRef, ftpConfig, opts);
      }
      if (remoteDir && remoteDir !== "." && remoteDir !== "/") {
        await clientRef.client.ensureDir(remoteDir.startsWith("/") ? remoteDir : "/" + remoteDir);
      } else {
        await clientRef.client.cd("/");
      }
      await clientRef.client.uploadFrom(fullPath, fileName);
      return;
    } catch (err) {
      if (attempt === maxRetries) {
        throw err;
      }
      const delayMs = operationRetryDelayMs * attempt;
      console.warn(`[Upload Retry ${attempt}/${maxRetries}] Retrying upload of ${fileName} after error: ${err.message}`);
      await sleep(delayMs);
      await reconnectClient(clientRef, ftpConfig, opts);
    }
  }
}

// Load .env file if present
const envFile = path.resolve(__dirname, "../.env");
if (fs.existsSync(envFile)) {
  const envContent = fs.readFileSync(envFile, "utf8");
  for (const line of envContent.split("\n")) {
    const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
    if (match) {
      const key = match[1];
      let value = match[2] || "";
      if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
      if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
      if (!process.env[key]) process.env[key] = value.trim();
    }
  }
}

async function deploy() {
  const distPath = path.resolve(__dirname, "../dist");
  if (!fs.existsSync(distPath)) {
    console.error("dist/ folder does not exist. Run build first.");
    process.exit(1);
  }

  const ftpConfig = {
    host: process.env.FTP_SERVER,
    port: parseInt(process.env.FTP_PORT || "21", 10),
    user: process.env.FTP_USERNAME,
    password: process.env.FTP_PASSWORD,
    secure: false
  };

  if (!ftpConfig.host || !ftpConfig.user || !ftpConfig.password) {
    console.error("FTP configuration error: FTP_SERVER, FTP_USERNAME, and FTP_PASSWORD must be defined (via .env file or environment variables).");
    process.exit(1);
  }

  const retryOpts = getRetryOptions();
  let manifest = {};
  const clientRef = { client: null };

  try {
    clientRef.client = await connectWithRetry(ftpConfig, retryOpts);

    // 1. Try to load manifest (locally or download from remote server)
    if (fs.existsSync(CACHE_FILE)) {
      try {
        manifest = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
      } catch (e) {
        manifest = {};
      }
    } else {
      // Download remote manifest from FTP server if available (e.g. in GitHub Actions runner)
      try {
        const downloaded = await downloadManifestWithRetry(
          clientRef,
          ftpConfig,
          CACHE_FILE,
          REMOTE_MANIFEST_PATH,
          retryOpts
        );
        if (downloaded && fs.existsSync(CACHE_FILE)) {
          manifest = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
          console.log(`Loaded remote manifest (${Object.keys(manifest).length} cached files).`);
        } else {
          console.log("No previous deployment manifest found. Performing full initial deployment.");
          manifest = {};
        }
      } catch (e) {
        console.warn("Could not download remote manifest:", e.message);
        console.log("No previous deployment manifest found. Performing full initial deployment.");
        manifest = {};
      }
    }

    // 2. Find all generated files and check which ones changed
    const allFiles = [];
    function scan(dir, rel = "") {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(dir, e.name);
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          scan(full, r);
        } else {
          allFiles.push({ fullPath: full, relPath: r, size: fs.statSync(full).size });
        }
      }
    }
    scan(distPath);

    const changedFiles = [];
    const newManifest = {};

    for (const f of allFiles) {
      const hash = getFileHash(f.fullPath);
      newManifest[f.relPath] = hash;
      if (manifest[f.relPath] !== hash) {
        changedFiles.push(f);
      }
    }

    if (changedFiles.length === 0) {
      console.log("No changes detected. Everything is already up to date on server!");
      return;
    }

    console.log(`Found ${changedFiles.length} changed / new files to upload (out of ${allFiles.length} total files).`);

    let uploaded = 0;
    let totalBytes = 0;

    for (const file of changedFiles) {
      const remoteDir = path.dirname(file.relPath);
      const fileName = path.basename(file.relPath);

      await uploadWithRetry(clientRef, ftpConfig, file.fullPath, remoteDir, fileName, retryOpts);
      uploaded++;
      totalBytes += file.size;
      manifest[file.relPath] = newManifest[file.relPath];

      console.log(`[${uploaded}/${changedFiles.length}] Uploaded: ${file.relPath} (${(file.size / 1024).toFixed(1)} KB)`);
    }

    // 3. Save updated manifest locally and upload it to the FTP server
    fs.writeFileSync(CACHE_FILE, JSON.stringify(manifest, null, 2));
    try {
      await uploadWithRetry(clientRef, ftpConfig, CACHE_FILE, "/", ".deploy-manifest.json", retryOpts);
      console.log("Uploaded updated deployment manifest to server.");
    } catch (err) {
      console.warn("Could not save remote manifest:", err.message);
    }

    console.log(`\n=== Deployment completed! Uploaded ${uploaded} files (${(totalBytes / 1024 / 1024).toFixed(2)} MB). ===`);

  } catch (err) {
    console.error("FTP deployment error:", err);
    if (fs.existsSync(CACHE_FILE)) {
      try {
        fs.writeFileSync(CACHE_FILE, JSON.stringify(manifest, null, 2));
      } catch (e) {}
    }
    process.exit(1);
  } finally {
    try { clientRef.client?.close(); } catch {}
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  deploy();
}

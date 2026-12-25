const fsPromises = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");
const zlib = require("node:zlib");
const { acceptsGzip } = require("./sessions-response");

const gzip = promisify(zlib.gzip);
const STATIC_RUNTIME_HTML_CACHE_MAX = 8;
const STATIC_COMPRESSION_MAX_BYTES = 8 * 1024 * 1024;
const staticRuntimeHtmlCache = new Map();
const RUNTIME_CONFIG_HEAD_SNIPPET =
  "$&\n<script>window.__TOKENTRACKER_RUNTIME_CONFIG__={configurationError:\"runtime_config_unavailable\"};</script>\n<script src=\"/api/runtime-config.js\"></script>";

function statSignatureKey(filePath, stat) {
  return `${filePath}\0${stat.dev}\0${stat.ino}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}`;
}

async function runtimeHtmlAsset(filePath, stat, handle) {
  const key = statSignatureKey(filePath, stat);
  let entry = staticRuntimeHtmlCache.get(key);
  if (entry) {
    staticRuntimeHtmlCache.delete(key);
    staticRuntimeHtmlCache.set(key, entry);
    return entry;
  }
  const source = await handle.readFile("utf8");
  const injected = source.replace(/<head(?:\s[^>]*)?>/i, RUNTIME_CONFIG_HEAD_SNIPPET);
  entry = {
    identity: Buffer.from(injected, "utf8"),
    gzip: null,
  };
  staticRuntimeHtmlCache.set(key, entry);
  while (staticRuntimeHtmlCache.size > STATIC_RUNTIME_HTML_CACHE_MAX) {
    staticRuntimeHtmlCache.delete(staticRuntimeHtmlCache.keys().next().value);
  }
  return entry;
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".xml": "application/xml",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

/**
 * Serve a static file from baseDir. Returns true if served, false otherwise.
 * For SPA: caller should fall back to index.html when this returns false.
 */
async function serveStaticFile(baseDir, pathname, res, { localRuntimeConfig = false, acceptEncoding = "" } = {}) {
  const safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(baseDir, safePath);

  // prevent directory traversal
  if (!filePath.startsWith(baseDir)) return false;

  // Watch for the client going away from the start: if the browser cancels the
  // request during the awaits below, "close" fires before the stream exists and
  // a listener added later never runs, leaking the FileHandle (fatal on Node 25+).
  let clientGone = res.destroyed;
  let stream = null;
  res.once("close", () => {
    clientGone = true;
    if (stream) stream.destroy();
  });

  let handle;
  try {
    handle = await fsPromises.open(filePath, "r");
    let stat = await handle.stat();
    if (!stat.isFile()) return false;
    if (clientGone) return true; // finally closes the handle

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    const isHtml = ext === ".html";

    if (isHtml && localRuntimeConfig && path.basename(filePath) === "index.html") {
      const entry = await runtimeHtmlAsset(filePath, stat, handle);
      if (clientGone) return true;
      if (
        acceptsGzip(acceptEncoding) &&
        entry.identity.length > 1024 &&
        entry.identity.length <= STATIC_COMPRESSION_MAX_BYTES
      ) {
        let compressed = entry.gzip;
        if (!compressed) {
          try {
            compressed = await gzip(entry.identity);
            entry.gzip = compressed;
          } catch (error) {
            console.warn("[static-server] gzip failed, serving identity:", error?.message || error);
          }
        }
        if (clientGone) return true;
        if (compressed) {
          res.writeHead(200, {
            "Content-Type": contentType,
            "Content-Length": compressed.length,
            "Content-Encoding": "gzip",
            "Vary": "Accept-Encoding",
            "Cache-Control": "no-store",
          });
          res.end(compressed);
          return true;
        }
      }
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": entry.identity.length,
        "Vary": "Accept-Encoding",
        "Cache-Control": "no-store",
      });
      res.end(entry.identity);
      return true;
    }

    const isAchievement = pathname.startsWith("/achievements/");
    // Pet atlases keep a stable filename but their pixels change whenever the
    // artwork is corrected. An immutable year-long cache pinned the old sprite
    // in the pet WebView2 profile, so a fixed atlas never reached the desktop
    // pet. Revalidate these instead.
    const isPetAsset = pathname.startsWith("/pets/");
    // Build-time gzip avoids spending CPU on every page navigation. Only
    // generated JS/CSS assets use sidecars; HTML runtime injection and images
    // keep their existing representation and cache policies.
    const compressible = pathname.startsWith("/assets/") && [".js", ".css"].includes(ext);
    let compressed = false;
    if (compressible && acceptsGzip(acceptEncoding)) {
      let gzipHandle;
      try {
        gzipHandle = await fsPromises.open(`${filePath}.gz`, "r");
        const gzipStat = await gzipHandle.stat();
        if (gzipStat.isFile()) {
          await handle.close();
          handle = gzipHandle;
          gzipHandle = null;
          stat = gzipStat;
          compressed = true;
        }
      } catch { /* older builds still serve the original asset */ }
      finally { if (gzipHandle) await gzipHandle.close(); }
    }
    if (clientGone) return true;
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": stat.size,
      "Cache-Control": (isHtml || isAchievement || isPetAsset) ? "no-cache" : "public, max-age=31536000, immutable",
      ...(compressible ? { Vary: "Accept-Encoding" } : {}),
      ...(compressed ? { "Content-Encoding": "gzip" } : {}),
    });

    stream = handle.createReadStream();
    handle = null; // The stream owns and closes this descriptor.
    stream.on("error", (error) => res.destroy(error));
    stream.pipe(res);
    return true;
  } catch (_e) {
    return false;
  } finally {
    if (handle) await handle.close();
  }
}

module.exports = { serveStaticFile };

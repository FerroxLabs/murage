// The release pages of the updater, served on loopback from files on disk. The signed list of rings can not be made here, so it answers 404
// and the app takes its older way: "which release is latest", then latest.yml and the installer of that release.
import { createServer } from "node:https";
import { appendFileSync, createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
export async function startFeed({ pfx, passphrase, files, version, log, port = 8443 }) {
  const base = "/FerroxLabs/murage-releases/releases", tag = `v${version}`, sent = { installer: 0 };
  const server = createServer({ pfx: readFileSync(pfx), passphrase }, (req, res) => {
    const path = new URL(req.url, "https://x").pathname, host = req.headers.host?.split(":")[0];
    const note = (status, more = "") => appendFileSync(log, `${new Date().toISOString()} ${status} ${req.method} ${host}${path} ${req.headers.range ?? ""} ${more}\n`);
    const text = (type, body) => { note(200); res.setHeader("content-type", type); res.end(body); };
    if (host === "github.com" && path === `${base}.atom`) return text("application/atom+xml", `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Murage ${version}</title><link rel="alternate" type="text/html" href="https://github.com${base}/tag/${tag}"/><content type="html">Update proof.</content></entry></feed>`);
    if (host === "github.com" && path === `${base}/latest`) return text("application/json", JSON.stringify({ tag_name: tag }));
    const at = host === "github.com" && path.match(/\/releases\/download\/(v\d+\.\d+\.\d+)\/([\w.-]+)$/), file = at && join(files, at[1], at[2]);
    if (!file || !existsSync(file)) { note(404); res.statusCode = 404; return res.end(); }
    const size = statSync(file).size, range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? ""), start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end) { note(416); res.statusCode = 416; return res.end(); }
    res.writeHead(range ? 206 : 200, { "content-type": "application/octet-stream", "content-length": end - start + 1, "accept-ranges": "bytes", ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}) });
    note(range ? 206 : 200, `${end - start + 1} bytes`); if (at[2] === `Murage-${version}-setup.exe`) sent.installer += end - start + 1;
    createReadStream(file, { start, end }).on("error", () => res.destroy()).pipe(res);
  });
  await new Promise((ok, bad) => { server.once("error", bad); server.listen(port, "127.0.0.1", ok); });
  return { sent, switches: [`--host-resolver-rules=${["github.com", "api.github.com", "raw.githubusercontent.com"].map(h => `MAP ${h} 127.0.0.1:${port}`).join(",")}`], close: () => { server.closeAllConnections(); server.close(); } };
}

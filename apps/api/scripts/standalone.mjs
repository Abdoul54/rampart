/* global process, console */
// Copy the built API and exactly the files it loads at runtime into <out>.
//
//   node scripts/standalone.mjs <out>      (after `pnpm build`)
//
// Like Next's `output: "standalone"`, the file list comes from tracing the
// bundle's imports (@vercel/nft), not from package.json: `pnpm deploy --prod`
// also copies optional peers that pnpm linked in the workspace (better-auth
// declares next, react, drizzle-kit…), about 450 MB the API never loads.
// Native addons (better-sqlite3's .node file) are traced too.
import { cpSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeFileTrace } from "@vercel/nft";

const apiDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(apiDir, "../..");
const out = resolve(process.argv[2] ?? "");
if (!process.argv[2]) {
  console.error("usage: node scripts/standalone.mjs <out>");
  process.exit(2);
}

const entries = ["index.mjs", "reset-password.mjs", "backup.mjs", "rotate-identity.mjs"].map((f) => join(apiDir, "dist", f));
const { fileList, warnings } = await nodeFileTrace(entries, { base: root, processCwd: apiDir });
// Parse noise from non-JS files packages ship (licenses, .proto) is expected.
for (const w of warnings) if (!/Failed to resolve dependency|Failed to parse/.test(String(w))) console.warn(`[standalone] ${w}`);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
let bytes = 0;
let links = 0;
for (const rel of [...fileList].sort()) {
  const src = join(root, rel);
  const dest = join(out, rel);
  mkdirSync(dirname(dest), { recursive: true });
  const st = lstatSync(src);
  if (st.isSymbolicLink()) {
    // pnpm layout: node_modules/<name> -> .pnpm/<pkg>/node_modules/<name> (relative links, kept as is).
    symlinkSync(readlinkSync(src), dest);
    links++;
  } else if (st.isFile()) {
    copyFileSync(src, dest);
    bytes += st.size;
  } else if (st.isDirectory()) {
    mkdirSync(dest, { recursive: true });
  }
}
// Migrations and sourcemaps sit next to the bundle (not imported, so not traced).
cpSync(join(apiDir, "dist"), join(out, relative(root, join(apiDir, "dist"))), { recursive: true });
// ESM: the bundle's package scope must say "type": "module".
const pkg = JSON.parse(readFileSync(join(apiDir, "package.json"), "utf8"));
writeFileSync(join(out, relative(root, apiDir), "package.json"), `${JSON.stringify({ name: pkg.name, version: pkg.version, license: pkg.license, private: true, type: "module" }, null, 2)}\n`);
console.log(`[standalone] ${fileList.size - links} files and ${links} links, ${(bytes / 1e6).toFixed(1)} MB → ${out}`);

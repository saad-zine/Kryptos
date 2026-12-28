// Verifies the desktop SPA build is self-contained: every asset referenced by
// dist-desktop/client/index.html must exist on disk. Catches the case where
// the prerender step renders HTML against a different (stale or non-desktop)
// build than the client chunks in the same folder.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const clientDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dist-desktop", "client");
const htmlPath = join(clientDir, "index.html");
if (!existsSync(htmlPath)) {
  console.error(`desktop build check failed: ${htmlPath} is missing`);
  process.exit(1);
}

const html = readFileSync(htmlPath, "utf8");
const refs = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
const missing = refs.filter((ref) => !existsSync(join(clientDir, ref.slice(1))));

if (refs.length === 0) {
  console.error("desktop build check failed: index.html references no /assets/ files");
  process.exit(1);
}
if (missing.length > 0) {
  console.error("desktop build check failed: index.html references missing assets:");
  for (const ref of missing) console.error(`  ${ref}`);
  process.exit(1);
}
if (/<script[^>]+src="\/assets\/[^"]+"/.test(html) === false) {
  console.error("desktop build check failed: index.html has no module entry script");
  process.exit(1);
}

console.log(`desktop build OK: ${refs.length} referenced assets present`);

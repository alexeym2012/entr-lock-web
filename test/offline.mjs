// The offline copy must be complete and every version number the same: node test/offline.mjs
import { existsSync, readFileSync } from "node:fs";

const read = (name) => readFileSync(new URL(`../web/${name}`, import.meta.url), "utf8");
const app = read("app.js"), index = read("index.html"), sw = read("sw.js");
let failures = 0;
const check = (name, ok) => { if (!ok) { failures++; console.log(`FAIL ${name}`); } };

const version = app.match(/APP_VERSION = "([^"]+)"/)[1];
check("sw.js version", sw.includes(`VERSION = "${version}"`));
for (const [name, text] of [["app.js", app], ["index.html", index]]) {
  const used = [...text.matchAll(/\?v=([\d.]+)/g)].map((m) => m[1]);
  check(`${name} ?v=`, used.length > 0 && used.every((v) => v === version));
}

const files = [...sw.match(/const FILES = \[([\s\S]*?)\];/)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
for (const file of files) check(`${file} exists`, file === "./" || existsSync(new URL(`../web/${file}`, import.meta.url)));
// Every local file the saved pages and scripts load is saved too.
for (const file of files.filter((f) => /\.(js|html)$|^\.\/$/.test(f))) {
  const text = read(file === "./" ? "index.html" : file);
  for (const [, raw] of text.matchAll(/(?:\b(?:href|src)=|from )"([^"]+)"/g)) {
    if (/^(https?:|mailto:|#)/.test(raw)) continue;
    const path = raw.replace(/[?#].*$/, "").replace(/^\.\/(?=.)/, "") || "./";
    check(`${file} needs ${path}`, files.includes(path));
  }
}

console.log(failures ? `${failures} FAILED` : `OFFLINE OK (${version}, ${files.length} files)`);
process.exitCode = failures ? 1 : 0;

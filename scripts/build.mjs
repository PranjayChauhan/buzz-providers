import { rolldown } from "rolldown";
import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const srcDir = resolve(root, "src");
const distRoot = resolve(root, "dist");
const outDir = resolve(distRoot, "buzz-providers");

await rm(distRoot, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const bundle = await rolldown({
  input: resolve(srcDir, "index.ts"),
  platform: "browser",
});

try {
  await bundle.write({
    file: resolve(outDir, "plugin.js"),
    format: "esm",
    codeSplitting: false,
    minify: false,
  });
} finally {
  await bundle.close();
}

const code = await readFile(resolve(outDir, "plugin.js"), "utf8");
if (/^\s*import\s/m.test(code)) {
  throw new Error(
    "Built plugin.js contains runtime import statements; Buzz API v1 requires zero runtime imports.",
  );
}

const manifestText = await readFile(
  resolve(srcDir, "manifest.source.json"),
  "utf8",
);
const manifest = JSON.parse(manifestText);
for (const cmd of manifest.host?.commands ?? []) {
  for (const arg of cmd.args ?? []) {
    if (arg.length > 1024) {
      throw new Error(
        `Host command "${cmd.id}" has arg exceeding 1024 chars (${arg.length})`,
      );
    }
  }
}

await copyFile(
  resolve(srcDir, "manifest.source.json"),
  resolve(outDir, "manifest.json"),
);
await copyFile(resolve(srcDir, "README.md"), resolve(outDir, "README.md"));

console.log(`Built unified Buzz Providers plugin cleanly at ${outDir}`);

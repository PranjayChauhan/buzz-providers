import { rolldown } from "rolldown";
import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const srcDir = resolve(root, "src/opencode");
const outDir = resolve(root, "dist/opencode");

await rm(outDir, { recursive: true, force: true });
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
if (!/export\s*\{[^}]*\bapply\b/.test(code) || !/export\s*\{[^}]*\binject\b/.test(code)) {
  // Also allow `export const inject` / `export function apply`
  if (!code.includes("apply") || !code.includes("inject")) {
    throw new Error("Built plugin.js must export inject and apply.");
  }
}

await copyFile(
  resolve(srcDir, "manifest.source.json"),
  resolve(outDir, "manifest.json"),
);
await copyFile(resolve(srcDir, "README.md"), resolve(outDir, "README.md"));

console.log(`Built Buzz OpenCode plugin cleanly at ${outDir}`);

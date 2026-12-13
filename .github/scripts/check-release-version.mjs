#!/usr/bin/env node
// Release gate: plugin/package.json "version" and PLUGIN_VERSION in plugin/server/plugin-version.ts must agree, and
// on a tag push the tag must be "v<version>". Prints what it compared; exits 1 on any mismatch.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const pkgVersion = JSON.parse(readFileSync(`${repo}plugin/package.json`, "utf8")).version;
const versionSource = readFileSync(`${repo}plugin/server/plugin-version.ts`, "utf8");
const match = /export const PLUGIN_VERSION = "([^"]+)";/.exec(versionSource);
const problems = [];

if (!match) problems.push("plugin/server/plugin-version.ts: PLUGIN_VERSION not found");
else if (match[1] !== pkgVersion) {
  problems.push(`plugin/server/plugin-version.ts has ${match[1]}, plugin/package.json has ${pkgVersion}`);
}

const refType = process.env.GITHUB_REF_TYPE ?? "";
const refName = process.env.GITHUB_REF_NAME ?? "";
if (refType === "tag" && refName !== `v${pkgVersion}`) {
  problems.push(`tag ${refName} does not match plugin/package.json version ${pkgVersion} (expected v${pkgVersion})`);
}

console.log(`package.json ${pkgVersion}, PLUGIN_VERSION ${match?.[1] ?? "missing"}, ref ${refType || "-"}:${refName || "-"}`);
for (const problem of problems) console.log(`::error::${problem}`);
process.exit(problems.length === 0 ? 0 : 1);

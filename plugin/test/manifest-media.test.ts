import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PLUGIN_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT = resolve(PLUGIN_ROOT, "..");
const MANIFEST_PATH = join(PLUGIN_ROOT, "paseo-plugin.json");
const PACKAGE_JSON_PATH = join(PLUGIN_ROOT, "package.json");
const DOCS_IMAGES_DIR = join(REPO_ROOT, "docs/images");

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const OVERVIEW_MEDIA = "assets/showcase-desktop-mux.png";

interface PluginManifest {
  icon?: unknown;
  media?: unknown;
}

interface PackageJson {
  files?: unknown;
}

function assertRelativePluginAssetPath(entry: string, label: string): string {
  expect(entry.length, `${label} must be non-empty`).toBeGreaterThan(0);
  expect(entry.startsWith("/"), `${label} (${entry}) must not start with "/"`).toBe(false);
  expect(entry.includes("\\"), `${label} (${entry}) must use forward slashes`).toBe(false);
  expect(/^[a-z][a-z0-9+.-]*:/i.test(entry), `${label} (${entry}) must not be a URL or drive path`).toBe(false);
  const segments = entry.split("/");
  expect(
    segments.every((segment) => segment.length > 0 && segment !== "." && segment !== ".."),
    `${label} (${entry}) must not contain empty, ".", or ".." segments`,
  ).toBe(true);

  const resolved = resolve(PLUGIN_ROOT, entry);
  const rel = relative(PLUGIN_ROOT, resolved);
  expect(rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel), `${label} (${entry}) must stay inside plugin/`).toBe(true);
  return resolved;
}

function assertExistingAssetFile(filePath: string, entry: string, label: string): void {
  expect(existsSync(filePath), `${label} (${entry}) must exist inside plugin/`).toBe(true);
  const realRoot = realpathSync(PLUGIN_ROOT);
  const realFile = realpathSync(filePath);
  const realRel = relative(realRoot, realFile);
  expect(
    realRel.length > 0 && !realRel.startsWith("..") && !isAbsolute(realRel),
    `${label} (${entry}) realpath must stay inside plugin/`,
  ).toBe(true);

  const stat = statSync(realFile);
  expect(stat.isFile(), `${label} (${entry}) must be a regular file`).toBe(true);
  expect(stat.size, `${label} (${entry}) must be non-empty`).toBeGreaterThan(0);

  if (extname(entry).toLowerCase() === ".png") {
    const content = readFileSync(realFile);
    expect(content.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE), `${label} (${entry}) must start with the PNG signature`).toBe(
      true,
    );
  }
}

describe("paseo-plugin.json listing media", () => {
  it("declares valid, existing plugin-relative media and icon assets with the Mux overview first", () => {
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as PluginManifest;

    expect(typeof manifest.icon, "manifest.icon must be a string").toBe("string");
    const icon = manifest.icon as string;
    const iconPath = assertRelativePluginAssetPath(icon, "manifest.icon");
    expect(extname(icon).toLowerCase(), `manifest.icon (${icon}) must be a .png file`).toBe(".png");
    assertExistingAssetFile(iconPath, icon, "manifest.icon");

    expect(Array.isArray(manifest.media), "manifest.media must be an array").toBe(true);
    const media = manifest.media as unknown[];
    expect(media.length, "manifest.media must be non-empty").toBeGreaterThan(0);

    const seen = new Set<string>();
    for (const [index, rawEntry] of media.entries()) {
      const label = `manifest.media[${index}]`;
      expect(typeof rawEntry, `${label} must be a string`).toBe("string");
      const entry = rawEntry as string;

      expect(seen.has(entry), `${label} (${entry}) must not be duplicated`).toBe(false);
      seen.add(entry);

      const resolved = assertRelativePluginAssetPath(entry, label);
      const ext = extname(entry).toLowerCase();
      expect(IMAGE_EXTENSIONS.has(ext), `${label} (${entry}) must have an allowed image extension`).toBe(true);
      assertExistingAssetFile(resolved, entry, label);
    }

    const first = media[0] as string;
    expect(IMAGE_EXTENSIONS.has(extname(first).toLowerCase()), `manifest.media[0] (${first}) must be an image`).toBe(true);
    expect(first, "manifest.media[0] must be the Mux overview screenshot").toBe(OVERVIEW_MEDIA);
  });

  it('includes "assets/" in plugin/package.json files', () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8")) as PackageJson;
    expect(Array.isArray(pkg.files), "plugin/package.json files must be an array").toBe(true);
    expect(pkg.files).toContain("assets/");
  });

  it("keeps no duplicate showcase-*.png files under docs/images/", () => {
    const entries = existsSync(DOCS_IMAGES_DIR) ? readdirSync(DOCS_IMAGES_DIR) : [];
    const duplicates = entries.filter((name) => /^showcase-.*\.png$/i.test(name));
    expect(duplicates).toEqual([]);
  });
});

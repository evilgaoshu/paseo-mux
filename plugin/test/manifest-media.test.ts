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
const ZH_CN_LOCALE = "zh-CN";
const ZH_CN_OVERVIEW_FILE = "OVERVIEW.zh-CN.md";
const ALLOWED_TRANSLATION_FIELDS = new Set(["name", "description", "media"]);

interface PluginManifest {
  icon?: unknown;
  media?: unknown;
  translations?: unknown;
}

interface PackageJson {
  files?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isCanonicalTranslationLocale(tag: string): boolean {
  if (!tag || tag !== tag.trim() || tag === "en") return false;
  if (!/^[a-z]{2,3}(?:-[A-Za-z0-9]+)*$/.test(tag)) return false;
  try {
    const [canonical] = Intl.getCanonicalLocales(tag);
    return canonical === tag;
  } catch {
    return false;
  }
}

function validateRelativePluginAssetPath(entry: string, label: string): string[] {
  const problems: string[] = [];
  if (entry.length === 0) {
    problems.push(`${label} must be non-empty`);
    return problems;
  }
  if (entry.startsWith("/")) {
    problems.push(`${label} (${entry}) must not start with "/"`);
  }
  if (entry.includes("\\")) {
    problems.push(`${label} (${entry}) must use forward slashes`);
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(entry)) {
    problems.push(`${label} (${entry}) must not be a URL or drive path`);
  }
  const segments = entry.split("/");
  if (!segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..")) {
    problems.push(`${label} (${entry}) must not contain empty, ".", or ".." segments`);
  }

  const resolved = resolve(PLUGIN_ROOT, entry);
  const rel = relative(PLUGIN_ROOT, resolved);
  if (!(rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel))) {
    problems.push(`${label} (${entry}) must stay inside plugin/`);
  }
  return problems;
}

function assertRelativePluginAssetPath(entry: string, label: string): string {
  const problems = validateRelativePluginAssetPath(entry, label);
  expect(problems, problems.join("; ")).toEqual([]);
  return resolve(PLUGIN_ROOT, entry);
}

function assertExistingRegularFileInPlugin(filePath: string, entry: string, label: string): string {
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
  return realFile;
}

function assertExistingAssetFile(filePath: string, entry: string, label: string): void {
  const realFile = assertExistingRegularFileInPlugin(filePath, entry, label);

  if (extname(entry).toLowerCase() === ".png") {
    const content = readFileSync(realFile);
    expect(content.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE), `${label} (${entry}) must start with the PNG signature`).toBe(
      true,
    );
  }
}

function validateManifestTranslations(
  translations: unknown,
  defaultMedia: unknown,
  options?: { checkFilesExist?: boolean },
): string[] {
  if (translations === undefined) return [];
  const problems: string[] = [];

  if (!isPlainObject(translations)) {
    return ["manifest.translations must be a plain object"];
  }

  for (const [locale, entry] of Object.entries(translations)) {
    const prefix = `manifest.translations["${locale}"]`;
    if (!isCanonicalTranslationLocale(locale)) {
      problems.push(`${prefix} locale key must be a canonical BCP 47 tag other than "en"`);
    }
    if (!isPlainObject(entry)) {
      problems.push(`${prefix} must be a plain object`);
      continue;
    }

    for (const key of Object.keys(entry)) {
      if (!ALLOWED_TRANSLATION_FIELDS.has(key)) {
        problems.push(`${prefix}.${key} is not an allowed translation field`);
      }
    }

    if (Object.hasOwn(entry, "name")) {
      if (typeof entry.name !== "string" || entry.name.trim().length === 0) {
        problems.push(`${prefix}.name must be a non-empty string`);
      }
    }

    if (Object.hasOwn(entry, "description")) {
      if (typeof entry.description !== "string" || entry.description.trim().length === 0) {
        problems.push(`${prefix}.description must be a non-empty string`);
      }
    }

    if (Object.hasOwn(entry, "media")) {
      if (!Array.isArray(defaultMedia) || defaultMedia.length === 0) {
        problems.push(`${prefix}.media requires non-empty top-level manifest.media`);
      }
      if (!Array.isArray(entry.media)) {
        problems.push(`${prefix}.media must be an array`);
      } else {
        const seen = new Set<string>();
        for (const [index, rawAsset] of entry.media.entries()) {
          const itemLabel = `${prefix}.media[${index}]`;
          if (typeof rawAsset !== "string") {
            problems.push(`${itemLabel} must be a string`);
            continue;
          }
          if (seen.has(rawAsset)) {
            problems.push(`${itemLabel} (${rawAsset}) must not be duplicated`);
          }
          seen.add(rawAsset);

          const pathProblems = validateRelativePluginAssetPath(rawAsset, itemLabel);
          problems.push(...pathProblems);
          if (!IMAGE_EXTENSIONS.has(extname(rawAsset).toLowerCase())) {
            problems.push(`${itemLabel} (${rawAsset}) must have an allowed image extension`);
          }
          if (options?.checkFilesExist && pathProblems.length === 0) {
            const resolved = resolve(PLUGIN_ROOT, rawAsset);
            if (!existsSync(resolved)) {
              problems.push(`${itemLabel} (${rawAsset}) must exist inside plugin/`);
            }
          }
        }
      }
    }
  }

  return problems;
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

describe("paseo-plugin.json listing translations and localized overviews", () => {
  it("self-test: validator accepts valid translations and rejects invalid locales, fields, and values", () => {
    const defaultMedia = [OVERVIEW_MEDIA];

    expect(isCanonicalTranslationLocale("zh-CN")).toBe(true);
    expect(isCanonicalTranslationLocale("ja")).toBe(true);
    expect(isCanonicalTranslationLocale("zh-Hans-CN")).toBe(true);
    expect(isCanonicalTranslationLocale("zh-cn")).toBe(false);
    expect(isCanonicalTranslationLocale("en")).toBe(false);
    expect(isCanonicalTranslationLocale("zh_CN")).toBe(false);
    expect(isCanonicalTranslationLocale("")).toBe(false);
    expect(isCanonicalTranslationLocale("not a tag")).toBe(false);
    expect(isCanonicalTranslationLocale("123")).toBe(false);

    expect(validateManifestTranslations(undefined, defaultMedia)).toEqual([]);
    expect(validateManifestTranslations({ "zh-CN": { description: "中文简介" } }, defaultMedia)).toEqual([]);
    expect(validateManifestTranslations({ "zh-CN": { name: "Mux", description: "中文简介", media: [] } }, defaultMedia)).toEqual([]);
    expect(validateManifestTranslations({ "zh-CN": { media: [OVERVIEW_MEDIA] } }, defaultMedia)).toEqual([]);

    expect(validateManifestTranslations([], defaultMedia)).toEqual(["manifest.translations must be a plain object"]);
    expect(validateManifestTranslations(null, defaultMedia)).toEqual(["manifest.translations must be a plain object"]);

    expect(validateManifestTranslations({ "zh-cn": { description: "中文简介" } }, defaultMedia)).toContain(
      'manifest.translations["zh-cn"] locale key must be a canonical BCP 47 tag other than "en"',
    );
    expect(validateManifestTranslations({ en: { description: "English" } }, defaultMedia)).toContain(
      'manifest.translations["en"] locale key must be a canonical BCP 47 tag other than "en"',
    );
    expect(validateManifestTranslations({ zh_CN: { description: "中文简介" } }, defaultMedia)).toContain(
      'manifest.translations["zh_CN"] locale key must be a canonical BCP 47 tag other than "en"',
    );
    expect(validateManifestTranslations({ "123": { description: "中文简介" } }, defaultMedia)).toContain(
      'manifest.translations["123"] locale key must be a canonical BCP 47 tag other than "en"',
    );

    expect(validateManifestTranslations({ "zh-CN": { description: "中文简介", icon: "assets/icon.png" } }, defaultMedia)).toContain(
      'manifest.translations["zh-CN"].icon is not an allowed translation field',
    );
    expect(validateManifestTranslations({ "zh-CN": { description: "   " } }, defaultMedia)).toContain(
      'manifest.translations["zh-CN"].description must be a non-empty string',
    );
    expect(validateManifestTranslations({ "zh-CN": { name: 123 } }, defaultMedia)).toContain(
      'manifest.translations["zh-CN"].name must be a non-empty string',
    );
    expect(validateManifestTranslations({ "zh-CN": { name: "" } }, defaultMedia)).toContain(
      'manifest.translations["zh-CN"].name must be a non-empty string',
    );
    expect(validateManifestTranslations({ "zh-CN": { media: [] } }, [])).toContain(
      'manifest.translations["zh-CN"].media requires non-empty top-level manifest.media',
    );
    expect(validateManifestTranslations({ "zh-CN": { media: ["../outside.png"] } }, defaultMedia).length).toBeGreaterThan(0);
  });

  it("declares valid zh-CN translations without localized media override", () => {
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as PluginManifest;
    expect(validateManifestTranslations(manifest.translations, manifest.media, { checkFilesExist: true })).toEqual([]);

    expect(isPlainObject(manifest.translations), "manifest.translations must be a plain object").toBe(true);
    const translations = manifest.translations as Record<string, unknown>;
    expect(Object.hasOwn(translations, ZH_CN_LOCALE), `manifest.translations must declare "${ZH_CN_LOCALE}"`).toBe(true);

    const zhCn = translations[ZH_CN_LOCALE];
    expect(isPlainObject(zhCn), `manifest.translations["${ZH_CN_LOCALE}"] must be a plain object`).toBe(true);
    const zhCnEntry = zhCn as Record<string, unknown>;
    expect(typeof zhCnEntry.description, `manifest.translations["${ZH_CN_LOCALE}"].description must be a string`).toBe("string");
    expect(
      (zhCnEntry.description as string).trim().length,
      `manifest.translations["${ZH_CN_LOCALE}"].description must be non-empty`,
    ).toBeGreaterThan(0);
    expect(
      Object.hasOwn(zhCnEntry, "media"),
      `manifest.translations["${ZH_CN_LOCALE}"] must omit media so it falls back to English screenshots`,
    ).toBe(false);
  });

  it('ships plugin/OVERVIEW.zh-CN.md as a non-empty regular file listed in plugin/package.json files', () => {
    const overviewPath = assertRelativePluginAssetPath(ZH_CN_OVERVIEW_FILE, ZH_CN_OVERVIEW_FILE);
    const realFile = assertExistingRegularFileInPlugin(overviewPath, ZH_CN_OVERVIEW_FILE, ZH_CN_OVERVIEW_FILE);
    const stripped = readFileSync(realFile, "utf8").replace(/<!--[\s\S]*?-->/g, "").trim();
    expect(stripped.length, `plugin/${ZH_CN_OVERVIEW_FILE} must have non-empty content after stripping HTML comments`).toBeGreaterThan(0);

    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8")) as PackageJson;
    expect(Array.isArray(pkg.files), "plugin/package.json files must be an array").toBe(true);
    expect(pkg.files).toContain(ZH_CN_OVERVIEW_FILE);
  });

  it("uses canonical non-en 2/3-letter language tags for all adjacent OVERVIEW.*.md files", () => {
    const localizedOverviews = readdirSync(PLUGIN_ROOT).filter((name) => /^overview\..+\.md$/i.test(name));
    expect(localizedOverviews).toContain(ZH_CN_OVERVIEW_FILE);

    for (const filename of localizedOverviews) {
      const match = /^OVERVIEW\.(.+)\.md$/.exec(filename);
      expect(match, `Localized overview filename "${filename}" must use exact "OVERVIEW.<locale>.md" casing`).not.toBeNull();
      const locale = match![1];
      expect(
        isCanonicalTranslationLocale(locale),
        `Localized overview "${filename}" must use a canonical non-"en" 2/3-letter BCP 47 language tag`,
      ).toBe(true);
    }
  });
});

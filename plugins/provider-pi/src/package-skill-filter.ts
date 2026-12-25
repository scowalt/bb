import { glob, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

const OVERRIDE_PREFIX = /^[!+-]/u;
const GLOB_CHARACTER = /[*?]/u;

export interface PackageSkillFilter {
  autoload: boolean;
  patterns: readonly string[];
}

interface FilterPackageSkillFilesArgs {
  homeDir: string;
  packageRoot: string;
  manifestSkills: readonly string[];
  filter: PackageSkillFilter;
}

type PathKind = "file" | "directory" | null;

async function pathKind(target: string): Promise<PathKind> {
  try {
    const stats = await stat(target);
    if (stats.isFile()) return "file";
    return stats.isDirectory() ? "directory" : null;
  } catch {
    return null;
  }
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function skillPathForms(packageRoot: string, filePath: string): string[] {
  const targets =
    path.basename(filePath) === "SKILL.md"
      ? [filePath, path.dirname(filePath)]
      : [filePath];
  return targets.flatMap((target) => [
    toPosix(path.relative(packageRoot, target)),
    toPosix(target),
  ]);
}

function matchesGlob(
  packageRoot: string,
  filePath: string,
  pattern: string,
): boolean {
  return skillPathForms(packageRoot, filePath).some(
    (form) =>
      path.posix.matchesGlob(form, pattern) ||
      path.posix.matchesGlob(path.posix.basename(form), pattern),
  );
}

function matchesExactly(
  packageRoot: string,
  filePath: string,
  pattern: string,
): boolean {
  return skillPathForms(packageRoot, filePath).includes(
    toPosix(pattern.replace(/^\.[\\/]/u, "")),
  );
}

function applyPatterns(
  packageRoot: string,
  files: readonly string[],
  patterns: readonly string[],
): string[] {
  const withPrefix = (prefix: string) =>
    patterns
      .filter((pattern) => pattern.startsWith(prefix))
      .map((pattern) => pattern.slice(1));
  const includes = patterns.filter((pattern) => !OVERRIDE_PREFIX.test(pattern));
  const excludes = withPrefix("!");
  const forcedIn = withPrefix("+");
  const forcedOut = withPrefix("-");
  return files.filter((file) => {
    const globbed = (pattern: string) =>
      matchesGlob(packageRoot, file, pattern);
    const exact = (pattern: string) =>
      matchesExactly(packageRoot, file, pattern);
    if (forcedOut.some(exact)) return false;
    if (forcedIn.some(exact)) return true;
    return (
      (includes.length === 0 || includes.some(globbed)) &&
      !excludes.some(globbed)
    );
  });
}

function applyOptInPatterns(
  packageRoot: string,
  files: readonly string[],
  patterns: readonly string[],
): string[] {
  return files.filter((file) => {
    const deciding = [...patterns].reverse().find((pattern) => {
      const target = pattern.replace(OVERRIDE_PREFIX, "");
      return /^[+-]/u.test(pattern)
        ? matchesExactly(packageRoot, file, target)
        : matchesGlob(packageRoot, file, target);
    });
    return deciding !== undefined && !/^[!-]/u.test(deciding);
  });
}

async function collectSkillFiles(
  directory: string,
  ancestors: readonly string[],
): Promise<string[]> {
  const resolved = await realpath(directory).catch(() => null);
  if (resolved === null || ancestors.includes(resolved)) return [];
  const skillFile = path.join(directory, "SKILL.md");
  if ((await pathKind(skillFile)) === "file") return [skillFile];
  const files: string[] = [];
  const names = await readdir(directory).catch((): string[] => []);
  for (const name of names.sort()) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const target = path.join(directory, name);
    const kind = await pathKind(target);
    if (kind === "directory") {
      files.push(
        ...(await collectSkillFiles(target, [...ancestors, resolved])),
      );
    } else if (
      kind === "file" &&
      ancestors.length === 0 &&
      name.endsWith(".md")
    ) {
      files.push(target);
    }
  }
  return files;
}

async function expandManifestEntry(
  packageRoot: string,
  entry: string,
): Promise<string[]> {
  if (!GLOB_CHARACTER.test(entry)) return [path.resolve(packageRoot, entry)];
  const matches: string[] = [];
  for await (const match of glob(entry, { cwd: packageRoot })) {
    const segments = path.normalize(match).split(path.sep);
    if (segments.some((segment) => /^\.[^.]/u.test(segment))) continue;
    matches.push(path.resolve(packageRoot, match));
  }
  return matches.sort();
}

async function collectPackageSkillFiles(
  packageRoot: string,
  manifestSkills: readonly string[],
): Promise<string[]> {
  const entries = manifestSkills.length === 0 ? ["skills"] : manifestSkills;
  const files = new Set<string>();
  for (const entry of entries) {
    if (OVERRIDE_PREFIX.test(entry)) continue;
    for (const target of await expandManifestEntry(packageRoot, entry)) {
      if (!isInside(packageRoot, target)) continue;
      const kind = await pathKind(target);
      if (kind === "file" && target.endsWith(".md")) files.add(target);
      if (kind !== "directory") continue;
      for (const file of await collectSkillFiles(target, [])) files.add(file);
    }
  }
  return applyPatterns(
    packageRoot,
    [...files],
    entries.filter((entry) => OVERRIDE_PREFIX.test(entry)),
  );
}

function expandHome(homeDir: string, pattern: string): string {
  return pattern.replace(
    /^([!+-]?)~(?=\/|$)/u,
    (_match, prefix: string) => `${prefix}${toPosix(homeDir)}`,
  );
}

export async function filterPackageSkillFiles({
  homeDir,
  packageRoot,
  manifestSkills,
  filter,
}: FilterPackageSkillFilesArgs): Promise<string[]> {
  if (filter.patterns.length === 0) return [];
  const files = await collectPackageSkillFiles(packageRoot, manifestSkills);
  const patterns = filter.patterns.map((pattern) =>
    expandHome(homeDir, pattern),
  );
  return filter.autoload
    ? applyPatterns(packageRoot, files, patterns)
    : applyOptInPatterns(packageRoot, files, patterns);
}

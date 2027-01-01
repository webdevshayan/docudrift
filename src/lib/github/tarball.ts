import "server-only";
import { gunzipSync } from "node:zlib";
import type { GithubClient } from "./client";

/**
 * Tarball fetch + safe extraction (docs/extraction.md §1, docs/security.md §3).
 * - Download cap 50 MB (GitHub tarball GET).
 * - Decompression-bomb ceiling 200 MB uncompressed.
 * - Tar-slip filter: every entry path must resolve inside the archive root.
 * - No third-party tar dependency: GitHub tarballs are git-archive pax-format;
 *   we parse 512-byte headers plus pax 'x' path overrides and skip global headers.
 */

export const TARBALL_MAX_BYTES = 50 * 1024 * 1024;
export const UNCOMPRESSED_MAX_BYTES = 200 * 1024 * 1024;

export type RepoFile = {
  path: string;
  bytes: Uint8Array;
};

export class TarballError extends Error {
  constructor(public readonly code: "download_too_large" | "bomb" | "tar_slip" | "fetch_failed" | "malformed", message: string) {
    super(message);
    this.name = "TarballError";
  }
}

/** Stream-read a Response body with a hard byte cap (docs/extraction.md §1). */
export async function readResponseCapped(res: Response, capBytes: number): Promise<Uint8Array> {
  if (!res.ok) throw new TarballError("fetch_failed", `tarball fetch failed with ${res.status}`);
  const declared = res.headers.get("content-length");
  if (declared && Number(declared) > capBytes) {
    throw new TarballError("download_too_large", `tarball exceeds ${capBytes} bytes`);
  }
  if (!res.body) throw new TarballError("fetch_failed", "tarball response had no body");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > capBytes) {
        await reader.cancel().catch(() => {});
        throw new TarballError("download_too_large", `tarball exceeds ${capBytes} bytes`);
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * gunzip with a bomb ceiling. zlib's maxOutputLength makes the ceiling
 * enforceable without trusting declared sizes.
 */
export function gunzipCapped(bytes: Uint8Array): Uint8Array {
  try {
    return gunzipSync(bytes, { maxOutputLength: UNCOMPRESSED_MAX_BYTES });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("output length")) throw new TarballError("bomb", "decompressed tar exceeds 200MB ceiling");
    throw new TarballError("malformed", `tarball is not gzip: ${msg}`);
  }
}

/**
 * Minimal tar reader (ustar + GNU longname + pax 'x' headers — the formats
 * git archive/codeload emit). Returns regular files only.
 */
export function parseTar(tarBytes: Uint8Array): RepoFile[] {
  const files: RepoFile[] = [];
  const decoder = new TextDecoder();
  let off = 0;
  let pendingPaxPath: string | null = null;

  const readString = (start: number, len: number): string => {
    const slice = tarBytes.subarray(start, start + len);
    const nul = slice.indexOf(0);
    return decoder.decode(nul === -1 ? slice : slice.subarray(0, nul));
  };
  const readOctal = (start: number, len: number): number => {
    const s = readString(start, len).trim().replace(/\s/g, "");
    if (s === "") return 0;
    const n = parseInt(s, 8);
    return Number.isFinite(n) ? n : 0;
  };

  while (off + 512 <= tarBytes.byteLength) {
    const header = tarBytes.subarray(off, off + 512);
    // End-of-archive: two consecutive zero blocks.
    if (header.every((b) => b === 0)) break;
    const name = readString(off, 100);
    const size = readOctal(off + 124, 12);
    const typeflag = String.fromCharCode(header[156] ?? 0);
    const prefix = readString(off + 345, 155);
    off += 512;
    const dataEnd = off + size;
    if (dataEnd > tarBytes.byteLength) throw new TarballError("malformed", "tar entry extends past archive");
    const data = tarBytes.subarray(off, dataEnd);
    off = dataEnd + (512 - (size % 512)) % 512;

    if (typeflag === "g") continue; // pax global header — skip
    if (typeflag === "x") {
      // pax per-file extended header: "N path=<value>\n" records.
      pendingPaxPath = parsePaxPath(data) ?? null;
      continue;
    }
    if (typeflag === "L") {
      // GNU long name: data is the path of the next entry.
      pendingPaxPath = decoder.decode(data.subarray(0, data.indexOf(0) === -1 ? data.length : data.indexOf(0)));
      continue;
    }
    if (typeflag === "5" || typeflag === "2" || typeflag === "1" || typeflag === "3" || typeflag === "4" || typeflag === "6") continue;

    let path = pendingPaxPath ?? (prefix ? `${prefix}/${name}` : name);
    pendingPaxPath = null;
    // GitHub archives wrap everything in "owner-repo-sha/"; strip the first segment.
    const slash = path.indexOf("/");
    if (slash !== -1) path = path.slice(slash + 1);
    if (path.length === 0) continue;
    if (typeflag === "0" || typeflag === "\0" || typeflag === "") {
      files.push({ path, bytes: data });
    }
  }
  return files;
}

function parsePaxPath(data: Uint8Array): string | null {
  const text = new TextDecoder().decode(data);
  for (const record of text.split("\n")) {
    const m = record.match(/^\d+ path=(.*)$/);
    if (m) return m[1] ?? null;
  }
  return null;
}

/**
 * Tar-slip guard: resolved path must stay inside the repo root.
 * Rejects absolute paths, `..` traversal, windows separators, null bytes.
 */
export function isSafeTarPath(path: string): boolean {
  if (path.length === 0) return false;
  if (path.includes("\0")) return false;
  if (path.includes("\\")) return false;
  if (path.startsWith("/")) return false;
  // normalize and check no segment escapes upward
  const segments = path.split("/");
  const stack: string[] = [];
  for (const seg of segments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return false;
    stack.push(seg);
  }
  return stack.length > 0;
}

/** Skip rules per docs/extraction.md §2.1. */
const SKIP_DIR_SEGMENTS = new Set([
  "node_modules", "dist", "build", ".next", "out", "vendor", ".git", "coverage", "__tests__", "tests", ".venv", "venv",
]);
const SKIP_FILES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock",
]);
export const MAX_FILE_BYTES = 500 * 1024;

export function shouldSkipPath(path: string): boolean {
  const segments = path.split("/");
  for (const seg of segments.slice(0, -1)) {
    if (seg.startsWith(".") && seg !== ".github" && seg !== ".env.example") return true;
    if (SKIP_DIR_SEGMENTS.has(seg)) return true;
  }
  const base = segments[segments.length - 1] ?? "";
  if (SKIP_FILES.has(base)) return true;
  // test files describe intent, not shipped behavior (docs/extraction.md §4)
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(base)) return true;
  return false;
}

const BINARY_EXT = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "tiff", "woff", "woff2", "ttf", "otf", "eot",
  "mp3", "mp4", "mov", "avi", "webm", "wav", "flac", "zip", "gz", "tar", "rar", "7z", "bz2",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "exe", "dll", "so", "dylib", "bin", "class",
  "jar", "wasm", "pyc", "psd", "ai", "sketch", "db", "sqlite", "parquet", "avro", "woff", "node",
]);

export function isBinaryPath(path: string): boolean {
  const base = path.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot === -1) return false;
  return BINARY_EXT.has(base.slice(dot + 1).toLowerCase());
}

export function looksBinary(bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, 8192);
  for (let i = 0; i < head.length; i++) {
    if (head[i] === 0) return true;
  }
  return false;
}

/**
 * Fetch a repo tarball through the pinned client, verify caps, decompress,
 * parse, filter — the input for the extractors (docs/architecture.md §5.2).
 */
export async function fetchRepoFiles(
  gh: GithubClient,
  owner: string,
  repo: string,
  ref: string,
  opts?: { maxFiles?: number },
): Promise<RepoFile[]> {
  const res = await gh.getTarball(owner, repo, ref);
  const compressed = await readResponseCapped(res, TARBALL_MAX_BYTES);
  const tar = gunzipCapped(compressed);
  const entries = parseTar(tar);
  const maxFiles = opts?.maxFiles ?? 2000;
  const files: RepoFile[] = [];
  for (const entry of entries) {
    if (files.length >= maxFiles) break;
    if (!isSafeTarPath(entry.path)) throw new TarballError("tar_slip", `unsafe tar entry path (rejected)`);
    if (shouldSkipPath(entry.path)) continue;
    if (isBinaryPath(entry.path) || looksBinary(entry.bytes)) continue;
    if (entry.bytes.byteLength > MAX_FILE_BYTES) continue;
    files.push(entry);
  }
  return files;
}

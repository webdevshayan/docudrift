import { gzipSync } from "node:zlib";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Build a git-archive-style gzip tar in memory from a fixture directory —
 * powers the mocked GitHub tarball endpoint in offline tests. Includes a
 * pax global header like codeload emits.
 */
export function buildTarballFromDir(dir: string, archiveRoot: string): Uint8Array {
  type Entry = { path: string; data: Buffer; type: string };
  const entries: Entry[] = [];

  // pax global header (git archive emits one; our parser must skip it)
  const paxBody = Buffer.from("52 comment=\n", "utf8");
  entries.push({ path: "pax_global_header", data: paxBody, type: "g" });

  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else {
        const rel = relative(dir, full).split("\\").join("/");
        entries.push({ path: `${archiveRoot}/${rel}`, data: readFileSync(full), type: "0" });
      }
    }
  };
  walk(dir);

  const blocks: Buffer[] = [];
  for (const e of entries) {
    const header = Buffer.alloc(512, 0);
    writeString(header, 0, 100, e.path.slice(0, 100)); // ustar name field
    header.write("0000000", 100, 8, "utf8"); // mode
    header.write("0000000", 108, 8, "utf8"); // uid
    header.write("0000000", 116, 8, "utf8"); // gid
    header.write(e.data.byteLength.toString(8).padStart(11, "0") + " ", 124, 12, "utf8"); // size
    header.write("00000000000 ", 136, 12, "utf8"); // mtime
    header.write("        ", 148, 8, "utf8"); // checksum placeholder
    header.write(e.type, 156, 1, "utf8"); // typeflag
    header.write("ustar ", 257, 6, "utf8");
    header.write(" \0", 263, 2, "utf8");
    // checksum: sum of header bytes with checksum field as spaces
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "utf8");
    blocks.push(header);
    blocks.push(e.data);
    const pad = (512 - (e.data.byteLength % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0)); // end-of-archive: two zero blocks
  return new Uint8Array(gzipSync(Buffer.concat(blocks)));
}

function writeString(buf: Buffer, off: number, len: number, value: string): void {
  Buffer.from(value, "utf8").copy(buf, off, 0, Math.min(len, Buffer.byteLength(value)));
}

/** Response stub for the mocked tarball endpoint. */
export function tarballResponse(bytes: Uint8Array, status = 200): Response {
  return new Response((status === 200 ? bytes : null) as unknown as BodyInit, {
    status,
    headers: { "content-type": "application/x-gzip", "content-length": String(bytes.byteLength) },
  });
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

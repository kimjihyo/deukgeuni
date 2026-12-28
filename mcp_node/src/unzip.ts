// Minimal ZIP reader (stored and deflate entries, via the platform's DecompressionStream): enough to read a data
// folder that the user zipped or downloaded, with no dependencies. Works on Cloudflare Workers and Node 18+.

export interface ZipEntry { name: string; data: Uint8Array }

const MAX_ENTRIES = 2000;
const MAX_TOTAL = 50 * 1024 * 1024;  // uncompressed bytes

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as unknown as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Read every file entry (folders skipped). Throws Error with a Korean message on anything it cannot read. */
export async function unzip(buf: Uint8Array): Promise<ZipEntry[]> {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  // End of central directory: last 22..(22+65535) bytes
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("zip 파일이 아니에요");
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  if (count > MAX_ENTRIES) throw new Error("zip 안에 파일이 너무 많아요");
  const dec = new TextDecoder();
  const out: ZipEntry[] = [];
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || v.getUint32(p, true) !== 0x02014b50) throw new Error("zip 목차를 읽을 수 없어요");
    const flags = v.getUint16(p + 8, true);
    const method = v.getUint16(p + 10, true);
    const csize = v.getUint32(p + 20, true);
    const usize = v.getUint32(p + 24, true);
    const nlen = v.getUint16(p + 28, true), xlen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (name.endsWith("/")) continue;
    if (flags & 1) throw new Error("암호가 걸린 zip은 읽을 수 없어요");
    if (csize === 0xffffffff || usize === 0xffffffff) throw new Error("너무 큰 zip이에요");
    total += usize;
    if (total > MAX_TOTAL) throw new Error("zip이 너무 커요 (압축 풀면 50MB 넘음)");
    if (v.getUint32(local, true) !== 0x04034b50) throw new Error("zip 파일이 손상됐어요");
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    const raw = buf.subarray(start, start + csize);
    let data: Uint8Array;
    if (method === 0) data = raw;
    else if (method === 8) data = await inflateRaw(raw);
    else throw new Error(`이 zip 압축 방식(${method})은 읽을 수 없어요`);
    out.push({ name, data });
  }
  return out;
}

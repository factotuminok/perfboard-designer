// Input only: read the central directory, never a path on disk. Bound both declared and actual output.
const MAX_INPUT = 8 * 1024 * 1024;
const MAX_TEXT = 24 * 1024 * 1024;
const MAX_ENTRIES = 128;
const END = 0x06054b50, CENTRAL = 0x02014b50, LOCAL = 0x04034b50;
const DESCRIPTOR = 0x08074b50;
const UTF8 = 0x0800, STREAMED = 0x0008;

export interface FabImport {
  files: {name: string; text: string}[];
  issues: {file: string; line: number; message: string}[];
}

const crcTable = Uint32Array.from({length: 256}, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});

const crc32 = (bytes: Uint8Array) => (bytes.reduce((crc, byte) => (crc >>> 8) ^ crcTable[(crc ^ byte) & 255], -1) ^ -1) >>> 0;
const utf8 = new TextDecoder("utf-8", {fatal: true});

function decodeText(bytes: Uint8Array): string {
  const text = utf8.decode(bytes);
  // Tabs and line endings are the only control codes needed in these text files.
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if ((ch < 32 && ch !== 9 && ch !== 10 && ch !== 13) || ch === 127) throw new Error("Not a plain-text file.");
  }
  return text;
}

async function inflate(data: Uint8Array<ArrayBuffer>, size: number): Promise<Uint8Array> {
  let stream: DecompressionStream;
  try {
    stream = new DecompressionStream("deflate-raw");
  } catch {
    throw new Error("This browser cannot open deflated ZIP files. Open the extracted Gerber and drill files instead.");
  }
  const reader = new Blob([data]).stream().pipeThrough(stream).getReader();
  const out = new Uint8Array(size);
  let at = 0;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      if (value.length > size - at) {
        await reader.cancel();
        throw new Error("ZIP entry expands beyond its declared size.");
      }
      out.set(value, at);
      at += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (at !== size) throw new Error("ZIP entry has the wrong uncompressed size.");
  return out;
}

export async function unzipFabrication(buffer: ArrayBuffer, archiveName: string): Promise<FabImport> {
  const result: FabImport = {files: [], issues: []};
  const issue = (file: string, message: string) => result.issues.push({file, line: 0, message});
  if (buffer.byteLength > MAX_INPUT) {
    issue(archiveName, "ZIP files must be 8 MiB or smaller.");
    return result;
  }
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  let end = bytes.length - 22;
  const first = Math.max(0, end - 0xffff);
  while (end >= first && !(u32(end) === END && end + 22 + u16(end + 20) === bytes.length)) end--;
  if (end < first) {
    issue(archiveName, "ZIP central directory not found.");
    return result;
  }
  const count = u16(end + 10), start = u32(end + 16);
  if (u16(end + 4) || u16(end + 6) || u16(end + 8) !== count || start + u32(end + 12) !== end) {
    issue(archiveName, "Invalid ZIP directory, or unsupported split or ZIP64 archive.");
    return result;
  }
  if (count > MAX_ENTRIES) {
    issue(archiveName, `The ZIP contains more than ${MAX_ENTRIES} entries.`);
    return result;
  }
  let at = start, total = 0, i = 0;
  const ranges: [number, number][] = [];
  for (; i < count; i++) {
    if (at + 46 > end || u32(at) !== CENTRAL) break;
    const nameLength = u16(at + 28);
    const next = at + 46 + nameLength + u16(at + 30) + u16(at + 32);
    if (next > end) break;
    const flags = u16(at + 8), method = u16(at + 10), crc = u32(at + 16);
    const compressed = u32(at + 20), size = u32(at + 24), disk = u16(at + 34), local = u32(at + 42);
    const rawName = bytes.subarray(at + 46, at + 46 + nameLength);
    at = next;
    let name = `${archiveName} (entry ${i + 1})`;
    try {
      const decoded = decodeText(rawName);
      if (!decoded.trim()) throw new Error("Missing ZIP entry name.");
      name = decoded;
      if (disk || (flags & ~(UTF8 | STREAMED | (method === 8 ? 6 : 0)))) throw new Error("Encrypted or unsupported ZIP entry.");
      if (method !== 0 && method !== 8) throw new Error("Unsupported ZIP compression method.");
      if (local + 30 > start || u32(local) !== LOCAL || u16(local + 6) !== flags || u16(local + 8) !== method) {
        throw new Error("Invalid ZIP local header.");
      }
      const dataAt = local + 30 + u16(local + 26) + u16(local + 28);
      const dataEnd = dataAt + compressed;
      if (dataEnd > start || u16(local + 26) !== nameLength || rawName.some((byte, j) => byte !== bytes[local + 30 + j])) {
        throw new Error("ZIP entry does not match its directory.");
      }
      let entryEnd = dataEnd;
      if (flags & STREAMED) {
        const matches = (pos: number) => pos + 12 <= start && u32(pos) === crc && u32(pos + 4) === compressed && u32(pos + 8) === size;
        if (matches(dataEnd)) entryEnd += 12;
        else if (dataEnd + 4 <= start && u32(dataEnd) === DESCRIPTOR && matches(dataEnd + 4)) entryEnd += 16;
        else throw new Error("Invalid ZIP data descriptor.");
      } else if (u32(local + 14) !== crc || u32(local + 18) !== compressed || u32(local + 22) !== size) {
        throw new Error("ZIP entry sizes or checksum do not match its directory.");
      }
      if (ranges.some(([from, to]) => local < to && from < entryEnd)) throw new Error("ZIP entries overlap.");
      ranges.push([local, entryEnd]);
      total += size;
      if (total > MAX_TEXT) {
        issue(archiveName, "The ZIP exceeds the 24 MiB unpacked limit.");
        return result;
      }
      if (name.endsWith("/") && !size) continue;
      if (method === 0 && size !== compressed) throw new Error("Invalid size for a stored ZIP entry.");
      const data = bytes.subarray(dataAt, dataEnd);
      const plain = method === 0 ? data : await inflate(data, size);
      if (crc32(plain) !== crc) throw new Error("ZIP entry failed its CRC checksum.");
      result.files.push({name, text: decodeText(plain)});
    } catch (error) {
      issue(name, error instanceof Error ? error.message : String(error));
    }
  }
  // A bad entry's header can still leave its siblings usable; a broken directory is reported too.
  if (at !== end || i !== count) issue(archiveName, "Truncated or invalid ZIP central directory.");
  return result;
}

export async function importFabricationFiles(picked: readonly File[]): Promise<FabImport> {
  if (picked.length === 1 && /\.zip$/i.test(picked[0].name)) {
    const file = picked[0];
    try {
      if (file.size > MAX_INPUT) throw new Error("ZIP files must be 8 MiB or smaller.");
      return await unzipFabrication(await file.arrayBuffer(), file.name);
    } catch (error) {
      return {files: [], issues: [{file: file.name, line: 0, message: error instanceof Error ? error.message : String(error)}]};
    }
  }
  const result: FabImport = {files: [], issues: []};
  if (picked.length > MAX_ENTRIES || picked.reduce((total, file) => total + file.size, 0) > MAX_INPUT) {
    result.issues.push({file: "Import", line: 0, message: `Open at most ${MAX_ENTRIES} files and 8 MiB at a time.`});
    return result;
  }
  for (const file of picked) {
    try {
      if (/\.zip$/i.test(file.name)) throw new Error("Open one ZIP at a time, or open the extracted files together.");
      result.files.push({name: file.name, text: decodeText(new Uint8Array(await file.arrayBuffer()))});
    } catch (error) {
      result.issues.push({file: file.name, line: 0, message: error instanceof Error ? error.message : String(error)});
    }
  }
  return result;
}

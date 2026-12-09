// Firmware loaders: .bin / Intel HEX / ELF32 -> flat image starting at the lowest address.

function flatten(segments) {
  const segs = segments.filter((s) => s.data.length > 0);
  if (!segs.length) throw new Error("固件为空");
  const start = Math.min(...segs.map((s) => s.addr));
  const end = Math.max(...segs.map((s) => s.addr + s.data.length));
  const out = new Uint8Array(end - start).fill(0xff);
  for (const s of segs) out.set(s.data, s.addr - start);
  return { data: out, baseAddr: start };
}

export function parseIntelHex(text) {
  const segments = [];
  let base = 0;
  let cur = null;
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    if (line[0] !== ":") throw new Error(`HEX 第 ${i + 1} 行格式错误`);
    const bytes = new Uint8Array(line.length >> 1);
    for (let j = 0; j < bytes.length; j++) bytes[j] = parseInt(line.substr(1 + j * 2, 2), 16);
    const len = bytes[0];
    const type = bytes[3];
    if (bytes.length < len + 5) throw new Error(`HEX 第 ${i + 1} 行长度错误`);
    const sum = bytes.subarray(0, len + 5).reduce((a, b) => (a + b) & 0xff, 0);
    if (sum !== 0) throw new Error(`HEX 第 ${i + 1} 行校验和错误`);
    const data = bytes.subarray(4, 4 + len);
    if (type === 0x00) {
      const addr = base + ((bytes[1] << 8) | bytes[2]);
      if (cur && cur.addr + cur.data.length === addr) {
        const merged = new Uint8Array(cur.data.length + len);
        merged.set(cur.data);
        merged.set(data, cur.data.length);
        cur.data = merged;
      } else {
        cur = { addr, data: data.slice() };
        segments.push(cur);
      }
    } else if (type === 0x01) {
      break;
    } else if (type === 0x02) {
      base = ((data[0] << 8) | data[1]) * 16;
      cur = null;
    } else if (type === 0x04) {
      base = ((data[0] << 8) | data[1]) * 65536;
      cur = null;
    }
  }
  return flatten(segments);
}

export function parseElf(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (dv.getUint32(0) !== 0x7f454c46) throw new Error("不是 ELF 文件");
  if (buf[4] !== 1 || buf[5] !== 1) throw new Error("仅支持 32 位小端 ELF");
  const phoff = dv.getUint32(28, true);
  const phentsize = dv.getUint16(42, true);
  const phnum = dv.getUint16(44, true);
  const segments = [];
  for (let i = 0; i < phnum; i++) {
    const o = phoff + i * phentsize;
    const type = dv.getUint32(o, true);
    const offset = dv.getUint32(o + 4, true);
    const paddr = dv.getUint32(o + 12, true);
    const filesz = dv.getUint32(o + 16, true);
    if (type === 1 && filesz > 0) {
      segments.push({ addr: paddr, data: buf.slice(offset, offset + filesz) });
    }
  }
  return flatten(segments);
}

export async function loadFirmware(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const name = file.name.toLowerCase();
  let fw;
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    fw = parseElf(buf);
  } else if (/\.(hex|ihx)$/.test(name) || (!name.endsWith(".bin") && buf[0] === 0x3a)) {
    fw = parseIntelHex(new TextDecoder().decode(buf));
  } else {
    fw = { data: buf, baseAddr: 0 };
  }
  // pad to a 4-byte boundary
  if (fw.data.length % 4) {
    const padded = new Uint8Array(Math.ceil(fw.data.length / 4) * 4).fill(0xff);
    padded.set(fw.data);
    fw.data = padded;
  }
  return fw;
}

// Regenerates src/devices.json from ch32-rs/wchisp devices/*.yaml.
// Usage: npm run devices [-- <local-dir-with-yaml>]
import { readFile, writeFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { parse } from "yaml";

const RAW = "https://raw.githubusercontent.com/ch32-rs/wchisp/main/devices";
const FILES = [
  "0x10-CH56x", "0x11-CH55x", "0x12-CH54x", "0x13-CH57x", "0x14-CH32F103",
  "0x15-CH32V103", "0x16-CH58x", "0x17-CH32V30x", "0x18-CH32F20x", "0x19-CH32V20x",
  "0x20-CH32F20x-Compact", "0x21-CH32V00x", "0x22-CH59x", "0x23-CH32X03x",
  "0x24-CH643", "0x25-CH32L103", "0x26-CH32V317", "0x28-CH32H417",
];

const size = (v) => {
  if (v == null) return 0;
  if (typeof v === "number") return v;
  const s = String(v).trim();
  const m = s.match(/^(\d+)\s*(KiB|KB|K)$/);
  return m ? Number(m[1]) * 1024 : Number(s);
};

const explanation = (d) =>
  Object.entries(d ?? {})
    .map(([k, v]) => [k === "_" ? "_" : Number(k), String(v)])
    .sort((a, b) => (a[0] === "_") - (b[0] === "_") || (a[0] === "_" ? 0 : a[0] - b[0]));

const register = (r) => ({
  offset: r.offset,
  name: r.name,
  reset: r.reset ?? null,
  enable_debug: r.enable_debug ?? null,
  disable_debug: r.disable_debug ?? null,
  explanation: explanation(r.explanation),
  fields: (r.fields ?? []).map((f) => ({
    bit_range: f.bit_range,
    name: f.name,
    explanation: explanation(f.explanation),
  })),
});

const altIds = (v) => {
  const out = [];
  for (const i of v ?? []) {
    if (typeof i === "string" && i.toUpperCase() === "ALL") return "all";
    out.push(Number(i));
  }
  return out;
};

async function load(name, localDir) {
  if (localDir) return readFile(join(localDir, `${name}.yaml`), "utf8");
  const res = await fetch(`${RAW}/${name}.yaml`);
  if (!res.ok) throw new Error(`下载 ${name}.yaml 失败: ${res.status}`);
  return res.text();
}

const localDir = process.argv[2];
if (localDir) await readdir(localDir);

const families = [];
for (const name of FILES) {
  const f = parse(await load(name, localDir));
  families.push({
    name: f.name,
    description: f.description ?? "",
    mcu_type: f.mcu_type,
    device_type: f.device_type,
    usb: f.support_usb ?? true,
    config_registers: (f.config_registers ?? []).map(register),
    variants: f.variants.map((v) => ({
      name: v.name,
      chip_id: v.chip_id,
      alt_chip_ids: altIds(v.alt_chip_ids),
      flash_size: size(v.flash_size),
      eeprom_size: size(v.eeprom_size),
      usb: v.support_usb ?? f.support_usb ?? true,
      config_registers: (v.config_registers ?? []).map(register),
    })),
  });
}

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "devices.json");
await writeFile(out, JSON.stringify(families));
console.log(`wrote ${out} (${families.length} families)`);

// WCH ISP protocol over WebUSB. Ported from ch32-rs/wchisp (GPL-2.0).

export const USB_FILTERS = [
  { vendorId: 0x4348, productId: 0x55e0 },
  { vendorId: 0x1a86, productId: 0x55e0 },
];

const EP_OUT = 2; // 0x02
const EP_IN = 2; // 0x82
const PACKET_SIZE = 64;

const CMD = {
  IDENTIFY: 0xa1,
  ISP_END: 0xa2,
  ISP_KEY: 0xa3,
  ERASE: 0xa4,
  PROGRAM: 0xa5,
  VERIFY: 0xa6,
  READ_CONFIG: 0xa7,
  WRITE_CONFIG: 0xa8,
  DATA_ERASE: 0xa9,
  DATA_PROGRAM: 0xaa,
  DATA_READ: 0xab,
};

const CFG_MASK_RDPR_USER_DATA_WPR = 0x07;
const CFG_MASK_ALL = 0x1f;
const SECTOR_SIZE = 1024;
const CHUNK = 56;

const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");

function withTimeout(promise, ms, msg) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(msg)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export class UsbTransport {
  constructor(device) {
    this.dev = device;
  }

  async open() {
    await this.dev.open();
    if (!this.dev.configuration || this.dev.configuration.configurationValue !== 1) {
      await this.dev.selectConfiguration(1);
    }
    await this.dev.claimInterface(0);
  }

  async close() {
    try {
      if (this.dev.opened) await this.dev.close();
    } catch {
      // device may already be gone after ISP end
    }
  }

  async transfer(req, timeout = 2000) {
    const out = await this.dev.transferOut(EP_OUT, req);
    if (out.status !== "ok") throw new Error(`USB 写入失败: ${out.status}`);
    const inp = await withTimeout(
      this.dev.transferIn(EP_IN, PACKET_SIZE),
      timeout,
      "USB 读取超时"
    );
    if (inp.status !== "ok") throw new Error(`USB 读取失败: ${inp.status}`);
    const raw = new Uint8Array(inp.data.buffer, inp.data.byteOffset, inp.data.byteLength);
    if (raw.length < 4) throw new Error("响应过短");
    if (raw[0] !== req[0]) throw new Error("响应命令类型不匹配");
    const len = raw[2] | (raw[3] << 8);
    const payload = raw.slice(4);
    if (payload.length !== len) {
      throw new Error(`响应长度不匹配: 期望 ${len}, 实际 ${payload.length}`);
    }
    const status = raw[1];
    return { ok: status === 0x00 || status === 0x82, status, payload };
  }
}

function packet(cmd, body) {
  const buf = new Uint8Array(3 + body.length);
  buf[0] = cmd;
  buf[1] = body.length & 0xff;
  buf[2] = body.length >> 8;
  buf.set(body, 3);
  return buf;
}

function u32le(v) {
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}

function readU32(buf, off) {
  return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

function writeU32(buf, off, v) {
  buf.set(u32le(v), off);
}

export class ChipDB {
  constructor(families) {
    this.families = families;
  }

  find(chipId, deviceType) {
    const family = this.families.find((f) => f.device_type === deviceType);
    if (!family) throw new Error(`未找到 device_type 0x${deviceType.toString(16)}`);
    const v = family.variants.find(
      (c) =>
        c.chip_id === chipId ||
        c.alt_chip_ids === "all" ||
        (Array.isArray(c.alt_chip_ids) && c.alt_chip_ids.includes(chipId))
    );
    if (!v) {
      throw new Error(
        `未找到芯片 id 0x${chipId.toString(16)} device_type 0x${deviceType.toString(16)}`
      );
    }
    return {
      ...v,
      chip_id: chipId,
      mcu_type: family.mcu_type,
      device_type: family.device_type,
      family: family.name,
      config_registers: v.config_registers.length ? v.config_registers : family.config_registers,
    };
  }
}

export class WchIsp {
  constructor(transport, chip, uid, btver, protectedFlag) {
    this.t = transport;
    this.chip = chip;
    this.chipUid = uid;
    this.btver = btver;
    this.codeFlashProtected = protectedFlag;
  }

  static supportCodeFlashProtect(chip) {
    return [0x14, 0x15, 0x17, 0x18, 0x19, 0x20].includes(chip.device_type);
  }

  static uidSize(chip) {
    return chip.device_type === 0x11 ? 4 : 8;
  }

  static async connect(transport, db) {
    const identify = WchIsp.identifyPacket(0, 0);
    const resp = await transport.transfer(identify);
    if (!resp.ok) throw new Error("识别芯片失败");
    const chip = db.find(resp.payload[0], resp.payload[1]);

    const cfg = await transport.transfer(WchIsp.readConfigPacket(CFG_MASK_ALL));
    if (!cfg.ok) throw new Error("读取配置失败");
    const p = cfg.payload;
    const prot = WchIsp.supportCodeFlashProtect(chip) && p[2] !== 0xa5;
    const isp = new WchIsp(transport, chip, p.slice(18), p.slice(14, 18), prot);
    isp.checkChipUid();
    return isp;
  }

  static identifyPacket(id, type) {
    const sig = new TextEncoder().encode("MCU ISP & WCH.CN");
    const body = new Uint8Array(2 + sig.length);
    body[0] = id;
    body[1] = type;
    body.set(sig, 2);
    return packet(CMD.IDENTIFY, body);
  }

  static readConfigPacket(mask) {
    return packet(CMD.READ_CONFIG, new Uint8Array([mask, 0]));
  }

  get uid() {
    return this.chipUid.slice(0, WchIsp.uidSize(this.chip));
  }

  checkChipUid() {
    if (WchIsp.uidSize(this.chip) !== 8) return;
    const u = this.uid;
    const w = (i) => u[i] | (u[i + 1] << 8);
    if (((w(0) + w(2) + w(4)) & 0xffff) !== w(6)) throw new Error("芯片 UID 校验失败");
  }

  xorKey() {
    const sum = this.uid.reduce((a, b) => (a + b) & 0xff, 0);
    const key = new Uint8Array(8).fill(sum);
    key[7] = (key[7] + this.chip.chip_id) & 0xff;
    return key;
  }

  async cmd(cmd, body, timeout) {
    return this.t.transfer(packet(cmd, body), timeout);
  }

  info() {
    const b = this.btver;
    const h = (x) => x.toString(16);
    const uid = [...this.uid].map((x) => x.toString(16).toUpperCase().padStart(2, "0")).join("-");
    return {
      chip: `${this.chip.name}[0x${this.chip.chip_id.toString(16).padStart(2, "0")}${this.chip.device_type
        .toString(16)
        .padStart(2, "0")}]`,
      flashKiB: this.chip.flash_size / 1024,
      eeprom: this.chip.eeprom_size,
      uid,
      btver: `${h(b[0])}${h(b[1])}.${h(b[2])}${h(b[3])}`,
      protected: this.codeFlashProtected,
      protectSupported: WchIsp.supportCodeFlashProtect(this.chip),
    };
  }

  async dumpConfig() {
    const resp = await this.t.transfer(WchIsp.readConfigPacket(CFG_MASK_ALL));
    if (!resp.ok) throw new Error("读取配置失败");
    const raw = resp.payload.slice(2);
    const lines = [`Config registers: ${hex(raw)}`];
    for (const reg of this.chip.config_registers) {
      const n = readU32(raw, reg.offset);
      lines.push(`${reg.name}: 0x${n.toString(16).toUpperCase().padStart(8, "0")}`);
      const explain = (list, val) => {
        for (const [k, text] of list) {
          if (k === "_" || k === val) return `    \`- ${text}`;
        }
        return null;
      };
      const e = explain(reg.explanation, n);
      if (e) lines.push(e);
      for (const f of reg.fields) {
        const [hi, lo] = f.bit_range;
        const width = hi - lo + 1;
        const val = Number((BigInt(n) >> BigInt(lo)) & ((1n << BigInt(width)) - 1n));
        lines.push(
          `  [${hi}:${lo}] ${f.name} = 0x${val.toString(16).toUpperCase()} (0b${val.toString(2)})`
        );
        const fe = explain(f.explanation, val);
        if (fe) lines.push(`  ${fe}`);
      }
    }
    return lines;
  }

  async reset() {
    // device drops off the bus after ISP end; the reply may never arrive
    try {
      const r = await this.t.transfer(packet(CMD.ISP_END, new Uint8Array([1])), 1500);
      if (!r.ok) throw new Error("isp_end 失败");
    } catch (e) {
      if (!/读取|NetworkError|disconnected|device has been lost/i.test(String(e))) throw e;
    }
  }

  async readCfgRegs() {
    const resp = await this.cmd(
      CMD.READ_CONFIG,
      new Uint8Array([CFG_MASK_RDPR_USER_DATA_WPR, 0])
    );
    if (!resp.ok) throw new Error("读取配置失败");
    return resp.payload.slice(2);
  }

  async writeCfgRegs(data) {
    const body = new Uint8Array(2 + data.length);
    body[0] = CFG_MASK_RDPR_USER_DATA_WPR;
    body.set(data, 2);
    const resp = await this.cmd(CMD.WRITE_CONFIG, body);
    if (!resp.ok) throw new Error("写入配置失败");
  }

  async unprotect(force = false) {
    if (!force && !this.codeFlashProtected) return false;
    const cfg = (await this.readCfgRegs()).slice(0, 12);
    cfg[0] = 0xa5;
    cfg[1] = 0x5a;
    cfg.fill(0xff, 8, 12);
    await this.writeCfgRegs(cfg);
    await this.reset();
    return true;
  }

  async modifyConfig(apply) {
    const raw = await this.readCfgRegs();
    for (const reg of this.chip.config_registers) apply(raw, reg);
    await this.writeCfgRegs(raw);
    return this.readCfgRegs();
  }

  resetConfig() {
    return this.modifyConfig((raw, reg) => {
      if (reg.reset != null) writeU32(raw, reg.offset, reg.reset);
    });
  }

  enableDebug() {
    return this.modifyConfig((raw, reg) => {
      if (reg.reset != null) writeU32(raw, reg.offset, reg.reset);
      if (reg.enable_debug != null) writeU32(raw, reg.offset, reg.enable_debug);
    });
  }

  disableDebug() {
    return this.modifyConfig((raw, reg) => {
      if (reg.reset != null) writeU32(raw, reg.offset, reg.reset);
      if (reg.disable_debug != null) writeU32(raw, reg.offset, reg.disable_debug);
    });
  }

  async sendKey(checkSum) {
    const resp = await this.cmd(CMD.ISP_KEY, new Uint8Array(0x1e));
    if (!resp.ok) throw new Error("isp_key 失败");
    if (checkSum !== undefined && resp.payload[0] !== checkSum) {
      throw new Error("isp_key 校验失败");
    }
  }

  async eraseCode(sectors) {
    const min = this.chip.device_type === 0x10 ? 4 : 8;
    const n = Math.max(sectors, min);
    const resp = await this.cmd(CMD.ERASE, new Uint8Array(u32le(n)), 8000);
    if (!resp.ok) throw new Error("擦除失败");
    return n;
  }

  async eraseData() {
    if (!this.chip.eeprom_size) throw new Error("芯片不支持 Data EEPROM");
    const sectors = Math.max(this.chip.eeprom_size >> 10, 1);
    const body = new Uint8Array([0, 0, 0, 0, sectors & 0xff]);
    const resp = await this.cmd(CMD.DATA_ERASE, body, 3000);
    if (!resp.ok) throw new Error("擦除 Data EEPROM 失败");
    return sectors;
  }

  chunkBody(address, data, key) {
    const body = new Uint8Array(5 + data.length);
    writeU32(body, 0, address);
    body[4] = Math.floor(Math.random() * 256);
    for (let i = 0; i < data.length; i++) body[5 + i] = data[i] ^ key[i % 8];
    return body;
  }

  async flash(raw, onProgress = () => {}) {
    const key = this.xorKey();
    const keySum = key.reduce((a, b) => (a + b) & 0xff, 0);
    await this.sendKey(keySum);

    let address = 0;
    for (let off = 0; off < raw.length; off += CHUNK) {
      const ch = raw.subarray(off, off + CHUNK);
      await this.flashChunk(address, ch, key);
      address += ch.length;
      onProgress(address, raw.length);
    }
    // an empty write is required to finalize programming
    await this.flashChunk(address, new Uint8Array(0), key);
  }

  async flashChunk(address, data, key) {
    const resp = await this.cmd(CMD.PROGRAM, this.chunkBody(address, data, key), 3000);
    if (!resp.ok) throw new Error(`写入 0x${address.toString(16)} 失败`);
    const status = resp.payload.length ? resp.payload[0] : 0xff;
    if (status !== 0) {
      throw new Error(
        `写入 0x${address.toString(16)} 被 BootROM 拒绝 (status 0x${status.toString(16)})`
      );
    }
  }

  async verify(raw, onProgress = () => {}) {
    const key = this.xorKey();
    const keySum = key.reduce((a, b) => (a + b) & 0xff, 0);
    await this.sendKey(keySum);

    let address = 0;
    for (let off = 0; off < raw.length; off += CHUNK) {
      const ch = raw.subarray(off, off + CHUNK);
      const resp = await this.cmd(CMD.VERIFY, this.chunkBody(address, ch, key), 3000);
      if (!resp.ok) throw new Error("校验响应失败");
      if (resp.payload[0] !== 0) {
        throw new Error(`校验失败: 0x${address.toString(16)} 附近数据不一致`);
      }
      address += ch.length;
      onProgress(address, raw.length);
    }
  }

  async dumpEeprom(onProgress = () => {}) {
    const size = this.chip.eeprom_size;
    if (!size) throw new Error("芯片不支持 Data EEPROM");
    const MAX = 0x3a;
    const out = new Uint8Array(size);
    let address = 0;
    while (address < size) {
      const len = Math.min(MAX, size - address);
      const body = new Uint8Array(6);
      writeU32(body, 0, address);
      body[4] = len & 0xff;
      body[5] = len >> 8;
      const resp = await this.cmd(CMD.DATA_READ, body, 3000);
      if (!resp.ok) throw new Error("读取 EEPROM 失败");
      const data = resp.payload.subarray(2);
      if (data.length !== len) throw new Error("EEPROM 读取长度不匹配");
      out.set(data, address);
      address += len;
      onProgress(address, size);
    }
    return out;
  }
}

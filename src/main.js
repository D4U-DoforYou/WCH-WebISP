import "./style.css";
import devices from "./devices.json";
import { ChipDB, UsbTransport, WchIsp, USB_FILTERS } from "./wchisp.js";
import { loadFirmware } from "./firmware.js";

const $ = (id) => document.getElementById(id);
const els = {
  connect: $("btn-connect"),
  disconnect: $("btn-disconnect"),
  status: $("status"),
  info: $("info"),
  drop: $("drop"),
  dropTitle: $("drop-title"),
  file: $("file"),
  fwInfo: $("fw-info"),
  optAuto: $("opt-auto"),
  optVerify: $("opt-verify"),
  optReset: $("opt-reset"),
  flash: $("btn-flash"),
  verify: $("btn-verify"),
  reset: $("btn-reset"),
  config: $("btn-config"),
  unprotect: $("btn-unprotect"),
  cfgReset: $("btn-cfg-reset"),
  debugOn: $("btn-debug-on"),
  debugOff: $("btn-debug-off"),
  eepromDump: $("btn-eeprom-dump"),
  eepromErase: $("btn-eeprom-erase"),
  progressWrap: $("progress-wrap"),
  bar: $("bar"),
  phase: $("phase"),
  pct: $("pct"),
  done: $("done"),
  autoBanner: $("auto-banner"),
  autoText: $("auto-text"),
  autoCancel: $("btn-auto-cancel"),
  log: $("log"),
  clear: $("btn-clear"),
  chips: $("chips"),
  variants: $("variants"),
  chipLive: $("chip-live"),
  stepper: $("stepper"),
};

const db = new ChipDB(devices);
let transport = null;
let isp = null;
let usbDevice = null;
let firmware = null;
let busy = false;
let flashDone = false;
let autoTimer = null;

// ---------- preferences ----------
const PREF_KEY = "wch-webisp";
const prefMap = { auto: els.optAuto, verify: els.optVerify, reset: els.optReset };
try {
  const saved = JSON.parse(localStorage.getItem(PREF_KEY) ?? "{}");
  for (const [k, el] of Object.entries(prefMap)) if (k in saved) el.checked = !!saved[k];
} catch {
  // ignore corrupted prefs
}
for (const el of Object.values(prefMap)) {
  el.addEventListener("change", () => {
    const out = Object.fromEntries(Object.entries(prefMap).map(([k, e]) => [k, e.checked]));
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify(out));
    } catch {
      // storage unavailable
    }
  });
}

// ---------- ui helpers ----------
function log(msg, cls = "") {
  const line = document.createElement("div");
  if (cls) line.className = cls;
  line.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  els.log.appendChild(line);
  els.log.scrollTop = els.log.scrollHeight;
}

function setBar(pct, phase) {
  const p = Math.max(0, Math.min(100, pct));
  els.progressWrap.hidden = false;
  els.bar.style.width = `${p}%`;
  els.bar.classList.toggle("complete", p >= 100);
  els.progressWrap.classList.toggle("complete", p >= 100);
  els.pct.textContent = `${Math.round(p)}%`;
  if (phase) els.phase.textContent = phase;
}

function phaseProgress(label, from, to) {
  return (done, total) => setBar(from + ((to - from) * done) / total, label);
}

function updateStepper() {
  const flags = [!!isp, !!isp, !!firmware, flashDone];
  const active = flags.findIndex((f) => !f);
  els.stepper.querySelectorAll("li").forEach((li, i) => {
    li.classList.toggle("done", flags[i]);
    li.classList.toggle("active", i === active);
  });
}

function refresh() {
  const connected = !!isp;
  els.connect.disabled = busy || connected || !navigator.usb;
  els.disconnect.disabled = busy || !connected;
  els.flash.disabled = busy || !connected || !firmware;
  els.verify.disabled = busy || !connected || !firmware;
  for (const b of [els.reset, els.config, els.cfgReset, els.debugOn, els.debugOff]) {
    b.disabled = busy || !connected;
  }
  els.unprotect.disabled = busy || !connected || !WchIsp.supportCodeFlashProtect(isp?.chip ?? {});
  const hasEeprom = connected && isp.chip.eeprom_size > 0;
  els.eepromDump.disabled = busy || !hasEeprom;
  els.eepromErase.disabled = busy || !hasEeprom;
  els.status.textContent = connected ? `已连接: ${isp.chip.name}` : "未连接";
  els.status.classList.toggle("on", connected);
  els.chipLive.classList.toggle("connected", connected);
  updateStepper();
}

function renderInfo() {
  els.info.replaceChildren();
  if (!isp) {
    els.info.hidden = true;
    return;
  }
  const i = isp.info();
  const rows = [
    ["芯片", i.chip],
    ["Code Flash", `${i.flashKiB} KiB`],
    ...(i.eeprom ? [["Data EEPROM", `${i.eeprom} Bytes`]] : []),
    ["UID", i.uid],
    ["BTVER", i.btver],
    ...(i.protectSupported ? [["读保护", i.protected ? "已启用" : "未启用"]] : []),
  ];
  for (const [k, v] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v;
    els.info.append(dt, dd);
  }
  els.info.hidden = false;
}

// static markup, no user input
const CHIP_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 3v3M12 3v3M15 3v3M9 18v3M12 18v3M15 18v3M3 9h3M3 12h3M3 15h3M18 9h3M18 12h3M18 15h3"/></svg>';

let selectedFamily = devices[0].name;

function renderChips() {
  els.chips.replaceChildren();
  const liveFamily = isp?.chip.family;
  for (const fam of devices) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "fam";
    btn.classList.toggle("sel", fam.name === selectedFamily);
    btn.classList.toggle("live", fam.name === liveFamily);
    btn.insertAdjacentHTML("afterbegin", CHIP_ICON);
    const text = document.createElement("span");
    const title = document.createElement("b");
    title.textContent = fam.name.replace(/ Series$/, "");
    const sub = document.createElement("small");
    sub.textContent = fam.usb ? `${fam.variants.length} 个型号` : "仅串口 ISP";
    if (!fam.usb) sub.className = "warn";
    text.append(title, sub);
    btn.append(text);
    btn.addEventListener("click", () => {
      selectedFamily = fam.name;
      renderChips();
    });
    els.chips.append(btn);
  }
  renderVariants();
}

function renderVariants() {
  els.variants.replaceChildren();
  const fam = devices.find((f) => f.name === selectedFamily);
  fam.variants.forEach((v, i) => {
    const s = document.createElement("span");
    s.className = "pkg";
    if (!v.usb) s.classList.add("no");
    if (isp && isp.chip.name === v.name) s.classList.add("live");
    s.textContent = v.name;
    s.style.animationDelay = `${Math.min(i, 20) * 15}ms`;
    els.variants.append(s);
  });
}

// ---------- session ----------
async function closeSession() {
  cancelAuto();
  const t = transport;
  transport = null;
  isp = null;
  usbDevice = null;
  if (t) await t.close();
  renderInfo();
  renderChips();
  refresh();
}

async function openDevice(device) {
  const t = new UsbTransport(device);
  try {
    await t.open();
    transport = t;
    usbDevice = device;
    isp = await WchIsp.connect(t, db);
  } catch (e) {
    await t.close();
    transport = null;
    usbDevice = null;
    isp = null;
    throw e;
  }
  flashDone = false;
  els.done.hidden = true;
  els.progressWrap.hidden = true;
  const i = isp.info();
  log(`已连接 ${i.chip}，UID ${i.uid}，BTVER ${i.btver}`, "ok");
  if (i.protected) log("警告: Code Flash 处于读保护，烧录前需先解除保护", "err");
  selectedFamily = isp.chip.family;
  renderChips();
  renderInfo();
  scheduleAuto();
}

async function run(fn) {
  if (busy) return;
  busy = true;
  refresh();
  try {
    await fn();
  } catch (e) {
    log(`错误: ${e?.message ?? e}`, "err");
  } finally {
    busy = false;
    refresh();
  }
}

// ---------- auto flash ----------
function cancelAuto() {
  if (autoTimer) clearInterval(autoTimer);
  autoTimer = null;
  els.autoBanner.hidden = true;
}

function scheduleAuto() {
  if (!els.optAuto.checked) return;
  if (!firmware) {
    log("已开启自动烧录，但尚未选择固件；选择固件后请手动点击烧录");
    return;
  }
  let left = 3;
  const tick = () => {
    els.autoText.textContent = `${left} 秒后自动烧录 ${firmware.name}...`;
  };
  els.autoBanner.hidden = false;
  tick();
  autoTimer = setInterval(() => {
    left -= 1;
    if (left > 0) return tick();
    cancelAuto();
    run(flashFirmware);
  }, 1000);
}

els.autoCancel.addEventListener("click", () => {
  cancelAuto();
  log("已取消自动烧录");
});

// ---------- actions ----------
async function flashFirmware() {
  const data = firmware.data;
  flashDone = false;
  els.done.hidden = true;
  if (data.length > isp.chip.flash_size) {
    throw new Error(`固件 ${data.length} 字节超出 Code Flash ${isp.chip.flash_size} 字节`);
  }
  if (isp.codeFlashProtected) {
    if (!confirm("芯片处于读保护，需先解除保护（会擦除 Flash 并复位设备）。继续？")) return;
    await isp.unprotect();
    log("已解除读保护，设备已复位。请重新进入 ISP 模式后再次连接。", "ok");
    await closeSession();
    return;
  }
  const verify = els.optVerify.checked;
  setBar(0, "擦除中...");
  const sectors = await isp.eraseCode(Math.ceil(data.length / 1024));
  log(`已擦除 ${sectors} 个扇区`);
  log(`开始写入 ${data.length} 字节...`);
  await isp.flash(data, phaseProgress("写入中...", 4, verify ? 60 : 100));
  log("写入完成", "ok");
  if (verify) {
    log("开始校验...");
    await isp.verify(data, phaseProgress("校验中...", 60, 100));
    log("校验通过", "ok");
  }
  setBar(100, "完成");
  flashDone = true;
  els.done.hidden = false;
  if (els.optReset.checked) {
    await isp.reset();
    log("设备已复位运行", "ok");
    await closeSession();
  }
}

els.connect.addEventListener("click", () =>
  run(async () => {
    const device = await navigator.usb.requestDevice({ filters: USB_FILTERS });
    await openDevice(device);
  })
);

els.disconnect.addEventListener("click", () => run(closeSession));
els.flash.addEventListener("click", () => {
  cancelAuto();
  run(flashFirmware);
});

els.verify.addEventListener("click", () =>
  run(async () => {
    await isp.verify(firmware.data, phaseProgress("校验中...", 0, 100));
    log("校验通过", "ok");
  })
);

els.reset.addEventListener("click", () =>
  run(async () => {
    await isp.reset();
    log("设备已复位", "ok");
    await closeSession();
  })
);

els.config.addEventListener("click", () =>
  run(async () => {
    for (const line of await isp.dumpConfig()) log(line);
  })
);

els.unprotect.addEventListener("click", () =>
  run(async () => {
    if (!confirm("解除读保护会擦除 Code Flash 并复位设备。继续？")) return;
    await isp.unprotect(true);
    log("已解除读保护，设备已复位。请重新进入 ISP 模式后再次连接。", "ok");
    await closeSession();
  })
);

const hexOf = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");

els.cfgReset.addEventListener("click", () =>
  run(async () => {
    if (!confirm("将配置寄存器恢复为默认值？")) return;
    log(`配置已写入: ${hexOf(await isp.resetConfig())}`, "ok");
  })
);

els.debugOn.addEventListener("click", () =>
  run(async () => {
    if (!confirm("启用调试接口（会改写配置寄存器）？")) return;
    log(`配置已写入: ${hexOf(await isp.enableDebug())}`, "ok");
  })
);

els.debugOff.addEventListener("click", () =>
  run(async () => {
    if (!confirm("禁用调试接口（会改写配置寄存器）？")) return;
    log(`配置已写入: ${hexOf(await isp.disableDebug())}`, "ok");
  })
);

els.eepromDump.addEventListener("click", () =>
  run(async () => {
    const data = await isp.dumpEeprom(phaseProgress("读取 EEPROM...", 0, 100));
    const url = URL.createObjectURL(new Blob([data], { type: "application/octet-stream" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${isp.chip.name}-eeprom.bin`;
    a.click();
    URL.revokeObjectURL(url);
    log(`已导出 EEPROM ${data.length} 字节`, "ok");
  })
);

els.eepromErase.addEventListener("click", () =>
  run(async () => {
    if (!confirm("擦除 Data EEPROM？")) return;
    const n = await isp.eraseData();
    log(`已擦除 ${n} 个 Data 扇区`, "ok");
  })
);

els.clear.addEventListener("click", () => els.log.replaceChildren());

// ---------- firmware input ----------
async function handleFile(f) {
  firmware = null;
  flashDone = false;
  els.done.hidden = true;
  els.drop.classList.remove("loaded");
  if (f) {
    try {
      firmware = await loadFirmware(f);
      firmware.name = f.name;
      els.dropTitle.textContent = f.name;
      els.fwInfo.textContent = `${firmware.data.length} 字节，起始地址 0x${firmware.baseAddr
        .toString(16)
        .toUpperCase()}`;
      els.drop.classList.add("loaded");
    } catch (e) {
      els.dropTitle.textContent = "点击或拖入固件";
      els.fwInfo.textContent = `加载失败: ${e.message}`;
      log(`固件加载失败: ${e.message}`, "err");
    }
  }
  refresh();
}

els.file.addEventListener("change", () => handleFile(els.file.files[0]));
for (const ev of ["dragenter", "dragover"]) {
  els.drop.addEventListener(ev, (e) => {
    e.preventDefault();
    els.drop.classList.add("over");
  });
}
for (const ev of ["dragleave", "drop"]) {
  els.drop.addEventListener(ev, () => els.drop.classList.remove("over"));
}
els.drop.addEventListener("drop", (e) => {
  e.preventDefault();
  handleFile(e.dataTransfer.files[0]);
});

// ---------- webusb ----------
renderChips();
log("准备就绪，请先让芯片进入 ISP 模式");

if (!navigator.usb) {
  $("unsupported").hidden = false;
  els.connect.disabled = true;
} else {
  navigator.usb.addEventListener("disconnect", (e) => {
    if (e.device === usbDevice) {
      log("设备已断开");
      closeSession();
    }
  });
  navigator.usb.addEventListener("connect", (e) => {
    if (!isp) run(() => openDevice(e.device));
  });
  // reuse a previously granted device
  navigator.usb.getDevices().then((devs) => {
    const d = devs.find((x) =>
      USB_FILTERS.some((f) => f.vendorId === x.vendorId && f.productId === x.productId)
    );
    if (d) run(() => openDevice(d));
  });
}

refresh();

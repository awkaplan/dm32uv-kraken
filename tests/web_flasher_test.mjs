#!/usr/bin/env node
// The web installer (web/) end to end against a simulated radio (tests/web/mock_radio.mjs): the real
// flows, link, protocols and patch code, with a scripted person in place of the page.
//
//   node tests/web_flasher_test.mjs [--stock STOCK.bin] [--out out/kraken]
//
// Needs a build (out/kraken/: the update file, web/kraken_patch.json and web/reader.bin) and the stock
// image from dm32uv-re (found as tools/build.sh finds it, or --stock). The patch holds one build per stock firmware
// (docs/firmware-builds.md); the L01 and 049 scenarios also need out/stock/ (tools/fetch_stock.py) and their builds
// (out/kraken-l01/, out/kraken-049/), and are skipped without them. The simulated radio plays the
// boot ROM and our reader's protocol; the reader's own code is tested in QEMU (tests/reader_qemu_test.py).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MockRadio, simulateUpdate } from "./web/mock_radio.mjs";
import { loadPatch, APP, UNIT, VERSION_AT, SECTOR } from "../web/lib/image.js";
import { install, installFromBackup, restoreStock } from "../web/lib/flow.js";
import { Recorder } from "../web/lib/diag.js";
import { zip } from "../web/lib/zip.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []));

function findStock() {
  if (args.stock) return args.stock;
  const rel = "data/firmware/patching/progmem_stock_DP570UV_20260926_FULL.bin";
  const roots = [process.env.DM32UV_RE, path.join(REPO, "../dm32uv-re"), path.join(REPO, "../dm32/dm32uv-re")].filter(Boolean);
  for (const r of roots) if (fs.existsSync(path.join(r, rel))) return path.join(r, rel);
  throw new Error("no stock image: pass --stock or set DM32UV_RE");
}

const outDir = path.resolve(REPO, args.out || "out/kraken");
const STOCK = new Uint8Array(fs.readFileSync(findStock()));
const UPDATE = new Uint8Array(fs.readFileSync(path.join(outDir, "kraken_update_BFUV32-V2.bin")));
const BUNDLE = loadPatch(JSON.parse(fs.readFileSync(path.join(outDir, "web/kraken_patch.json"), "utf8")));
const PATCH = BUNDLE.builds.find((b) => b.firmware === "DM32.00.01.048");
const READER_BIN = new Uint8Array(fs.readFileSync(path.join(outDir, "web/reader.bin")));
const READER = { bin: READER_BIN, load: BUNDLE.reader.load, entry: BUNDLE.reader.entry };
// The other builds: their stock image (out/stock/<id>/) and update file (out/kraken-<id>/), when there
function otherBuild(id, firmware) {
  const stock = path.join(REPO, `out/stock/${id}/progmem_stock_${id}.bin`);
  const update = path.join(outDir + `-${id}`, "kraken_update_BFUV32-V2.bin");
  const build = BUNDLE.builds.find((b) => b.firmware === firmware);
  if (!build || !fs.existsSync(stock) || !fs.existsSync(update)) return null;
  return { build, stock: new Uint8Array(fs.readFileSync(stock)), update: new Uint8Array(fs.readFileSync(update)) };
}
const OTHER = { l01: otherBuild("l01", "DM32.01.L01.048"), "049": otherBuild("049", "DM32.01.01.049") };
const SUPPORTED = /Kraken works on DM32\.00\.01\.048, DM32\.01\.L01\.048 or DM32\.01\.01\.049\./;

let failures = 0;
function ok(cond, what) {
  console.log(`  ${cond ? "PASS" : "FAIL"} ${what}`);
  if (!cond) failures++;
}
const same = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

// A radio of its own: stock, with a made-up per-unit sector
function stockRadio() {
  const f = new Uint8Array(STOCK);
  for (let i = 0; i < SECTOR; i++) f[UNIT + i] = (i * 37 + 11) & 0xff;
  return f;
}

// A radio on another supported build (out/stock/<id>/), with the same made-up per-unit sector
const L01_AT = 0xab858;
function otherRadio(o) {
  const f = new Uint8Array(o.stock);
  for (let i = 0; i < SECTOR; i++) f[UNIT + i] = (i * 37 + 11) & 0xff;
  return f;
}
// A radio on a build Kraken does not support: DM32.01.01.047's string at 049's spot, nothing readable at the others
function unsupportedRadio() {
  const f = stockRadio();
  f.set(Buffer.from("de7e0303de7e030382760303de7e0303de7e0303de7e0303", "hex"), VERSION_AT);
  f.set(Buffer.from("DM32.01.01.047\0" + "2025-08-01\0", "latin1"), 0xada20 + 0x40);
  return f;
}

// The person: does what each prompt says, unless the test says otherwise
function person(radio, { onAsk = {}, wrongUpdaterMode = false } = {}) {
  const seen = { asks: [], checks: {}, saved: null, done: null, statuses: [], bauds: [] };
  const open = radio.port.open;
  radio.port.open = async (o) => {
    await open(o);
    seen.bauds.push(o.baudRate);
  };
  const ui = {
    phase() {},
    log() {},
    progress() {},
    status(t) {
      seen.statuses.push(t);
    },
    show({ id }) {
      if (id === "on") setTimeout(() => radio.powerOn("normal"), 30);
    },
    check(id, label, okv, detail) {
      seen.checks[id] = { ok: okv, detail };
    },
    async ask({ id, title, button }) {
      if (!id || !title || !button) ok(false, `screen ${id} has an id, a title and a button`);
      seen.asks.push(id);
      if (onAsk[id]) return onAsk[id](radio, seen);
      if (id === "off" || id === "verify") radio.powerOff();
      if (id === "update-mode") {
        radio.powerOff();
        setTimeout(() => radio.powerOn(wrongUpdaterMode ? "normal" : "updater"), 30);
      }
      return "primary";
    },
    async saveBackup(bytes) {
      radio.powerOff();
      seen.saved = new Uint8Array(bytes);
    },
    done(d) {
      seen.done = d;
    },
  };
  return { ui, seen };
}

function envFor(radio, more = {}) {
  return { bundle: BUNDLE, reader: READER, log: () => {}, requestPort: async () => radio.port, ...more };
}

// A Mac: WebUSB is there. `allowed` is whether the page was already given the cable as a USB device.
function macEnv(radio, { allowed = false } = {}) {
  const usb = { prompts: 0 };
  const env = envFor(radio, {
    platform: "mac",
    usbDevice: async (filter, prompt) => {
      if (filter.vendorId !== radio.usb.vendorId || filter.productId !== radio.usb.productId) return null;
      if (allowed) return radio.usb;
      if (!prompt) return null;
      usb.prompts++;
      return radio.usb;
    },
  });
  return { env, usb };
}

async function scenario(name, fn) {
  console.log(`\n${name}`);
  const t = Date.now();
  try {
    await fn();
  } catch (e) {
    ok(false, `threw ${e.code || e.name}: ${e.message}`);
  }
  console.log(`  (${((Date.now() - t) / 1000).toFixed(1)} s)`);
}

async function expectError(p, code) {
  try {
    await p;
  } catch (e) {
    return e.code === code ? e : (ok(false, `error code ${e.code} (${e.message}), expected ${code}`), e);
  }
  ok(false, `no error, expected ${code}`);
  return null;
}

// --- the patch alone ---
await scenario("patch: stock + records = this build's update file", async () => {
  const { krakenUpdate, classify } = await import("../web/lib/image.js");
  ok(same(await krakenUpdate(stockRadio(), PATCH), UPDATE), "update file is byte-identical to out/kraken/kraken_update_BFUV32-V2.bin");
  ok((await classify(stockRadio(), PATCH)) === "stock", "a stock image classifies as stock");
  ok((await classify(simulateUpdate(stockRadio(), UPDATE), PATCH)) === "kraken", "an installed image classifies as kraken");
  const carried = PATCH.records.reduce((n, r) => n + r.data.filter((b, k) => b === STOCK[r.at + k] && b !== 0xff).length, 0);
  ok(carried === 0, `no unchanged stock byte is carried in the patch (${carried})`);
});

// --- the one-button flow ---
await scenario("install: stock radio; our reader loaded and run; fastest rate; CRC-checked backup", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before);
  const { ui, seen } = person(radio);
  await install(envFor(radio), ui);
  const up = radio.uploaded;
  const sent = new Uint8Array(up.reduce((n, f) => n + f.data.length, 0));
  up.forEach((f) => sent.set(f.data, f.addr - PATCH.reader.load));
  ok(same(sent, READER_BIN) && up[0].addr === PATCH.reader.load, `the ROM got exactly reader.bin at ${PATCH.reader.load.toString(16)} (${up.length} DOWNLOAD frames)`);
  ok(radio.runAt === PATCH.reader.entry, "RUN at the reader's entry");
  ok(radio.totalDataFrames >= 258, `backup streamed in 4 KB frames (${radio.totalDataFrames} in all)`);
  ok(seen.saved && same(seen.saved, before), "saved backup is exactly the radio's flash");
  ok(same(radio.flash, simulateUpdate(before, UPDATE)), "radio holds the Kraken update, boot area and per-unit sector untouched");
  ok(seen.checks.version?.ok === true && seen.checks.stock?.ok === true, "version and stock checks passed");
  ok(seen.checks.verify?.ok === true, "post-install CRC check passed");
  ok(!seen.asks.includes("untested-firmware"), "no untested-firmware warning on DM32.00.01.048 (tested on a radio)");
  ok(seen.done?.id === "installed", "finished");
  ok(seen.bauds.includes(1500000), `ran the reader at 1.5 Mbaud (${[...new Set(seen.bauds)].join(", ")})`);
});

await scenario("install: corrupted and cut-off frames are asked for again", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before, { corruptFrames: [3, 100], loseFrames: [200] });
  const { ui, seen } = person(radio);
  await install(envFor(radio), ui);
  ok(radio.corrupted.size === 3, "three frames were damaged");
  ok(seen.saved && same(seen.saved, before), "saved backup is exact");
});

await scenario("install: a wrong byte in a good frame is caught by the sector CRC", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before, { misreadOnce: 0x5123 });
  const { ui, seen } = person(radio);
  await install(envFor(radio), ui);
  ok(radio.opts.misreadOnce === 0, "the byte was misread once");
  ok(seen.saved && same(seen.saved, before), "saved backup is exact");
});

await scenario("install: cable chip limited to 1 Mbaud: the next rate down", async () => {
  const radio = new MockRadio(stockRadio(), { maxHostBaud: 1000000 });
  const { ui, seen } = person(radio);
  await install(envFor(radio), ui);
  ok(seen.bauds.includes(750000) && !seen.bauds.includes(1500000), `ran at 750 kbaud (${[...new Set(seen.bauds)].join(", ")})`);
  ok(seen.done?.id === "installed", "finished");
});

await scenario("install: Prolific PL2303 cable: stays at 115200 without trying fast rates", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before, { usbInfo: { usbVendorId: 0x067b, usbProductId: 0x2303 }, garbleAbove: 115200 });
  const { ui, seen } = person(radio);
  await install(envFor(radio), ui);
  ok(seen.bauds.every((b) => b === 115200), `only 115200 opened (${[...new Set(seen.bauds)].join(", ")})`);
  ok(seen.saved && same(seen.saved, before), "saved backup is exact");
  ok(seen.done?.id === "installed", "finished");
});

await scenario("install on a Mac with a Prolific cable: Apple's driver is bypassed over WebUSB", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before, { usbInfo: { usbVendorId: 0x067b, usbProductId: 0x2303 }, appleProlific: true });
  const { ui, seen } = person(radio);
  const { env, usb } = macEnv(radio);
  await install(env, ui);
  ok(seen.asks.includes("usb-access") && usb.prompts === 1, "asked once for the cable as a USB device");
  ok(seen.bauds.length === 0, "the serial port was never opened");
  ok(radio.usb.rates.length > 0 && radio.usb.rates.every((b) => b === 115200), `the chip was set to 115200 directly (${[...new Set(radio.usb.rates)].join(", ")})`);
  ok(seen.saved && same(seen.saved, before), "saved backup is exact");
  ok(seen.done?.id === "installed" && same(radio.flash, simulateUpdate(before, UPDATE)), "installed and the flash is exactly the build");
});

await scenario("Mac, Prolific, USB access already allowed: no extra prompt", async () => {
  const radio = new MockRadio(stockRadio(), { usbInfo: { usbVendorId: 0x067b, usbProductId: 0x2303 }, appleProlific: true });
  const { ui, seen } = person(radio);
  const { env, usb } = macEnv(radio, { allowed: true });
  await install(env, ui);
  ok(!seen.asks.includes("usb-access") && usb.prompts === 0, "no prompt");
  ok(seen.done?.id === "installed", "finished");
});

await scenario("Mac, Prolific, another driver holds the cable: falls back to its serial port", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before, { usbInfo: { usbVendorId: 0x067b, usbProductId: 0x2303 }, usbClaimFails: true });
  const { ui, seen } = person(radio);
  const { env } = macEnv(radio);
  await install(env, ui);
  ok(radio.usb.rates.length === 0 && seen.bauds.includes(115200), "used the serial port");
  ok(seen.saved && same(seen.saved, before) && seen.done?.id === "installed", "finished");
});

await scenario("Mac, Prolific, Apple's driver and no USB access: stops with the radio never heard", async () => {
  const radio = new MockRadio(stockRadio(), { usbInfo: { usbVendorId: 0x067b, usbProductId: 0x2303 }, appleProlific: true, usbClaimFails: true });
  const { ui, seen } = person(radio);
  const { env } = macEnv(radio);
  env.bootWaitMs = 400;
  const e = await expectError(install(env, ui), "no-boot");
  ok(/allow access/.test(e?.message || ""), "the message says to allow access to the cable");
  ok(!radio.events.includes("erase"), "nothing written");
});

await scenario("install: the cable delivers nothing at power-on: says so, writes nothing", async () => {
  const radio = new MockRadio(stockRadio());
  radio.powerOn = () => radio.powerOff(); // the radio never sends its start-up message
  const { ui } = person(radio);
  const env = envFor(radio);
  env.bootWaitMs = 400;
  const e = await expectError(install(env, ui), "no-boot");
  ok(/nothing at all/.test(e?.message || ""), "the message says nothing came back");
  ok(!radio.events.includes("erase"), "nothing written");
});

await scenario("install: the cable delivers only noise at power-on: says so", async () => {
  const radio = new MockRadio(stockRadio());
  radio.powerOn = () => {
    radio.powerOff();
    radio.emit([0, 0, 0, 0, 0x20, 0, 0, 0x10, 0, 0, 0, 0]); // a line held low with glitches
  };
  const { ui } = person(radio);
  const env = envFor(radio);
  env.bootWaitMs = 400;
  const e = await expectError(install(env, ui), "no-boot");
  ok(/only delivered noise \(12 bytes\)/.test(e?.message || ""), "the message says it heard noise, and how much");
  ok(!radio.events.includes("erase"), "nothing written");
});

await scenario("install: fast rates open but garble: falls back to 115200", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before, { garbleAbove: 115200 });
  const { ui, seen } = person(radio);
  await install(envFor(radio), ui);
  ok(seen.saved && same(seen.saved, before), "saved backup is exact at 115200");
  ok(seen.done?.id === "installed", "finished");
});

await scenario("install: CH340 case: reader hears the PING at 500k but its PONG is lost, so it stays fast", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before, { replyLostAbove: 115200, sendsOnly: [500000] });
  const { ui, seen } = person(radio);
  await install(envFor(radio), ui);
  ok(seen.bauds.includes(1500000) && seen.bauds.includes(750000) && seen.bauds.includes(500000), `all three rates were tried (${[...new Set(seen.bauds)].join(", ")})`);
  ok(seen.saved && same(seen.saved, before), "saved backup is exact at 115200");
  ok(seen.done?.id === "installed", "finished");
});

for (const [id, firmware] of [["l01", "DM32.01.L01.048"], ["049", "DM32.01.01.049"]]) {
  await scenario(`install: a ${firmware} radio gets the ${firmware} build`, async () => {
    const o = OTHER[id];
    if (!o) return ok(true, `skipped: no out/stock/${id}/ or out/kraken-${id}/ (tools/fetch_stock.py, tools/build.sh)`);
    const before = otherRadio(o);
    const radio = new MockRadio(before);
    const { ui, seen } = person(radio);
    await install(envFor(radio), ui);
    ok(seen.checks.version?.ok === true, "version check passes");
    const w = seen.asks.indexOf("untested-firmware");
    ok(w >= 0 && seen.asks.filter((a) => a === "untested-firmware").length === 1 && w < seen.asks.indexOf("update-mode"),
      `the untested-firmware warning is shown once, before the update-mode prompt (${seen.asks.join(", ")})`);
    ok(same(seen.saved, before), "the backup is the radio's stock image");
    ok(same(radio.flash, simulateUpdate(before, o.update)), `radio holds out/kraken-${id}/kraken_update_BFUV32-V2.bin`);
    ok(seen.checks.verify?.ok === true && seen.done?.id === "installed", "checked and finished");
  });
}

await scenario("install: Cancel on the untested-firmware warning (DM32.01.L01.048) writes nothing", async () => {
  const o = OTHER.l01;
  if (!o) return ok(true, "skipped: no L01 stock image or build");
  const before = otherRadio(o);
  const radio = new MockRadio(before);
  const { ui, seen } = person(radio, { onAsk: { "untested-firmware": () => "secondary" } });
  const diag = new Recorder();
  const e = await expectError(install(envFor(radio, { diag }), ui), "stopped");
  ok(/Nothing was written/.test(e?.message), `says nothing was written (${e?.message})`);
  ok(same(seen.saved, before), "the backup was still taken and saved");
  ok(!seen.asks.includes("update-mode") && !radio.events.includes("erase") && same(radio.flash, before), "no update-mode prompt, radio unchanged");
  ok(diag.facts.untestedWarning?.accepted === false && diag.facts.untestedWarning?.firmware === "DM32.01.L01.048", "diagnostics record the declined warning");
});

await scenario("install: a firmware Kraken does not support stops before the backup and names it", async () => {
  const radio = new MockRadio(unsupportedRadio());
  const { ui, seen } = person(radio);
  const e = await expectError(install(envFor(radio), ui), "version");
  ok(seen.checks.version?.ok === false && seen.checks.version.detail === "The radio reports DM32.01.01.047.", `version check names what the radio reports (${seen.checks.version?.detail})`);
  ok(/This radio has firmware DM32\.01\.01\.047\./.test(e?.message) && SUPPORTED.test(e?.message) && /Nothing was changed/.test(e?.message), `the refusal names it and the supported builds (${e?.message})`);
  ok(radio.dataFrames <= 4, `only the boot and version sectors were read (${radio.dataFrames})`);
  ok(seen.saved === null && !radio.events.includes("erase"), "no backup prompt, nothing written");
});

// Issue 10: an NRF 049 radio (its string is DM32.NRF.01.049 at 0xaea44, not at a supported build's place)
await scenario("install: the NRF 049 string at its own place is named, nothing written", async () => {
  const before = stockRadio();
  before.fill(0xff, VERSION_AT, VERSION_AT + 24);
  before.set(Buffer.from("DM32.NRF.01.049\0", "latin1"), 0xaea44);
  const radio = new MockRadio(before);
  const { ui, seen } = person(radio);
  const e = await expectError(install(envFor(radio), ui), "version");
  ok(seen.checks.version?.detail === "The radio reports DM32.NRF.01.049.", `version check names it (${seen.checks.version?.detail})`);
  ok(/^This radio has firmware DM32\.NRF\.01\.049\. Kraken works on DM32\.00\.01\.048/.test(e?.message) && SUPPORTED.test(e?.message), `refusal names it and lists the supported builds (${e?.message})`);
  ok(seen.saved === null && !radio.events.includes("erase") && same(radio.flash, before), "no backup, radio unchanged");
});

await scenario("install: another build whose string is in a version sector is named", async () => {
  const before = stockRadio();
  before.fill(0, VERSION_AT, VERSION_AT + 24);
  before.set(Buffer.from("DM32.00.01.050\0", "latin1"), VERSION_AT + 0x140);
  const radio = new MockRadio(before);
  const { ui } = person(radio);
  const e = await expectError(install(envFor(radio), ui), "version");
  ok(/This radio has firmware DM32\.00\.01\.050\./.test(e?.message) && SUPPORTED.test(e?.message), `named (${e?.message})`);
});

await scenario("install: no version string anywhere it looks", async () => {
  const before = stockRadio();
  before.fill(0xff, VERSION_AT, VERSION_AT + 24);
  const radio = new MockRadio(before);
  const { ui, seen } = person(radio);
  const e = await expectError(install(envFor(radio), ui), "version");
  ok(seen.checks.version?.detail === "No DM32 version string at the places Kraken checks.", "check says no version string where it looks");
  ok(/firmware of an unknown version/.test(e?.message), `refusal says unknown (${e?.message})`);
});

await scenario("install: the 00.01.048 string away from its own spot does not pass", async () => {
  const before = stockRadio();
  before.fill(0xff, VERSION_AT, VERSION_AT + 24);
  before.set(Buffer.from("DM32.00.01.048\0", "latin1"), L01_AT);
  const radio = new MockRadio(before);
  const { ui, seen } = person(radio);
  await expectError(install(envFor(radio), ui), "version");
  ok(seen.checks.version?.ok === false, "refused: only 0xadaa0 counts");
});

await scenario("install: a radio already on this Kraken build (known from CRCs, no backup read)", async () => {
  const radio = new MockRadio(simulateUpdate(stockRadio(), UPDATE));
  const { ui, seen } = person(radio);
  await install(envFor(radio), ui);
  ok(seen.done?.id === "already", "says it is already installed");
  ok(radio.dataFrames <= 4 && !radio.events.includes("erase"), "nothing read beyond the checks, nothing written");
});

await scenario("install: modified firmware (an earlier Kraken build) is refused from CRCs", async () => {
  const f = stockRadio();
  for (let s = 0x20000; s < 0x40000; s += SECTOR) f[s + 5] ^= 0xff;
  const radio = new MockRadio(f);
  const { ui, seen } = person(radio);
  await expectError(install(envFor(radio), ui), "not-stock");
  ok(seen.checks.stock?.ok === false, "stock check failed");
  ok(radio.dataFrames <= 4 && seen.saved === null && !radio.events.includes("erase"), "no backup read, nothing written");
});

await scenario("install: an earlier Kraken build is named as Kraken and points at Update (issue #2)", async () => {
  const f = simulateUpdate(stockRadio(), UPDATE);
  const t = PATCH.target.sector_crc32, st = PATCH.stock.sector_crc32;
  const i = t.findIndex((c, k) => c !== st[k]);
  f[APP + i * SECTOR + 7] ^= 0xff;                 // a sector Kraken changes, now differing from this build
  const radio = new MockRadio(f);
  const { ui } = person(radio);
  const e = await expectError(install(envFor(radio), ui), "not-stock");
  ok(/already runs an earlier Kraken/.test(e?.message || ""), "message names the earlier Kraken and Update");
  ok(!radio.events.includes("erase"), "nothing written");
});

await scenario("install: stock restored earlier with padding in its last block is still stock", async () => {
  const f = stockRadio();
  const pad = APP + Math.ceil((PATCH.stock.end - APP) / 1024) * 1024;
  f.fill(0x00, PATCH.stock.end, pad);
  const radio = new MockRadio(f);
  const { ui, seen } = person(radio);
  await install(envFor(radio), ui);
  ok(seen.saved && same(seen.saved, f), "backed up and installed");
  ok(seen.done?.id === "installed", "finished");
});

await scenario("install: the radio is not in update mode, then the person stops", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before, { bootWindowMs: 300 });
  const { ui, seen } = person(radio, { wrongUpdaterMode: true, onAsk: { "no-updater": () => "secondary" } });
  await expectError(install(envFor(radio), ui), "stopped");
  ok(seen.asks.includes("no-updater"), "told the person the updater did not answer");
  ok(same(radio.flash, before), "nothing written");
});

await scenario("install: the cable dies mid-flash, the person tries again", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before, { dieAfterBlocks: 300 });
  const { ui, seen } = person(radio);
  await install(envFor(radio), ui);
  ok(seen.asks.includes("flash-failed"), "told the person the install did not finish");
  ok(radio.events.filter((e) => e === "erase").length === 2, "flashed twice");
  ok(same(radio.flash, simulateUpdate(before, UPDATE)), "radio holds the Kraken update after the retry");
  ok(seen.checks.verify?.ok === true, "post-install CRC check passed");
});

await scenario("install: a bad write is caught by the post-install CRC check", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before);
  let damaged = false;
  const { ui, seen } = person(radio, {
    onAsk: {
      "verify": (r) => {
        if (!damaged) {
          damaged = true;
          r.flash[0x60000] ^= 0x80;
        }
        r.powerOff();
        return "primary";
      },
    },
  });
  await install(envFor(radio), ui);
  ok(seen.asks.includes("verify-failed"), "noticed the bad sector and offered to install again");
  ok(same(radio.flash, simulateUpdate(before, UPDATE)), "radio holds the Kraken update after the second install");
});

// --- the diagnostics recorder (web/lib/diag.js) on the real flows ---

// Trace events whose kept bytes contain 12 bytes in a row of the stock firmware or the update file
function firmwareInTrace(diag) {
  const hay = [Buffer.from(STOCK), Buffer.from(UPDATE)];
  const found = [];
  for (const e of diag.trace.items()) {
    if (!e.hex || e.hex.length < 24) continue;
    const b = Buffer.from(e.hex, "hex");
    for (let i = 0; i + 12 <= b.length; i++) {
      const w = b.subarray(i, i + 12);
      if (new Set(w).size < 6) continue; // padding (a space and zeros, say) is in any image
      if (hay.some((h) => h.indexOf(w) >= 0)) {
        found.push(e);
        break;
      }
    }
  }
  return found;
}

async function diagFiles(diag) {
  const files = diag.files({ page: { release: "test" } });
  return { files, by: Object.fromEntries(files.map((f) => [f.name, f.data])), size: (await zip(files)).length };
}

await scenario("diagnostics: a full install leaves facts and a trace, and no firmware", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before, { corruptFrames: [50] });
  const { ui, seen } = person(radio);
  const diag = new Recorder();
  await install(envFor(radio, { diag }), ui);
  ok(seen.done?.id === "installed", "finished");
  const f = diag.facts;
  ok(f.reader?.baud === 1500000 && f.reader.tries[0]?.result === "ok", `reader facts (${JSON.stringify(f.reader)})`);
  ok(f.radio?.version.startsWith(PATCH.firmware) && f.radio.kind === "stock" && f.radio.bootHeader === "ok", "radio version and classification");
  ok(f.sectorCrc32?.length === 2 && f.sectorCrc32.every((x) => x.crc32.length === 256), "the radio's sector CRCs, before and after");
  ok(f.flash?.length === 1 && f.flash[0].result === "sent" && f.flash[0].acked === f.flash[0].blocks && f.flash[0].eraseMs >= 0, "the install attempt");
  ok(f.verify?.bad.length === 0 && /^[0-9a-f]{64}$/.test(f.backup?.sha256 || "") && f.update?.size === UPDATE.length, "verify, backup hash, update size");
  ok(diag.counts.frameErrors >= 1, `the damaged frame is counted (${diag.counts.frameErrors})`);
  const leaks = firmwareInTrace(diag);
  ok(leaks.length === 0, `no firmware in the trace (${leaks.length} event(s)${leaks[0] ? `, first ${JSON.stringify(leaks[0]).slice(0, 120)}` : ""})`);
  ok(diag.trace.items().some((e) => e.k === "tx" && /^block \d+ of \d+$/.test(e.what || "")), "firmware blocks traced by label");
  ok(diag.trace.items().some((e) => e.k === "rx" && e.hex === "06") && diag.trace.items().some((e) => e.k === "rx" && e.hex?.startsWith("02240003")), "updater and boot ROM replies traced");
  const { by, size } = await diagFiles(diag);
  ok(/Install +sent, (\d+)\/\1 blocks/.test(by["summary.txt"]) && /Verify +all sectors match/.test(by["summary.txt"]), "summary has the install and the check");
  ok(size < 400000, `the zip is small (${size} bytes)`);
});

await scenario("diagnostics: Mac + Prolific over WebUSB, and a cable that dies mid-flash", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before, { usbInfo: { usbVendorId: 0x067b, usbProductId: 0x2303 }, appleProlific: true, dieAfterBlocks: 100 });
  const { ui, seen } = person(radio);
  const { env } = macEnv(radio);
  const diag = new Recorder();
  env.diag = diag;
  await install(env, ui);
  ok(seen.done?.id === "installed", "finished after the retry");
  ok(/WebUSB/.test(diag.facts.cable?.path || "") && diag.facts.cable.usbVendorId === 0x067b, "cable path recorded");
  ok(diag.facts.reader?.baud === 115200 && diag.facts.reader.tries.length === 0, "no fast rates tried on Prolific");
  const fl = diag.facts.flash || [];
  ok(fl.length === 2 && fl[0].result === "failed" && fl[0].acked >= 99 && fl[0].acked < fl[0].blocks && fl[1].result === "sent", `both attempts (${fl.map((a) => `${a.result} ${a.acked}/${a.blocks}`).join(", ")})`);
  ok(firmwareInTrace(diag).length === 0, "no firmware in the trace");
});

await scenario("diagnostics: a refused radio (unsupported firmware) says why", async () => {
  const radio = new MockRadio(unsupportedRadio());
  const { ui } = person(radio);
  const diag = new Recorder();
  diag.flowStart("install");
  try {
    await install(envFor(radio, { diag }), ui);
  } catch (e) {
    diag.flowEnd("refused", e);
  }
  ok(diag.facts.radio?.version === "DM32.01.01.047" && diag.facts.radio?.versionAt === "0x030ada60", "the version the radio reports, and where");
  const { by } = await diagFiles(diag);
  ok(/install .*refused .*\[version\]/.test(by["summary.txt"]) && /Radio +firmware "DM32.01.01.047" at 0x030ada60/.test(by["summary.txt"]), "summary says it was refused for the version");
  ok(firmwareInTrace(diag).length === 0, "no firmware in the trace");
});

// --- the backup-file flows ---
await scenario("from backup: a radio on Kraken, with its stock backup", async () => {
  const backup = stockRadio();
  const radio = new MockRadio(simulateUpdate(backup, UPDATE));
  radio.flash[0x80000] ^= 1; // an older Kraken build, say
  const { ui, seen } = person(radio);
  await installFromBackup(envFor(radio), ui, backup);
  ok(same(radio.flash, simulateUpdate(backup, UPDATE)), "radio holds this Kraken build");
  ok(seen.checks["same-radio"]?.ok === true, "backup recognised as this radio's");
  ok(seen.checks.verify?.ok === true, "read-back check passed");
});

await scenario("restore stock from a backup", async () => {
  const backup = stockRadio();
  const radio = new MockRadio(simulateUpdate(backup, UPDATE));
  const { ui, seen } = person(radio);
  await restoreStock(envFor(radio), ui, backup);
  const flash = radio.flash;
  ok(same(flash.subarray(0, PATCH.stock.end), backup.subarray(0, PATCH.stock.end)), "radio holds the stock firmware again");
  ok(flash.subarray(Math.ceil(PATCH.stock.end / 1024) * 1024).every((b) => b === 0xff), "the rest is erased");
  ok(seen.done?.id === "stock-back", "finished");
});

await scenario("from backup: a backup of another radio is accepted with a warning", async () => {
  const backup = stockRadio();
  backup[UNIT + 7] ^= 0x5a;
  const radio = new MockRadio(stockRadio());
  const { ui, seen } = person(radio, { onAsk: { "verify": () => "secondary" } });
  await installFromBackup(envFor(radio), ui, backup);
  ok(seen.checks["same-radio"]?.ok === "warn", "warned that the backup is from another radio");
  ok(radio.flash.subarray(UNIT, UNIT + SECTOR).every((b, i) => b === ((i * 37 + 11) & 0xff)), "the radio's own per-unit sector is untouched");
});

await scenario("from backup: a backup that is not stock is refused before the radio is touched", async () => {
  const radio = new MockRadio(stockRadio());
  const { ui } = person(radio);
  await expectError(installFromBackup(envFor(radio), ui, simulateUpdate(stockRadio(), UPDATE)), "file-stock");
  ok(radio.readReplies === 0 && !radio.events.includes("erase"), "radio not read or written");
});

await scenario("from backup: a backup of an unsupported firmware is refused and named", async () => {
  const radio = new MockRadio(stockRadio());
  const { ui, seen } = person(radio);
  const e = await expectError(installFromBackup(envFor(radio), ui, unsupportedRadio()), "file-version");
  ok(seen.checks["file-version"]?.detail === "The backup reports DM32.01.01.047.", `check names it (${seen.checks["file-version"]?.detail})`);
  ok(/^That backup has firmware DM32\.01\.01\.047\./.test(e?.message) && SUPPORTED.test(e?.message), `refusal names it (${e?.message})`);
  ok(radio.readReplies === 0 && !radio.events.includes("erase"), "radio not read or written");
});

await scenario("from backup: an L01 backup for a radio on 048 is refused at connect", async () => {
  const o = OTHER.l01;
  if (!o) return ok(true, "skipped: no L01 stock image or build");
  const radio = new MockRadio(stockRadio());
  const { ui, seen } = person(radio);
  const e = await expectError(installFromBackup(envFor(radio), ui, otherRadio(o)), "version");
  ok(seen.checks["file-version"]?.ok === true, "the backup itself is a supported build (L01)");
  ok(/This radio has DM32\.00\.01\.048, but that backup is of DM32\.01\.L01\.048/.test(e?.message), `refusal names both (${e?.message})`);
  ok(!radio.events.includes("erase"), "nothing written");
});

await scenario("restore stock from an L01 backup on an L01 radio", async () => {
  const o = OTHER.l01;
  if (!o) return ok(true, "skipped: no L01 stock image or build");
  const backup = otherRadio(o);
  const radio = new MockRadio(simulateUpdate(backup, o.update));
  const { ui, seen } = person(radio);
  await restoreStock(envFor(radio), ui, backup);
  ok(same(radio.flash.subarray(0, o.build.stock.end), backup.subarray(0, o.build.stock.end)), "radio holds L01 stock again");
  ok(!seen.asks.includes("untested-firmware"), "no untested-firmware warning for putting stock back");
  ok(seen.done?.id === "stock-back", "finished");
});

// The cable's port will not open (Chrome: "Failed to open serial port.", e.g. no permission on Linux, or another
// program holds it). The page says what to try for that computer, and nothing has been sent to the radio.
function refusingPort(radio) {
  radio.port.open = async () => {
    const e = new Error("Failed to open serial port.");
    e.name = "NetworkError";
    throw e;
  };
}

await scenario("install: the cable's port will not open on Linux: the page names the likely causes, and writes nothing", async () => {
  const before = stockRadio();
  const radio = new MockRadio(before);
  refusingPort(radio);
  const { ui, seen } = person(radio);
  const diag = new Recorder();
  const e = await expectError(install(envFor(radio, { diag, os: "linux" }), ui), "port-open");
  ok(e?.title === "Can’t open the cable", `screen title (${e?.title})`);
  ok(e?.steps.some((s) => /dialout/.test(s)) && e?.steps.some((s) => /ModemManager/.test(s)), "Linux steps name dialout and ModemManager");
  ok(e?.steps.some((s) => /Turn the radio off/.test(s)), "the radio-off step is still there");
  ok(/Failed to open serial port\./.test(e?.cause?.message ?? ""), "the browser's own error is kept on the error");
  ok(diag.facts.cable?.openError === "NetworkError: Failed to open serial port." && diag.facts.cable?.os === "linux", "diagnostics keep the browser's error and the system");
  ok(!seen.asks.length && radio.readReplies === 0 && !radio.events.includes("erase") && same(radio.flash, before), "no prompts; radio not read or written");
});

await scenario("install: the cable's port will not open on Windows: no Linux advice, but close CPS", async () => {
  const radio = new MockRadio(stockRadio());
  refusingPort(radio);
  const { ui } = person(radio);
  const e = await expectError(install(envFor(radio, { os: "windows" }), ui), "port-open");
  ok(e?.steps.every((s) => !/dialout|ModemManager|brltty/.test(s)), "no Linux steps");
  ok(e?.steps.some((s) => /CPS/.test(s)), "says to close CPS");
  ok(radio.readReplies === 0 && !radio.events.includes("erase"), "radio not read or written");
});

console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);

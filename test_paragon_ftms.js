// paragon-ftms.js の試験。マシン無しで動く。  node --test test_paragon_ftms.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const F = require("./paragon-ftms.js");

const bytes = (u8) => Array.from(u8);

// ---------------------------------------------------------------
// 偽物のマシン(FTMS を話す)。本物と同じく、重なった書き込みは失敗させる。
// ---------------------------------------------------------------
function fakeMachine({ target = 0b11, speedRange = null, inclRange = null, reject = {}, hasFtms = true, name = "TH33X-FAKE" } = {}) {
  const writes = [];
  function mkChar(uuid, read) {
    const ch = new EventTarget();
    ch.uuid = uuid; ch.busy = false;
    ch.readValue = async () => { if (!read) throw new Error("読めない"); return new DataView(new Uint8Array(read).buffer); };
    ch.startNotifications = async () => ch;
    ch.notify = (arr) => { const ev = new Event("characteristicvaluechanged"); Object.defineProperty(ev, "target", { value: { value: new DataView(new Uint8Array(arr).buffer) } }); ch.dispatchEvent(ev); };
    ch.writeValueWithResponse = async (u8) => {
      if (ch.busy) throw new Error("GATT operation already in progress");
      ch.busy = true; await new Promise(r => setTimeout(r, 5)); ch.busy = false;
      const a = bytes(u8); writes.push(a);
      const code = reject[a[0]] || 1;
      setTimeout(() => ch.notify([0x80, a[0], code]), 1);
    };
    return ch;
  }
  const feat = [0, 0, 0, 0, target & 255, (target >> 8) & 255, 0, 0];
  const le16 = (x) => [x & 255, (x >> 8) & 255];
  const chars = {
    [F.UUID.FEATURE]: mkChar(F.UUID.FEATURE, feat),
    [F.UUID.TREADMILL]: mkChar(F.UUID.TREADMILL),
    [F.UUID.CONTROL]: mkChar(F.UUID.CONTROL),
  };
  if (speedRange) chars[F.UUID.SPEED_RANGE] = mkChar(F.UUID.SPEED_RANGE, [...le16(speedRange[0] * 100), ...le16(speedRange[1] * 100), ...le16(10)]);
  if (inclRange) chars[F.UUID.INCL_RANGE] = mkChar(F.UUID.INCL_RANGE, [...le16(inclRange[0] * 10), ...le16(inclRange[1] * 10), ...le16(5)]);
  const ftms = { uuid: "00001826-0000-1000-8000-00805f9b34fb", getCharacteristic: async (u) => { if (!chars[u]) throw new Error("無い"); return chars[u]; } };
  const dev = new EventTarget();
  dev.name = name;
  dev.gatt = {
    connected: true,
    connect: async () => dev.gatt,
    disconnect() { dev.gatt.connected = false; dev.dispatchEvent(new Event("gattserverdisconnected")); },
    getPrimaryService: async (u) => { if (u === F.UUID.FTMS && hasFtms) return ftms; throw new Error("無い"); },
    getPrimaryServices: async () => (hasFtms ? [ftms] : [{ uuid: "0000180f-0000-1000-8000-00805f9b34fb" }]),
  };
  const bluetooth = { requestDevice: async (opts) => { bluetooth.lastOpts = opts; return dev; } };
  return { bluetooth, dev, chars, writes };
}
const settle = (ms = 30) => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------
// 読む
// ---------------------------------------------------------------
test("走行中の数値: 速度・距離・傾斜・心拍・経過時間を読む", () => {
  // 旗 = 距離(4)+傾斜(8)+心拍(256)+経過(1024)、速度は0ビット目が0なので載る
  const flags = 4 | 8 | 256 | 1024;
  const d = F.parseTreadmillData([flags & 255, flags >> 8, 0x20, 0x03, 0xd2, 0x04, 0x00, 50, 0, 0, 0, 130, 0x2c, 0x01]);
  assert.deepEqual(d, { speed: 8, dist: 1.234, incl: 5, hr: 130, elapsed: 300 });
});

test("走行中の数値: 0ビット目が1なら速度は無い。傾斜0x7FFFは「分からない」", () => {
  const d = F.parseTreadmillData([1 | 8, 0, 0xff, 0x7f, 0, 0]);
  assert.deepEqual(d, {});
});

test("走行中の数値: 短すぎる知らせでも落ちず、読めた所まで返す", () => {
  const d = F.parseTreadmillData([4, 0, 0x20, 0x03, 0xd2]);   // 速度だけ読めて、距離が途中で切れている
  assert.deepEqual(d, { speed: 8 });
  assert.deepEqual(F.parseTreadmillData([]), {});
});

test("できる事: 速度・傾斜の指示ビット", () => {
  assert.equal(F.parseFeature([0, 0, 0, 0, 0b11, 0, 0, 0]).canIncl, true);
  const f = F.parseFeature([0, 0, 0, 0, 0b01, 0, 0, 0]);
  assert.equal(f.canSpeed, true); assert.equal(f.canIncl, false);
  assert.equal(F.parseFeature([0, 0]).ok, false);
});

test("返事・心拍・範囲を読む", () => {
  assert.deepEqual(F.parseControlResponse([0x80, 0x03, 0x02]), { op: 3, code: 2, ok: false, opName: "傾斜", result: "未対応" });
  assert.equal(F.parseControlResponse([0x02, 0, 0]), null);
  assert.equal(F.parseHeartRate([0x00, 142]), 142);
  assert.equal(F.parseHeartRate([0x01, 0x2c, 0x01]), 300);
  assert.deepEqual(F.parseRange([0x50, 0x00, 0xd0, 0x07, 0x0a, 0x00], 0.01), { min: 0.8, max: 20, step: 0.1 });
});

// ---------------------------------------------------------------
// 作る
// ---------------------------------------------------------------
test("指示の形: 速度は0.01km/h、傾斜は0.1%単位", () => {
  assert.deepEqual(bytes(F.encode.setSpeed(4)), [2, 144, 1]);
  assert.deepEqual(bytes(F.encode.setSpeed(8)), [2, 32, 3]);
  assert.deepEqual(bytes(F.encode.setSpeed(12.5)), [2, 226, 4]);
  assert.deepEqual(bytes(F.encode.setIncline(5)), [3, 50, 0]);
  assert.deepEqual(bytes(F.encode.setIncline(0)), [3, 0, 0]);
  assert.deepEqual(bytes(F.encode.stop()), [8, 1]);
  assert.deepEqual(bytes(F.encode.pause()), [8, 2]);
  assert.deepEqual(bytes(F.encode.start()), [7]);
  assert.deepEqual(bytes(F.encode.requestControl()), [0]);
});

test("指示の形: 範囲の外は作らない(黙って丸めない)", () => {
  assert.throws(() => F.encode.setSpeed(25), RangeError);
  assert.throws(() => F.encode.setSpeed(0.5), RangeError);
  assert.throws(() => F.encode.setIncline(16), RangeError);
  assert.throws(() => F.encode.setIncline(-1), RangeError);
  assert.throws(() => F.encode.setSpeed(NaN), RangeError);
  assert.throws(() => F.encode.setSpeed(12, { min: 1, max: 10 }), RangeError);
});

// ---------------------------------------------------------------
// つなぐ・送る(偽物のマシン)
// ---------------------------------------------------------------
test("つなぐ: できる事を読み、速度・傾斜を送れる", async () => {
  const fake = fakeMachine();
  const log = [];
  const m = new F.Machine({ bluetooth: fake.bluetooth, log: s => log.push(s) });
  const info = await m.connect();
  assert.equal(info.canControl, true);
  assert.equal(info.canIncl, true);
  assert.equal(info.name, "TH33X-FAKE");
  assert.ok(fake.bluetooth.lastOpts.filters.some(f => f.namePrefix === "TH"));
  assert.equal(await m.requestControl(), true);
  assert.equal(await m.start(), true);
  assert.equal(await m.setSpeed(8), true);
  assert.equal(await m.setIncline(5), true);
  assert.equal(await m.stop(), true);
  assert.deepEqual(fake.writes, [[0], [7], [2, 32, 3], [3, 50, 0], [8, 1]]);
});

test("送る: 連打しても重ならず、最後に頼んだ値で終わる", async () => {
  const fake = fakeMachine();
  const m = new F.Machine({ bluetooth: fake.bluetooth });
  await m.connect();
  const log = [];
  m.log = s => log.push(s);
  const results = await Promise.all([m.setSpeed(4), m.setSpeed(6), m.setSpeed(8), m.setIncline(2), m.setIncline(5)]);
  assert.deepEqual(results, [true, true, true, true, true]);
  assert.deepEqual(fake.writes, [[2, 144, 1], [2, 88, 2], [2, 32, 3], [3, 20, 0], [3, 50, 0]]);
  assert.ok(!log.some(s => s.includes("送れなかった")));
});

test("送る: マシンの言う範囲が狭ければ、そちらに合わせて断る", async () => {
  const fake = fakeMachine({ speedRange: [1, 16], inclRange: [0, 12] });
  const log = [];
  const m = new F.Machine({ bluetooth: fake.bluetooth, log: s => log.push(s) });
  const info = await m.connect();
  assert.deepEqual(info.speedRange, { min: 1, max: 16 });
  assert.equal(await m.setSpeed(18), false);
  assert.equal(await m.setIncline(13), false);
  assert.equal(await m.setSpeed(16), true);
  assert.deepEqual(fake.writes, [[2, 64, 6]]);
  assert.ok(log.some(s => s.includes("範囲")));
});

test("断られた時: onResponse に ok:false で知らせる", async () => {
  const fake = fakeMachine({ reject: { 3: 2 } });   // 傾斜は「未対応」
  const got = [];
  const m = new F.Machine({ bluetooth: fake.bluetooth, onResponse: r => got.push(r) });
  await m.connect();
  await m.setSpeed(8); await m.setIncline(5);
  await settle();
  assert.deepEqual(got.map(r => [r.opName, r.ok]), [["速度", true], ["傾斜", false]]);
});

test("傾斜の指示が出来ないマシン: 傾斜は送らず false、速度は送る", async () => {
  const fake = fakeMachine({ target: 0b01 });
  const m = new F.Machine({ bluetooth: fake.bluetooth });
  const info = await m.connect();
  assert.equal(info.canControl, true); assert.equal(info.canIncl, false);
  assert.equal(await m.setIncline(5), false);
  assert.equal(await m.setSpeed(6), true);
  assert.deepEqual(fake.writes, [[2, 88, 2]]);
});

test("外からの指示を受け付けないマシン: canControl は false", async () => {
  const fake = fakeMachine({ target: 0 });
  const m = new F.Machine({ bluetooth: fake.bluetooth });
  const info = await m.connect();
  assert.equal(info.canControl, false);
});

test("FTMS を持たない機器: はっきり失敗する", async () => {
  const fake = fakeMachine({ hasFtms: false });
  const log = [];
  const m = new F.Machine({ bluetooth: fake.bluetooth, log: s => log.push(s) });
  await assert.rejects(() => m.connect(), /FTMS/);
  assert.ok(log.some(s => s.includes("見えたサービス: 電池")));
  assert.equal(m.connected, false);
});

test("走行中の数値: 届いた物が data に積み重なり onData が呼ばれる", async () => {
  const fake = fakeMachine();
  const seen = [];
  const m = new F.Machine({ bluetooth: fake.bluetooth, onData: (all, d) => seen.push(d) });
  await m.connect();
  fake.chars[F.UUID.TREADMILL].notify([0, 0, 0x20, 0x03]);                 // 速度8
  fake.chars[F.UUID.TREADMILL].notify([1 | 8, 0, 50, 0, 0, 0]);             // 傾斜5だけ
  assert.deepEqual(m.data, { speed: 8, incl: 5 });
  assert.equal(seen.length, 2);
});

test("切れた時: onDisconnect が呼ばれ、それ以降は送らない", async () => {
  const fake = fakeMachine();
  let cut = 0;
  const m = new F.Machine({ bluetooth: fake.bluetooth, onDisconnect: () => cut++ });
  await m.connect();
  fake.dev.gatt.disconnect();
  assert.equal(cut, 1);
  assert.equal(m.connected, false);
  assert.equal(await m.setSpeed(8), false);
  assert.deepEqual(fake.writes, []);
});

test("心拍計: 数字を受け取り、10秒で古いとみなす", async () => {
  const hrChar = new EventTarget();
  hrChar.startNotifications = async () => hrChar;
  const dev = new EventTarget(); dev.name = "HRM";
  dev.gatt = { connected: true, connect: async () => dev.gatt, getPrimaryService: async () => ({ getCharacteristic: async () => hrChar }) };
  const h = new F.HeartMonitor({ bluetooth: { requestDevice: async () => dev } });
  await h.connect();
  const ev = new Event("characteristicvaluechanged");
  Object.defineProperty(ev, "target", { value: { value: new DataView(new Uint8Array([0, 150]).buffer) } });
  hrChar.dispatchEvent(ev);
  assert.equal(h.current(), 150);
  assert.equal(h.current(Date.now() + 11000), null);
});

test("すぐ停止: 待っている指示を取り消し、停止で終わる(止めた後にまた動き出さない)", async () => {
  const fake = fakeMachine();
  const log = [];
  const m = new F.Machine({ bluetooth: fake.bluetooth, log: s => log.push(s) });
  await m.connect();
  // 速度の指示を3つ頼んだ直後に、すぐ停止
  const pending = [m.setSpeed(6), m.setSpeed(8), m.setSpeed(10)];
  const stopped = await m.stopNow();
  const results = await Promise.all(pending);
  await settle();
  assert.equal(stopped, true);
  // 1つ目は既に送り始めていたので届くことがある。停止の後に速度が来てはいけない
  const lastStop = fake.writes.map(a => a.join(",")).lastIndexOf("8,1");
  assert.ok(lastStop >= 0, "停止が送られていない");
  assert.ok(!fake.writes.slice(lastStop + 1).some(a => a[0] === 2), "停止の後に速度が送られた: " + JSON.stringify(fake.writes));
  assert.ok(results.filter(r => r === false).length >= 2, "待っていた指示が取り消されていない");
  assert.ok(log.some(s => s.includes("取り消した")));
});

test("すぐ停止: 書き込み中で重なっても、送り直して届く", async () => {
  const fake = fakeMachine();
  const m = new F.Machine({ bluetooth: fake.bluetooth });
  await m.connect();
  const p = m.setSpeed(8);               // 書き込み中にする
  const stopped = await m.stopNow();     // 重なって1回失敗 → 送り直す
  await p;
  assert.equal(stopped, true);
  assert.deepEqual(fake.writes.at(-1), [8, 1]);
});

test("すぐ停止の後も、新しく頼んだ指示はふつうに送れる", async () => {
  const fake = fakeMachine();
  const m = new F.Machine({ bluetooth: fake.bluetooth });
  await m.connect();
  await m.stopNow();
  assert.equal(await m.start(), true);
  assert.equal(await m.setSpeed(4), true);
  assert.deepEqual(fake.writes, [[8, 1], [7], [2, 144, 1]]);
});

test("すぐ停止: つながっていない時は false", async () => {
  const m = new F.Machine({ bluetooth: fakeMachine().bluetooth });
  assert.equal(await m.stopNow(), false);
});

test("急いで下げる: 待っている速い指示を取り消し、最後は下げた速度", async () => {
  const fake = fakeMachine();
  const m = new F.Machine({ bluetooth: fake.bluetooth });
  await m.connect();
  const pending = [m.setSpeed(10), m.setSpeed(12), m.setSpeed(14)];
  const ok = await m.slowNow(3);
  await Promise.all(pending);
  assert.equal(ok, true);
  assert.deepEqual(fake.writes.at(-1), [2, 44, 1]);
  assert.ok(!fake.writes.some(a => a.join(",") === "2,120,5"), "14km が送られた");
});

test("Bluefy向け: 機器を探す頼みは全部、正式な長い書き方(短い数字だと「2」で断られる)", async () => {
  const fake = fakeMachine();
  const m = new F.Machine({ bluetooth: fake.bluetooth });
  await m.connect();
  const long = /^0000[0-9a-f]{4}-0000-1000-8000-00805f9b34fb$/;
  const o = fake.bluetooth.lastOpts;
  for (const u of o.optionalServices) assert.match(u, long);
  for (const f of o.filters) for (const u of (f.services || [])) assert.match(u, long);
  assert.equal(F.UUID.FTMS, "00001826-0000-1000-8000-00805f9b34fb");
  await m.connect({ all: true });
  for (const u of fake.bluetooth.lastOpts.optionalServices) assert.match(u, long);
});

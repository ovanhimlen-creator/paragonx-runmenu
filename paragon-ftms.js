/*
 * paragon-ftms.js — ランニングマシン操作の部品(PARAGON X 用、FTMS 規格の機械ならだいたい動く)
 *
 * 画面・声・メニューは持たない。「マシンと話す」ことだけをする。
 * ランメニューはこれを使う。後で時計アプリやムニンへ移す時も、この部品の考え方をそのまま使う。
 *
 * ブラウザ(<script src="paragon-ftms.js">)では window.ParagonFTMS、
 * Node.js(require("./paragon-ftms.js"))では module.exports で同じ物が使える。
 * 数字を読む・指示を作る所は Bluetooth が無くても動くので、Node.js で試験できる(test_paragon_ftms.js)。
 *
 * ■ 使い方(ブラウザ)
 *   const m = new ParagonFTMS.Machine({ log: s => console.log(s), onData: d => ..., onResponse: r => ..., onDisconnect: () => ... });
 *   const info = await m.connect();          // 機器を選ぶ画面が出る。{ name, canSpeed, canIncl, speedRange, inclRange, deviceInfo }
 *   await m.requestControl(); await m.start();
 *   await m.setSpeed(8); await m.setIncline(5);
 *   await m.stop();
 *   m.data → { speed, dist, incl, kcal, hr, elapsed } (届いた物だけ)
 *
 * ■ 守っている事
 *   - 指示は1つずつ順番に送る(Bluetooth の書き込みは重なると失敗する)。
 *   - 範囲の外の値は送らない。黙って丸めず、false を返して記録に書く。
 *     範囲は説明書の値(速度 0.8〜20km/h・傾斜 0〜15%)と、マシンが自分で言う範囲の狭い方。
 *   - マシンが指示を断ったら onResponse に ok:false で必ず知らせる。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ParagonFTMS = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ---------------------------------------------------------------
  // 番号(Bluetooth の決まった番号)
  // ---------------------------------------------------------------
  // Bluefy(iPhone)は短い数字(0x1826)で頼むと一覧を出さずに「2」で断る。正式な長い書き方にする
  const full = (n) => `0000${n.toString(16).padStart(4, "0")}-0000-1000-8000-00805f9b34fb`;
  const UUID = {
    FTMS: 0x1826,          // フィットネス機器
    HRS: 0x180d,           // 心拍
    DIS: 0x180a,           // 機器の情報
    BATT: 0x180f,          // 電池
    FEATURE: 0x2acc,       // できる事の一覧
    TREADMILL: 0x2acd,     // 走行中の数値
    SPEED_RANGE: 0x2ad4,   // 速度の範囲
    INCL_RANGE: 0x2ad5,    // 傾斜の範囲
    CONTROL: 0x2ad9,       // 指示の口
    STATUS: 0x2ada,        // マシンの状態の知らせ
    HR: 0x2a37,            // 心拍の数値
  };
  for (const k of Object.keys(UUID)) UUID[k] = full(UUID[k]);
  const SERVICE_NAMES = { 0x1826: "FTMS(フィットネス機器)", 0x180d: "心拍", 0x180a: "機器の情報", 0x180f: "電池" };

  // 説明書の値(PARAGON X 取扱説明書 製品仕様)
  const MANUAL = { speedMin: 0.8, speedMax: 20, inclMin: 0, inclMax: 15 };

  const OP = { REQUEST_CONTROL: 0x00, RESET: 0x01, SET_SPEED: 0x02, SET_INCLINE: 0x03, START: 0x07, STOP_PAUSE: 0x08 };
  const OP_NAMES = { 0x00: "操作権", 0x01: "初期化", 0x02: "速度", 0x03: "傾斜", 0x07: "開始", 0x08: "停止/一時停止" };
  const RESULT_NAMES = { 1: "成功", 2: "未対応", 3: "値が不正", 4: "失敗", 5: "操作権なし" };

  // ---------------------------------------------------------------
  // 読む(マシンから来た数字を、人の数字に)
  // ---------------------------------------------------------------
  function asView(v) {
    if (v instanceof DataView) return v;
    if (v instanceof ArrayBuffer) return new DataView(v);
    if (ArrayBuffer.isView(v)) return new DataView(v.buffer, v.byteOffset, v.byteLength);
    return new DataView(new Uint8Array(v).buffer);   // 数の配列
  }

  /** できる事の一覧(0x2ACC)。速度・傾斜を外から変えられるかは target の0・1ビット目。 */
  function parseFeature(v) {
    const d = asView(v);
    if (d.byteLength < 8) return { machine: 0, target: 0, canSpeed: false, canIncl: false, ok: false };
    const machine = d.getUint32(0, true), target = d.getUint32(4, true);
    return {
      machine, target, ok: true,
      canSpeed: !!(target & 1),
      canIncl: !!(target & 2),
      hasIncl: !!(machine & 8),
      hasHR: !!(machine & 1024),
    };
  }

  /** 範囲(0x2AD4 速度は0.01km/h単位、0x2AD5 傾斜は0.1%単位)。 */
  function parseRange(v, scale) {
    const d = asView(v);
    if (d.byteLength < 6) return null;
    const r = (x) => Math.round(x * scale * 100) / 100;
    return { min: r(d.getInt16(0, true)), max: r(d.getInt16(2, true)), step: r(d.getUint16(4, true)) };
  }

  /**
   * 走行中の数値(0x2ACD)。届いた項目だけを返す。
   * 並びは先頭の旗で決まる。0ビット目だけは逆で「0の時に速度が載る」。
   * 短すぎる知らせ(壊れた知らせ)は、読めた所までで止める。
   */
  function parseTreadmillData(v) {
    const d = asView(v);
    const out = {};
    if (d.byteLength < 2) return out;
    const flags = d.getUint16(0, true);
    let o = 2;
    const need = (n) => o + n <= d.byteLength;
    try {
      if (!(flags & 1)) { if (!need(2)) return out; out.speed = d.getUint16(o, true) / 100; o += 2; }
      if (flags & 2) { if (!need(2)) return out; out.avgSpeed = d.getUint16(o, true) / 100; o += 2; }
      if (flags & 4) { if (!need(3)) return out; out.dist = (d.getUint8(o) | d.getUint8(o + 1) << 8 | d.getUint8(o + 2) << 16) / 1000; o += 3; }
      if (flags & 8) {
        if (!need(4)) return out;
        const raw = d.getInt16(o, true);
        if (raw !== 0x7fff) out.incl = raw / 10;            // 0x7FFF は「分からない」
        o += 4;                                             // 傾斜 + 坂の角度
      }
      if (flags & 16) { if (!need(4)) return out; o += 4; }             // 登り・下りの高さ
      if (flags & 32) { if (!need(1)) return out; o += 1; }             // いまのペース
      if (flags & 64) { if (!need(1)) return out; o += 1; }             // 平均ペース
      if (flags & 128) {
        if (!need(5)) return out;
        const k = d.getUint16(o, true);
        if (k !== 0xffff) out.kcal = k;
        o += 5;                                             // 合計・1時間あたり・1分あたり
      }
      if (flags & 256) { if (!need(1)) return out; const hr = d.getUint8(o); if (hr) out.hr = hr; o += 1; }
      if (flags & 512) { if (!need(1)) return out; o += 1; }            // METs
      if (flags & 1024) { if (!need(2)) return out; out.elapsed = d.getUint16(o, true); o += 2; }
      if (flags & 2048) { if (!need(2)) return out; out.remaining = d.getUint16(o, true); o += 2; }
    } catch (e) { /* 読めた所まで返す */ }
    return out;
  }

  /** 指示の口の返事(0x2AD9 の知らせ)。[0x80, 指示の番号, 結果] */
  function parseControlResponse(v) {
    const d = asView(v);
    if (d.byteLength < 3 || d.getUint8(0) !== 0x80) return null;
    const op = d.getUint8(1), code = d.getUint8(2);
    return {
      op, code, ok: code === 1,
      opName: OP_NAMES[op] || "0x" + op.toString(16),
      result: RESULT_NAMES[code] || String(code),
    };
  }

  /** 心拍の数値(0x2A37)。旗の0ビット目が1なら2バイト。 */
  function parseHeartRate(v) {
    const d = asView(v);
    if (d.byteLength < 2) return null;
    const f = d.getUint8(0);
    if (f & 1) return d.byteLength >= 3 ? d.getUint16(1, true) : null;
    return d.getUint8(1);
  }

  // ---------------------------------------------------------------
  // 作る(人の数字を、マシンへの指示に)
  // ---------------------------------------------------------------
  function checkRange(value, min, max, what) {
    if (typeof value !== "number" || !isFinite(value)) throw new RangeError(`${what}が数字ではありません: ${value}`);
    if (value < min - 1e-9 || value > max + 1e-9) throw new RangeError(`${what} ${value} は範囲(${min}〜${max})の外です`);
  }
  const encode = {
    requestControl: () => new Uint8Array([OP.REQUEST_CONTROL]),
    reset: () => new Uint8Array([OP.RESET]),
    start: () => new Uint8Array([OP.START]),
    stop: () => new Uint8Array([OP.STOP_PAUSE, 0x01]),
    pause: () => new Uint8Array([OP.STOP_PAUSE, 0x02]),
    /** 速度 km/h → 0.01km/h 単位の2バイト */
    setSpeed(kmh, range) {
      const r = range || { min: MANUAL.speedMin, max: MANUAL.speedMax };
      checkRange(kmh, r.min, r.max, "速度");
      const x = Math.round(kmh * 100);
      return new Uint8Array([OP.SET_SPEED, x & 0xff, (x >> 8) & 0xff]);
    },
    /** 傾斜 % → 0.1% 単位の2バイト(符号つき) */
    setIncline(pct, range) {
      const r = range || { min: MANUAL.inclMin, max: MANUAL.inclMax };
      checkRange(pct, r.min, r.max, "傾斜");
      const x = Math.round(pct * 10) & 0xffff;
      return new Uint8Array([OP.SET_INCLINE, x & 0xff, (x >> 8) & 0xff]);
    },
  };

  /** 説明書の範囲と、マシンが言う範囲の狭い方 */
  function narrower(manualMin, manualMax, said) {
    if (!said || !(said.max > said.min)) return { min: manualMin, max: manualMax };
    return { min: Math.max(manualMin, said.min), max: Math.min(manualMax, said.max) };
  }

  // ---------------------------------------------------------------
  // つなぐ(Web Bluetooth)
  // ---------------------------------------------------------------
  function defaultBluetooth() {
    return (typeof navigator !== "undefined" && navigator.bluetooth) || null;
  }

  class Machine {
    /**
     * @param {object} o
     *   log(s)            記録に1行書く(診断用。無くてもよい)
     *   onData(data, d)   走行中の数値が来た時(data=今までの合計、d=今回届いた物)
     *   onResponse(r)     指示への返事(r.ok が false なら断られた)
     *   onDisconnect()    切れた時
     *   bluetooth         試験用に差し替える時だけ(普段は navigator.bluetooth)
     */
    constructor(o = {}) {
      this.log = o.log || (() => {});
      this.onData = o.onData || (() => {});
      this.onResponse = o.onResponse || (() => {});
      this.onDisconnect = o.onDisconnect || (() => {});
      this.bluetooth = o.bluetooth || null;
      this._reset();
      this._queue = Promise.resolve();
      this._gen = 0;          // stopNow() のたびに増える。古い番号の「待っている指示」は送らない
    }
    _reset() {
      this.dev = null; this.cp = null; this.connected = false;
      this.canSpeed = false; this.canIncl = false;
      this.speedRange = { min: MANUAL.speedMin, max: MANUAL.speedMax };
      this.inclRange = { min: MANUAL.inclMin, max: MANUAL.inclMax };
      this.data = {};
      this.deviceInfo = {};
    }
    get canControl() { return this.connected && this.canSpeed && !!this.cp; }

    /** 機器を選んでつなぐ。all=true なら近くの全部の機器から選ぶ(名前で見つからない時)。 */
    async connect({ all = false } = {}) {
      const bt = this.bluetooth || defaultBluetooth();
      if (!bt) throw new Error("このブラウザはBluetoothが使えません。iPhoneでは「Bluefy」アプリで開いてください");
      const optionalServices = [UUID.FTMS, UUID.HRS, UUID.DIS, UUID.BATT];
      // 説明書の接続画面の絵に「TH33x」らしき名前が写っていた。Paragon で出ない時に備えて TH も入れる
      const opts = all
        ? { acceptAllDevices: true, optionalServices }
        : { filters: [{ services: [UUID.FTMS] }, { namePrefix: "Paragon" }, { namePrefix: "PARAGON" }, { namePrefix: "TH" }], optionalServices };
      this.log(all ? "近くの全部の機器から選びます…" : "マシンを探しています…");
      const dev = await bt.requestDevice(opts);
      this._reset();
      this.dev = dev;
      dev.addEventListener("gattserverdisconnected", () => {
        const was = this.connected;
        this.connected = false; this.cp = null;
        this.log("切れました");
        if (was) this.onDisconnect();
      });
      this.log(`見つけた: ${dev.name || "(名前なし)"}`);
      const gatt = await dev.gatt.connect();
      this.log("つながった。中身を読みます");
      await this._readDeviceInfo(gatt);

      let svc;
      try { svc = await gatt.getPrimaryService(UUID.FTMS); }
      catch (e) {
        const list = await gatt.getPrimaryServices().catch(() => []);
        const names = list.map(s => SERVICE_NAMES[parseInt(String(s.uuid).slice(4, 8), 16)] || s.uuid).join("・") || "なし";
        this.log(`FTMSが無い。見えたサービス: ${names}`);
        try { gatt.disconnect(); } catch (e2) {}
        throw new Error("この機器はFTMS(フィットネス機器の標準の話し方)を持っていません。選んだ機器が違うか、マシンが独自の話し方をしています");
      }

      // できる事
      try {
        const f = parseFeature(await (await svc.getCharacteristic(UUID.FEATURE)).readValue());
        this.canSpeed = f.canSpeed; this.canIncl = f.canIncl;
        this.log(`できる事: 速度の指示=${f.canSpeed ? "可" : "不可"} 傾斜の指示=${f.canIncl ? "可" : "不可"} (生値 ${f.target.toString(2)})`);
      } catch (e) { this.log("できる事の一覧が読めない: " + e.message); }

      // マシンが言う範囲(無ければ説明書の値)
      try {
        const r = parseRange(await (await svc.getCharacteristic(UUID.SPEED_RANGE)).readValue(), 0.01);
        this.speedRange = narrower(MANUAL.speedMin, MANUAL.speedMax, r);
        if (r) this.log(`マシンの言う速度の範囲: ${r.min}〜${r.max}km/h(刻み${r.step})`);
      } catch (e) { /* 無くてもよい */ }
      try {
        const r = parseRange(await (await svc.getCharacteristic(UUID.INCL_RANGE)).readValue(), 0.1);
        this.inclRange = narrower(MANUAL.inclMin, MANUAL.inclMax, r);
        if (r) this.log(`マシンの言う傾斜の範囲: ${r.min}〜${r.max}%(刻み${r.step})`);
      } catch (e) { /* 無くてもよい */ }

      // 走行中の数値
      try {
        const td = await svc.getCharacteristic(UUID.TREADMILL);
        td.addEventListener("characteristicvaluechanged", e => {
          const got = parseTreadmillData(e.target.value);
          Object.assign(this.data, got);
          this.onData(this.data, got);
        });
        await td.startNotifications();
        this.log("走行中の数値を受け取り始めた");
      } catch (e) { this.log("走行中の数値が受け取れない: " + e.message); }

      // 指示の口
      try {
        this.cp = await svc.getCharacteristic(UUID.CONTROL);
        this.cp.addEventListener("characteristicvaluechanged", e => {
          const r = parseControlResponse(e.target.value);
          if (!r) return;
          this.log(`マシンの返事: ${r.opName} → ${r.result}`);
          this.onResponse(r);
        });
        await this.cp.startNotifications();
      } catch (e) { this.cp = null; this.canSpeed = this.canIncl = false; this.log("指示の口が無い: " + e.message); }

      this.connected = true;
      return {
        name: dev.name || "", canSpeed: this.canSpeed, canIncl: this.canIncl,
        canControl: this.canControl, speedRange: this.speedRange, inclRange: this.inclRange,
        deviceInfo: this.deviceInfo,
      };
    }

    async _readDeviceInfo(gatt) {
      try {
        const dis = await gatt.getPrimaryService(UUID.DIS);
        const dec = new TextDecoder();
        for (const [uuid, key, label] of [[full(0x2a29), "maker", "作った所"], [full(0x2a24), "model", "型番"], [full(0x2a26), "firmware", "ファーム"], [full(0x2a27), "hardware", "基板"]]) {
          try { this.deviceInfo[key] = dec.decode(await (await dis.getCharacteristic(uuid)).readValue()).trim(); }
          catch (e) { /* その項目は無い */ }
        }
        const labels = { maker: "作った所", model: "型番", firmware: "ファーム", hardware: "基板" };
        const parts = Object.entries(this.deviceInfo).map(([k, v]) => `${labels[k]}=${v}`);
        if (parts.length) this.log("機器の情報: " + parts.join(" "));
      } catch (e) { this.log("機器の情報は読めない(無くても困らない)"); }
    }

    disconnect() { if (this.dev && this.dev.gatt.connected) this.dev.gatt.disconnect(); }

    /** 指示を1つずつ順番に送る。送れたら true、送れなかったら false(理由は記録へ)。 */
    _send(build, what) {
      const gen = this._gen;
      const job = this._queue.then(async () => {
        if (gen !== this._gen) { this.log(`${what} は取り消した(すぐ停止が先に入った)`); return false; }
        if (!this.cp || !this.connected) { this.log(`${what} を送れない: つながっていない`); return false; }
        let bytes;
        try { bytes = build(); }
        catch (e) { this.log(`${what} を送らなかった: ${e.message}`); return false; }
        try { await this.cp.writeValueWithResponse(bytes); return true; }
        catch (e) { this.log(`${what} を送れなかった: ${e.message}`); return false; }
      });
      this._queue = job.catch(() => false);
      return job;
    }
    /**
     * すぐ停止(ベルトの速さを0に)。順番を待たずに割り込み、待っている指示はすべて取り消す。
     * 止めた直後に「待っていた速度の指示」でまた動き出さないようにするため。
     * 書き込みが重なって失敗した時は、少し待って何度か送り直す。
     */
    async stopNow() {
      this._gen++;
      if (!this.cp || !this.connected) { this.log("すぐ停止を送れない: つながっていない"); return false; }
      for (let i = 0; i < 6; i++) {
        try {
          await this.cp.writeValueWithResponse(encode.stop());
          this.log("すぐ停止を送った");
          return true;
        } catch (e) {
          if (i === 5) { this.log(`すぐ停止を送れなかった: ${e.message}`); return false; }
          await new Promise(r => setTimeout(r, 80));
        }
      }
      return false;
    }
    /**
     * 急いで速度を下げる。待っている指示(速く走る指示など)を取り消してから、この速度を送る。
     * 送り中の1つが終わり次第すぐ届く。
     */
    slowNow(kmh) {
      this._gen++;
      return this._send(() => encode.setSpeed(kmh, this.speedRange), `急いで速度${kmh}`);
    }
    requestControl() { return this._send(encode.requestControl, "操作権の取得"); }
    start() { return this._send(encode.start, "開始"); }
    stop() { return this._send(encode.stop, "停止"); }
    pause() { return this._send(encode.pause, "一時停止"); }
    setSpeed(kmh) { return this._send(() => encode.setSpeed(kmh, this.speedRange), `速度${kmh}`); }
    setIncline(pct) {
      if (!this.canIncl) { this.log(`傾斜${pct} を送らなかった: このマシンは外からの傾斜の指示を受け付けない`); return Promise.resolve(false); }
      return this._send(() => encode.setIncline(pct, this.inclRange), `傾斜${pct}`);
    }
  }

  /** 心拍計(標準の心拍サービス)。胸・腕のベルトや、心拍を流す時計アプリ。 */
  class HeartMonitor {
    constructor(o = {}) {
      this.log = o.log || (() => {});
      this.onBpm = o.onBpm || (() => {});
      this.onDisconnect = o.onDisconnect || (() => {});
      this.bluetooth = o.bluetooth || null;
      this.dev = null; this.bpm = null; this.at = 0;
    }
    /** 10秒来なければ古いとみなして null */
    current(now = Date.now()) { return this.bpm && now - this.at < 10000 ? this.bpm : null; }
    async connect() {
      const bt = this.bluetooth || defaultBluetooth();
      if (!bt) throw new Error("このブラウザはBluetoothが使えません。Bluefyで開いてください");
      this.log("心拍を流している機器を探しています…");
      const dev = await bt.requestDevice({ filters: [{ services: [UUID.HRS] }] });
      this.dev = dev;
      dev.addEventListener("gattserverdisconnected", () => { this.log("心拍の機器が切れました"); this.onDisconnect(); });
      const gatt = await dev.gatt.connect();
      const ch = await (await gatt.getPrimaryService(UUID.HRS)).getCharacteristic(UUID.HR);
      ch.addEventListener("characteristicvaluechanged", e => {
        const bpm = parseHeartRate(e.target.value);
        if (!bpm) return;
        this.bpm = bpm; this.at = Date.now();
        this.onBpm(bpm, dev.name || "");
      });
      await ch.startNotifications();
      this.log(`心拍とつながった: ${dev.name || "(名前なし)"}`);
      return { name: dev.name || "" };
    }
    disconnect() { if (this.dev && this.dev.gatt.connected) this.dev.gatt.disconnect(); }
  }

  return {
    VERSION: "1.2.0",
    UUID, MANUAL, OP, OP_NAMES, RESULT_NAMES, SERVICE_NAMES,
    parseFeature, parseRange, parseTreadmillData, parseControlResponse, parseHeartRate,
    encode, narrower, Machine, HeartMonitor,
  };
});

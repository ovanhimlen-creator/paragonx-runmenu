# ランメニュー(PARAGON X)

ジョンソン PARAGON X ランニングマシン用の、自分専用メニューアプリ。

- 「〇分歩く → 〇分走る → 傾斜を上げて走る → 下げて歩く」を段で組み、マシンの速度・傾斜を Bluetooth(FTMS)で自動で変える。
- マシンが外からの操作を受け付けない時は、時計と声で案内する。
- 走りながら、声(頭に「マシン」を付けて「マシン、速度8」「マシン、傾斜上げて」など。付けない声では動かない)と Apple Watch の「再生中」ボタン(⏭ 速く・⏮ 遅く・⏯ 一時停止)で変えられる。変えた値はその段の間だけ。
- 心拍: Apple Watchで心拍を流すアプリ(HeartBLE・BlueHeartなど)か胸・腕の心拍計と2台目としてつなぐ。走る画面・時計の再生中・「マシン、いまどう」に出し、記録に平均と最高を残す。上限を10秒超えたら声で知らせる(速度は勝手に変えない)。
- メニューは、ふつうの言葉で話す(🎤)か書いても作れる。「5分歩いて、8キロで10分走って、最後に5分歩く」「1分走って1分歩くを8回」。読み取った段を見せてから取り込む。
- 時計の「再生中」に、いまの段・速さ・傾斜・心拍・次の段と、段の残り時間(進み具合の棒)が出る。
- 要る物は iPhone(Bluefy)・Apple Watch・マシンの3つだけ。PCやネットは要らない。
- メニューと記録はこの端末の中(localStorage)だけに保存する。外へは送らない。

iPhone では Safari が Bluetooth を使えないため、**Bluefy** アプリでこのページを開く。

走る前に必ずマシンの安全キーを付けること。

## 開き方

- **iPhone / iPad(マシンを自動で動かす)**: Bluefy でこのページを開き、Bluefy のブックマークに入れておく。
- **iPhone / iPad(メニュー作り・時計と声の案内だけ)**: Safari で開き、共有 →「ホーム画面に追加」。アイコンから開ける。
- 一度開けば、電波が無くても開ける(端末に部品を置いておく)。

## ランニングマシン操作の部品(paragon-ftms.js)

マシンと話す所(見つける・つなぐ・走行中の数値を読む・速度/傾斜/開始/停止を送る・返事を読む・心拍計)だけを、画面から切り離した部品。
ランメニューはこれを使っている。後で時計アプリやムニンへ移す時の手本にする。

- ブラウザ: `<script src="paragon-ftms.js">` → `window.ParagonFTMS`
- Node.js: `require("./paragon-ftms.js")`
- 試験(マシン無しで動く): `node --test test_paragon_ftms.js`

守っている事: 指示は1つずつ順番に送る / 範囲の外(説明書とマシンが言う範囲の狭い方)は送らず false を返す / 断られたら `onResponse` に `ok:false` で知らせる / 切れた後は送らない。

```js
const m = new ParagonFTMS.Machine({ log, onData, onResponse, onDisconnect });
const info = await m.connect();            // { name, canSpeed, canIncl, canControl, speedRange, inclRange, deviceInfo }
await m.requestControl(); await m.start();
await m.setSpeed(8); await m.setIncline(5);
await m.stop();
```

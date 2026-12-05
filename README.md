# swift

Bot + agent scalping pump.fun berdasarkan play wallet STorre (tervalidasi: 445 trade,
win rate 52,1%, ekspektansi +1,53%/trade, zona entry MC $3–15 rb).

## Arsitektur
- Bot (VPS): data PumpPortal WebSocket → strategi (filter/buy/exit) → eksekusi PumpPortal Local (tanda tangan lokal)
- Agent: logging trade, review belajar per batch 100 trade, usulan koreksi (perlu persetujuan user)
- Telegram: notifikasi khusus perkembangan agent; Mini App = semua parameter + aktivitas trade

## Mode
- DRY_RUN=true (default): paper trading, fee disimulasikan. DRY_RUN=false: live.
- Saklar mode di tangan user lewat Mini App. Kill switch harian −0,2 SOL selalu aktif.

## Setup
1. `cp .env.example .env` di VPS, isi via jalur aman (jangan lewat chat)
2. `npm install`
3. `npm start`

Dokumen acuan: build-list-bot-agent.md (di goal workspace).

## Likuiditas (penting untuk bisa menjual)
- Selama di bonding curve, curve adalah lawan transaksi: jual selalu mungkin selama cadangan SOL riil di curve masih ada. Yang berbahaya adalah cadangan tipis (harga exit hancur) dan likuiditas pool SETELAH migrasi — karena itu bot selalu force-exit saat migrasi dan tidak pernah menahan token yang sudah migrasi.
- Filter entry: cadangan SOL riil curve (vSol − 30 SOL virtual) minimal `filter.min_curve_liquidity_sol` (default 2 SOL), dan ukuran posisi maksimal `buy.max_position_pct_of_curve` (default 5%) dari cadangan riil.
- Saat memegang posisi: cadangan riil turun di bawah `exit.liquidity_drain_sol` (default 1 SOL) → exit segera (alasan `liquidity_drain`).
- Fill paper memakai matematika constant-product terhadap cadangan virtual curve, jadi dampak harga (price impact) likuiditas tipis terlihat di hasil dry run.

## Menjalankan di VPS
1. `git clone <url-repo> swift && cd swift`
2. `cp .env.example .env` lalu isi di VPS saja: PUMPPORTAL_API_KEY, SOLANA_RPC_URL (+ SOLANA_RPC_URL_2 cadangan), BOT_WALLET_PRIVATE_KEY (wallet khusus bot), TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
3. `npm install`
4. `npm start` (untuk 24/7 gunakan pm2: `pm2 start src/index.js --name swift`)
5. Mini App terlayani di port 8787 (config `miniapp.port`); arahkan menu button BotFather ke URL HTTPS VPS itu.
6. Default aman: DRY_RUN=true. Balik ke live hanya dari Mini App setelah kriteria dry run terpenuhi.

## Menghentikan bot
Tiga cara, semuanya graceful (posisi yang sedang terbuka ditutup dulu dengan alasan exit `shutdown`, lalu bot mati bersih):
- Terminal (mode `npm start`): tekan **Ctrl+C**.
- Mini App: tombol merah **Stop bot** di kartu Status (ada konfirmasi dulu).
- pm2: `pm2 stop swift`.
Tekan Ctrl+C dua kali (atau stop saat proses stop macet >10 detik) = keluar paksa.

## Global fee (metrik token, BUKAN fee yang kita potong) & anti wash-trading
- Global fee = total fee yang dibayar SEMUA trader sebuah token (metrik ala Birdeye: platform fee + priority fee + tips + network fee, dalam SOL). Di swift nilainya diestimasi dari stream sebagai komponen platform saja (±1,25% x volume), jadi ini batas bawah dari angka Birdeye.
- Aturan user (khusus FRESH LAUNCH / new pair): global fee minimal 1 SOL per $10.000 MC (rasio 1:10.000) — proksi cepat untuk membaca keberadaan bundler tanpa cek holder/bubble map. Satu variabel di antara variabel lain (narasi, holder, dll.), bukan vonis tunggal.
- Implementasi: token fresh (umur <= `global_fee_fresh_max_age_sec`) yang global fee-nya belum mencapai minimum masuk status pending di dalam zona dan dievaluasi ulang sampai `global_fee_pending_window_sec`; lewat itu / keluar zona = batal. Setiap trade mencatat `entryGlobalFeeSol` + `entryGlobalFeeRatio` agar loop belajar bisa menguji daya prediksi variabel ini.
- Catatan: sejak 4 Des 2026 pump.fun mengenakan Block0 fee untuk trade di blok yang sama dengan launch — angka global fee token fresh bisa bergeser, ambang mungkin perlu kalibrasi ulang di dry run.
- Guard wash trading: bot menghitung statistik trader per token dari stream. Token ditolak bila mayoritas wallet aktif berdagang dua sisi (beli+jual) dengan dirinya sendiri, atau satu wallet mendominasi >50% trade — karena pemicu entry bot ini adalah aktivitas trade, aktivitas palsu adalah serangan langsung ke sinyalnya.

## Sumber data
- **PumpPortal WebSocket (default)** — token baru, trade per token, migrasi.
  Butuh API key + meter (0,01 SOL/10rb pesan trade).
- **Feed on-chain (`src/onchain.js`, `data_source.source = "onchain"`)** —
  baca langsung log program pump.fun via RPC WebSocket (`logsSubscribe`),
  decode event Anchor (CreateEvent/TradeEvent/CompleteEvent) dari baris
  "Program data:". Tanpa key, tanpa meter, tanpa pihak ketiga — pengganti
  PumpPortal. Terverifikasi live 5 Des 2026: ~200–550 notifikasi/detik di
  RPC resmi gratis, CreateEvent ter-decode tepat (panjang buffer pas,
  reserve awal vSol=30, vToken=1.073.000.000, MC lahir ~28 SOL).
  Ganti via `SWIFT_DATA_SOURCE=onchain` di `.env` atau `data_source.source`
  di config, lalu restart. Token non-SOL quote (USD1, ...) dilewati karena
  strategi menghitung semua harga dalam SOL. **Rolling RPC:** feed mencoba
  daftar endpoint `data_source.rpc_ws_urls` (default: RPC resmi +
  PublicNode) secara bergiliran — kalau satu kena limit 429 atau putus,
  otomatis pindah ke berikutnya, lalu kembali lagi. Daftar bisa diganti
  lewat `SOLANA_RPC_WS_URLS` di `.env` (dipisah koma).
  Sumber tambahan (sinyal Charon, tren Jupiter) sempat ditambahkan 4–5 Des 2026
  lalu **dihapus atas permintaan user** karena tidak relevan untuk entry dan
  hanya menambah kebisingan.

## Perbaikan entry 5 Des 2026 (setelah dry run 4W/15L, kill switch −0,211 SOL)
Dua cacat ditemukan dari data live:
1. Entry "birth" tidak mungkin terjadi: trade pertama langsung menimpa
   `prevMcUsd`, sehingga pola birth mati. Diperbaiki: `prevMcUsd` tetap null
   sampai trade pertama selesai, jadi token muda yang pertama kali teramati
   di dalam zona mendapat pola `birth` (teruji unit test).
2. Entry pending (global fee) tidak punya syarat timing: token yang sedang
   dump boleh masuk kapan saja selama di zona. Diperbaiki: entry pending
   ditolak selama harga jatuh (`pending_falling`); token tetap pending dan
   bisa masuk lagi bila harga pulih dalam jendela pending-nya.

## Kill switch dihapus 5 Des 2026 (keputusan user)
Daily kill switch −0,2 SOL dihapus total atas permintaan user: "nanti aku
sendiri yang menentukan kapan harus istirahat dari kekalahan". Bot tidak
pernah berhenti sendiri karena kerugian; satu-satunya rem adalah tombol
Stop di Mini App / Ctrl+C / `pm2 stop`. Pencatatan PnL harian tetap jalan
untuk dashboard dan kalender. Bila suatu saat ingin rem otomatis lagi,
minta saja — kodenya tersimpan di riwayat git.

## Langganan trade dipersempit = zona filter (5 Des 2026)
Langganan trade PumpPortal (yang ditagih meter) kini HANYA untuk token yang
lahir di dalam zona filter MC ($3.000–$15.000) — persis sama dengan filter,
tanpa noise. Sebelumnya: $1.500–$60.000. Trade-off yang diterima user:
entry cross-up dari token lahir di bawah zona dan dip dari token lahir di
atas zona hilang; entry birth (lahir di zona — pola STorre terbanyak) tetap
jalan. Rentang langganan membaca `filter` di config, jadi mengubah zona di
Mini App otomatis menggeser langganan. Teruji: hanya MC $3.000–$15.000 yang
subscribe (batas inklusif).

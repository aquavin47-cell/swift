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
- **PumpPortal WebSocket (utama)** — token baru, trade per token, migrasi. Satu-satunya sumber yang memicu entry.
- **Signal server Charon (tambahan, sumber ala Charon #1)** — polling `api.thecharon.xyz/api/signals` tiap 30 detik (config `data_sources.charon_signal`) memakai key milik user sendiri (env `SIGNAL_SERVER_KEY`, diisi di VPS saja). Sinyal dicatat, dicocokkan dengan registry PumpPortal, dan tampil di Mini App. Sifatnya penemuan/konteks — tidak memicu entry karena tidak membawa data bonding curve.
- **Jupiter trending (tambahan, sumber ala Charon #4)** — polling token paling tren tiap 2 menit (config `data_sources.jupiter_trending`). Sifatnya penemuan/konteks: tampil di Mini App dan tercatat di log, TIDAK memicu entry karena tidak membawa data bonding curve. Jalan tanpa API key; `JUPITER_API_KEY` opsional untuk batas rate lebih tinggi.
- **pump.fun REST (ala Charon #3) — TIDAK dipakai**: endpoint publiknya (frontend-api-v3 / advanced-api-v2) terverifikasi mati pada 4 Des 2026 (404 / Cloudflare 1016), bahkan kode Charon sendiri membawa fallback browser headless untuk ini. Pengganti yang direncanakan: feed on-chain langsung via RPC (logs program pump.fun), modul tersendiri.

## Filter konfluensi Charon / Jupiter (eksperimen, default MATI)
Setiap entry ditandai apakah tokennya sempat muncul di sinyal Charon (10 menit terakhir)
atau di tren Jupiter (30 menit terakhir) — tercatat di log trade sebagai
`charonSignaled`/`jupiterTrending` dan dibandingkan di review batch (kelompok
`charonSignaled` vs `charonPlain`). Jika kelompok bersinyal terbukti lebih baik
(n≥30, ekspektansi +2% lebih tinggi), agent akan mengusulkan mengaktifkan filter
wajib sinyal. Filter kerasnya bisa diaktifkan manual via config
(`buy.require_charon_signal`, `buy.require_jupiter_trending`) atau checkbox di
Mini App — peringatan: kedua sumber ini polling lambat (30–120 detik) dan
cakupannya kebanyakan token besar, jadi filter keras akan memangkas frekuensi
entry secara tajam dan mengubah strategi yang sudah divalidasi.

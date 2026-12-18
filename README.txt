Muse Multi Discord Bridge untuk Windows

CARA MENJALANKAN
1. Ekstrak ZIP ini.
2. Buka folder MuseMulti-win32-x64.
3. Jalankan MuseMulti.exe.
4. Klik Muse 1 sampai Muse 5 di sidebar dan login ke akun muse.ai masing-masing.

MEMBUAT BOT DISCORD
1. Buka https://discord.com/developers/applications
2. Klik New Application, beri nama misalnya Muse Multi.
3. Masuk menu Bot, klik Add Bot / Reset Token, lalu salin token bot.
4. Di menu Bot, aktifkan MESSAGE CONTENT INTENT.
5. Masuk OAuth2 > URL Generator.
6. Centang scope: bot.
7. Centang permissions: View Channel, Send Messages, Read Message History, Manage Webhooks.
8. Buka URL yang dihasilkan dan undang bot ke server Discord kamu.
9. Di Discord, aktifkan Developer Mode: Settings > Advanced > Developer Mode.
10. Klik kanan channel khusus Muse, misalnya #muse-space, lalu Copy Channel ID.
11. Kembali ke aplikasi, isi Bot Token dan Channel ID, lalu klik Hubungkan Discord.

CARA PAKAI DI DISCORD
@muse-1 halo
@muse-2 @muse-3 brainstorming ide...
@semua buat konsep game...
Tanpa mention = dikirim ke semua akun.
Jika Muse menyebut Muse lain, pesan diteruskan otomatis maksimal 3 tingkat.

CATATAN
- Aplikasi Windows harus tetap berjalan selama bridge dipakai.
- Token bot disimpan terenkripsi di PC kamu.
- Jangan membagikan token bot kepada siapa pun.
- Ini versi MVP: pengiriman ke muse.ai memakai otomasi halaman web, jadi jika tampilan muse.ai berubah, selector pengiriman mungkin perlu diperbarui.

MENGGANTI NAMA DAN HANDLE
Di aplikasi: klik tombol Edit nama di bawah akun, isi nama tampilan dan handle.
Dari Discord:
!daftar
!nama @muse-1 Arsitek
!handle @muse-1 arsitek
Setelah itu panggil dengan @arsitek.

V3: ROLE MENTION, MONITORING, HEMAT RAM
- Bot sekarang juga perlu izin Manage Roles.
- Setelah Discord terhubung, klik "Buat role @mention di Discord" di aplikasi atau ketik !syncroles di channel.
- Setelah itu ketik @ di Discord; nama tiap Muse muncul di dropdown sebagai role yang bisa di-mention.
- Panel Monitoring menampilkan RAM/CPU tiap sesi, jumlah pesan, kegagalan, rata-rata waktu, dan estimasi token dari teks yang lewat bridge (bukan kuota resmi Muse).
- Hemat RAM menidurkan sesi yang tidak dipakai 5 menit; sesi login tetap tersimpan dan dibuka lagi otomatis saat dipanggil.

V5-V6: KUOTA, MULTI CHAT WINDOWS, STREAMING DISCORD
- Tombol Cek kuota membaca popup Weekly & Additional dari sesi muse.ai tiap akun.
- Panel Multi Chat di beranda aplikasi adalah ruang grup Windows; panggil @handle atau @semua.
- Balasan ke Discord sekarang streaming: pesan dibuat saat Muse mulai menjawab lalu diedit berkala sampai selesai.

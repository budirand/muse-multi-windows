const { app, BrowserWindow, WebContentsView, ipcMain, shell, session, safeStorage, dialog, Tray, Menu, Notification, nativeImage } = require('electron');
const { autoUpdater } = require('electron-updater');
const { Client, GatewayIntentBits, Partials } = require('discord.js');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let win;
let accounts = [];
let groupMessages = [];
const views = new Map();
let activeViewId = null;
let viewBounds = { x: 300, y: 64, width: 980, height: 736 };
let usageStats = {};
const lastUsedAt = new Map();
const busyAccounts = new Set();
let ramSaverEnabled = true;
let tray = null;
let unreadCount = 0;
const cancelledAccounts = new Set();
let pendingOffline = [];
let lastDiscordMessageId = null;
const recentDownloads = [];

const dataDir = () => app.getPath('userData');
const accountsFile = () => path.join(dataDir(), 'accounts.json');
const groupFile = () => path.join(dataDir(), 'group.json');
const statsFile = () => path.join(dataDir(), 'stats.json');
const settingsFile = () => path.join(dataDir(), 'settings.json');

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function saveJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}
function saveAccounts() { saveJson(accountsFile(), accounts); }
function saveGroup() { saveJson(groupFile(), groupMessages.slice(-300)); }
function publicAccounts() { return accounts; }
function saveStats() { saveJson(statsFile(), usageStats); }
function statFor(id) {
  if (!usageStats[id]) usageStats[id] = { sent:0, replies:0, failures:0, promptChars:0, replyChars:0, totalMs:0, lastAt:null };
  return usageStats[id];
}
function destroyView(id, reason='idle') {
  const view = views.get(id);
  if (!view || id === activeViewId || busyAccounts.has(id)) return false;
  try { win.contentView.removeChildView(view); view.webContents.close(); } catch {}
  views.delete(id);
  if (win && !win.isDestroyed()) win.webContents.send('group-progress', `RAM saver: sesi ${accounts.find(a=>a.id===id)?.label || id} ditidurkan (${reason}). Login tetap tersimpan.`);
  return true;
}
setInterval(() => {
  if (!ramSaverEnabled) return;
  const now = Date.now();
  for (const id of [...views.keys()]) {
    if (now - (lastUsedAt.get(id) || 0) > 5 * 60 * 1000) destroyView(id);
  }
}, 30000);

function ensureView(account) {
  if (views.has(account.id)) return views.get(account.id);
  const view = new WebContentsView({
    webPreferences: {
      partition: `persist:muse-${account.id}`,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false
    }
  });
  view.setVisible(false);
  win.contentView.addChildView(view);
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://muse.ai')) {
      view.webContents.loadURL(url);
    } else {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  view.webContents.session.on('will-download', (_e, item) => {
    const dir = path.join(app.getPath('downloads'), 'MuseMulti');
    fs.mkdirSync(dir, { recursive:true });
    const savePath = path.join(dir, item.getFilename());
    item.setSavePath(savePath);
    item.once('done', (_ev, state) => {
      if (state === 'completed') recentDownloads.push({ accountId: account.id, path: savePath, name: item.getFilename(), at: Date.now() });
    });
  });
  view.webContents.loadURL('https://muse.ai');
  views.set(account.id, view);
  lastUsedAt.set(account.id, Date.now());
  return view;
}

function layoutViews() {
  for (const [id, view] of views) {
    view.setBounds(viewBounds);
    view.setVisible(id === activeViewId);
  }
}

function showAccount(id) {
  const account = accounts.find(a => a.id === id);
  if (!account) return false;
  ensureView(account);
  lastUsedAt.set(id, Date.now());
  activeViewId = id;
  layoutViews();
  return true;
}

function hideViews() {
  activeViewId = null;
  layoutViews();
}

async function waitLoaded(webContents, timeoutMs = 45000) {
  const start = Date.now();
  while (webContents.isLoading() && Date.now() - start < timeoutMs) {
    await new Promise(r => setTimeout(r, 500));
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function dispatchToAccount(account, prompt, onProgress, onPartial = null, attachments = [], isRetry = false) {
  const view = ensureView(account);
  const wc = view.webContents;
  cancelledAccounts.delete(account.id);
  onProgress(`${account.label}: membuka sesi…`);
  await waitLoaded(wc);
  await sleep(400);

  for (const att of attachments.slice(0, 5)) {
    const uploaded = await wc.executeJavaScript(`(async () => {
      try {
        const res = await fetch(${JSON.stringify(att.url)});
        const blob = await res.blob();
        const file = new File([blob], ${JSON.stringify(att.name)}, { type: blob.type });
        const input = document.querySelector('input[type="file"]');
        if (!input) return false;
        const dt = new DataTransfer(); dt.items.add(file); input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles:true }));
        return true;
      } catch { return false; }
    })()`, true).catch(() => false);
    onProgress(uploaded ? `${account.label}: lampiran ${att.name} terupload.` : `${account.label}: lampiran ${att.name} gagal upload otomatis, link disertakan di prompt.`);
    await sleep(800);
  }
  const baseline = await wc.executeJavaScript(`(() => document.body ? document.body.innerText : '')()`, true).catch(() => '');
  const injected = await wc.executeJavaScript(`(() => {
    const prompt = ${JSON.stringify(prompt)};
    const visible = el => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 80 && r.height > 18 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const candidates = [...document.querySelectorAll('textarea, [contenteditable="true"], input[type="text"]')]
      .filter(visible)
      .sort((a,b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width);
    const box = candidates[0];
    if (!box) return { ok:false, reason:'composer-not-found', title:document.title, url:location.href };
    box.focus();
    if (box.tagName === 'TEXTAREA' || box.tagName === 'INPUT') {
      const proto = box.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(box, prompt); else box.value = prompt;
    } else {
      document.execCommand('selectAll', false, null);
      document.execCommand('insertText', false, prompt);
    }
    box.dispatchEvent(new InputEvent('input', { bubbles:true, inputType:'insertText', data:prompt }));
    box.dispatchEvent(new Event('change', { bubbles:true }));
    return { ok:true, tag:box.tagName, placeholder:box.getAttribute('placeholder') || '' };
  })()`, true).catch(err => ({ ok:false, reason:String(err) }));

  if (!injected.ok) {
    onProgress(`${account.label}: kotak chat tidak ditemukan, memuat ulang sesi dan mencoba lagi…`);
    await wc.loadURL('https://muse.ai').catch(() => {});
    await waitLoaded(wc); await sleep(1500);
    if (!isRetry) return dispatchToAccount(account, prompt, onProgress, onPartial, attachments, true);
    return { ok:false, text:`Gagal mengirim ke ${account.label} setelah dicoba ulang. Pastikan akun ini sudah login di muse.ai.` };
  }
  await sleep(250);
  const sent = await wc.executeJavaScript(`(() => {
    const buttons = [...document.querySelectorAll('button')].filter(b => !b.disabled);
    const scored = buttons.map(b => {
      const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.title || '') + ' ' + b.innerText).toLowerCase();
      let score = 0;
      if (/send|kirim|submit/.test(label)) score += 10;
      const r = b.getBoundingClientRect();
      if (r.top > innerHeight * 0.55) score += 3;
      if (r.left > innerWidth * 0.55) score += 2;
      return { b, score };
    }).sort((a,b) => b.score - a.score);
    if (scored[0] && scored[0].score >= 10) { scored[0].b.click(); return 'button'; }
    return 'none';
  })()`, true).catch(() => 'none');

  if (sent === 'none') {
    wc.sendInputEvent({ type:'keyDown', keyCode:'Enter' });
    wc.sendInputEvent({ type:'keyUp', keyCode:'Enter' });
  }
  onProgress(`${account.label}: pesan terkirim, menunggu balasan…`);

  let lastText = '';
  let stable = 0;
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline) {
    if (cancelledAccounts.has(account.id)) {
      await wc.executeJavaScript(`(() => { const b=[...document.querySelectorAll('button')].find(x=>/stop|berhenti/i.test((x.getAttribute('aria-label')||'')+' '+x.innerText)); if(b) b.click(); })()`, true).catch(()=>{});
      return { ok:false, text:`${account.label} dihentikan.` };
    }
    await sleep(1000);
    const snapshot = await wc.executeJavaScript(`(() => {
      const selectors = ['[data-message-author-role="assistant"]','[data-role="assistant"]','article','[class*="assistant" i]','[class*="message" i]'];
      let blocks = [];
      for (const sel of selectors) {
        blocks = [...document.querySelectorAll(sel)].map(e => e.innerText?.trim()).filter(Boolean);
        if (blocks.length) break;
      }
      const generating = [...document.querySelectorAll('button')].some(b => /stop|berhenti|cancel generation/i.test((b.getAttribute('aria-label')||'') + ' ' + b.innerText));
      return { body: document.body ? document.body.innerText : '', blocks, generating };
    })()`, true).catch(() => ({ body:'', blocks:[] }));

    let candidate = '';
    if (snapshot.blocks.length) candidate = snapshot.blocks[snapshot.blocks.length - 1];
    if (!candidate || baseline.includes(candidate.slice(0, 120))) {
      const diff = snapshot.body.startsWith(baseline.slice(0, 200)) ? snapshot.body.slice(Math.min(baseline.length, snapshot.body.length)) : '';
      candidate = diff.trim();
    }
    candidate = candidate.replace(prompt.slice(0, 200), '').trim();
    if (candidate.length > 20) {
      if (candidate === lastText) stable += 1;
      else {
        stable = 0; lastText = candidate;
        if (onPartial) await onPartial(candidate).catch(() => {});
      }
      if ((!snapshot.generating && stable >= 1) || stable >= 3) return { ok:true, text:lastText.slice(-12000) };
    }
  }
  return { ok:false, text:lastText || `${account.label} belum membalas dalam batas waktu. Buka tab akunnya untuk memeriksa.` };
}

function parseMentions(text) {
  const found = new Set();
  const lower = text.toLowerCase();
  for (const a of accounts) {
    if (lower.includes('@' + a.mention.toLowerCase())) found.add(a.id);
    if (a.roleId && text.includes(`<@&${a.roleId}>`)) found.add(a.id);
    if (a.botUserId && text.includes(`<@${a.botUserId}>`)) found.add(a.id);
  }
  if (/@semua|@all\b/.test(lower)) accounts.forEach(a => found.add(a.id));
  return [...found];
}

async function runGroupDispatch({ text, targetIds, depth = 0, onAgentMessage = null, onPartial = null, attachments = [] }) {
  const targets = accounts.filter(a => targetIds.includes(a.id));
  const results = await Promise.all(targets.map(async account => {
    const others = accounts.filter(a => a.id !== account.id).map(a => `${a.label} (@${a.mention})`).join(', ');
    const history = groupMessages.slice(-12).map(m => `${m.author}: ${m.text}`).join('\n');
    const prompt = [
      `[Muse Space] Kamu adalah ${account.label} (@${account.mention}). Anggota lain: ${others}.`,
      'Riwayat obrolan grup:',
      history || '(belum ada)',
      '',
      `Pesan terbaru untuk kamu: ${text}`,
      'Balas di Group Room sebagai dirimu dengan penjelasan hasil yang substantif. Jika perlu mengoper ke anggota lain, sebut @handle mereka.'
    ].join('\n');
    const startedAt = Date.now();
    const stat = statFor(account.id);
    stat.sent += 1; stat.promptChars += prompt.length; stat.lastAt = new Date().toISOString(); saveStats();
    busyAccounts.add(account.id); lastUsedAt.set(account.id, Date.now());
    let result;
    try {
      result = await dispatchToAccount(account, prompt, msg => {
        win.webContents.send('group-progress', msg);
      }, onPartial ? partial => onPartial(account, partial) : null, attachments);
    } finally {
      busyAccounts.delete(account.id); lastUsedAt.set(account.id, Date.now());
    }
    stat.totalMs += Date.now() - startedAt;
    stat.replyChars += (result.text || '').length;
    if (result.ok) stat.replies += 1; else stat.failures += 1;
    saveStats();
    const message = {
      id: crypto.randomUUID(), author: account.label, mention: account.mention,
      text: result.text, at: new Date().toISOString(), kind: 'agent'
    };
    groupMessages.push(message); saveGroup();
    win.webContents.send('group-message', message);
    if (!win.isFocused() || !win.isVisible()) {
      unreadCount += 1;
      win.setTitle(`(${unreadCount}) Muse Multi`);
      if (tray) tray.setToolTip(`Muse Multi — ${unreadCount} balasan belum dibaca`);
      if (appSettings.notifications && Notification.isSupported()) new Notification({ title: account.label, body: message.text.slice(0, 140) }).show();
    }
    if (onAgentMessage) await onAgentMessage(account, message).catch(() => {});
    return message;
  }));

  if (depth < 3) {
    for (const message of results) {
      const relayIds = parseMentions(message.text).filter(id => {
        const a = accounts.find(x => x.id === id);
        return a && a.label !== message.author;
      });
      if (relayIds.length) {
        await runGroupDispatch({ text: `Pesan estafet dari ${message.author}: ${message.text}`, targetIds: relayIds, depth: depth + 1, onAgentMessage, onPartial });
      }
    }
  }
  return results;
}

function createWindow() {
  accounts = loadJson(accountsFile(), []);
  groupMessages = loadJson(groupFile(), []);
  usageStats = loadJson(statsFile(), {});
  const savedSettings = loadJson(settingsFile(), {});
  ramSaverEnabled = savedSettings.ramSaverEnabled !== false;
  appSettings = { ...appSettings, ...savedSettings };
  if (!accounts.length) {
    accounts = [1,2,3,4,5].map(n => ({
      id: crypto.randomUUID(), label: `Muse ${n}`, mention: `muse-${n}`,
      color: ['#7c5cff','#00a6a6','#ff7a59','#3d8bfd','#d6336c'][n-1]
    }));
    saveAccounts();
  }
  win = new BrowserWindow({
    width: 1320, height: 860, minWidth: 980, minHeight: 640,
    title: 'Muse Multi for Windows',
    backgroundColor: '#202020',
    backgroundMaterial: 'mica',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#ffffff', height: 40 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => { win.show(); win.focus(); });
  setTimeout(() => { if (win && !win.isDestroyed() && !win.isVisible()) win.show(); }, 3000);
  const icon = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
  tray = new Tray(icon.resize({ width:16, height:16 }));
  tray.setToolTip('Muse Multi');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label:'Buka Muse Multi', click:() => { win.show(); win.focus(); } },
    { type:'separator' },
    { label:'Keluar', click:() => app.quit() }
  ]));
  tray.on('double-click', () => { win.show(); win.focus(); });
  win.on('minimize', e => { if (appSettings.minimizeToTray && tray && !tray.isDestroyed()) { e.preventDefault(); win.hide(); } });
  win.on('focus', () => { unreadCount = 0; win.setTitle('Muse Multi'); if (tray) tray.setToolTip('Muse Multi'); });
  win.on('resize', layoutViews);
}

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
app.whenReady().then(() => {
  createWindow();
  if (app.isPackaged) {
    autoUpdater.autoDownload = true;
    autoUpdater.on('update-downloaded', async info => {
      const choice = await dialog.showMessageBox(win, {
        type:'info', buttons:['Restart & pasang update','Nanti saja'], defaultId:0,
        title:'Update Muse Multi siap',
        message:`Versi ${info.version} sudah diunduh. Restart sekarang untuk memasangnya?`
      });
      if (choice.response === 0) autoUpdater.quitAndInstall();
    });
    autoUpdater.on('error', err => {
      if (win && !win.isDestroyed()) win.webContents.send('group-progress', `Auto-update: ${err.message}`);
    });
    autoUpdater.checkForUpdates().catch(() => {});
    setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 6 * 60 * 60 * 1000);
  }
});
app.on('window-all-closed', () => app.quit());

ipcMain.handle('accounts:list', () => publicAccounts());
ipcMain.handle('accounts:add', (_e, label) => {
  const n = accounts.length + 1;
  const account = {
    id: crypto.randomUUID(),
    label: label?.trim() || `Muse ${n}`,
    mention: `muse-${n}`,
    color: ['#7c5cff','#00a6a6','#ff7a59','#3d8bfd','#d6336c','#20c997'][accounts.length % 6]
  };
  accounts.push(account); saveAccounts(); return account;
});
function updateAccountIdentity(id, label, mention) {
  const a = accounts.find(x => x.id === id);
  if (!a) return { ok:false, message:'Akun tidak ditemukan.' };
  const cleanLabel = String(label || '').trim().slice(0, 80);
  const cleanMention = String(mention || '').trim().toLowerCase().replace(/^@/, '');
  if (!cleanLabel) return { ok:false, message:'Nama tidak boleh kosong.' };
  if (!/^[a-z0-9_-]{1,32}$/.test(cleanMention)) return { ok:false, message:'Handle hanya boleh huruf kecil, angka, strip, atau underscore.' };
  if (['semua','all'].includes(cleanMention)) return { ok:false, message:'Handle itu sudah dipakai untuk memanggil semua akun.' };
  if (accounts.some(x => x.id !== id && x.mention.toLowerCase() === cleanMention)) return { ok:false, message:`Handle @${cleanMention} sudah dipakai akun lain.` };
  a.label = cleanLabel;
  a.mention = cleanMention;
  saveAccounts();
  if (typeof syncDiscordRoles === 'function') syncDiscordRoles().catch(() => {});
  return { ok:true, message:`${a.label} sekarang dipanggil dengan @${a.mention}.`, accounts: publicAccounts() };
}
ipcMain.handle('accounts:rename', (_e, id, label) => {
  const a = accounts.find(x => x.id === id);
  if (a && label.trim()) { a.label = label.trim(); saveAccounts(); }
  return publicAccounts();
});
ipcMain.handle('accounts:update', (_e, id, label, mention) => updateAccountIdentity(id, label, mention));
ipcMain.handle('accounts:delete', async (_e, id) => {
  const view = views.get(id);
  if (view) { win.contentView.removeChildView(view); view.webContents.close(); views.delete(id); }
  accounts = accounts.filter(a => a.id !== id); saveAccounts();
  await session.fromPartition(`persist:muse-${id}`).clearStorageData().catch(() => {});
  if (activeViewId === id) activeViewId = null;
  return publicAccounts();
});
ipcMain.handle('view:show', (_e, id) => showAccount(id));
ipcMain.handle('view:hide', () => hideViews());
ipcMain.handle('view:bounds', (_e, bounds) => { viewBounds = bounds; layoutViews(); });
ipcMain.handle('view:reload', (_e, id) => { views.get(id)?.webContents.reload(); });
ipcMain.handle('monitor:list', () => {
  const metrics = app.getAppMetrics();
  const byPid = new Map(metrics.map(m => [m.pid, m]));
  const totalRamKb = metrics.reduce((sum,m) => sum + (m.memory?.workingSetSize || 0), 0);
  return {
    ramSaverEnabled,
    totalRamMb: Math.round(totalRamKb / 1024),
    accounts: accounts.map(a => {
      const view = views.get(a.id);
      const pid = view ? view.webContents.getOSProcessId() : null;
      const metric = pid ? byPid.get(pid) : null;
      const stat = statFor(a.id);
      return {
        id:a.id, label:a.label, mention:a.mention, roleId:a.roleId || null,
        state: busyAccounts.has(a.id) ? 'bekerja' : view ? (a.id===activeViewId?'aktif':'terbuka') : 'tidur (hemat RAM)',
        ramMb: metric ? Math.round((metric.memory?.workingSetSize || 0) / 1024) : 0,
        cpuPercent: metric ? Math.round((metric.cpu?.percentCPUUsage || 0) * 10) / 10 : 0,
        sent:stat.sent, replies:stat.replies, failures:stat.failures,
        estimatedTokens: Math.round((stat.promptChars + stat.replyChars) / 4),
        avgSeconds: stat.sent ? Math.round(stat.totalMs / stat.sent / 100) / 10 : 0,
        lastAt:stat.lastAt
      };
    })
  };
});
ipcMain.handle('monitor:ramSaver', (_e, enabled) => {
  ramSaverEnabled = Boolean(enabled);
  appSettings.ramSaverEnabled = ramSaverEnabled; saveJson(settingsFile(), appSettings);
  if (ramSaverEnabled) for (const id of [...views.keys()]) if (id !== activeViewId) destroyView(id, 'RAM saver dinyalakan');
  return { ok:true, ramSaverEnabled };
});

async function scanQuota(account) {
  const view = ensureView(account);
  const wc = view.webContents;
  lastUsedAt.set(account.id, Date.now());
  await waitLoaded(wc);
  await sleep(600);
  const scanScript = `(() => {
    const lines = (document.body ? document.body.innerText : '').split('\n').map(x => x.trim()).filter(Boolean);
    const hits = [];
    lines.forEach((line, i) => {
      if (/(weekly|additional|token|quota|usage|limit|reset|mingguan|tambahan|kuota|penggunaan)/i.test(line)) {
        hits.push(lines.slice(Math.max(0,i-1), i+3).join(' | '));
      }
    });
    return [...new Set(hits)].slice(0, 20);
  })()`;
  let hits = await wc.executeJavaScript(scanScript, true).catch(() => []);
  if (!hits.some(h => /%|weekly|additional/i.test(h))) {
    const clicked = await wc.executeJavaScript(`(() => {
      const els = [...document.querySelectorAll('button,[role="button"],a')].filter(el => {
        const t = ((el.getAttribute('aria-label')||'') + ' ' + (el.title||'') + ' ' + el.innerText).toLowerCase();
        return /(token|quota|usage|weekly|additional|kuota|penggunaan|profile|account|akun)/.test(t) && !/(logout|sign out|delete|hapus|keluar)/.test(t);
      });
      const el = els[0];
      if (!el) return false;
      el.click();
      return true;
    })()`, true).catch(() => false);
    if (clicked) {
      await sleep(1500);
      const more = await wc.executeJavaScript(scanScript, true).catch(() => []);
      hits = [...new Set([...hits, ...more])].slice(0, 20);
      wc.sendInputEvent({ type:'keyDown', keyCode:'Escape' });
      wc.sendInputEvent({ type:'keyUp', keyCode:'Escape' });
    }
  }
  const parsePct = keyword => {
    for (const line of hits) {
      if (new RegExp(keyword, 'i').test(line)) {
        const m = line.match(/(\d+(?:\.\d+)?)\s*%/);
        if (m) return Math.min(100, parseFloat(m[1]));
      }
    }
    return null;
  };
  const weekly = parsePct('weekly|mingguan');
  const additional = parsePct('additional|tambahan');
  account.quota = { weekly, additional, at:new Date().toISOString() };
  saveAccounts();
  return { id:account.id, label:account.label, lines:hits, weekly, additional, at:account.quota.at };
}
ipcMain.handle('quota:scanAll', async () => {
  const results = [];
  for (const account of accounts) results.push(await scanQuota(account).catch(err => ({ id:account.id, label:account.label, lines:[`Gagal membaca kuota: ${err.message}`] })));
  return results;
});

async function newChatFor(account) {
  const view = ensureView(account);
  await view.webContents.loadURL('https://muse.ai').catch(() => {});
  await waitLoaded(view.webContents);
  await sleep(800);
  await view.webContents.executeJavaScript(`(() => {
    const b = [...document.querySelectorAll('button,a')].find(x => /new chat|chat baru|new conversation/i.test((x.getAttribute('aria-label')||'') + ' ' + x.innerText));
    if (b) b.click();
  })()`, true).catch(() => {});
  lastUsedAt.set(account.id, Date.now());
  return { ok:true, message:`Sesi baru dimulai untuk ${account.label}.` };
}
ipcMain.handle('account:stop', (_e, id) => { cancelledAccounts.add(id); return { ok:true }; });
ipcMain.handle('account:newChat', async (_e, id) => {
  const account = accounts.find(a => a.id === id);
  return account ? newChatFor(account) : { ok:false, message:'Akun tidak ditemukan.' };
});
ipcMain.handle('account:appearance', (_e, id, color, avatar) => {
  const account = accounts.find(a => a.id === id);
  if (!account) return { ok:false };
  if (/^#[0-9a-f]{6}$/i.test(color || '')) account.color = color;
  account.avatar = String(avatar || '').trim().slice(0, 4);
  saveAccounts();
  return { ok:true, accounts: publicAccounts() };
});
ipcMain.handle('app:unread', () => unreadCount);

ipcMain.handle('settings:get', () => ({ ...appSettings, ramSaverEnabled }));
ipcMain.handle('settings:set', (_e, patch) => {
  appSettings = { ...appSettings, ...patch };
  if (typeof patch.ramSaverEnabled === 'boolean') ramSaverEnabled = patch.ramSaverEnabled;
  saveJson(settingsFile(), appSettings);
  app.setLoginItemSettings({ openAtLogin: Boolean(appSettings.autostart) });
  return { ok:true, settings:{ ...appSettings, ramSaverEnabled } };
});
async function checkSessionHealth(account) {
  const view = ensureView(account);
  await waitLoaded(view.webContents);
  const info = await view.webContents.executeJavaScript(`(() => ({
    url: location.href,
    text: (document.body ? document.body.innerText : '').slice(0, 4000)
  }))()`, true).catch(() => ({ url:'', text:'' }));
  const loggedOut = /sign in|log in|masuk|login/i.test(info.text) && !/new chat|chat baru/i.test(info.text);
  account.health = loggedOut ? 'logout' : 'ok';
  account.healthAt = new Date().toISOString();
  saveAccounts();
  if (loggedOut && appSettings.notifications && Notification.isSupported()) {
    new Notification({ title:'Sesi Muse perlu login ulang', body:`${account.label} terdeteksi logout atau kedaluwarsa.` }).show();
  }
  return { id:account.id, label:account.label, health:account.health };
}
ipcMain.handle('health:checkAll', async () => {
  const out = [];
  for (const account of accounts) out.push(await checkSessionHealth(account).catch(() => ({ id:account.id, label:account.label, health:'unknown' })));
  return out;
});
setInterval(() => { accounts.forEach(a => checkSessionHealth(a).catch(() => {})); }, 10 * 60 * 1000);
ipcMain.handle('group:list'  , () => groupMessages);
ipcMain.handle('group:clear', () => { groupMessages = []; saveGroup(); return groupMessages; });
ipcMain.handle('group:send', async (_e, text) => {
  const userMessage = { id: crypto.randomUUID(), author:'Anda', mention:'anda', text, at:new Date().toISOString(), kind:'user' };
  groupMessages.push(userMessage); saveGroup();
  let targetIds = parseMentions(text);
  if (!targetIds.length) targetIds = accounts.map(a => a.id);
  runGroupDispatch({ text, targetIds }).catch(err => {
    win.webContents.send('group-progress', `Error: ${err.message || err}`);
  });
  return userMessage;
});

// ---- Discord bridge ----
let discordClient = null;
let discordChannelId = '';
const discordFile = () => path.join(dataDir(), 'discord.json');

function loadDiscordSettings() {
  const saved = loadJson(discordFile(), {});
  let token = '';
  if (saved.tokenEncrypted && safeStorage.isEncryptionAvailable()) {
    try { token = safeStorage.decryptString(Buffer.from(saved.tokenEncrypted, 'base64')); } catch {}
  }
  return { token, channelId: saved.channelId || '' };
}
function saveDiscordSettings(token, channelId) {
  const tokenEncrypted = token && safeStorage.isEncryptionAvailable()
    ? safeStorage.encryptString(token).toString('base64') : '';
  saveJson(discordFile(), { tokenEncrypted, channelId });
}
function discordStatus(text) {
  if (win && !win.isDestroyed()) win.webContents.send('discord-status', text);
}
function chunkText(text, size = 1850) {
  const chunks = [];
  let rest = String(text || '');
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = size;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks.length ? chunks : ['(balasan kosong)'];
}
async function sendDiscordAs(account, text, channel) {
  const chunks = chunkText(text);
  const ownBot = accountBots.get(account.id);
  if (ownBot?.isReady()) {
    const ownChannel = await ownBot.channels.fetch(channel.id).catch(() => null);
    if (ownChannel) { for (const chunk of chunks) await ownChannel.send(chunk); return; }
  }
  let webhook = null;
  try {
    const hooks = await channel.fetchWebhooks();
    webhook = hooks.find(h => h.name === `MuseMulti-${account.id.slice(0, 8)}`) || null;
    if (!webhook) webhook = await channel.createWebhook({ name: `MuseMulti-${account.id.slice(0, 8)}` });
  } catch {}
  for (const chunk of chunks) {
    if (webhook) {
      await webhook.send({ content: chunk, username: account.label });
    } else {
      await channel.send(`**${account.label}**\n${chunk}`);
    }
  }
}
function makeDiscordStreamer(account, channel) {
  let message = null;
  let webhook = null;
  let lastEdit = 0;
  let lastText = '';
  async function ensureWebhook() {
    if (webhook !== null) return webhook;
    try {
      const hooks = await channel.fetchWebhooks();
      webhook = hooks.find(h => h.name === `MuseMulti-${account.id.slice(0, 8)}`) || await channel.createWebhook({ name: `MuseMulti-${account.id.slice(0, 8)}` });
    } catch { webhook = false; }
    return webhook;
  }
  return {
    async partial(text) {
      const now = Date.now();
      if (now - lastEdit < 2500 || text === lastText) return;
      lastEdit = now; lastText = text;
      const content = chunkText(text + ' ▌')[0];
      const hook = await ensureWebhook();
      if (!message) {
        message = hook ? await hook.send({ content, username: account.label }) : await channel.send(`**${account.label}**\n${content}`);
      } else if (hook) {
        await hook.editMessage(message.id, { content });
      } else {
        await message.edit(`**${account.label}**\n${content}`);
      }
    },
    async final(text) {
      if (!message) return false;
      const chunks = chunkText(text);
      const hook = await ensureWebhook();
      if (hook) await hook.editMessage(message.id, { content: chunks[0] });
      else await message.edit(`**${account.label}**\n${chunks[0]}`);
      for (const extra of chunks.slice(1)) {
        if (hook) await hook.send({ content: extra, username: account.label });
        else await channel.send(`**${account.label}**\n${extra}`);
      }
      return true;
    }
  };
}
async function syncDiscordRoles() {
  if (!discordClient?.isReady()) return { ok:false, message:'Discord belum terhubung.' };
  const channel = await discordClient.channels.fetch(discordChannelId).catch(() => null);
  if (!channel?.guild) return { ok:false, message:'Channel Discord tidak ditemukan.' };
  const guild = channel.guild;
  const me = await guild.members.fetchMe();
  if (!me.permissions.has('ManageRoles')) return { ok:false, message:'Bot belum punya izin Manage Roles. Undang ulang bot dengan link izin baru.' };
  for (const account of accounts) {
    let role = account.roleId ? await guild.roles.fetch(account.roleId).catch(() => null) : null;
    if (!role) role = guild.roles.cache.find(r => r.name === account.label) || null;
    if (!role) {
      role = await guild.roles.create({ name: account.label, mentionable: true, reason: 'Muse Multi role mention' });
    } else if (role.name !== account.label || !role.mentionable) {
      role = await role.edit({ name: account.label, mentionable: true });
    }
    account.roleId = role.id;
    if (!me.roles.cache.has(role.id)) await me.roles.add(role).catch(() => {});
  }
  saveAccounts();
  return { ok:true, message:`Role mention siap: ${accounts.map(a=>`<@&${a.roleId}>`).join(' ')}. Sekarang ketik @ di Discord, nama mereka muncul di dropdown.` };
}
async function connectDiscord(token, channelId) {
  const saved = loadDiscordSettings();
  token = token || saved.token;
  channelId = channelId || saved.channelId;
  if (!token || !channelId) return { ok:false, message:'Isi Bot Token dan Channel ID dulu.' };
  if (discordClient) { discordClient.destroy(); discordClient = null; }
  discordChannelId = channelId;
  discordClient = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    partials: [Partials.Channel]
  });
  discordClient.once('ready', async () => {
    saveDiscordSettings(token, channelId);
    discordStatus(`Discord terhubung sebagai ${discordClient.user.tag}`);
    try {
      const channel = await discordClient.channels.fetch(channelId);
      await channel.send('✅ Muse Multi Discord Bridge terhubung. Tulis `@muse-1`, `@muse-2`, atau `@semua` untuk memanggil Muse.');
      const savedState = loadJson(path.join(dataDir(), 'discord-state.json'), {});
      lastDiscordMessageId = savedState.lastMessageId || null;
      if (lastDiscordMessageId) {
        const missed = await channel.messages.fetch({ after: lastDiscordMessageId, limit: 50 }).catch(() => null);
        if (missed) {
          pendingOffline = [...missed.values()].filter(m => !m.author.bot && parseMentions(m.content).length).sort((a,b)=>a.createdTimestamp-b.createdTimestamp);
          if (pendingOffline.length) {
            await channel.send(`📥 Ada ${pendingOffline.length} pesan yang masuk saat bridge offline:\n` + pendingOffline.map((m,i)=>`${i+1}. ${m.author.username}: ${m.content.slice(0,120)}`).join('\n') + '\nKetik `!jalankan` untuk memproses semuanya, atau `!abaikan` untuk melewati.');
          }
        }
      }
    } catch (err) {
      discordStatus(`Terhubung, tapi gagal mengirim ke channel: ${err.message}`);
    }
  });
  discordClient.on('messageCreate', async message => {
    const channelMapping = (appSettings.channels || []).find(c => c.channelId === message.channelId);
    if (message.author.bot || (message.channelId !== discordChannelId && !channelMapping)) return;
    lastDiscordMessageId = message.id;
    saveJson(path.join(dataDir(), 'discord-state.json'), { lastMessageId: message.id });
    const text = message.content.trim();
    if (!text) return;
    if (/^!abaikan$/i.test(text)) { pendingOffline = []; await message.channel.send('Antrean offline diabaikan.').catch(()=>{}); return; }
    if (/^!jalankan$/i.test(text)) {
      const queue = pendingOffline; pendingOffline = [];
      if (!queue.length) { await message.channel.send('Tidak ada antrean offline.').catch(()=>{}); return; }
      for (const queued of queue) {
        let ids = parseMentions(queued.content);
        if (!ids.length) ids = accounts.map(a=>a.id);
        await runGroupDispatch({ text: queued.content, targetIds: ids,
          attachments: [...queued.attachments.values()].map(a=>({name:a.name,url:a.url})),
          onAgentMessage: (account, m) => sendDiscordAs(account, m.text, message.channel) }).catch(()=>{});
      }
      return;
    }
    const stopCmd = text.match(/^!stop\s+@?([a-z0-9_-]+)$/i);
    const baruCmd = text.match(/^!baru\s+@?([a-z0-9_-]+)$/i);
    if (stopCmd || baruCmd) {
      const handle = (stopCmd || baruCmd)[1].toLowerCase();
      const account = accounts.find(a => a.mention.toLowerCase() === handle);
      if (!account) { await message.channel.send(`Akun @${handle} tidak ditemukan.`).catch(()=>{}); return; }
      if (stopCmd) { cancelledAccounts.add(account.id); await message.channel.send(`⏹ ${account.label} dihentikan.`).catch(()=>{}); }
      else { const r = await newChatFor(account); await message.channel.send(`🆕 ${r.message}`).catch(()=>{}); }
      return;
    }
    if (/^!syncroles$/i.test(text)) {
      const result = await syncDiscordRoles().catch(err => ({ ok:false, message:err.message }));
      await message.channel.send(result.ok ? `✅ ${result.message}` : `❌ ${result.message}`).catch(() => {});
      return;
    }
    if (/^!daftar$/i.test(text)) {
      await message.channel.send(accounts.map(a => `• **${a.label}** — \`@${a.mention}\`${a.roleId ? ` atau <@&${a.roleId}>` : ''}`).join('\n')).catch(() => {});
      return;
    }
    const nameCmd = text.match(/^!nama\s+@?([a-z0-9_-]+)\s+(.+)$/i);
    const handleCmd = text.match(/^!handle\s+@?([a-z0-9_-]+)\s+@?([a-z0-9_-]+)$/i);
    if (nameCmd || handleCmd) {
      const cmd = nameCmd || handleCmd;
      const account = accounts.find(a => a.mention.toLowerCase() === cmd[1].toLowerCase());
      if (!account) {
        await message.channel.send(`Akun @${cmd[1]} tidak ditemukan. Ketik \`!daftar\` untuk melihat daftar.`).catch(() => {});
        return;
      }
      const result = nameCmd
        ? updateAccountIdentity(account.id, cmd[2], account.mention)
        : updateAccountIdentity(account.id, account.label, cmd[2]);
      await message.channel.send(result.ok ? `✅ ${result.message}` : `❌ ${result.message}`).catch(() => {});
      return;
    }
    const userMessage = { id:crypto.randomUUID(), author:message.author.username, mention:'anda', text, at:new Date().toISOString(), kind:'user' };
    groupMessages.push(userMessage); saveGroup();
    let targetIds = parseMentions(text);
    if (!targetIds.length) targetIds = accounts.map(a => a.id);
    if (channelMapping?.handles?.length) {
      const allowed = accounts.filter(a => channelMapping.handles.includes(a.mention)).map(a => a.id);
      targetIds = targetIds.filter(id => allowed.includes(id));
      if (!targetIds.length) targetIds = allowed;
    }
    await message.react('⏳').catch(() => {});
    const names = accounts.filter(a => targetIds.includes(a.id)).map(a => a.label).join(', ');
    const attachments = [...message.attachments.values()].map(a => ({ name:a.name, url:a.url, size:a.size }));
    const dispatchText = attachments.length ? text + '\n\nLampiran dari Discord:\n' + attachments.map(a=>`- ${a.name}: ${a.url}`).join('\n') : text;
    const dispatchStartedAt = Date.now();
    await message.channel.send(`⏳ Meneruskan ke ${names}…`).catch(() => {});
    const streamers = new Map();
    const streamerFor = account => {
      if (!streamers.has(account.id)) streamers.set(account.id, makeDiscordStreamer(account, message.channel));
      return streamers.get(account.id);
    };
    runGroupDispatch({
      text: dispatchText,
      targetIds,
      attachments,
      onPartial: (account, partial) => streamerFor(account).partial(partial),
      onAgentMessage: async (account, agentMessage) => {
        const done = await streamerFor(account).final(agentMessage.text).catch(() => false);
        if (!done) await sendDiscordAs(account, agentMessage.text, message.channel);
        const files = recentDownloads.filter(d => d.accountId === account.id && d.at >= dispatchStartedAt);
        for (const f of files) await message.channel.send({ content:`📎 File dari ${account.label}: ${f.name}`, files:[f.path] }).catch(()=>{});
      }
    }).then(async () => {
      await message.reactions.cache.get('⏳')?.users.remove(discordClient.user.id).catch(() => {});
      await message.react('✅').catch(() => {});
    }).catch(async err => {
      await message.react('❌').catch(() => {});
      await message.channel.send(`❌ Bridge error: ${err.message || err}`).catch(() => {});
    });
  });
  discordClient.on('error', err => discordStatus(`Discord error: ${err.message}`));
  try {
    await discordClient.login(token);
    return { ok:true, message:'Discord terhubung.' };
  } catch (err) {
    discordClient = null;
    return { ok:false, message:`Gagal login Discord: ${err.message}` };
  }
}

async function connectAccountBots() {
  const results = [];
  for (const account of accounts) {
    if (!account.botTokenEncrypted || !safeStorage.isEncryptionAvailable()) continue;
    if (accountBots.get(account.id)?.isReady()) { results.push({ label:account.label, ok:true }); continue; }
    try {
      const token = safeStorage.decryptString(Buffer.from(account.botTokenEncrypted, 'base64'));
      const client = new Client({ intents:[GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages] });
      await client.login(token);
      account.botUserId = client.user.id;
      accountBots.set(account.id, client);
      results.push({ label:account.label, ok:true, tag:client.user.tag });
    } catch (err) { results.push({ label:account.label, ok:false, message:err.message }); }
  }
  saveAccounts();
  return results;
}
ipcMain.handle('bots:setToken', (_e, id, token) => {
  const account = accounts.find(a => a.id === id);
  if (!account || !token) return { ok:false };
  account.botTokenEncrypted = safeStorage.encryptString(token).toString('base64');
  saveAccounts();
  return { ok:true };
});
ipcMain.handle('bots:connect', () => connectAccountBots());
ipcMain.handle('discord:settings' , () => {
  const saved = loadDiscordSettings();
  return { channelId: saved.channelId, hasToken: Boolean(saved.token), connected: Boolean(discordClient?.isReady()) };
});
ipcMain.handle('discord:connect', (_e, token, channelId) => connectDiscord(token, channelId));
ipcMain.handle('discord:syncRoles', () => syncDiscordRoles().catch(err => ({ ok:false, message:err.message })));
ipcMain.handle('discord:disconnect', async () => {
  if (discordClient) { discordClient.destroy(); discordClient = null; }
  return { ok:true, message:'Discord diputuskan.' };
});

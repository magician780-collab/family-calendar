// ===== GitHub 儲存層（v7.41：取代 Firestore，資料存在 repo 的 data/*.json）=====
// 讀寫全部走 GitHub Contents API（api.github.com），不用 raw.githubusercontent（會快取舊資料）。
// 寫入全部序列化（單一 promise queue），409 衝突時重讀 sha 再試，最多 3 次；
// v7.41：寫檔改背景執行（按儲存立刻關視窗），第一次失敗 3 秒後自動重試一次，再失敗才 alert，絕不無聲失敗。
// token 不放在 repo 裡，存在各裝置 localStorage（key: gh_token），第一次使用時由設定畫面輸入。
const GH_CONFIG = { owner: 'magician780-collab', repo: 'family-calendar', branch: 'main' };
const GH_TOKEN_KEY = 'gh_token';
function ghGetToken() { try { return (localStorage.getItem(GH_TOKEN_KEY) || '').trim(); } catch (e) { return ''; } }
function ghSetToken(t) { try { localStorage.setItem(GH_TOKEN_KEY, t); } catch (e) {} }
function ghClearToken() { try { localStorage.removeItem(GH_TOKEN_KEY); } catch (e) {} }
const GH_FILES = { events: 'data/events.json', members: 'data/members.json', announcements: 'data/announcements.json', note: 'data/note.json', backups: 'data/backups.json' };
let ghSha = { events: null, members: null, announcements: null, note: null, backups: null };
let backups = [];
let eventsStored = [];

function setSyncStatus(text, ok) {
    const el = document.getElementById('note-status');
    if (!el) return;
    el.textContent = text;
    el.classList.remove('opacity-0');
    if (ok) setTimeout(() => el.classList.add('opacity-0'), 2000);
}

function ghToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    return btoa(bin);
}
function ghFromBase64(b64) {
    const bin = atob(b64.replace(/\s/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
}
async function ghApi(path, method, body) {
    const bodyStr = body ? JSON.stringify(body) : undefined;
    // keepalive：關掉分頁時寫入仍有機會完成；瀏覽器限制 keepalive body < 64KB，超過就不用
    const keepalive = !!bodyStr && new Blob([bodyStr]).size < 60000;
    return fetch('https://api.github.com' + path, {
        method,
        headers: { 'Authorization': 'Bearer ' + ghGetToken(), 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
        body: bodyStr,
        keepalive
    });
}
async function ghReadFile(key) {
    const res = await ghApi('/repos/' + GH_CONFIG.owner + '/' + GH_CONFIG.repo + '/contents/' + GH_FILES[key] + '?ref=' + GH_CONFIG.branch, 'GET');
    if (res.status === 404) return { data: null, sha: null };
    if (res.status === 401) { const err = new Error('token 無效'); err.isAuth = true; throw err; }
    if (!res.ok) throw new Error('讀取 ' + GH_FILES[key] + ' 失敗（HTTP ' + res.status + '）');
    const json = await res.json();
    ghSha[key] = json.sha;
    const text = ghFromBase64(json.content || '');
    return { data: text ? JSON.parse(text) : null, sha: json.sha };
}

let ghQueue = Promise.resolve();
function ghEnqueue(task) {
    const p = ghQueue.then(task, task);
    ghQueue = p.catch(() => {});
    return p;
}
async function ghWriteFile(key, data) {
    return ghEnqueue(async () => {
        const content = ghToBase64(JSON.stringify(data, null, 2));
        for (let attempt = 1; attempt <= 3; attempt++) {
            let sha = ghSha[key];
            if (!sha) {
                try { sha = (await ghReadFile(key)).sha; } catch (e) { sha = null; }
            }
            const body = { message: '更新 ' + GH_FILES[key] + '（家族行事曆 v7.41）', content, branch: GH_CONFIG.branch };
            if (sha) body.sha = sha;
            const res = await ghApi('/repos/' + GH_CONFIG.owner + '/' + GH_CONFIG.repo + '/contents/' + GH_FILES[key], 'PUT', body);
            if (res.ok) {
                const json = await res.json();
                if (json.content && json.content.sha) ghSha[key] = json.content.sha;
                setSyncStatus('已同步', true);
                return true;
            }
            if (res.status === 401) { const err = new Error('token 無效'); err.isAuth = true; throw err; }
            if (res.status === 409 && attempt < 3) {
                try { ghSha[key] = (await ghReadFile(key)).sha; } catch (e) {}
                continue;
            }
            throw new Error('寫入 ' + GH_FILES[key] + ' 失敗（HTTP ' + res.status + '）');
        }
        return false;
    }).catch((err) => {
        if (err && err.isAuth) { handleAuthError(); return false; }
        console.warn('GitHub 寫入失敗', err);
        return false;
    });
}

// 取當下記憶體內的最新資料（重試時用，避免用舊快照覆蓋新修改）
function ghDataNow(key) {
    if (key === 'events') return eventsStored;
    if (key === 'members') return familyMembers;
    if (key === 'announcements') return announcements;
    if (key === 'note') { const el = document.getElementById('family-sticky-note'); return { content: el ? el.value : '' }; }
    if (key === 'backups') return backups;
    return null;
}
// 背景寫檔（v7.41）：立刻回傳、不等 GitHub；第一次失敗 3 秒後自動重試一次，再失敗才提示
function ghSaveBackground(key, data) {
    setSyncStatus('同步中…', false);
    const first = data !== undefined ? data : ghDataNow(key);
    ghWriteFile(key, first).then(ok => {
        if (ok) return;
        if (!ghGetToken()) return; // token 已失效，設定畫面會處理，不再重試
        setTimeout(() => {
            ghWriteFile(key, ghDataNow(key)).then(ok2 => {
                if (ok2) return;
                if (!ghGetToken()) return; // token 已失效，設定畫面會處理，不再跳儲存失敗
                setSyncStatus('⚠️ 未同步', false);
                alert('⚠️ 儲存失敗：無法寫入 GitHub，請檢查網路連線後再試一次。');
            });
        }, 3000);
    });
}

function ghNewId(prefix) {
    return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// 把儲存格式轉成畫面用的行程（農曆重複行程換算成今年的國曆日期；originalStart 保留原始日期）
function normalizeEvent(data) {
    let sDate = data.startDate;
    let eDate = data.endDate || data.startDate;
    if (data.isLunarRecurring && data.lunarMonth && data.lunarDay) {
        try {
            const solar = Lunar.fromYmd(currentDate.getFullYear(), data.lunarMonth, data.lunarDay).getSolar();
            sDate = `${solar.getYear()}-${String(solar.getMonth()).padStart(2, '0')}-${String(solar.getDay()).padStart(2, '0')}`;
            eDate = sDate;
        } catch (e) {}
    }
    return {
        id: data.id, title: data.title || '未命名活動', icon: data.icon || '',
        startDate: sDate, endDate: eDate, originalStart: data.startDate,
        isLunarRecurring: data.isLunarRecurring || false, lunarMonth: data.lunarMonth || null, lunarDay: data.lunarDay || null,
        author: data.author || '家族成員', color: data.color || 'bg-rose-400',
        photoUrl: data.photoUrl || null, videoUrl: data.videoUrl || null, fileUrl: data.fileUrl || null,
        location: data.location || '', mapUrl: data.mapUrl || '',
        desc: data.desc || '', weatherLoc: data.weatherLoc || '',
        startTime: data.startTime || '', endTime: data.endTime || '',
        isChecklist: data.isChecklist || false, checklist: JSON.parse(JSON.stringify(data.checklist || [])),
        isPoll: data.isPoll || false, pollOptions: (data.pollOptions || []).map(o => ({ title: o.title, voters: [...(o.voters || [])] })),
        isExpense: data.isExpense || false, payers: JSON.parse(JSON.stringify(data.payers || [])), sharers: JSON.parse(JSON.stringify(data.sharers || [])),
        extraShares: JSON.parse(JSON.stringify(data.extraShares || [])),
        privateSettlements: Array.isArray(data.privateSettlements) ? JSON.parse(JSON.stringify(data.privateSettlements)) : undefined,
        isWide: data.isWide || false
    };
}
function refreshEventsView() { events = eventsStored.map(normalizeEvent); }
function refreshMembersView() { familyMembers.sort((a, b) => a.name.localeCompare(b.name)); renderMemberManageList(); }
function refreshAnnouncementsView() { announcements.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')); renderAnnouncements(); updateAnnouncementBadge(); renderAnnouncementTicker(); }
function sortBackups() { backups.sort((a, b) => new Date(b.exportDate) - new Date(a.exportDate)); }

async function ghSaveEvents() { ghSaveBackground('events'); renderApp(); return true; }
async function ghAddEvent(stored) {
    if (!stored.id) stored.id = ghNewId('ev_');
    eventsStored.push(stored);
    refreshEventsView();
    return ghSaveEvents();
}
async function ghUpdateEvent(id, patch) {
    const s = eventsStored.find(e => e.id === id);
    if (!s) return false;
    Object.assign(s, patch);
    refreshEventsView();
    return ghSaveEvents();
}
async function ghDeleteEvent(id) {
    eventsStored = eventsStored.filter(e => e.id !== id);
    refreshEventsView();
    return ghSaveEvents();
}

async function ghSaveMembers() { ghSaveBackground('members'); refreshMembersView(); return true; }
async function ghAddMember(data) { data.id = ghNewId('mb_'); familyMembers.push(data); return ghSaveMembers(); }
async function ghUpdateMember(id, patch) { const m = familyMembers.find(x => x.id === id); if (!m) return false; Object.assign(m, patch); return ghSaveMembers(); }
async function ghDeleteMember(id) { familyMembers = familyMembers.filter(x => x.id !== id); return ghSaveMembers(); }

async function ghSaveAnnouncements() { ghSaveBackground('announcements'); refreshAnnouncementsView(); return true; }
async function ghAddAnnouncement(data) { data.id = ghNewId('an_'); announcements.push(data); return ghSaveAnnouncements(); }
async function ghUpdateAnnouncement(id, patch) { const a = announcements.find(x => x.id === id); if (!a) return false; Object.assign(a, patch); return ghSaveAnnouncements(); }
async function ghDeleteAnnouncement(id) { announcements = announcements.filter(x => x.id !== id); return ghSaveAnnouncements(); }

async function ghSaveNote(content) { ghSaveBackground('note', { content }); return true; }
async function ghSaveBackups() { ghSaveBackground('backups'); updateAutoBackupLabel(); return true; }

function applyGhData(parts) {
    let eventsApplied = false;
    if (parts.ev && Array.isArray(parts.ev.data)) {
        eventsStored = parts.ev.data;
        refreshEventsView();
        eventsApplied = true;
    }
    if (parts.mb && Array.isArray(parts.mb.data)) {
        familyMembers = parts.mb.data.map(m => ({ id: m.id, name: m.name, emoji: m.emoji || '👤' }));
        refreshMembersView();
    }
    if (parts.an && Array.isArray(parts.an.data)) {
        announcements = parts.an.data.map(d => ({ id: d.id, title: d.title || '公告', content: d.content || '', author: d.author || '', createdAt: d.createdAt || '' }));
        refreshAnnouncementsView();
    }
    if (parts.nt && parts.nt.data) {
        const c = parts.nt.data.content || '';
        if (document.activeElement !== stickyNoteEl) stickyNoteEl.value = c;
    }
    if (parts.bk && Array.isArray(parts.bk.data)) {
        backups = parts.bk.data;
        sortBackups();
    }
    renderApp();
    if (eventsApplied) {
        scheduleAutoBackup();
        updateAutoBackupLabel();
        if (document.getElementById('map-modal') && !document.getElementById('map-modal').classList.contains('hidden')) {
            renderFootprintMap();
        }
        if (selectedDateForModal) openDayModal(selectedDateForModal, false);
        if (currentViewingId) openViewModal(currentViewingId);
    }
}

async function ghLoadAll() {
    const [ev, mb, an, nt, bk] = await Promise.all([
        ghReadFile('events'), ghReadFile('members'), ghReadFile('announcements'), ghReadFile('note'), ghReadFile('backups')
    ]);
    applyGhData({ ev, mb, an, nt, bk });
}

let ghPollTimer = null;
let ghLastPoll = 0;
let ghVisibilityBound = false;
async function ghPoll() {
    if (!ghGetToken()) return;
    const now = Date.now();
    if (now - ghLastPoll < 10000) return;
    ghLastPoll = now;
    const oldSha = { ...ghSha };
    try {
        const [ev, mb, an, nt, bk] = await Promise.all([
            ghReadFile('events'), ghReadFile('members'), ghReadFile('announcements'), ghReadFile('note'), ghReadFile('backups')
        ]);
        const parts = { ev: null, mb: null, an: null, nt: null, bk: null };
        if (ev && ev.sha && ev.sha !== oldSha.events) parts.ev = ev;
        if (mb && mb.sha && mb.sha !== oldSha.members) parts.mb = mb;
        if (an && an.sha && an.sha !== oldSha.announcements) parts.an = an;
        if (nt && nt.sha && nt.sha !== oldSha.note) parts.nt = nt;
        if (bk && bk.sha && bk.sha !== oldSha.backups) parts.bk = bk;
        if (parts.ev || parts.mb || parts.an || parts.nt || parts.bk) applyGhData(parts);
    } catch (e) {
        if (e && e.isAuth) { handleAuthError(); return; }
        console.warn('GitHub 輪詢失敗', e);
        setSyncStatus('⚠️ 未同步', false);
    }
}

// ===== GitHub token 設定（v7.41：token 存在各裝置 localStorage，不放 repo）=====
let tokenModalShown = false;
function showTokenModal(mode) {
    const modal = document.getElementById('token-modal');
    const hint = document.getElementById('token-hint');
    const errEl = document.getElementById('token-error');
    const cancelBtn = document.getElementById('btn-cancel-token');
    if (!modal) return;
    const hints = {
        first: '行事曆的資料存在 GitHub，這台裝置第一次使用，要先貼一次 token 才看得到行程。貼完只存在這台裝置上，之後就不用再貼了。',
        invalid: '⚠️ 剛才那把 token 已經無效（可能被作廢或打錯了），請貼上新的 token。',
        change: '貼上新的 token，存在這台裝置上，取代原本那把。'
    };
    if (hint) hint.textContent = hints[mode] || hints.first;
    if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
    const wasHidden = modal.classList.contains('hidden');
    const input = document.getElementById('token-input');
    if (input) { if (wasHidden) input.value = ''; setTimeout(() => input.focus(), 100); }
    if (cancelBtn) cancelBtn.classList.toggle('hidden', !ghGetToken());
    modal.classList.remove('hidden');
    tokenModalShown = true;
}
function hideTokenModal() {
    const modal = document.getElementById('token-modal');
    if (modal) modal.classList.add('hidden');
    tokenModalShown = false;
}
function handleAuthError() {
    ghClearToken();
    setSyncStatus('⚠️ 未同步', false);
    showTokenModal('invalid');
}
const _saveTokenBtn = document.getElementById('btn-save-token');
if (_saveTokenBtn) _saveTokenBtn.addEventListener('click', () => {
    if (typeof triggerHaptic === 'function') triggerHaptic();
    const input = document.getElementById('token-input');
    const errEl = document.getElementById('token-error');
    const v = input ? input.value.trim() : '';
    if (!v) {
        if (errEl) { errEl.textContent = '請先貼上 token。'; errEl.classList.remove('hidden'); }
        return;
    }
    ghSetToken(v);
    hideTokenModal();
    ghInit();
});
const _cancelTokenBtn = document.getElementById('btn-cancel-token');
if (_cancelTokenBtn) _cancelTokenBtn.addEventListener('click', () => {
    if (typeof triggerHaptic === 'function') triggerHaptic();
    hideTokenModal();
});

async function ghInit() {
    if (!ghGetToken()) { showTokenModal('first'); return; }
    try {
        await ghLoadAll();
        setSyncStatus('已同步', true);
    } catch (e) {
        if (e && e.isAuth) { handleAuthError(); return; }
        console.warn('GitHub 資料載入失敗', e);
        setSyncStatus('⚠️ 未同步', false);
        alert('⚠️ 無法從 GitHub 讀取行事曆資料，請檢查網路連線後重新整理頁面。');
    }
    if (ghPollTimer) clearInterval(ghPollTimer);
    ghPollTimer = setInterval(() => { ghPoll(); }, 60000);
    if (!ghVisibilityBound) {
        ghVisibilityBound = true;
        document.addEventListener('visibilitychange', () => { if (!document.hidden) ghPoll(); });
    }
}

// 頭像 Emoji 預設選項（點一下就選用）
// 注意：此定義必須放在檔案最上方，任何呼叫 renderAvatarChips 的程式都在它之後，否則會整頁壞掉（v7.18 教訓）
const AVATAR_EMOJIS = ['👤','👨','👩','👦','👧','👴','👵','🧑','🐻','🐶','🐱','🐰','🦊','🐼','🐨','🦁','🐷','🐸','🐵','🦄','🌸','🌞','⭐','🔥','⚽','🎸','🍕','⛺'];
// 把頭像 chips 畫進 container，點一下就填進 inputEl（並更新選取 highlight）
function renderAvatarChips(container, inputEl) {
    if (!container || !inputEl) return;
    container.innerHTML = '';
    AVATAR_EMOJIS.forEach(e => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.textContent = e;
        const selected = inputEl.value === e;
        chip.className = 'w-9 h-9 text-xl rounded-lg flex items-center justify-center transition-all active:scale-90 ' + (selected ? 'bg-warm-200 ring-2 ring-warm-400' : 'bg-white hover:bg-warm-100');
        chip.addEventListener('click', () => {
            inputEl.value = e;
            renderAvatarChips(container, inputEl);
        });
        container.appendChild(chip);
    });
}

const ADMIN_PASSWORD = "8399"; 

let currentDate = new Date();
let events = [];
let familyMembers = [];
let announcements = [];
let editingAnnouncementId = null;
let weatherData = {}; 
// 行程詳情天氣快取：同一地點 30 分鐘內重複點開不重查
const weatherCache = {};
const weatherAlerts = {};
const WEATHER_CACHE_TTL = 30 * 60 * 1000;
let currentEditingId = null;
let currentViewingId = null;
let selectedDateForModal = null;
let searchQuery = '';

const CWA_API_KEY = "CWA-A6EF9D61-B6BA-4F86-BEF6-83103A2A52C2"; 
let activeCWAAlerts = {};

async function fetchCWAAlerts() {
    if (!CWA_API_KEY) return;
    try {
        const res = await fetch(`https://opendata.cwa.gov.tw/api/v1/rest/datastore/W-C0033-001?Authorization=${CWA_API_KEY}&format=JSON`);
        const data = await res.json();
        if (data?.records?.location) {
            data.records.location.forEach(loc => {
                const locName = loc.locationName;
                const hazards = loc.hazardConditions?.hazards;
                if (hazards && hazards.length > 0) {
                    const eventsList = hazards.map(h => h.info?.event || (h.info?.phenomena ? h.info.phenomena + h.info.significance : '極端氣候')).filter(Boolean);
                    if (eventsList.length > 0) activeCWAAlerts[locName] = [...new Set(eventsList)].join('、');
                }
            });
        }
    } catch (e) { console.warn("CWA API 警報讀取失敗", e); }
}

const initDate = new Date();
let activeCellDate = `${initDate.getFullYear()}-${String(initDate.getMonth() + 1).padStart(2, '0')}-${String(initDate.getDate()).padStart(2, '0')}`;

const weatherDescMap = {
    0: '☀️ 晴朗', 1: '🌤️ 晴時多雲', 2: '⛅ 多雲', 3: '☁️ 陰天', 
    45: '🌫️ 起霧', 48: '🌫️ 霧霾', 
    51: '🌧️ 毛毛雨', 53: '🌧️ 小雨', 55: '🌧️ 陰雨', 
    61: '🌧️ 陣雨', 63: '🌧️ 中雨', 65: '🌧️ 大雨', 
    71: '❄️ 小雪', 73: '❄️ 中雪', 75: '❄️ 大雪', 
    80: '🌧️ 陣雨', 81: '🌧️ 大陣雨', 82: '🌧️ 狂風暴雨', 
    85: '❄️ 陣雪', 86: '❄️ 大陣雪', 95: '⛈️ 雷陣雨'
};

function getDirectImageUrl(url) {
    if (!url) return '';
    if (url.includes('drive.google.com/file/d/')) {
        const fileId = url.split('/d/')[1].split('/')[0];
        return `https://lh3.googleusercontent.com/d/${fileId}`;
    }
    return url;
}

if (!document.getElementById('ai-border-style')) {
    const style = document.createElement('style');
    style.id = 'ai-border-style';
    style.innerHTML = `
    @keyframes ai-glow {
        0%, 100% { box-shadow: 0 0 8px var(--color-400), inset 0 0 4px var(--color-100); border-color: var(--color-500); }
        50% { box-shadow: 0 0 16px var(--color-500), inset 0 0 8px var(--color-200); border-color: var(--color-600); }
    }
    .ai-active-cell {
        animation: ai-glow 2s infinite alternate;
        transform: scale(1.02);
        z-index: 20;
        border-width: 2px !important;
        border-radius: 0.75rem;
    }
    @media screen and (max-height: 600px) and (orientation: landscape) {
        body#app-body, main { height: auto !important; min-height: 100vh !important; overflow-y: auto !important; }
        #calendar-swipe-container { min-height: 120vw !important; overflow: visible !important; }
        #calendar-grid { min-height: 400px !important; }
        .vehicle-wrapper, .drone-wrapper { display: none !important; }
    }
    `;
    document.head.appendChild(style);
}

function triggerHaptic() {
    if (window.navigator && window.navigator.vibrate) window.navigator.vibrate(10);
}

function stopViewVideo() {
    const vIframe = document.getElementById('view-video-iframe');
    const vVideo = document.getElementById('view-video-element');
    if (vIframe) vIframe.src = ''; 
    if (vVideo) { vVideo.pause(); vVideo.src = ''; }
}

const sidebar = document.getElementById('sidebar');
const sidebarBackdrop = document.getElementById('sidebar-backdrop');
function toggleSidebar() {
    triggerHaptic();
    const isOpen = !sidebar.classList.contains('-translate-x-full');
    sidebar.classList.toggle('-translate-x-full', isOpen);
    sidebarBackdrop.classList.toggle('hidden', isOpen);
}
document.getElementById('btn-toggle-sidebar').addEventListener('click', toggleSidebar);
document.getElementById('btn-close-sidebar').addEventListener('click', toggleSidebar);
sidebarBackdrop.addEventListener('click', toggleSidebar);

document.getElementById('btn-open-admin').addEventListener('click', () => {
    triggerHaptic();
    document.getElementById('member-modal').classList.remove('hidden');
    updateAutoBackupLabel();
});

document.getElementById('btn-manage-members').addEventListener('click', () => {
    triggerHaptic();
    document.getElementById('member-manage-modal').classList.remove('hidden');
});
document.getElementById('btn-open-members').addEventListener('click', () => {
    triggerHaptic();
    document.getElementById('member-manage-modal').classList.remove('hidden');
    if (window.innerWidth < 768 && !document.getElementById('sidebar').classList.contains('-translate-x-full')) {
        toggleSidebar(); // 手機版開啟成員管理時收起側邊欄
    }
});

const membersBtn = document.getElementById('btn-open-members');
if (membersBtn && !document.getElementById('btn-open-manual')) {
    const manualBtn = document.createElement('button');
    manualBtn.id = 'btn-open-manual';
    manualBtn.className = 'py-2 px-1 bg-blue-50 hover:bg-blue-100 text-blue-800 rounded-xl font-bold text-[13px] transition-all flex items-center justify-center gap-1.5 shadow-sm';
    manualBtn.innerHTML = '<i class="fas fa-book-open text-blue-600"></i> 📖 說明書';
    membersBtn.parentNode.insertBefore(manualBtn, membersBtn.nextSibling);

    manualBtn.addEventListener('click', () => {
        triggerHaptic();
        if (!sidebar.classList.contains('-translate-x-full') && window.innerWidth < 768) toggleSidebar();
        openManualModal();
    });
}

function openManualModal() {
    if (document.getElementById('manual-modal')) {
        document.getElementById('manual-modal').classList.remove('hidden');
        return;
    }

    const modal = document.createElement('div');
    modal.id = 'manual-modal';
    modal.className = 'fixed inset-0 bg-warm-900/60 backdrop-blur-sm z-[200] flex items-center justify-center p-4 animate-fade-in modal-backdrop';
    
    const manualContent = `
        <h2 class="text-2xl font-extrabold text-warm-800 mb-4 border-b pb-2"><i class="fas fa-book-reader text-warm-500"></i> 溫馨家族行事曆 - v7.43 說明書</h2>
        
        <div class="space-y-6 text-sm text-gray-700 leading-relaxed">
            <section class="bg-gradient-to-r from-warm-50 to-rose-50 p-4 rounded-xl border border-warm-200 shadow-sm">
                <h3 class="font-bold text-lg text-rose-700 mb-2 flex items-center gap-2"><i class="fas fa-star text-amber-500"></i> 近期升級亮點（v7.13–v7.43）</h3>
                <ul class="list-disc pl-5 space-y-1 text-rose-900">
                    <li><b>👥 家族成員管理：</b>側邊欄就有「家族成員」按鈕，點了直接開。成員可以改名字、換頭像、刪除前會先顯示他參與了哪些行程；只換頭像不用輸密碼，改名字才要。</li>
                    <li><b>😊 頭像點一點就換：</b>新增或編輯成員時，頭像欄位下方有一排 Emoji（人物、動物、應景圖案）點一下就選用，也可以直接打自己喜歡的 Emoji。</li>
                    <li><b>🌦️ 天氣更詳細：</b>月曆格與行程詳情都顯示降雨機率與體感溫度；點開行程還能看當天 06:00–23:00 的逐小時天氣。</li>
                    <li><b>⚠️ 同天行程提醒：</b>新增或編輯行程選日期時，若同一天已有其他行程，會跳出提醒，避免撞期。</li>
                    <li><b>📱 手機即將到來：</b>手機版月曆上方有一排「即將到來」橫條，不用開側邊欄就看得到最近的行程。</li>
                    <li><b>🔠 大字體切換：</b>右上角 A+ 按鈕可以把整站字體放大，長輩看更輕鬆。</li>
                    <li><b>📻 廣播五台：</b>右下角播放器有 A-Lin 串燒、露營家族背景音樂、A-Line 青春電台、城市廣播網、微微笑廣播網，還有音量滑桿。</li>
                    <li><b>💰 行程費用統計：</b>側邊欄一點就看每月、每年家庭活動花了多少，露營、聚餐、出遊分開算，誰代墊最多也一目了然（只統計有勾「費用分攤」的行程；標題以「範例」開頭的範例行程不列入統計）。</li>
                    <li><b>🔄 自動備份：</b>打開行事曆超過 24 小時沒備份就自動備一份到 GitHub，最多留最近 7 份。</li>
                    <li><b>📜 回憶時間軸：</b>相簿牆多了時間軸切換，有照片的行程按月份直式排列，新的在上面。</li>
                    <li><b>🎄 節日動畫：</b>遇到節日自動換背景和漂浮動畫，聖誕節 12/1 起雪花和聖誕樹會飄下來。</li>
                    <li><b>⏰ 行程時間衝突提醒：</b>行程填了開始／結束時間後，若和同一天其他行程時間重疊，列表和詳情會顯示紅色提醒，存檔時也會再請你確認；沒寫時間的全天行程不納入判斷。</li>
                    <li><b>🌧️ 行程天氣異動提醒：</b>未來 7 天內有地點的行程，降雨機率比上次看的時候高出 30% 以上、或突破 50%，行程上會顯示「降雨機率由 X% 升至 Y%」。</li>
                    <li><b>📢 家族公告欄：</b>側邊欄多了「家族公告」，重要事情置頂公告給全家人看；新增、編輯、刪除公告要輸管理員密碼，最新公告會有紅點提醒。</li>
                    <li><b>📢 公告跑馬燈：</b>月曆最上方會橫向捲動最新家族公告（標題＋內容開頭），多則公告用 ✦ 串起來輪流捲動，滑鼠移上去會暫停；點一下就開公告欄看全文，沒有公告時整條自動隱藏。</li>
                    <li><b>💰 費用統計排除範例：</b>標題以「範例」開頭的範例行程不再算進費用統計，年度、本月、歷年總花費、分類與代墊統計都不含它；範例行程本身還留在行事曆上。</li>
                    <li><b>🧭 側邊欄精簡：</b>六個大按鈕改成兩欄小格，手機開側邊欄時「即將到來」第一張卡片看得完整。</li>
                    <li><b>📝 詳細備註修復：</b>編輯活動的「詳細備註」現在會正確存檔、回填與顯示，行程詳情會顯示備註內容；氣象地點編輯時也會正確回填。</li>
                    <li><b>🚫 取消街景預覽：</b>v7.31 的街景預覽按鈕已拿掉，行程詳情不再顯示街景；海拔高度顯示保留。</li>
                    <li><b>⛰️ 行程地點海拔高度：</b>行程詳情會顯示「海拔約 XXX 公尺」，登山、露營時很實用；抓不到或逾時就自動不顯示，不會跳錯誤。</li>
                    <li><b>⛰️ 海拔標示移到天氣區：</b>行程詳情的海拔高度改顯示在天氣區正下方，緊貼天氣，一眼就看到。</li>
                    <li><b>⛰️ 海拔改為內建數值：</b>行程地點的海拔直接寫在程式裡（共 85 個地點），開詳情立刻顯示，不用等網路；字典查不到的地點才會再上網查詢。</li>
                    <li><b>🧾 代墊改品項明細：</b>代墊記帳改成一列一品項：品項、單價、數量填好，小計與每人合計、全部合計自動算好；以前備註寫的「營位1200*5=6000」這類舊資料會自動拆成品項列，金額不變，費用統計與分帳結算照樣正確。</li>
                    <li><b>❌ 詳情頁關閉按鈕：</b>行程詳情右上角的 ✕ 改成白色實心圓底＋深色 ✕、加大到 44×44px，在黃色、紅色等彩色標題列上都看得清楚、手指點得到。</li>
                    <li><b>🧾 代墊備註再補一種寫法：</b>以前備註用空格寫的「粉腸270 豬心150 腰子200」這種品項＋數字連寫，現在也能自動拆成品項列；拆完加總不等於原金額的還是整筆顯示，數字不會跑掉。</li>
                    <li><b>📻 電台刪除修正：</b>內建第 5 台「微微笑廣播網」旁邊不再出現垃圾桶，只有自己加的自訂電台才能刪除；自訂電台存檔範圍也一併修正，不會再把內建電台重複存一份。</li>
                    <li><b>🔒 私下結算填表：</b>編輯活動多了一個「私下結算」區，跟分攤一樣一列一筆填：付款人、收款人、金額、已收勾選、備註；正式分攤（天幕、營位這種專屬名單）也一樣填表。詳情預設收起、點開才看，未收的併入完整版結算。舊備註寫「哥哥收：」段落的活動，編輯時會自動帶成填表列，備註原文保留。</li>
                    <li><b>⚡ 儲存立刻關閉：</b>新增、編輯或刪除行程時，按儲存馬上關掉視窗，資料在背景同步到 GitHub，右上角顯示「同步中…」→「已同步」；萬一同步失敗會跳出提醒，不會靜悄悄不見。</li>
                </ul>
            </section>
            
            <section>
                <h3 class="font-bold text-lg text-indigo-600 mb-2 flex items-center gap-2"><i class="fas fa-calendar-plus"></i> 1. 行程與家族互動功能</h3>
                <ul class="list-disc pl-5 space-y-1">
                    <li><b>保密投票：</b> 行程不知道去哪？開啟投票功能，最高票選項一鍵「拍板定案」！</li>
                    <li><b>裝備與任務清單：</b> 露營裝備誰帶？指派負責人，打勾完成後還有慶祝特效！</li>
                    <li><b>代墊分帳系統：</b> 支援多人代墊、不同分攤份數(小孩算0.5份)，系統自動計算出最少筆數的「互抵結算」明細。</li>
                </ul>
            </section>
            
            <section>
                <h3 class="font-bold text-lg text-purple-600 mb-2 flex items-center gap-2"><i class="fas fa-photo-video"></i> 2. 影音相簿與地圖導航</h3>
                <ul class="list-disc pl-5 space-y-1">
                    <li><b>智慧相簿牆：</b> 貼上 Google Drive (設為公開) 或照片網址，即可在「家庭回憶相簿牆」大圖回味。支援寬螢幕與空拍標籤展示。</li>
                    <li><b>劇院級影片：</b> 支援 YouTube (含 Shorts) 及 Drive 影片，系統內建無廣告全螢幕播放器。</li>
                    <li><b>氣象與導航：</b> 依據地點自動精準預報 14 天內氣象；點擊地點即可開啟 Google Maps 導航。</li>
                </ul>
            </section>

            <section>
                <h3 class="font-bold text-lg text-blue-600 mb-2 flex items-center gap-2"><i class="fas fa-mobile-alt"></i> 3. 跨裝置與隱藏彩蛋</h3>
                <ul class="list-disc pl-5 space-y-1">
                    <li><b>手錶同步：</b> 支援匯出 ICS 檔，直接同步至 Apple Watch (iOS 行事曆)。</li>
                    <li><b>專屬廣播電台：</b> 右下角內建音樂播放器，支援 YouTube 24H 直播與音樂網址，可邊看行程邊聽歌。</li>
                    <li><b>離線備份：</b> 支援 JSON 檔案匯出至本機，或上傳至 GitHub 備份，隨時可以時光倒流。</li>
                </ul>
            </section>
        </div>
    `;

    modal.innerHTML = `
        <div class="bg-white w-full max-w-2xl max-h-[90vh] rounded-3xl shadow-2xl flex flex-col overflow-hidden modal-content" onclick="event.stopPropagation()">
            <div class="px-6 py-4 bg-blue-50 border-b border-blue-100 flex justify-between items-center shrink-0">
                <h3 class="font-bold text-blue-900 flex items-center gap-2"><i class="fas fa-book-open text-blue-600"></i> 系統說明書</h3>
                <button id="btn-close-manual-modal" class="text-gray-400 hover:text-gray-600"><i class="fas fa-times text-xl"></i></button>
            </div>
            <div class="p-6 overflow-y-auto flex-1 hide-scrollbar">
                ${manualContent}
            </div>
            <div class="p-4 bg-gray-50 border-t flex justify-center shrink-0">
                <button id="btn-understand-manual" class="px-8 py-2.5 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-xl shadow-sm transition-all active:scale-95">
                    我了解了，開始使用！
                </button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    document.getElementById('btn-close-manual-modal').onclick = () => modal.classList.add('hidden');
    document.getElementById('btn-understand-manual').onclick = () => modal.classList.add('hidden');
    modal.onclick = () => modal.classList.add('hidden');
}

document.querySelectorAll('.modal-backdrop').forEach(backdrop => {
    backdrop.addEventListener('click', () => {
        triggerHaptic();
        backdrop.classList.add('hidden');
        if (backdrop.id === 'day-modal') selectedDateForModal = null;
        if (backdrop.id === 'view-modal') {
            currentViewingId = null;
            stopViewVideo(); 
        }
    });
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        const openModals = document.querySelectorAll('.modal-backdrop:not(.hidden)');
        if (openModals.length > 0) {
            triggerHaptic();
            openModals.forEach(modal => {
                modal.classList.add('hidden');
                if (modal.id === 'day-modal') selectedDateForModal = null;
                if (modal.id === 'view-modal') {
                    currentViewingId = null;
                    stopViewVideo(); 
                }
            });
        }
    }
});

let touchStartX = 0;
let touchEndX = 0;
const swipeContainer = document.getElementById('calendar-swipe-container');

if (swipeContainer) {
    swipeContainer.addEventListener('touchstart', (e) => { touchStartX = e.changedTouches[0].screenX; }, { passive: true });
    swipeContainer.addEventListener('touchend', (e) => { touchEndX = e.changedTouches[0].screenX; handleSwipeGesture(); }, { passive: true });
}

function handleSwipeGesture() {
    const swipeThreshold = 50; 
    if (touchEndX < touchStartX - swipeThreshold) { triggerHaptic(); currentDate.setMonth(currentDate.getMonth() + 1); renderCalendar(); }
    if (touchEndX > touchStartX + swipeThreshold) { triggerHaptic(); currentDate.setMonth(currentDate.getMonth() - 1); renderCalendar(); }
}

const searchInputEl = document.getElementById('search-input');
if (searchInputEl) {
    searchInputEl.addEventListener('input', (e) => { searchQuery = e.target.value.trim().toLowerCase(); renderApp(); });
}

const themePalettes = {
    warm: { 50: '#fff7ed', 100: '#ffedd5', 200: '#fed7aa', 300: '#fdba74', 400: '#fb923c', 500: '#f97316', 600: '#ea580c', 700: '#c2410c', 800: '#9a3412', 900: '#7c2d12' },
    forest: { 50: '#f0fdf4', 100: '#dcfce7', 200: '#bbf7d0', 300: '#86efac', 400: '#4ade80', 500: '#22c55e', 600: '#16a34a', 700: '#15803d', 800: '#166534', 900: '#14532d' },
    purple: { 50: '#faf5ff', 100: '#f3e8ff', 200: '#e9d5ff', 300: '#d8b4fe', 400: '#c084fc', 500: '#a855f7', 600: '#9333ea', 700: '#7e22ce', 800: '#6b21a8', 900: '#581c87' },
    ai_cyber: { 50: '#eff6ff', 100: '#dbeafe', 200: '#bfdbfe', 300: '#93c5fd', 400: '#60a5fa', 500: '#3b82f6', 600: '#2563eb', 700: '#1d4ed8', 800: '#1e40af', 900: '#1e3a8a' },
    ai_matrix: { 50: '#ecfdf5', 100: '#d1fae5', 200: '#a7f3d0', 300: '#6ee7b7', 400: '#34d399', 500: '#10b981', 600: '#059669', 700: '#047857', 800: '#065f46', 900: '#064e3b' },
    ai_neon: { 50: '#fdf4ff', 100: '#fae8ff', 200: '#f5d0fe', 300: '#f0abfc', 400: '#e879f9', 500: '#d946ef', 600: '#c026d3', 700: '#a21caf', 800: '#86198f', 900: '#701a75' },
    ai_quantum: { 50: '#eef2ff', 100: '#e0e7ff', 200: '#c7d2fe', 300: '#a5b4fc', 400: '#818cf8', 500: '#6366f1', 600: '#4f46e5', 700: '#4338ca', 800: '#3730a3', 900: '#312e81' },
    ai_neural: { 50: '#fff1f2', 100: '#ffe4e6', 200: '#fecdd3', 300: '#fda4af', 400: '#fb7185', 500: '#f43f5e', 600: '#e11d48', 700: '#be123c', 800: '#881337', 900: '#4c0519' },
    macaron_pink: { 50: '#fff0f5', 100: '#ffe4e1', 200: '#ffc0cb', 300: '#ffb6c1', 400: '#ff69b4', 500: '#ff9eb5', 600: '#ff7b9c', 700: '#ff5c8a', 800: '#d84a72', 900: '#b03a5b' },
    macaron_blue: { 50: '#f0f8ff', 100: '#e6f2ff', 200: '#cce5ff', 300: '#99ccff', 400: '#66b2ff', 500: '#a2d2ff', 600: '#7ebdf6', 700: '#5aa8ec', 800: '#3993e2', 900: '#1a7dd8' },
    macaron_purple: { 50: '#f8f4ff', 100: '#f3e8ff', 200: '#e6ccff', 300: '#d9b3ff', 400: '#cc99ff', 500: '#cdb4db', 600: '#b892c9', 700: '#a370b7', 800: '#8e4ea5', 900: '#792c93' },
    macaron_yellow: { 50: '#fffff0', 100: '#ffffe0', 200: '#fffacd', 300: '#fff68f', 400: '#ffebcd', 500: '#fcf6bd', 600: '#e9e29c', 700: '#d6ce7b', 800: '#c3ba5a', 900: '#b0a639' },
    macaron_green: { 50: '#f0fff0', 100: '#e0ffe0', 200: '#ccffcc', 300: '#b3ffb3', 400: '#99ff99', 500: '#d0f4de', 600: '#addcb8', 700: '#8ac492', 800: '#67ac6c', 900: '#449446' },
    cherry: { 50: '#fff1f2', 100: '#ffe4e6', 200: '#fecdd3', 300: '#fda4af', 400: '#fb7185', 500: '#f43f5e', 600: '#e11d48', 700: '#be123c', 800: '#881337', 900: '#4c0519' },
    ocean: { 50: '#f0f9ff', 100: '#e0f2fe', 200: '#bae6fd', 300: '#7dd3fc', 400: '#38bdf8', 500: '#0ea5e9', 600: '#0284c7', 700: '#0369a1', 800: '#075985', 900: '#0c4a6e' },
    sunset: { 50: '#fffbeb', 100: '#fef3c7', 200: '#fde68a', 300: '#fcd34d', 400: '#fbbf24', 500: '#f59e0b', 600: '#d97706', 700: '#b45309', 800: '#92400e', 900: '#78350f' },
    lavender: { 50: '#f5f3ff', 100: '#ede9fe', 200: '#ddd6fe', 300: '#c4b5fd', 400: '#a78bfa', 500: '#8b5cf6', 600: '#7c3aed', 700: '#6d28d9', 800: '#5b21b6', 900: '#4c1d95' },
    coffee: { 50: '#fdf8f6', 100: '#f2e8e5', 200: '#eaddd7', 300: '#e0cec7', 400: '#d2b48c', 500: '#bc8f8f', 600: '#8b4513', 700: '#654321', 800: '#4a2e18', 900: '#331a00' },
    galaxy: { 50: '#f8fafc', 100: '#f1f5f9', 200: '#e2e8f0', 300: '#cbd5e1', 400: '#94a3b8', 500: '#64748b', 600: '#475569', 700: '#334155', 800: '#1e293b', 900: '#0f172a' },
    lemon: { 50: '#fefce8', 100: '#fef9c3', 200: '#fef08a', 300: '#fde047', 400: '#facc15', 500: '#eab308', 600: '#ca8a04', 700: '#a16207', 800: '#854d0e', 900: '#713f12' },
    peach: { 50: '#fff1f2', 100: '#ffe4e6', 200: '#fecdd3', 300: '#fda4af', 400: '#fb7185', 500: '#ff7f50', 600: '#fa8072', 700: '#e9967a', 800: '#cd5c5c', 900: '#8b0000' },
    matcha: { 50: '#f4f6f0', 100: '#e3e8d7', 200: '#c8d3b2', 300: '#a7b889', 400: '#829762', 500: '#657945', 600: '#506035', 700: '#3f4c29', 800: '#303a1f', 900: '#232a17' },
    arctic: { 50: '#f8fafc', 100: '#f1f5f9', 200: '#e2e8f0', 300: '#cbd5e1', 400: '#94a3b8', 500: '#64748b', 600: '#475569', 700: '#334155', 800: '#1e293b', 900: '#0f172a' }
};

function initThemeSelectOptions() {
    const sel = document.getElementById('theme-select');
    if (!sel) return;
    sel.innerHTML = '';
    const customThemes = [
        { id: 'warm', name: '🍊 溫馨暖橘' }, { id: 'forest', name: '🌿 清新森林' }, { id: 'purple', name: '💜 浪漫柔紫' },
        { id: 'ai_cyber', name: '🤖 AI 賽博藍' }, { id: 'ai_matrix', name: '🟩 AI 數位綠' }, { id: 'ai_neon', name: '🔮 AI 霓虹紫' },
        { id: 'ai_quantum', name: '⚡ AI 量子紫藍' }, { id: 'ai_neural', name: '🧬 AI 神經紅' },
        { id: 'macaron_pink', name: '🎀 馬卡龍粉' }, { id: 'macaron_blue', name: '🍼 馬卡龍藍' }, { id: 'macaron_purple', name: '🦄 馬卡龍紫' },
        { id: 'macaron_yellow', name: '🐣 馬卡龍黃' }, { id: 'macaron_green', name: '🍈 馬卡龍綠' },
        { id: 'cherry', name: '🌸 櫻花紛飛' }, { id: 'ocean', name: '🌊 蔚藍海洋' }, { id: 'sunset', name: '🌇 夕陽黃昏' },
        { id: 'lavender', name: '🪻 薰衣草園' }, { id: 'coffee', name: '☕ 拿鐵咖啡' }, { id: 'galaxy', name: '🌌 深邃星空' },
        { id: 'lemon', name: '🍋 萊姆檸檬' }, { id: 'peach', name: '🍑 甜美蜜桃' }, { id: 'matcha', name: '🍵 濃郁抹茶' },
        { id: 'arctic', name: '❄️ 北極冰川' }
    ];
    customThemes.forEach(t => { const opt = document.createElement('option'); opt.value = t.id; opt.textContent = t.name; sel.appendChild(opt); });
    const savedTheme = localStorage.getItem('family_app_theme') || 'warm';
    if (customThemes.some(t => t.id === savedTheme)) { sel.value = savedTheme; } 
    else { sel.value = 'warm'; setTheme('warm'); }
}
function setTheme(name) {
    const palette = themePalettes[name] || themePalettes.warm;
    const root = document.documentElement;
    Object.keys(palette).forEach(k => root.style.setProperty(`--color-${k}`, palette[k]));
    localStorage.setItem('family_app_theme', name);
    const sel = document.getElementById('theme-select');
    if (sel) sel.value = name;
}
initThemeSelectOptions();
setTheme(localStorage.getItem('family_app_theme') || 'warm');

// 應景節日背景與動畫：依當天日期（農曆節日＋國曆節日）自動換上對應的漂浮裝飾
const SEASONS = [
    { key: 'cny', lunar: [1, 1], window: 4, name: '農曆新年', emojis: ['🧧', '🏮', '🧨', '🪙', '🎆'], anim: 'fall', tint: 'rgba(220,38,38,0.05)' },
    { key: 'lantern', lunar: [1, 15], window: 2, name: '元宵節', emojis: ['🏮', '🍡', '🏮', '🎇'], anim: 'float', tint: 'rgba(245,158,11,0.05)' },
    { key: 'dragonboat', lunar: [5, 5], window: 3, name: '端午節', emojis: ['🐉', '🍙', '🐉', '🎋'], anim: 'float', tint: 'rgba(16,185,129,0.05)' },
    { key: 'qixi', lunar: [7, 7], window: 2, name: '七夕', emojis: ['💕', '🌌', '💕', '⭐'], anim: 'float', tint: 'rgba(236,72,153,0.05)' },
    { key: 'midautumn', lunar: [8, 15], window: 3, name: '中秋節', emojis: ['🌕', '🏮', '🐰', '🥮', '🌕'], anim: 'float', tint: 'rgba(245,158,11,0.06)' },
    { key: 'double9', lunar: [9, 9], window: 2, name: '重陽節', emojis: ['🌼', '🍁', '🌼', '🍂'], anim: 'fall', tint: 'rgba(217,119,6,0.05)' },
    { key: 'newyear', range: [[12, 28], [1, 3]], name: '跨年', emojis: ['🎆', '🎉', '🎆', '✨'], anim: 'fall', tint: 'rgba(99,102,241,0.05)' },
    { key: 'valentine', range: [[2, 10], [2, 14]], name: '情人節', emojis: ['💕', '🌹', '💕', '💘'], anim: 'float', tint: 'rgba(236,72,153,0.05)' },
    { key: 'halloween', range: [[10, 25], [10, 31]], name: '萬聖節', emojis: ['🎃', '👻', '🦇', '🎃', '🍬'], anim: 'float', tint: 'rgba(249,115,22,0.06)' },
    { key: 'christmas', range: [[12, 1], [12, 26]], name: '聖誕節', emojis: ['❄️', '🎄', '🎅', '🎁', '❄️', '⛄'], anim: 'fall', tint: 'rgba(59,130,246,0.05)' },
];
function isInMDRange(month, day, start, end) {
    const v = month * 100 + day;
    const s = start[0] * 100 + start[1];
    const e = end[0] * 100 + end[1];
    if (s <= e) return v >= s && v <= e;
    return v >= s || v <= e;
}
function getActiveSeason(date) {
    const now = date || new Date();
    const y = now.getFullYear();
    for (const s of SEASONS) {
        if (!s.lunar) continue;
        for (const yy of [y - 1, y, y + 1]) {
            try {
                const solar = Lunar.fromYmd(yy, s.lunar[0], s.lunar[1]).getSolar();
                const fest = new Date(solar.getYear(), solar.getMonth() - 1, solar.getDay());
                const diff = Math.round((now - fest) / 86400000);
                if (Math.abs(diff) <= s.window) return s;
            } catch (e) {}
        }
    }
    const m = now.getMonth() + 1, d = now.getDate();
    for (const s of SEASONS) {
        if (s.range && isInMDRange(m, d, s.range[0], s.range[1])) return s;
    }
    return null;
}
function applySeasonalEffects() {
    if (!document.getElementById('season-style')) {
        const st = document.createElement('style');
        st.id = 'season-style';
        st.textContent = `
@keyframes season-fall { 0% { transform: translateY(-10vh) rotate(0deg); opacity: 0; } 10% { opacity: .9; } 90% { opacity: .9; } 100% { transform: translateY(110vh) rotate(360deg); opacity: 0; } }
@keyframes season-float { 0%, 100% { transform: translateY(0) rotate(-6deg); } 50% { transform: translateY(-18px) rotate(6deg); } }
.season-layer { position: fixed; inset: 0; pointer-events: none; overflow: hidden; z-index: 5; }
.season-item { position: absolute; top: -8vh; will-change: transform; }
.season-item.anim-fall { animation: season-fall linear infinite; }
.season-item.anim-float { animation: season-float ease-in-out infinite; }
`;
        document.head.appendChild(st);
    }
    const old = document.getElementById('season-layer');
    if (old) old.remove();
    const season = getActiveSeason();
    if (!season) return;
    const layer = document.createElement('div');
    layer.id = 'season-layer';
    layer.className = 'season-layer';
    layer.style.background = season.tint;
    const count = 18;
    for (let i = 0; i < count; i++) {
        const el = document.createElement('span');
        el.className = 'season-item anim-' + season.anim;
        el.textContent = season.emojis[i % season.emojis.length];
        const size = 18 + Math.floor(Math.random() * 18);
        el.style.fontSize = size + 'px';
        el.style.left = (Math.random() * 96) + 'vw';
        if (season.anim === 'fall') {
            const dur = 9 + Math.random() * 9;
            el.style.animationDuration = dur + 's';
            el.style.animationDelay = (-Math.random() * dur) + 's';
        } else {
            const dur = 3 + Math.random() * 3;
            el.style.animationDuration = dur + 's';
            el.style.animationDelay = (-Math.random() * dur) + 's';
            el.style.top = (Math.random() * 85) + 'vh';
            el.style.opacity = '0.85';
        }
        layer.appendChild(el);
    }
    document.body.appendChild(layer);
}
applySeasonalEffects();

// 大字體切換：根字級 16px → 18px，整站等比放大，偏好存 localStorage
function applyFontSize() {
    const large = localStorage.getItem('family_app_font_large') === '1';
    document.documentElement.style.fontSize = large ? '18px' : '';
    document.querySelectorAll('#btn-font-size, #btn-mob-font-size').forEach(b => {
        b.classList.toggle('bg-warm-500', large);
        b.classList.toggle('text-white', large);
        b.classList.toggle('bg-warm-100', !large);
        b.classList.toggle('text-warm-700', !large);
    });
}
function toggleFontSize() {
    const large = localStorage.getItem('family_app_font_large') !== '1';
    localStorage.setItem('family_app_font_large', large ? '1' : '0');
    applyFontSize();
}
document.getElementById('btn-font-size').addEventListener('click', toggleFontSize);
document.getElementById('btn-mob-font-size').addEventListener('click', toggleFontSize);
applyFontSize();

const themeSelectEl = document.getElementById('theme-select');
if (themeSelectEl) {
    const newSelectEl = themeSelectEl.cloneNode(true);
    themeSelectEl.parentNode.replaceChild(newSelectEl, themeSelectEl);
    newSelectEl.addEventListener('change', (e) => { triggerHaptic(); setTheme(e.target.value); });
}

async function fetchWeather() {
    try {
        const res = await fetch('https://api.open-meteo.com/v1/forecast?latitude=22.9908&longitude=120.2133&daily=weathercode,temperature_2m_max,temperature_2m_min,apparent_temperature_max,precipitation_probability_max&timezone=Asia%2FTaipei&forecast_days=16&past_days=7');
        const data = await res.json();
        if (data && data.daily) {
            data.daily.time.forEach((d, i) => { 
                const code = data.daily.weathercode[i];
                const desc = weatherDescMap[code] || '☁️ 陰天';
                const feels = Math.round(data.daily.apparent_temperature_max[i]);
                const rain = data.daily.precipitation_probability_max[i];
                weatherData[d] = `${desc} ${Math.round(data.daily.temperature_2m_max[i])}° 體感${feels}° 💧${rain}%`; 
            });
        }
    } catch (e) {}
}

Promise.all([fetchWeather(), fetchCWAAlerts()]).then(() => renderCalendar());

const stickyNoteEl = document.getElementById('family-sticky-note');
const noteStatusEl = document.getElementById('note-status');
let noteTimeout = null;
ghInit();
stickyNoteEl.addEventListener('input', () => {
    noteStatusEl.textContent = '儲存中...'; noteStatusEl.classList.remove('opacity-0');
    if (noteTimeout) clearTimeout(noteTimeout);
    noteTimeout = setTimeout(() => {
        ghSaveNote(stickyNoteEl.value); // 背景寫檔，同步狀態由 ghSaveBackground / ghWriteFile 管理
    }, 1000);
});

// === 更新：成員資料庫加入 Emoji ===


let editingMemberId = null;
const escAttr = v => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function renderMemberManageList() {
    const container = document.getElementById('member-list-container');
    if (!container) return;
    container.innerHTML = familyMembers.length === 0 ? '<p class="text-center text-gray-400 text-sm py-4">尚無成員</p>' : '';
    familyMembers.forEach(m => {
        const item = document.createElement('div');
        item.className = 'bg-white p-2.5 rounded-xl border shadow-sm text-sm';
        if (editingMemberId === m.id) {
            item.innerHTML = `<div class="flex gap-2 items-center">
                <input type="text" class="edit-emoji w-10 px-1 py-1 bg-gray-50 border rounded-lg text-center text-base outline-none" value="${escAttr(m.emoji)}" maxlength="2">
                <input type="text" class="edit-name flex-1 px-2 py-1 bg-gray-50 border rounded-lg text-sm outline-none" value="${escAttr(m.name)}">
                <button class="btn-save-edit px-2.5 py-1 bg-emerald-500 text-white rounded-lg font-bold text-xs shrink-0">儲存</button>
                <button class="btn-cancel-edit px-2 py-1 bg-gray-100 text-gray-600 rounded-lg font-bold text-xs shrink-0">取消</button>
            </div>
            <div class="edit-emoji-picks flex flex-wrap gap-1 mt-2"></div>
            <div class="edit-err hidden text-xs font-bold text-rose-600 mt-1 px-1"></div>`;
        renderAvatarChips(item.querySelector('.edit-emoji-picks'), item.querySelector('.edit-emoji'));
            item.querySelector('.btn-cancel-edit').addEventListener('click', () => { editingMemberId = null; renderMemberManageList(); });
            item.querySelector('.btn-save-edit').addEventListener('click', () => {
                const newEmoji = item.querySelector('.edit-emoji').value.trim() || '👤';
                const newName = item.querySelector('.edit-name').value.trim();
                const errBox = item.querySelector('.edit-err');
                if (!newName) { errBox.textContent = '名字不能空白'; errBox.classList.remove('hidden'); return; }
                if (newName !== m.name && familyMembers.some(x => x.name === newName)) { errBox.textContent = '已有同名成員'; errBox.classList.remove('hidden'); return; }
                const doSave = async () => {
                    if (newName !== m.name) await syncMemberRename(m.name, newName);
                    await ghUpdateMember(m.id, { name: newName, emoji: newEmoji });
                    editingMemberId = null;
                    renderMemberManageList();
                };
                // 只改頭像不用密碼；改名字才要密碼（改名字會同步改所有行程）
                if (newName === m.name) {
                    doSave();
                } else {
                    requestAdminAccess(doSave);
                }
            });
        } else {
            item.innerHTML = `<div class="flex justify-between items-center"><span><span class="text-lg mr-1">${m.emoji}</span> ${m.name}</span><span class="flex gap-1">
                <button class="btn-edit text-warm-500 px-2 py-1" title="編輯"><i class="fas fa-pen"></i></button>
                <button class="btn-del text-rose-400 px-2 py-1" title="刪除"><i class="fas fa-trash-alt"></i></button>
            </span></div>`;
            item.querySelector('.btn-edit').addEventListener('click', () => { editingMemberId = m.id; renderMemberManageList(); });
            item.querySelector('.btn-del').addEventListener('click', () => deleteMember(m));
        }
        container.appendChild(item);
    });
}

// 改名字：同步更新所有行程裡的建立者、待辦負責人、分攤人、投票人
async function syncMemberRename(oldName, newName) {
    let changedAny = false;
    eventsStored.forEach(stored => {
        const patch = {};
        let changed = false;
        if (stored.author === oldName) { patch.author = newName; changed = true; }
        if (stored.checklist && stored.checklist.some(it => it.assignee === oldName)) {
            patch.checklist = stored.checklist.map(it => it.assignee === oldName ? { ...it, assignee: newName } : it);
            changed = true;
        }
        if (stored.payers && stored.payers.some(pp => pp.name === oldName)) {
            patch.payers = stored.payers.map(pp => pp.name === oldName ? { ...pp, name: newName } : pp);
            changed = true;
        }
        if (stored.sharers && stored.sharers.some(ss => ss.name === oldName)) {
            patch.sharers = stored.sharers.map(ss => ss.name === oldName ? { ...ss, name: newName } : ss);
            changed = true;
        }
        if (stored.privateSettlements && stored.privateSettlements.some(en => en.from === oldName || en.to === oldName)) {
            patch.privateSettlements = stored.privateSettlements.map(en => ({ ...en, from: en.from === oldName ? newName : en.from, to: en.to === oldName ? newName : en.to }));
            changed = true;
        }
        if (stored.extraShares && stored.extraShares.some(es => es.payer === oldName || (es.sharers || []).includes(oldName))) {
            patch.extraShares = stored.extraShares.map(es => ({ ...es, payer: es.payer === oldName ? newName : es.payer, sharers: (es.sharers || []).map(n => n === oldName ? newName : n) }));
            changed = true;
        }
        if (stored.pollOptions && stored.pollOptions.some(o => (o.voters || []).includes(oldName))) {
            patch.pollOptions = stored.pollOptions.map(o => ({ title: o.title, voters: (o.voters || []).map(v => v === oldName ? newName : v) }));
            changed = true;
        }
        if (changed) { Object.assign(stored, patch); changedAny = true; }
    });
    if (changedAny) { refreshEventsView(); await ghSaveEvents(); }
}

// 算一個成員參與了多少行程（建立者／待辦／分攤／投票）
function countMemberUsage(name) {
    let author = 0, checklist = 0, expense = 0, poll = 0;
    events.forEach(evt => {
        if (evt.author === name) author++;
        (evt.checklist || []).forEach(it => { if (it.assignee === name) checklist++; });
        (evt.payers || []).forEach(pp => { if (pp.name === name) expense++; });
        (evt.sharers || []).forEach(ss => { if (ss.name === name) expense++; });
        (evt.privateSettlements || []).forEach(en => { if (en.from === name || en.to === name) expense++; });
        (evt.extraShares || []).forEach(es => { if (es.payer === name || (es.sharers || []).includes(name)) expense++; });
        (evt.pollOptions || []).forEach(o => { (o.voters || []).forEach(v => { if (v === name) poll++; }); });
    });
    return { author, checklist, expense, poll };
}

// 刪除成員：先顯示參與狀況提醒，再要管理員密碼
function deleteMember(m) {
    const u = countMemberUsage(m.name);
    const parts = [];
    if (u.author) parts.push(`建立者 ${u.author} 個行程`);
    if (u.checklist) parts.push(`待辦負責人 ${u.checklist} 項`);
    if (u.expense) parts.push(`費用分攤 ${u.expense} 筆`);
    if (u.poll) parts.push(`投票 ${u.poll} 票`);
    const msg = parts.length
        ? `⚠️ ${m.name} 目前參與了：\n${parts.join('、')}\n\n刪除後這些地方的名字會保留，但無法再對應到成員。確定要刪除 ${m.name} 嗎？`
        : `確定要刪除 ${m.name} 嗎？`;
    if (!confirm(msg)) return;
    requestAdminAccess(async () => {
        await ghDeleteMember(m.id);
    });
}

renderAvatarChips(document.getElementById('new-member-emoji-picks'), document.getElementById('new-member-emoji'));
document.getElementById('btn-add-member').addEventListener('click', async () => {
    const nameInput = document.getElementById('new-member-name');
    const emojiInput = document.getElementById('new-member-emoji');
    const errBox = document.getElementById('member-add-error');
    const nameStr = nameInput.value.trim();
    const emojiStr = emojiInput.value.trim() || '👤';
    if (errBox) errBox.classList.add('hidden');
    if (!nameStr) { if (errBox) { errBox.textContent = '請輸入成員名字'; errBox.classList.remove('hidden'); } return; }
    if (familyMembers.some(m => m.name === nameStr)) { if (errBox) { errBox.textContent = '已有同名成員，請換個名字'; errBox.classList.remove('hidden'); } return; }
    requestAdminAccess(async () => {
        await ghAddMember({ name: nameStr, emoji: emojiStr });
        nameInput.value = '';
        emojiInput.value = '👤';
        renderAvatarChips(document.getElementById('new-member-emoji-picks'), emojiInput);
    });
});
document.getElementById('btn-close-member-modal').addEventListener('click', () => document.getElementById('member-modal').classList.add('hidden'));
document.getElementById('btn-close-member-manage-modal').addEventListener('click', () => document.getElementById('member-manage-modal').classList.add('hidden'));

function requestAdminAccess(callback) {
    const pwd = prompt('🔒 此功能僅限管理員操作。\n請輸入管理員密碼：');
    if (pwd === null) return; 
    if (pwd === ADMIN_PASSWORD) {
        callback();
    } else {
        alert('❌ 密碼錯誤！您無權執行此操作。');
    }
}

const importGovBtn = document.getElementById('btn-import-gov-holidays');
if (importGovBtn) {
    importGovBtn.innerHTML = '<i class="fas fa-calendar-alt"></i> 一鍵匯入年度國定假日 (可自訂年份)';
    importGovBtn.addEventListener('click', () => {
        triggerHaptic();
        requestAdminAccess(async () => {
            const defaultYear = currentDate.getFullYear();
            const yearStr = prompt('請輸入您要匯入國定假日的「西元年份」：', defaultYear);
            if (!yearStr) return;
            const targetYear = parseInt(yearStr, 10);
            if (isNaN(targetYear) || targetYear < 2020 || targetYear > 2100) return alert('請輸入有效的西元年份！');
            try {
                const lunarJan1 = Lunar.fromYmd(targetYear, 1, 1).getSolar();
                const eve = lunarJan1.next(-1);
                const dragonBoat = Lunar.fromYmd(targetYear, 5, 5).getSolar();
                const midAutumn = Lunar.fromYmd(targetYear, 8, 15).getSolar();
                const govHolidays = [
                    { title: '元旦', startDate: `${targetYear}-01-01`, endDate: `${targetYear}-01-01`, icon: '🎉', author: '政府行事曆', color: 'bg-rose-500' },
                    { title: '農曆除夕', startDate: eve.toYmd(), endDate: eve.toYmd(), icon: '🧧', author: '政府行事曆', color: 'bg-red-600' },
                    { title: '春節', startDate: lunarJan1.toYmd(), endDate: lunarJan1.next(3).toYmd(), icon: '🧧', author: '政府行事曆', color: 'bg-red-600' },
                    { title: '和平紀念日', startDate: `${targetYear}-02-28`, endDate: `${targetYear}-02-28`, icon: '🕊️', author: '政府行事曆', color: 'bg-blue-500' },
                    { title: '兒童節/民族掃墓節', startDate: `${targetYear}-04-04`, endDate: `${targetYear}-04-05`, icon: '🌿', author: '政府行事曆', color: 'bg-emerald-500' },
                    { title: '勞動節', startDate: `${targetYear}-05-01`, endDate: `${targetYear}-05-01`, icon: '⭐', author: '政府行事曆', color: 'bg-amber-500' },
                    { title: '端午節', startDate: dragonBoat.toYmd(), endDate: dragonBoat.toYmd(), icon: '🛶', author: '政府行事曆', color: 'bg-emerald-600' },
                    { title: '中秋節', startDate: midAutumn.toYmd(), endDate: midAutumn.toYmd(), icon: '🥮', author: '政府行事曆', color: 'bg-amber-600' },
                    { title: '國慶日', startDate: `${targetYear}-10-10`, endDate: `${targetYear}-10-10`, icon: '🇹🇼', author: '政府行事曆', color: 'bg-blue-600' }
                ];
                let importedCount = 0;
                for (const h of govHolidays) {
                    const isExist = events.some(e => e.title === h.title && e.startDate === h.startDate && e.author === '政府行事曆');
                    if (!isExist) { h.id = ghNewId('ev_'); eventsStored.push({ ...h }); importedCount++; }
                }
                if (importedCount > 0) { refreshEventsView(); await ghSaveEvents(); }
                if (importedCount > 0) alert(`🎉 成功新增 ${targetYear} 年的 ${importedCount} 筆國定假日！`);
                else alert(`ℹ️ 行事曆中已經有 ${targetYear} 年的國定假日了，無須重複匯入！`);
            } catch (err) { alert('匯入失敗，請檢查網路連線。'); }
        });
    });
}

if (importGovBtn && !document.getElementById('btn-cleanup-holidays')) {
    const cleanupBtn = document.createElement('button');
    cleanupBtn.id = 'btn-cleanup-holidays';
    cleanupBtn.className = 'w-full py-2.5 mt-2 bg-rose-50 hover:bg-rose-100 text-rose-700 rounded-xl font-bold text-xs flex items-center justify-center gap-2 shadow-sm cursor-pointer transition-all active:scale-95';
    cleanupBtn.innerHTML = '<i class="fas fa-broom"></i> 清除重複的國定假日';
    importGovBtn.parentNode.appendChild(cleanupBtn);
    cleanupBtn.addEventListener('click', () => {
        requestAdminAccess(async () => {
            if (!confirm('確定要掃描並清除重複匯入的「政府行事曆」假日嗎？')) return;
            triggerHaptic();
            try {
                const govEvents = events.filter(e => e.author === '政府行事曆');
                const seen = new Set();
                const duplicates = [];
                for (const evt of govEvents) {
                    const uniqueKey = `${evt.title}_${evt.startDate}`;
                    if (seen.has(uniqueKey)) duplicates.push(evt.id); else seen.add(uniqueKey); 
                }
                if (duplicates.length === 0) return alert('✅ 目前行事曆中沒有發現重複的假日。');
                if (confirm(`發現 ${duplicates.length} 筆重複的假日，確定要立即刪除嗎？`)) {
                    const dupSet = new Set(duplicates);
                    eventsStored = eventsStored.filter(e => !dupSet.has(e.id));
                    refreshEventsView();
                    await ghSaveEvents();
                    alert(`🎉 成功清除 ${duplicates.length} 筆重複假日！`);
                }
            } catch (err) { alert('清除失敗，請檢查網路連線。'); }
        });
    });
}

const exportBtn = document.getElementById('btn-export-json');
const importInput = document.getElementById('input-import-json');
if (exportBtn && importInput) {
    const importLabel = importInput.parentElement;
    const sectionLabel = exportBtn.closest('.space-y-2').querySelector('label');
    if (sectionLabel) sectionLabel.innerHTML = '☁️ GitHub 備份與手機檔案匯入';
    exportBtn.innerHTML = '<i class="fas fa-cloud-upload-alt"></i> 建立新備份至 GitHub';
    exportBtn.className = 'py-2.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 shadow-sm transition-all active:scale-95 cursor-pointer';

    const cloudRestoreBtn = document.createElement('button');
    cloudRestoreBtn.id = 'btn-cloud-restore';
    cloudRestoreBtn.className = 'py-2.5 bg-amber-50 hover:bg-amber-100 text-amber-700 rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 shadow-sm transition-all active:scale-95 cursor-pointer';
    cloudRestoreBtn.innerHTML = '<i class="fas fa-history"></i> 選擇歷史紀錄還原';

    const gridContainer = exportBtn.closest('.grid');
    gridContainer.className = 'flex flex-col gap-2'; 
    gridContainer.insertBefore(cloudRestoreBtn, importLabel);

    const importBtn = document.createElement('button');
    importBtn.id = 'btn-local-import';
    importBtn.className = 'w-full py-2.5 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 shadow-sm transition-all active:scale-95 cursor-pointer border border-blue-200';
    importBtn.innerHTML = '<i class="fas fa-folder-open"></i> 從 iPhone/本機 選擇檔案匯入';
    
    importLabel.parentNode.replaceChild(importBtn, importLabel);
    importBtn.parentNode.appendChild(importInput);

    importBtn.addEventListener('click', (e) => {
        e.preventDefault();
        triggerHaptic();
        requestAdminAccess(() => {
            importInput.click();
        });
    });

    importInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;

        if (!confirm('⚠️ 警告：匯入手機檔案將會【完全覆蓋】目前行事曆上的所有行程與成員！確定要繼續嗎？')) {
            e.target.value = ''; return;
        }

        const reader = new FileReader();
        reader.onload = async (event) => {
            try {
                importBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 匯入中...';
                importBtn.style.pointerEvents = 'none';

                const importedData = JSON.parse(event.target.result);
                const eventsToImport = importedData.events || (Array.isArray(importedData) ? importedData : []);
                const membersToImport = importedData.familyMembers || [];

                eventsStored = eventsToImport.map(ev => { const c = { ...ev }; c.id = ghNewId('ev_'); return c; });
                refreshEventsView();
                await ghSaveEvents();

                familyMembers = membersToImport.map(m => { const c = { ...m }; c.id = ghNewId('mb_'); c.emoji = c.emoji || '👤'; return c; });
                await ghSaveMembers();

                if (importedData.note !== undefined) {
                    await ghSaveNote(importedData.note);
                    document.getElementById('family-sticky-note').value = importedData.note;
                }

                alert('🎉 檔案匯入成功！已成功載入您的完整紀錄。');
                document.getElementById('member-modal').classList.add('hidden');
            } catch (err) {
                alert('讀取檔案失敗，請確認是否為正確的 JSON 備份檔。');
            } finally {
                importBtn.innerHTML = '<i class="fas fa-folder-open"></i> 從 iPhone/本機 選擇檔案匯入';
                importBtn.style.pointerEvents = 'auto';
                e.target.value = '';
            }
        };
        reader.readAsText(file);
    });

    exportBtn.addEventListener('click', () => {
        requestAdminAccess(async () => {
            if(!confirm('確定要將目前的「所有行程與成員」建立一份新備份到 GitHub 嗎？')) return;
            triggerHaptic();
            try {
                exportBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 備份中...'; exportBtn.disabled = true;
                const backupData = { 
                    exportDate: new Date().toISOString(), 
                    events: eventsStored,
                    familyMembers: familyMembers,
                    note: document.getElementById('family-sticky-note').value
                };
                backupData.id = ghNewId('bk_');
                backups.push(backupData);
                sortBackups();
                backups = backups.slice(0, 7);
                await ghSaveBackups();
                alert('🎉 GitHub 備份成功！已建立一份包含成員的全新備份存檔。');
            } catch (err) { alert('備份失敗，請檢查網路連線。'); } 
            finally { exportBtn.innerHTML = '<i class="fas fa-cloud-upload-alt"></i> 建立新備份至 GitHub'; exportBtn.disabled = false; }
        });
    });

    cloudRestoreBtn.addEventListener('click', () => {
        requestAdminAccess(async () => {
            triggerHaptic();
            try {
                cloudRestoreBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 讀取歷史...'; cloudRestoreBtn.disabled = true;
                if (backups.length === 0) { alert('☁️ 目前 GitHub 沒有找到任何備份紀錄喔！請先建立備份。'); return; }
                const backupsList = [...backups];
                backupsList.sort((a, b) => new Date(b.exportDate) - new Date(a.exportDate));

                const modal = document.createElement('div');
                modal.className = 'fixed inset-0 bg-warm-900/60 backdrop-blur-sm z-[70] flex items-center justify-center p-4 animate-fade-in';
                let listHtml = '';
                backupsList.slice(0, 10).forEach((b, index) => {
                    const timeStr = new Date(b.exportDate).toLocaleString('zh-TW', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute:'2-digit', second:'2-digit' });
                    const badge = index === 0 ? '<span class="px-2 py-0.5 bg-rose-100 text-rose-700 rounded-full text-[10px] ml-2 font-bold">最新</span>' : '';
                    listHtml += `
                        <button class="w-full text-left bg-white p-3 rounded-xl border hover:bg-amber-50 hover:border-amber-400 transition-all flex justify-between items-center group cursor-pointer shadow-sm" data-id="${b.id}">
                            <div><div class="font-bold text-gray-800 flex items-center">${timeStr} ${badge}</div><div class="text-xs text-gray-500 mt-1">包含 ${b.events ? b.events.length : 0} 筆行程</div></div>
                            <i class="fas fa-download text-amber-500 opacity-0 group-hover:opacity-100 transition-opacity text-lg"></i>
                        </button>`;
                });
                modal.innerHTML = `
                    <div class="bg-white w-full max-w-sm rounded-3xl shadow-2xl flex flex-col overflow-hidden" onclick="event.stopPropagation()">
                        <div class="px-5 py-4 bg-amber-50 border-b border-amber-100 flex justify-between items-center">
                            <h3 class="font-bold text-amber-900 flex items-center gap-2"><i class="fas fa-history text-amber-500"></i> 選擇要還原的歷史備份</h3>
                            <button id="btn-close-backup-modal" class="text-gray-400 hover:text-gray-600"><i class="fas fa-times text-xl"></i></button>
                        </div>
                        <div class="p-4 space-y-3 max-h-[60vh] overflow-y-auto bg-gray-50">${listHtml}</div>
                    </div>`;
                document.body.appendChild(modal);

                document.getElementById('btn-close-backup-modal').onclick = () => modal.remove();
                modal.onclick = () => modal.remove();

                modal.querySelectorAll('button[data-id]').forEach(btn => {
                    btn.onclick = async (e) => {
                        e.stopPropagation();
                        const bId = btn.getAttribute('data-id');
                        const selectedBackup = backupsList.find(b => b.id === bId);
                        const timeStr = new Date(selectedBackup.exportDate).toLocaleString('zh-TW');
                        if(confirm(`⚠️ 嚴重警告：\n還原將會【完全覆蓋】您目前行事曆上的所有行程與成員！\n\n確定要時光倒流，還原到 ${timeStr} 的版本嗎？`)) {
                            modal.remove(); cloudRestoreBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 還原中...'; cloudRestoreBtn.disabled = true;
                            try {
                                const eventsToRestore = selectedBackup.events || [];
                                const membersToRestore = selectedBackup.familyMembers || [];

                                eventsStored = eventsToRestore.map(ev => { const c = { ...ev }; c.id = ghNewId('ev_'); return c; });
                                refreshEventsView();
                                await ghSaveEvents();

                                familyMembers = membersToRestore.map(m => { const c = { ...m }; c.id = ghNewId('mb_'); c.emoji = c.emoji || '👤'; return c; });
                                await ghSaveMembers();

                                if (selectedBackup.note !== undefined) {
                                    await ghSaveNote(selectedBackup.note);
                                    document.getElementById('family-sticky-note').value = selectedBackup.note;
                                }

                                alert('🎉 GitHub 還原大成功！已成功回到您選擇的歷史時間點。');
                                document.getElementById('member-modal').classList.add('hidden');
                            } catch (err) { alert('寫入資料失敗，請檢查網路。'); }
                        }
                    };
                });
            } catch (err) { alert('讀取 GitHub 歷史紀錄失敗，請檢查網路連線。'); } 
            finally { cloudRestoreBtn.innerHTML = '<i class="fas fa-history"></i> 選擇歷史紀錄還原'; cloudRestoreBtn.disabled = false; }
        });
    });
}

const galleryModal = document.getElementById('gallery-modal');
document.getElementById('btn-open-gallery').addEventListener('click', () => { triggerHaptic(); setGalleryView(galleryView); galleryModal.classList.remove('hidden'); });
document.getElementById('btn-close-gallery').addEventListener('click', () => { triggerHaptic(); galleryModal.classList.add('hidden'); });

function renderGalleryGrid() {
    const container = document.getElementById('gallery-grid-container');
    container.innerHTML = '';
    
    const mediaEvents = events
        .filter(e => (e.photoUrl && e.photoUrl.trim() !== '') || (e.videoUrl && e.videoUrl.trim() !== ''))
        .sort((a, b) => b.startDate.localeCompare(a.startDate));
    
    container.style.cssText = 'background-color: #fdfbf9; background-image: linear-gradient(#e5e7eb 1px, transparent 1px), linear-gradient(90deg, #e5e7eb 1px, transparent 1px); background-size: 20px 20px;';
    
    if (mediaEvents.length === 0) {
        container.className = 'flex flex-col items-center justify-center h-full w-full';
        container.innerHTML = `
            <div class="text-center animate-fade-in flex flex-col items-center">
                <div class="w-24 h-24 bg-white rounded-full flex items-center justify-center mb-4 shadow-md border-2 border-dashed border-warm-300">
                    <i class="fas fa-camera-retro text-4xl text-warm-300"></i>
                </div>
                <h4 class="text-xl font-bold text-gray-700 mb-1">相簿牆空空如也</h4>
                <p class="text-sm text-gray-400">快去行程裡貼上相片或影片網址吧！</p>
            </div>`;
        return;
    }
    
    container.className = 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 md:gap-8 items-start content-start p-4 md:p-8 overflow-x-hidden grid-flow-dense';
    
    const rotates = ['-rotate-2', 'rotate-1', '-rotate-1', 'rotate-2', 'rotate-0', '-rotate-3'];
    const tapeColors = ['bg-rose-200/80 border-rose-300', 'bg-amber-200/80 border-amber-300', 'bg-blue-200/80 border-blue-300', 'bg-emerald-200/80 border-emerald-300'];
    const tapeRotates = ['rotate-2', '-rotate-3', 'rotate-1', '-rotate-2'];

    mediaEvents.forEach((evt, index) => {
        const item = document.createElement('div');
        
        const cardRot = rotates[index % rotates.length];
        const tColor = tapeColors[index % tapeColors.length];
        const tRot = tapeRotates[index % tapeRotates.length];
        const animDelay = (index * 50) + 'ms'; 
        
        const spanClass = evt.isWide ? 'md:col-span-2 md:row-span-2 col-span-1 row-span-1' : 'col-span-1 row-span-1';
        
        item.className = `relative bg-white p-3 md:p-4 pb-12 md:pb-14 rounded-sm shadow-md border border-gray-100 cursor-pointer flex flex-col transform transition-all duration-300 hover:z-20 hover:scale-[1.03] hover:rotate-0 hover:shadow-2xl animate-fade-in ${cardRot} ${spanClass}`;
        item.style.animationDelay = animDelay;
        item.style.animationFillMode = 'both';
        
        let imgUrl = getDirectImageUrl(evt.photoUrl);
        if (!imgUrl && evt.videoUrl) {
            imgUrl = 'https://images.unsplash.com/photo-1611162617474-5b21e879e113?q=80&w=400&auto=format&fit=crop';
        }
        
        const dateStr = evt.startDate.replace(/-/g, '.');

        let badgeHtml = '';
        if (evt.isWide) {
            badgeHtml = `<div class="absolute top-3 left-3 z-20 bg-black/60 backdrop-blur-sm text-white text-xs font-bold px-2.5 py-1 rounded-md shadow"><i class="fas fa-plane"></i> 空拍 / 寬景</div>`;
        } else if (evt.videoUrl) {
            badgeHtml = `<div class="absolute top-3 left-3 z-20 bg-rose-500/80 backdrop-blur-sm text-white text-xs font-bold px-2.5 py-1 rounded-md shadow"><i class="fas fa-play"></i> 動態影像</div>`;
        }

        item.innerHTML = `
            ${badgeHtml}
            <div class="absolute -top-2 left-1/2 transform -translate-x-1/2 w-16 md:w-20 h-5 md:h-6 ${tColor} border-x-2 border-dashed z-10 ${tRot}" style="mix-blend-mode: multiply;"></div>
            
            <div class="w-full h-full min-h-[240px] md:min-h-[300px] aspect-[4/3] md:aspect-auto overflow-hidden bg-gray-100 relative shadow-inner rounded-sm flex-1">
                <img src="${imgUrl}" class="absolute inset-0 w-full h-full object-cover filter contrast-[1.05] brightness-[1.02] transition-transform duration-700 hover:scale-110" loading="lazy">
                
                <div class="absolute bottom-2 right-2 z-10">
                    <span class="text-orange-500 font-mono text-xs md:text-sm font-bold drop-shadow-[0_1px_1px_rgba(255,255,255,0.8)] tracking-tighter bg-white/70 px-1.5 py-0.5 rounded backdrop-blur-sm">
                        '${dateStr.slice(2)}
                    </span>
                </div>
            </div>
            
            <div class="absolute bottom-2 md:bottom-3 left-0 w-full text-center px-3 flex flex-col justify-center">
                <h4 class="font-bold text-gray-800 text-sm md:text-base truncate drop-shadow-sm">
                    ${evt.icon ? evt.icon + ' ' : ''}${evt.title}
                </h4>
                ${evt.location ? `<p class="text-xs text-gray-500 truncate mt-1 font-semibold"><i class="fas fa-map-marker-alt"></i> ${evt.location}</p>` : ''}
            </div>
        `;
        
        item.addEventListener('click', () => { 
            if(typeof triggerHaptic === 'function') triggerHaptic(); 
            document.getElementById('gallery-modal').classList.add('hidden'); 
            openViewModal(evt.id); 
        });
        
        container.appendChild(item);
    });
}

// 回憶時間軸：有照片／影片的行程依月份分組，直式排列（新的在上面）
let galleryView = 'grid';
function renderTimelineView() {
    const container = document.getElementById('gallery-grid-container');
    container.innerHTML = '';
    container.style.cssText = '';
    const mediaEvents = events
        .filter(e => (e.photoUrl && e.photoUrl.trim() !== '') || (e.videoUrl && e.videoUrl.trim() !== ''))
        .sort((a, b) => b.startDate.localeCompare(a.startDate));
    if (mediaEvents.length === 0) {
        container.className = 'flex flex-col items-center justify-center h-full w-full';
        container.innerHTML = `
            <div class="text-center animate-fade-in flex flex-col items-center">
                <div class="w-24 h-24 bg-white rounded-full flex items-center justify-center mb-4 shadow-md border-2 border-dashed border-warm-300">
                    <i class="fas fa-camera-retro text-4xl text-warm-300"></i>
                </div>
                <h4 class="text-xl font-bold text-gray-700 mb-1">還沒有回憶</h4>
                <p class="text-sm text-gray-400">快去行程裡貼上相片或影片網址吧！</p>
            </div>`;
        return;
    }
    container.className = 'overflow-y-auto flex-1 relative px-4 md:px-8 py-6';
    const groups = {};
    mediaEvents.forEach(evt => {
        const ym = evt.startDate.slice(0, 7);
        if (!groups[ym]) groups[ym] = [];
        groups[ym].push(evt);
    });
    const sortedMonths = Object.keys(groups).sort().reverse();
    let html = '<div class="relative max-w-2xl mx-auto">';
    html += '<div class="absolute left-[15px] top-0 bottom-0 w-0.5 bg-warm-200"></div>';
    sortedMonths.forEach(ym => {
        const parts = ym.split('-');
        html += `<div class="relative z-10 flex my-6"><span class="bg-warm-500 text-white text-sm font-bold px-4 py-1.5 rounded-full shadow">📅 ${parts[0]}年 ${parseInt(parts[1])}月</span></div>`;
        groups[ym].forEach(evt => {
            let imgUrl = getDirectImageUrl(evt.photoUrl);
            if (!imgUrl && evt.videoUrl) imgUrl = 'https://images.unsplash.com/photo-1611162617474-5b21e879e113?q=80&w=400&auto=format&fit=crop';
            const dateStr = evt.startDate.replace(/-/g, '/');
            html += `
            <div class="relative pl-10 pb-6">
                <div class="absolute left-[8px] top-2 w-4 h-4 bg-white border-4 border-warm-400 rounded-full z-10"></div>
                <div class="bg-white rounded-2xl shadow-md border border-gray-100 overflow-hidden cursor-pointer hover:shadow-lg transition-shadow timeline-item" data-evt-id="${evt.id}">
                    ${imgUrl ? `<img src="${imgUrl}" class="w-full h-44 object-cover" loading="lazy">` : ''}
                    <div class="p-3">
                        <div class="text-xs text-warm-600 font-bold">${dateStr}</div>
                        <div class="font-bold text-gray-800 text-sm mt-0.5">${evt.icon ? evt.icon + ' ' : ''}${evt.title}</div>
                        ${evt.location ? `<div class="text-xs text-gray-500 mt-1"><i class="fas fa-map-marker-alt"></i> ${evt.location}</div>` : ''}
                    </div>
                </div>
            </div>`;
        });
    });
    html += '</div>';
    container.innerHTML = html;
    container.querySelectorAll('.timeline-item').forEach(el => {
        el.addEventListener('click', () => {
            if (typeof triggerHaptic === 'function') triggerHaptic();
            document.getElementById('gallery-modal').classList.add('hidden');
            openViewModal(el.dataset.evtId);
        });
    });
}
function setGalleryView(view) {
    galleryView = view;
    const gridBtn = document.getElementById('btn-gallery-grid');
    const tlBtn = document.getElementById('btn-gallery-timeline');
    if (gridBtn && tlBtn) {
        const active = 'flex-1 py-2 rounded-xl font-bold text-sm bg-warm-500 text-white transition-all active:scale-95';
        const inactive = 'flex-1 py-2 rounded-xl font-bold text-sm bg-gray-100 text-gray-600 transition-all active:scale-95';
        gridBtn.className = view === 'grid' ? active : inactive;
        tlBtn.className = view === 'timeline' ? active : inactive;
    }
    if (view === 'timeline') renderTimelineView();
    else renderGalleryGrid();
}
document.getElementById('btn-gallery-grid').addEventListener('click', () => { triggerHaptic(); setGalleryView('grid'); });
document.getElementById('btn-gallery-timeline').addEventListener('click', () => { triggerHaptic(); setGalleryView('timeline'); });

// ===== v7.27：行程時間衝突提醒 ＋ 天氣異動提醒 ＋ 家族公告欄 =====

// --- 時間衝突：把 "HH:MM" 轉分鐘；只有雙方都寫開始／結束時間才比對（全天行程不納入） ---
function timeToMinutes(t) {
    if (!t || typeof t !== 'string') return null;
    const parts = t.split(':');
    if (parts.length < 2) return null;
    const h = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    if (isNaN(h) || isNaN(m)) return null;
    return h * 60 + m;
}
function eventsOverlapTime(a, b) {
    const aS = a.startDate;
    const aE = a.endDate || aS;
    const bS = b.startDate;
    const bE = b.endDate || bS;
    if (!aS || !bS || aS > bE || bS > aE) return false;
    const aSt = timeToMinutes(a.startTime);
    const aEn = timeToMinutes(a.endTime);
    const bSt = timeToMinutes(b.startTime);
    const bEn = timeToMinutes(b.endTime);
    if (aSt === null || aEn === null || bSt === null || bEn === null) return false;
    return aSt < bEn && bSt < aEn;
}
function findTimeConflicts(evt, excludeId) {
    if (!evt) return [];
    return events.filter(ev => {
        if (excludeId && ev.id === excludeId) return false;
        return eventsOverlapTime(evt, ev);
    });
}
function upcomingConflictHtml(evt) {
    const conf = findTimeConflicts(evt, evt.id);
    if (!conf.length) return '';
    const names = conf.map(c => (c.icon || '') + c.title).join('、');
    return `<span class="text-[11px] md:text-xs text-rose-600 font-bold mt-0.5 block">⚠️ 與 ${names} 時間重疊</span>`;
}

// --- 天氣異動：用 localStorage 存上次降雨機率，比對新抓到的預報（沿用 30 分鐘天氣快取） ---
const WX_PREV_KEY = 'fc_weather_prev';
function loadWxPrev() {
    try { return JSON.parse(localStorage.getItem(WX_PREV_KEY) || '{}'); } catch (e) { return {}; }
}
function saveWxPrev(map) {
    try { localStorage.setItem(WX_PREV_KEY, JSON.stringify(map)); } catch (e) {}
}
function checkWeatherChange(evt, newProb) {
    if (newProb === null || newProb === undefined) return;
    const todayS = getLocalYMD(new Date());
    const t7 = new Date(); t7.setDate(t7.getDate() + 7);
    if (!evt.startDate || evt.startDate < todayS || evt.startDate > getLocalYMD(t7)) return;
    const key = evt.id + '@' + evt.startDate;
    const prevMap = loadWxPrev();
    const prevRaw = prevMap[key];
    prevMap[key] = newProb;
    saveWxPrev(prevMap);
    if (prevRaw === undefined || prevRaw === null) return;
    const prevNum = Number(prevRaw);
    if (isNaN(prevNum)) return;
    const up = newProb - prevNum;
    const brokeFifty = prevNum <= 50 && newProb > 50;
    if (up >= 30 || brokeFifty) {
        weatherAlerts[evt.id] = { prev: prevNum, curr: newProb };
        return;
    }
    if (weatherAlerts[evt.id] && newProb <= weatherAlerts[evt.id].prev) delete weatherAlerts[evt.id];
}
function upcomingWeatherHtml(evt) {
    const a = weatherAlerts[evt.id];
    if (!a) return '';
    return `<span class="text-[11px] md:text-xs text-sky-600 font-bold mt-0.5 block">🌧️ 降雨機率由 ${a.prev}% 升至 ${a.curr}%</span>`;
}

// --- 家族公告欄 ---
function renderAnnouncements() {
    const list = document.getElementById('announcement-list');
    if (!list) return;
    if (!announcements.length) {
        list.innerHTML = '<p class="text-center text-gray-400 text-sm py-6">目前還沒有公告</p>';
        return;
    }
    list.innerHTML = announcements.map(a => `
        <div class="p-4 bg-rose-50/60 border border-rose-100 rounded-2xl">
            <div class="flex justify-between items-start gap-2">
                <h4 class="font-bold text-gray-800 text-sm">${escAttr(a.title)}</h4>
                <span class="text-[11px] text-gray-400 shrink-0">${escAttr((a.createdAt || '').slice(0, 10))}</span>
            </div>
            <p class="text-sm text-gray-600 mt-1 whitespace-pre-wrap">${escAttr(a.content)}</p>
            <div class="flex justify-between items-center mt-2">
                <span class="text-xs text-gray-400">發布人：${escAttr(a.author || '家族成員')}</span>
                <span class="flex gap-3 shrink-0">
                    <button type="button" data-ann-edit="${a.id}" class="text-xs font-bold text-rose-500 hover:text-rose-700">編輯</button>
                    <button type="button" data-ann-del="${a.id}" class="text-xs font-bold text-gray-400 hover:text-gray-600">刪除</button>
                </span>
            </div>
        </div>`).join('');
}
function updateAnnouncementBadge() {
    const dot = document.getElementById('announcement-dot');
    const latestEl = document.getElementById('announcement-latest');
    if (!dot || !latestEl) return;
    if (!announcements.length) { dot.classList.add('hidden'); latestEl.classList.add('hidden'); return; }
    const latest = announcements[0];
    latestEl.textContent = '最新：' + latest.title;
    latestEl.classList.remove('hidden');
    let seen = '';
    try { seen = localStorage.getItem('fc_ann_seen') || ''; } catch (e) {}
    if (!seen || (latest.createdAt || '') > seen) dot.classList.remove('hidden');
    else dot.classList.add('hidden');
}
// v7.28：家族公告跑馬燈——月曆上方橫向捲動最新公告，點開公告彈窗；無公告時整條隱藏
function renderAnnouncementTicker() {
    const bar = document.getElementById('announcement-ticker');
    const track = document.getElementById('announcement-ticker-track');
    if (!bar || !track) return;
    if (!announcements.length) { bar.classList.add('hidden'); track.innerHTML = ''; return; }
    const items = announcements.map(a => {
        const preview = (a.content || '').replace(/\s+/g, ' ').trim().slice(0, 20);
        return '📢 ' + a.title + (preview ? '：' + preview : '');
    });
    const line = items.join('　　✦　　');
    const sep = '<span class="mx-6 text-rose-300">✦</span>';
    track.innerHTML = escAttr(line) + sep + escAttr(line) + sep;
    track.style.animationDuration = Math.max(18, Math.round(line.length * 0.45)) + 's';
    bar.classList.remove('hidden');
}
function markAnnouncementsSeen() {
    try { localStorage.setItem('fc_ann_seen', new Date().toISOString()); } catch (e) {}
    const dot = document.getElementById('announcement-dot');
    if (dot) dot.classList.add('hidden');
}
function openAnnouncementModal() {
    triggerHaptic();
    renderAnnouncements();
    markAnnouncementsSeen();
    document.getElementById('announcement-modal').classList.remove('hidden');
}
function openAnnouncementForm(id = null) {
    editingAnnouncementId = id;
    const ann = id ? announcements.find(a => a.id === id) : null;
    document.getElementById('ann-title').value = ann ? ann.title : '';
    document.getElementById('ann-content').value = ann ? ann.content : '';
    document.getElementById('ann-author').innerHTML = getMemberOptions(ann ? ann.author : '', '請選擇...');
    document.getElementById('announcement-form').classList.remove('hidden');
    document.getElementById('btn-new-announcement').classList.add('hidden');
}
function closeAnnouncementForm() {
    editingAnnouncementId = null;
    document.getElementById('announcement-form').classList.add('hidden');
    document.getElementById('btn-new-announcement').classList.remove('hidden');
}
function saveAnnouncement() {
    const title = document.getElementById('ann-title').value.trim();
    const content = document.getElementById('ann-content').value.trim();
    const author = document.getElementById('ann-author').value.trim() || '家族成員';
    if (!title) return alert('請輸入公告標題！');
    requestAdminAccess(async () => {
        const data = { title, content, author, createdAt: new Date().toISOString() };
        if (editingAnnouncementId) await ghUpdateAnnouncement(editingAnnouncementId, data);
        else await ghAddAnnouncement(data);
        closeAnnouncementForm();
    });
}
function deleteAnnouncement(id) {
    requestAdminAccess(async () => {
        if (!confirm('確定要刪除這則公告嗎？')) return;
        await ghDeleteAnnouncement(id);
    });
}
document.getElementById('btn-open-announcements').addEventListener('click', openAnnouncementModal);
document.getElementById('announcement-ticker').addEventListener('click', () => { triggerHaptic(); openAnnouncementModal(); });
document.getElementById('btn-close-announcements').addEventListener('click', () => { triggerHaptic(); document.getElementById('announcement-modal').classList.add('hidden'); });
document.getElementById('btn-new-announcement').addEventListener('click', () => { triggerHaptic(); openAnnouncementForm(); });
document.getElementById('btn-save-announcement').addEventListener('click', () => { triggerHaptic(); saveAnnouncement(); });
document.getElementById('btn-cancel-announcement-form').addEventListener('click', () => { triggerHaptic(); closeAnnouncementForm(); });
document.getElementById('announcement-list').addEventListener('click', (e) => {
    const editBtn = e.target.closest('[data-ann-edit]');
    const delBtn = e.target.closest('[data-ann-del]');
    if (editBtn) { triggerHaptic(); openAnnouncementForm(editBtn.getAttribute('data-ann-edit')); }
    if (delBtn) { triggerHaptic(); deleteAnnouncement(delBtn.getAttribute('data-ann-del')); }
});

// ===== 行程費用統計 v7.26：用行程的代墊分帳資料算每月／每年／分類／代墊人統計 =====
let expenseStatsYear = new Date().getFullYear();
function expenseEventTotal(evt) {
    if (!evt || !evt.isExpense || !Array.isArray(evt.payers)) return 0;
    return evt.payers.reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
}
function expenseCategoryOf(title) {
    const t = (title || '');
    if (/露營|營區|夜衝/.test(t)) return '⛺ 露營';
    if (/聚餐|餐廳|吃飯|火鍋|燒烤|自助餐/.test(t)) return '🍽️ 聚餐';
    if (/旅遊|旅行|出遊|爬山|步道|登山|出國/.test(t)) return '🧳 出遊';
    if (/考試|開學|校慶|畢業|學校|才藝|補習/.test(t)) return '🎒 學校';
    if (/生日|派對/.test(t)) return '🎂 生日';
    return '📌 其他';
}
function fmtExpenseTWD(n) { return '$' + Math.round(n).toLocaleString('en-US'); }
// v7.28：標題以「範例」開頭的行程不列入費用統計（範例行程本身保留在行事曆上，不刪除、不改資料）
function isSampleEvent(evt) {
    return typeof (evt && evt.title) === 'string' && evt.title.trim().startsWith('範例');
}

// ===== v7.43：詳細備註自動認私下結算 =====
// 備註照舊一個欄位打字；「X收：」段落內以人名開頭的行認成私下結算（誰給收款人、金額、已收），
// 其餘文字（天幕營位等公開行、認不出的行）原樣留在公開備註，不消失、不亂算。
const PRIVATE_NAME_ALIASES = { '哥哥': '阿城', '大妹': '寶兒', '三姐': '凱哥', '姐夫': '凱哥', '妹妹': '艾利莎' };
const PRIVATE_KNOWN_NAMES = ['阿城', '寶兒', '艾利莎', '凱哥', '阿穎', '小芳', '勝傑', '米老鼠'];
function resolvePrivateName(raw) {
    const name = String(raw || '').trim();
    if (!name) return null;
    if (PRIVATE_NAME_ALIASES[name]) return PRIVATE_NAME_ALIASES[name];
    if (PRIVATE_KNOWN_NAMES.includes(name)) return name;
    try {
        if (typeof familyMembers !== 'undefined' && Array.isArray(familyMembers) && familyMembers.some(m => m.name === name)) return name;
    } catch (e) {}
    return null;
}
function privateNameAtLineStart(line) {
    const candidates = [...Object.keys(PRIVATE_NAME_ALIASES), ...PRIVATE_KNOWN_NAMES];
    try {
        if (typeof familyMembers !== 'undefined' && Array.isArray(familyMembers)) {
            familyMembers.forEach(m => { if (m.name && !candidates.includes(m.name)) candidates.push(m.name); });
        }
    } catch (e) {}
    candidates.sort((a, b) => b.length - a.length);
    const trimmed = String(line || '').trim();
    for (const cand of candidates) {
        if (trimmed.startsWith(cand)) return { raw: cand, name: resolvePrivateName(cand), rest: trimmed.slice(cand.length) };
    }
    return null;
}
function parsePrivateAmount(line) {
    const s = String(line || '').replace(/,/g, '');
    let m = s.match(/共\s*(\d+(?:\.\d+)?)/);
    if (m) return parseFloat(m[1]);
    const eq = [...s.matchAll(/=\s*(\d+(?:\.\d+)?)/g)];
    if (eq.length) return parseFloat(eq[eq.length - 1][1]);
    m = s.match(/(\d+(?:\.\d+)?)\s*(?:元)?\s*(?:[（(][^）)]*[）)])?\s*$/);
    if (m) return parseFloat(m[1]);
    return null;
}
function parsePrivateSettlements(desc) {
    const publicLines = [];
    const entries = [];
    const sections = [];
    let receiver = null;
    let receiverRaw = '';
    String(desc || '').split(/\r?\n/).forEach(rawLine => {
        const line = rawLine.trim();
        const head = line.match(/^(.+?)收\s*[：:]\s*(.*)$/);
        if (head && resolvePrivateName(head[1])) {
            receiverRaw = head[1].trim();
            receiver = resolvePrivateName(head[1]);
            sections.push({ receiverRaw, receiver, title: (head[2] || '').trim() });
            return;
        }
        if (!line) { receiver = null; receiverRaw = ''; publicLines.push(''); return; }
        if (receiver) {
            const payer = privateNameAtLineStart(line);
            const amount = payer ? parsePrivateAmount(line) : null;
            if (payer && payer.name && amount > 0 && payer.name !== receiver) {
                entries.push({
                    from: payer.name, fromRaw: payer.raw,
                    to: receiver, toRaw: receiverRaw,
                    amount: amount, paid: /已收/.test(line), raw: line
                });
                return;
            }
        }
        publicLines.push(rawLine);
    });
    const publicText = publicLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    return { publicText, entries, sections };
}
// v7.44：私下結算資料來源——優先讀填表列 privateSettlements；
// 該欄位不存在（舊資料）才用備註認字；欄位存在（含空陣列＝使用者刪光）就以填表為準，不再認備註，避免雙算。
function getPrivateEntries(evt, parsedDesc) {
    if (evt && Array.isArray(evt.privateSettlements)) {
        return evt.privateSettlements
            .map(en => ({ from: en.from || '', to: en.to || '', amount: parseFloat(en.amount) || 0, paid: !!en.paid, raw: en.note || '', note: en.note || '' }))
            .filter(en => en.from && en.to && en.from !== en.to && en.amount > 0);
    }
    return (parsedDesc && parsedDesc.entries) || [];
}
// 公開版結算：原算法（payers 代墊、sharers 依權重分攤），不含私下與 extraShares
function computePublicBalances(evt) {
    const balances = {};
    let totalExpense = 0;
    if (!evt || !evt.isExpense || !Array.isArray(evt.payers)) return { balances, totalExpense };
    evt.payers.forEach(p => {
        const amt = parseFloat(p.amount) || 0;
        balances[p.name] = (balances[p.name] || 0) + amt;
        totalExpense += amt;
    });
    const totalWeight = (evt.sharers || []).reduce((sum, s) => sum + (parseFloat(s.weight) || 1), 0) || 1;
    const perWeightAmount = totalExpense / totalWeight;
    (evt.sharers || []).forEach(s => {
        balances[s.name] = (balances[s.name] || 0) - perWeightAmount * (parseFloat(s.weight) || 1);
    });
    return { balances, totalExpense };
}
function balancesToTransactions(balances) {
    const debtors = [], creditors = [];
    for (const name in balances) {
        const b = Math.round(balances[name]);
        if (b < -1) debtors.push({ name, amount: -b });
        else if (b > 1) creditors.push({ name, amount: b });
    }
    const transactions = [];
    let d = 0, c = 0;
    while (d < debtors.length && c < creditors.length) {
        const settleAmount = Math.min(debtors[d].amount, creditors[c].amount);
        if (settleAmount > 0) transactions.push({ from: debtors[d].name, to: creditors[c].name, amount: settleAmount });
        debtors[d].amount -= settleAmount;
        creditors[c].amount -= settleAmount;
        if (debtors[d].amount === 0) d++;
        if (creditors[c].amount === 0) c++;
    }
    return transactions;
}
// 完整版結算：公開版 + extraShares 正式分攤（專屬分攤名單，不動 sharers）+ 私下未收（已收不計）
function computeFullBalances(evt, privateEntries) {
    const { balances } = computePublicBalances(evt);
    (evt.extraShares || []).forEach(es => {
        const amt = parseFloat(es.amount) || 0;
        const names = (es.sharers || []).filter(Boolean);
        if (!amt || !es.payer || !names.length) return;
        balances[es.payer] = (balances[es.payer] || 0) + amt;
        names.forEach(n => { balances[n] = (balances[n] || 0) - amt / names.length; });
    });
    (privateEntries || []).forEach(en => {
        if (en.paid) return;
        balances[en.from] = (balances[en.from] || 0) - en.amount;
        balances[en.to] = (balances[en.to] || 0) + en.amount;
    });
    return balances;
}
function escapeHtmlText(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderExpenseStats() {
    const yearSel = document.getElementById('expense-year-select');
    const summaryEl = document.getElementById('expense-summary');
    const monthlyEl = document.getElementById('expense-monthly');
    const categoryEl = document.getElementById('expense-category');
    const payerEl = document.getElementById('expense-payer');
    const listEl = document.getElementById('expense-list');
    if (!yearSel || !summaryEl || !monthlyEl || !categoryEl || !payerEl || !listEl) return;
    const expenseEvents = events.filter(e => expenseEventTotal(e) > 0 && !isSampleEvent(e));
    const years = [...new Set(expenseEvents.map(e => parseInt((e.startDate || '').slice(0, 4)) || new Date().getFullYear()))].sort((a, b) => b - a);
    if (!years.includes(new Date().getFullYear())) years.unshift(new Date().getFullYear());
    if (!years.includes(expenseStatsYear)) expenseStatsYear = years[0];
    yearSel.innerHTML = years.map(y => `<option value="${y}" ${y === expenseStatsYear ? 'selected' : ''}>${y} 年</option>`).join('');
    if (expenseEvents.length === 0) {
        summaryEl.innerHTML = `
            <div class="col-span-2 bg-amber-50 border border-amber-200 rounded-2xl p-5 text-center">
                <div class="text-3xl mb-2">💰</div>
                <div class="font-bold text-amber-900">還沒有記帳的行程</div>
                <div class="text-xs text-amber-800/70 mt-1 leading-relaxed">新增或編輯行程時，勾選「費用分攤」並填代墊金額，<br>這裡就會自動統計每月、每年花了多少。</div>
            </div>`;
        monthlyEl.innerHTML = ''; categoryEl.innerHTML = ''; payerEl.innerHTML = ''; listEl.innerHTML = '';
        return;
    }
    const yearEvents = expenseEvents.filter(e => (e.startDate || '').startsWith(String(expenseStatsYear))).sort((a, b) => b.startDate.localeCompare(a.startDate));
    const yearTotal = yearEvents.reduce((s, e) => s + expenseEventTotal(e), 0);
    const now = new Date();
    const thisMonthTotal = (expenseStatsYear === now.getFullYear())
        ? yearEvents.filter(e => (e.startDate || '').slice(5, 7) === String(now.getMonth() + 1).padStart(2, '0')).reduce((s, e) => s + expenseEventTotal(e), 0) : 0;
    const avg = yearEvents.length ? Math.round(yearTotal / yearEvents.length) : 0;
    const card = (label, value, sub) => `
        <div class="bg-amber-50 border border-amber-200 rounded-2xl p-3">
            <div class="text-[11px] font-bold text-amber-700">${label}</div>
            <div class="text-xl font-extrabold text-amber-900 mt-0.5">${value}</div>
            <div class="text-[11px] text-amber-700/70">${sub}</div>
        </div>`;
    summaryEl.innerHTML =
        card(`${expenseStatsYear} 年總花費`, fmtExpenseTWD(yearTotal), `${yearEvents.length} 場有記帳的行程`) +
        card('本月花費', fmtExpenseTWD(thisMonthTotal), expenseStatsYear === now.getFullYear() ? `${now.getMonth() + 1} 月` : '非今年') +
        card('平均每場', fmtExpenseTWD(avg), '有記帳的行程平均') +
        card('歷年總花費', fmtExpenseTWD(expenseEvents.reduce((s, e) => s + expenseEventTotal(e), 0)), `共 ${expenseEvents.length} 場`);
    const months = Array.from({ length: 12 }, (_, i) => {
        const mm = String(i + 1).padStart(2, '0');
        const total = yearEvents.filter(e => (e.startDate || '').slice(5, 7) === mm).reduce((s, e) => s + expenseEventTotal(e), 0);
        return { m: i + 1, total };
    });
    const maxM = Math.max(...months.map(x => x.total), 1);
    monthlyEl.innerHTML = months.map(x => `
        <div class="flex items-center gap-2 text-xs">
            <span class="w-8 font-bold text-gray-600 text-right">${x.m} 月</span>
            <div class="flex-1 bg-gray-100 rounded-full h-4 overflow-hidden"><div class="bg-amber-400 h-4 rounded-full" style="width:${Math.round(x.total / maxM * 100)}%"></div></div>
            <span class="w-20 text-right font-bold text-gray-800">${x.total ? fmtExpenseTWD(x.total) : '—'}</span>
        </div>`).join('');
    const catMap = {};
    yearEvents.forEach(e => { const c = expenseCategoryOf(e.title); catMap[c] = (catMap[c] || 0) + expenseEventTotal(e); });
    const catRows = Object.entries(catMap).sort((a, b) => b[1] - a[1]);
    categoryEl.innerHTML = catRows.length ? catRows.map(([c, total]) => `
        <div class="flex items-center justify-between bg-white border border-gray-100 rounded-xl px-3 py-2 text-sm shadow-sm">
            <span class="font-bold text-gray-700">${c}</span>
            <span class="font-extrabold text-amber-800">${fmtExpenseTWD(total)}</span>
        </div>`).join('') : '<div class="text-xs text-gray-400">這一年還沒有記帳行程</div>';
    const payerMap = {};
    yearEvents.forEach(e => (e.payers || []).forEach(p => { payerMap[p.name] = (payerMap[p.name] || 0) + (parseFloat(p.amount) || 0); }));
    const payerRows = Object.entries(payerMap).sort((a, b) => b[1] - a[1]);
    payerEl.innerHTML = payerRows.length ? payerRows.map(([name, total]) => `
        <div class="flex items-center justify-between bg-white border border-gray-100 rounded-xl px-3 py-2 text-sm shadow-sm">
            <span class="font-bold text-gray-700">${getMemberEmoji ? getMemberEmoji(name) : ''} ${name}</span>
            <span class="font-extrabold text-amber-800">${fmtExpenseTWD(total)}</span>
        </div>`).join('') : '<div class="text-xs text-gray-400">這一年還沒有代墊紀錄</div>';
    listEl.innerHTML = yearEvents.length ? yearEvents.map(e => {
        const total = expenseEventTotal(e);
        const payerText = (e.payers || []).map(p => `${p.name} ${fmtExpenseTWD(p.amount)}`).join('、');
        return `
        <div class="bg-white border border-gray-100 rounded-2xl px-3 py-2.5 shadow-sm cursor-pointer hover:shadow-md transition-shadow expense-item" data-evt-id="${e.id}">
            <div class="flex items-center justify-between gap-2">
                <span class="font-bold text-gray-800 text-sm truncate">${e.icon ? e.icon + ' ' : ''}${e.title}</span>
                <span class="font-extrabold text-amber-800 text-sm shrink-0">${fmtExpenseTWD(total)}</span>
            </div>
            <div class="text-[11px] text-gray-400 mt-0.5">${(e.startDate || '').replace(/-/g, '/')}${e.location ? ' · ' + e.location : ''}</div>
            ${payerText ? `<div class="text-[11px] text-amber-700 mt-0.5">代墊：${payerText}</div>` : ''}
        </div>`;
    }).join('') : '<div class="text-xs text-gray-400">這一年還沒有記帳行程</div>';
    listEl.querySelectorAll('.expense-item').forEach(el => {
        el.addEventListener('click', () => {
            if (typeof triggerHaptic === 'function') triggerHaptic();
            document.getElementById('expense-modal').classList.add('hidden');
            openViewModal(el.dataset.evtId);
        });
    });
}
document.getElementById('btn-open-expense-stats').addEventListener('click', () => { triggerHaptic(); renderExpenseStats(); document.getElementById('expense-modal').classList.remove('hidden'); });
document.getElementById('btn-close-expense').addEventListener('click', () => { triggerHaptic(); document.getElementById('expense-modal').classList.add('hidden'); });
document.getElementById('expense-year-select').addEventListener('change', (e) => { expenseStatsYear = parseInt(e.target.value); renderExpenseStats(); });

// 自動備份：每天最多備份一次（開啟 App 時檢查，上次備份超過 24 小時就自動備一份到 GitHub，最多留 7 份）
let autoBackupScheduled = false;
async function updateAutoBackupLabel() {
    const el = document.getElementById('auto-backup-status');
    if (!el) return;
    try {
        let latest = null;
        backups.forEach(b => {
            const t = new Date(b.exportDate).getTime();
            if (!latest || t > latest) latest = t;
        });
        if (latest) {
            const dt = new Date(latest);
            el.textContent = `✅ 自動備份已開啟（每天一次，最多留 7 份）｜上次備份：${dt.getFullYear()}/${dt.getMonth() + 1}/${dt.getDate()} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
        } else {
            el.textContent = '✅ 自動備份已開啟（每天一次，最多留 7 份）｜尚無備份';
        }
    } catch (e) {
        el.textContent = '✅ 自動備份已開啟（每天一次，最多留 7 份）';
    }
}
async function autoBackupIfNeeded() {
    try {
        let latest = null;
        backups.forEach(b => {
            const t = new Date(b.exportDate).getTime();
            if (!latest || t > latest) latest = t;
        });
        const now = Date.now();
        if (!latest || (now - latest) > 24 * 60 * 60 * 1000) {
            const backupData = {
                id: ghNewId('bk_'),
                exportDate: new Date().toISOString(),
                events: eventsStored,
                familyMembers: familyMembers,
                note: document.getElementById('family-sticky-note') ? document.getElementById('family-sticky-note').value : '',
                auto: true
            };
            backups.push(backupData);
            sortBackups();
            backups = backups.slice(0, 7);
            await ghSaveBackups();
        }
        updateAutoBackupLabel();
    } catch (e) {
        console.warn('auto backup failed', e);
    }
}
function scheduleAutoBackup() {
    if (autoBackupScheduled) return;
    autoBackupScheduled = true;
    setTimeout(autoBackupIfNeeded, 5000);
}

// === 新增：取得成員專屬 Emoji ===
function getMemberEmoji(name) {
    const member = familyMembers.find(m => m.name === name);
    return member ? (member.emoji || '👤') : '👤';
}

function getMemberOptions(selected = '', defaultText = '請選擇...') {
    let html = `<option value="" disabled ${!selected ? 'selected' : ''}>${defaultText}</option>`;
    // 選單 value 依舊只傳名字，但在顯示時加上 Emoji
    familyMembers.forEach(m => { html += `<option value="${m.name}" ${m.name === selected ? 'selected' : ''}>${m.emoji} ${m.name}</option>`; });
    return html;
}
function getChecklistMemberOptions(selected = '') {
    let html = `<option value="" ${!selected ? 'selected' : ''}>(未認領)</option>`;
    familyMembers.forEach(m => { html += `<option value="${m.name}" ${m.name === selected ? 'selected' : ''}>${m.emoji} ${m.name}</option>`; });
    return html;
}
function updateUniqueSelects(containerId, selectClass) {
    const container = document.getElementById(containerId);
    if (!container) return;
    const selects = Array.from(container.querySelectorAll(selectClass));
    const selectedValues = selects.map(s => s.value).filter(v => v !== '');
    selects.forEach(select => {
        const currentValue = select.value;
        Array.from(select.options).forEach(option => {
            if (option.value === '') return;
            if (selectedValues.includes(option.value) && option.value !== currentValue) { option.disabled = true; option.textContent = `${option.value} (已選)`; } 
            else { 
                // 恢復帶 Emoji 的名稱
                option.disabled = false; 
                option.textContent = `${getMemberEmoji(option.value)} ${option.value}`; 
            }
        });
    });
}

const checklistCheckbox = document.getElementById('event-is-checklist');
const checklistFields = document.getElementById('checklist-fields');
const checklistContainer = document.getElementById('checklist-items-container');
checklistCheckbox.addEventListener('change', (e) => {
    checklistFields.classList.toggle('hidden', !e.target.checked);
    if (e.target.checked && checklistContainer.children.length === 0) addChecklistRow();
});
function addChecklistRow(text = '', assignee = '', done = false) {
    const row = document.createElement('div');
    row.className = 'flex items-center gap-2 checklist-row';
    row.dataset.done = done ? 'true' : 'false';
    row.innerHTML = `
        <input type="text" placeholder="裝備/任務" value="${text}" class="checklist-text flex-1 px-3 py-1.5 bg-white border rounded-xl text-xs outline-none" required>
        <select class="checklist-assignee w-24 px-2 py-1.5 bg-white border rounded-xl text-xs outline-none cursor-pointer">${getChecklistMemberOptions(assignee)}</select>
        <button type="button" class="text-rose-400 p-1"><i class="fas fa-trash-alt"></i></button>
    `;
    row.querySelector('button').addEventListener('click', () => row.remove());
    checklistContainer.appendChild(row);
}
document.getElementById('btn-add-checklist-item').addEventListener('click', () => addChecklistRow());

const pollCheckbox = document.getElementById('event-is-poll');
const pollFields = document.getElementById('poll-fields');
const pollOptionsContainer = document.getElementById('poll-options-container');
pollCheckbox.addEventListener('change', (e) => {
    pollFields.classList.toggle('hidden', !e.target.checked);
    if (e.target.checked && pollOptionsContainer.children.length === 0) addPollOptionRow();
});
function addPollOptionRow(title = '') {
    const row = document.createElement('div');
    row.className = 'flex items-center gap-2 poll-row';
    row.innerHTML = `<input type="text" placeholder="選項標題" value="${title}" class="poll-option-title flex-1 px-3 py-1.5 bg-white border rounded-xl text-xs outline-none" required><button type="button" class="text-rose-400 p-1"><i class="fas fa-trash-alt"></i></button>`;
    row.querySelector('button').addEventListener('click', () => row.remove());
    pollOptionsContainer.appendChild(row);
}
document.getElementById('btn-add-poll-option').addEventListener('click', () => addPollOptionRow());

const expenseCheckbox = document.getElementById('event-is-expense');
const expenseFields = document.getElementById('expense-fields');
const payersContainer = document.getElementById('payers-container');
const sharersContainer = document.getElementById('sharers-container');
expenseCheckbox.addEventListener('change', (e) => {
    expenseFields.classList.toggle('hidden', !e.target.checked);
    if (e.target.checked && payersContainer.children.length === 0) { addPayerRow(); addSharerRow(); }
});

// ===== v7.35：代墊改品項明細（品項、單價、數量＝小計，全部自動算）=====
// 舊格式相容：note 是自由文字時，先試著拆成品項列（「營位1200*5=6000」或「蠔油84」這種寫法）；
// 拆完加總必須等於原本 amount 才採用，否則整筆當一列（備註當品項名、金額當小計），舊數字絕對不變。
// v7.36：補「空格分隔、品項＋數字連寫」（「粉腸270 豬心150 腰子200 松阪730牛奶166」），
// 整串須能被「中文品項＋數字」連續吃完（中間只允許空白），且加總等於 amount 才採用。
function parseSpaceSeparatedItems(text, amt) {
    const items = [];
    const re = /([\u4e00-\u9fa5]+)(\d+(?:\.\d+)?)/g;
    let idx = 0;
    let m;
    while (idx < text.length) {
        while (idx < text.length && /\s/.test(text[idx])) idx++;
        if (idx >= text.length) break;
        re.lastIndex = idx;
        m = re.exec(text);
        if (!m || m.index !== idx) return null;
        items.push({ item: m[1], price: parseFloat(m[2]), qty: 1 });
        idx = re.lastIndex;
    }
    if (items.length < 2) return null;
    const sum = items.reduce((s, it) => s + it.price * it.qty, 0);
    if (Math.abs(sum - amt) > 0.01) return null;
    return items;
}
function parseLegacyPayerItems(note, amount) {
    const amt = parseFloat(amount) || 0;
    const text = (note || '').trim();
    if (!text) return null;
    const segs = text.split(/[、，,]/).map(s => s.trim()).filter(Boolean);
    if (!segs.length) return null;
    const items = [];
    for (const seg of segs) {
        let m = seg.match(/^(.*?)\s*(\d+(?:\.\d+)?)\s*\*\s*(\d+(?:\.\d+)?)\s*=\s*(\d+(?:\.\d+)?)$/);
        if (m) {
            if (!m[1].trim()) return parseSpaceSeparatedItems(text, amt);
            const price = parseFloat(m[2]), qty = parseFloat(m[3]), sub = parseFloat(m[4]);
            if (Math.abs(price * qty - sub) > 0.01) return parseSpaceSeparatedItems(text, amt);
            items.push({ item: m[1].trim(), price: price, qty: qty });
            continue;
        }
        m = seg.match(/^(.*?)\s*\$?\s*(\d+(?:\.\d+)?)\s*$/);
        if (m && m[1].trim()) { items.push({ item: m[1].trim(), price: parseFloat(m[2]), qty: 1 }); continue; }
        return parseSpaceSeparatedItems(text, amt);
    }
    const sum = items.reduce((s, it) => s + it.price * it.qty, 0);
    if (Math.abs(sum - amt) > 0.01) return parseSpaceSeparatedItems(text, amt);
    return items;
}
// 某位代墊人要在編輯器／檢視顯示的品項列：有 items 就用它；舊格式就試解析；解析失敗整筆當一列
function payerDisplayItems(p) {
    if (Array.isArray(p.items) && p.items.length) return p.items.map(it => ({ item: it.item || '', price: parseFloat(it.price) || 0, qty: parseFloat(it.qty) || 0 }));
    const parsed = parseLegacyPayerItems(p.note, p.amount);
    if (parsed) return parsed;
    return [{ item: (p.note || '').trim() || '代墊', price: parseFloat(p.amount) || 0, qty: 1 }];
}
// 依畫面上的品項列即時重算：每人合計＋全部合計
function updateExpenseTotals() {
    let grand = 0;
    document.querySelectorAll('.payer-card').forEach(card => {
        let total = 0;
        card.querySelectorAll('.payer-item-row').forEach(row => {
            const price = parseFloat(row.querySelector('.item-price').value) || 0;
            const qty = parseFloat(row.querySelector('.item-qty').value) || 0;
            const sub = price * qty;
            total += sub;
            row.querySelector('.item-subtotal').textContent = '小計 $' + Math.round(sub).toLocaleString('en-US');
        });
        grand += total;
        const badge = card.querySelector('.payer-total');
        if (badge) badge.textContent = '合計 $' + Math.round(total).toLocaleString('en-US');
    });
    const gt = document.getElementById('expense-grand-total-amount');
    if (gt) gt.textContent = '$' + Math.round(grand).toLocaleString('en-US');
}
function addPayerItemRow(itemsEl, item = '', price = '', qty = 1) {
    const row = document.createElement('div');
    row.className = 'payer-item-row bg-amber-50/70 border border-amber-100 rounded-xl p-2 space-y-1.5';
    row.innerHTML = `
        <div class="flex items-center gap-2">
            <input type="text" placeholder="品項（例：營位）" value="${item}" class="item-name flex-1 min-w-0 px-2 py-2 bg-white border rounded-lg text-base outline-none">
            <button type="button" class="item-del shrink-0 text-rose-400 p-2.5 text-base"><i class="fas fa-trash-alt"></i></button>
        </div>
        <div class="flex items-center gap-2">
            <label class="flex items-center gap-1 flex-1 min-w-0 text-xs font-bold text-gray-500">單價 $<input type="number" min="0" inputmode="decimal" placeholder="0" value="${price}" class="item-price w-full min-w-0 px-2 py-2 bg-white border rounded-lg text-base outline-none"></label>
            <label class="flex items-center gap-1 flex-1 min-w-0 text-xs font-bold text-gray-500">數量 ×<input type="number" min="0" step="0.5" inputmode="decimal" placeholder="1" value="${qty}" class="item-qty w-full min-w-0 px-2 py-2 bg-white border rounded-lg text-base outline-none"></label>
            <span class="item-subtotal shrink-0 font-extrabold text-amber-800 text-sm whitespace-nowrap">小計 $0</span>
        </div>
    `;
    row.querySelector('.item-del').addEventListener('click', () => { row.remove(); updateExpenseTotals(); });
    itemsEl.appendChild(row);
    return row;
}
function addPayerRow(name = '', amount = '', note = '', items = null) {
    const card = document.createElement('div');
    card.className = 'payer-card bg-white border border-amber-200 rounded-2xl p-3 space-y-2 shadow-sm';
    card.dataset.note = note || '';
    card.innerHTML = `
        <div class="flex items-center gap-2">
            <select class="payer-name flex-1 min-w-0 px-3 py-2.5 bg-white border rounded-xl text-base outline-none cursor-pointer" required>${getMemberOptions(name, '代墊人...')}</select>
            <span class="payer-total shrink-0 font-extrabold text-amber-800 text-base whitespace-nowrap">合計 $0</span>
            <button type="button" class="payer-del shrink-0 text-rose-400 p-2.5 text-base"><i class="fas fa-trash-alt"></i></button>
        </div>
        <div class="payer-items space-y-2"></div>
        <button type="button" class="btn-add-item w-full py-2.5 border border-dashed border-amber-300 rounded-xl text-amber-700 font-bold text-sm">＋ 新增品項</button>
    `;
    const itemsEl = card.querySelector('.payer-items');
    if (!name && !note && !items) {
        addPayerItemRow(itemsEl, '', '', 1);
    } else {
        payerDisplayItems({ name: name, amount: amount, note: note, items: items }).forEach(it => addPayerItemRow(itemsEl, it.item, it.price, it.qty));
    }
    card.querySelector('.btn-add-item').addEventListener('click', () => { addPayerItemRow(itemsEl, '', '', 1); updateExpenseTotals(); });
    card.querySelector('.payer-del').addEventListener('click', () => { card.remove(); updateExpenseTotals(); updateUniqueSelects('payers-container', '.payer-name'); });
    card.querySelector('.payer-name').addEventListener('change', () => { updateUniqueSelects('payers-container', '.payer-name'); });
    payersContainer.appendChild(card);
    updateUniqueSelects('payers-container', '.payer-name');
    updateExpenseTotals();
}
document.getElementById('btn-add-payer').addEventListener('click', () => addPayerRow('', '', ''));
payersContainer.addEventListener('input', () => updateExpenseTotals());

function addSharerRow(name = '', weight = 1) {
    const row = document.createElement('div');
    row.className = 'flex items-center gap-2 sharer-row';
    row.innerHTML = `
        <select class="sharer-name flex-1 px-3 py-1.5 bg-white border rounded-xl text-xs outline-none cursor-pointer" required>${getMemberOptions(name, '分攤對象...')}</select>
        <div class="flex items-center bg-white border rounded-xl px-2 py-1">
            <input type="number" min="0.5" step="0.5" value="${weight}" class="sharer-weight w-12 text-center text-xs font-bold outline-none">
            <span class="text-[10px]">份</span>
        </div>
        <button type="button" class="text-rose-400 p-1"><i class="fas fa-trash-alt"></i></button>
    `;
    row.querySelector('button').addEventListener('click', () => { row.remove(); updateUniqueSelects('sharers-container', '.sharer-name'); });
    row.querySelector('.sharer-name').addEventListener('change', () => { updateUniqueSelects('sharers-container', '.sharer-name'); });
    sharersContainer.appendChild(row);
    updateUniqueSelects('sharers-container', '.sharer-name');
}
document.getElementById('btn-add-sharer').addEventListener('click', () => addSharerRow('', 1));

// ===== v7.44：私下結算 + 正式分攤填表（跟公開分攤一樣的填表系統）=====
const privateSettlementsContainer = document.getElementById('private-settlements-container');
const extraSharesContainer = document.getElementById('extra-shares-container');
function addPrivateRow(entry = {}) {
    const row = document.createElement('div');
    row.className = 'private-row bg-white border border-violet-200 rounded-2xl p-3 space-y-2 shadow-sm';
    row.innerHTML = `
        <div class="flex items-center gap-2">
            <select class="private-from flex-1 min-w-0 px-3 py-2.5 bg-white border rounded-xl text-base outline-none cursor-pointer">${getMemberOptions(entry.from || '', '付款人...')}</select>
            <span class="text-gray-400 shrink-0">→</span>
            <select class="private-to flex-1 min-w-0 px-3 py-2.5 bg-white border rounded-xl text-base outline-none cursor-pointer">${getMemberOptions(entry.to || '', '收款人...')}</select>
            <button type="button" class="private-del shrink-0 text-rose-400 p-2.5 text-base"><i class="fas fa-trash-alt"></i></button>
        </div>
        <div class="flex items-center gap-2">
            <label class="flex items-center gap-1 shrink-0 text-xs font-bold text-gray-500">金額 $<input type="number" min="0" inputmode="decimal" placeholder="0" value="${entry.amount != null && entry.amount !== '' ? entry.amount : ''}" class="private-amount w-24 px-2 py-2 bg-white border rounded-lg text-base outline-none"></label>
            <label class="flex items-center gap-1 shrink-0 text-sm font-bold text-emerald-700 cursor-pointer"><input type="checkbox" class="private-paid w-4 h-4 text-emerald-500 rounded cursor-pointer" ${entry.paid ? 'checked' : ''}>已收</label>
            <input type="text" placeholder="備註（品項說明）" value="${escapeHtmlText(entry.note || entry.raw || '')}" class="private-note flex-1 min-w-0 px-2 py-2 bg-white border rounded-lg text-base outline-none">
        </div>
    `;
    row.querySelector('.private-del').addEventListener('click', () => row.remove());
    privateSettlementsContainer.appendChild(row);
}
document.getElementById('btn-add-private').addEventListener('click', () => addPrivateRow());
function collectPrivateSettlements() {
    const arr = [];
    document.querySelectorAll('.private-row').forEach(row => {
        const from = row.querySelector('.private-from').value.trim();
        const to = row.querySelector('.private-to').value.trim();
        const amount = parseFloat(row.querySelector('.private-amount').value) || 0;
        const paid = row.querySelector('.private-paid').checked;
        const note = row.querySelector('.private-note').value.trim();
        if (from && to && from !== to && amount > 0) arr.push({ from, to, amount: Math.round(amount * 100) / 100, paid, note });
    });
    return arr;
}
function updateExtraSharePerPerson(card) {
    const amount = parseFloat(card.querySelector('.extra-amount').value) || 0;
    const count = card.querySelectorAll('.extra-sharer:checked').length;
    const el = card.querySelector('.extra-per-person');
    if (el) el.textContent = (amount > 0 && count > 0) ? `每人 $${Math.round(amount / count).toLocaleString('en-US')}（${count} 人）` : '每人 $0';
}
function addExtraShareRow(es = {}) {
    const card = document.createElement('div');
    card.className = 'extra-share-card bg-white border border-violet-200 rounded-2xl p-3 space-y-2 shadow-sm';
    const selected = es.sharers || [];
    const chips = familyMembers.map(m => `
        <label class="flex items-center gap-1 px-2.5 py-1.5 bg-violet-50 border border-violet-200 rounded-full text-sm font-bold text-violet-900 cursor-pointer">
            <input type="checkbox" class="extra-sharer w-4 h-4 text-violet-500 rounded cursor-pointer" value="${escapeHtmlText(m.name)}" ${selected.includes(m.name) ? 'checked' : ''}>${m.emoji || '👤'} ${escapeHtmlText(m.name)}
        </label>`).join('');
    card.innerHTML = `
        <div class="flex items-center gap-2">
            <input type="text" placeholder="品項（例：天幕）" value="${escapeHtmlText(es.title || '')}" class="extra-title flex-1 min-w-0 px-3 py-2.5 bg-white border rounded-xl text-base outline-none">
            <button type="button" class="extra-del shrink-0 text-rose-400 p-2.5 text-base"><i class="fas fa-trash-alt"></i></button>
        </div>
        <div class="flex items-center gap-2">
            <select class="extra-payer flex-1 min-w-0 px-3 py-2.5 bg-white border rounded-xl text-base outline-none cursor-pointer">${getMemberOptions(es.payer || '', '先付人...')}</select>
            <label class="flex items-center gap-1 shrink-0 text-xs font-bold text-gray-500">金額 $<input type="number" min="0" inputmode="decimal" placeholder="0" value="${es.amount != null && es.amount !== '' ? es.amount : ''}" class="extra-amount w-24 px-2 py-2 bg-white border rounded-lg text-base outline-none"></label>
        </div>
        <div>
            <div class="flex items-center justify-between mb-1">
                <span class="text-xs font-bold text-gray-600">分攤人（勾選）</span>
                <span class="extra-per-person text-sm font-extrabold text-violet-600">每人 $0</span>
            </div>
            <div class="flex flex-wrap gap-1.5">${chips}</div>
        </div>
    `;
    card.querySelector('.extra-del').addEventListener('click', () => card.remove());
    card.addEventListener('input', () => updateExtraSharePerPerson(card));
    card.addEventListener('change', () => updateExtraSharePerPerson(card));
    extraSharesContainer.appendChild(card);
    updateExtraSharePerPerson(card);
}
document.getElementById('btn-add-extra-share').addEventListener('click', () => addExtraShareRow());
function collectExtraShares() {
    const arr = [];
    document.querySelectorAll('.extra-share-card').forEach(card => {
        const title = card.querySelector('.extra-title').value.trim() || '分攤';
        const payer = card.querySelector('.extra-payer').value.trim();
        const amount = parseFloat(card.querySelector('.extra-amount').value) || 0;
        const sharers = Array.from(card.querySelectorAll('.extra-sharer:checked')).map(cb => cb.value);
        if (payer && amount > 0 && sharers.length) arr.push({ title, amount: Math.round(amount * 100) / 100, payer, sharers });
    });
    return arr;
}

function getLocalYMD(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}


function renderApp() { renderCalendar(); renderUpcoming(); }

function renderCalendar() {
    const y = currentDate.getFullYear();
    const m = currentDate.getMonth();
    const tStr = `${y}年 ${m + 1}月`;
    if (document.getElementById('current-month-year')) document.getElementById('current-month-year').innerText = tStr;
    if (document.getElementById('mob-month-year')) document.getElementById('mob-month-year').innerText = tStr;

    const firstDay = new Date(y, m, 1).getDay();
    const totalDays = new Date(y, m + 1, 0).getDate();
    const grid = document.getElementById('calendar-grid');
    grid.innerHTML = '';
    const todayStr = getLocalYMD(new Date());

    for (let i = 0; i < firstDay; i++) {
        const empty = document.createElement('div');
        empty.className = 'border border-warm-100 rounded-xl bg-warm-50/30 opacity-30';
        grid.appendChild(empty);
    }
    for (let i = 1; i <= totalDays; i++) {
        const dStr = `${y}-${String(m + 1).padStart(2, '0')}-${String(i).padStart(2, '0')}`;
        grid.appendChild(createDayCell(i, dStr, dStr === todayStr));
    }
}

function createDayCell(dayNum, dateStr, isToday) {
    const dateObj = new Date(dateStr);
    const dayOfWeek = dateObj.getDay();
    const dayEvents = events.filter(e => {
        const inRange = dateStr >= e.startDate && dateStr <= e.endDate;
        if (!inRange) return false;
        if (!searchQuery) return true;
        return (e.title && e.title.toLowerCase().includes(searchQuery)) || 
               (e.author && e.author.toLowerCase().includes(searchQuery)) || 
               (e.location && e.location.toLowerCase().includes(searchQuery));
    });

    const isGovHoliday = dayEvents.some(e => e.author === '政府行事曆');
    const isWeekend = (dayOfWeek === 0 || dayOfWeek === 6);
    const isRedDay = isWeekend || isGovHoliday;

    let cellBgClass = isToday ? 'bg-warm-50' : (isRedDay ? 'bg-rose-50/80 border-rose-200' : 'bg-white');
    let isSelected = (dateStr === activeCellDate);
    let activeRingClass = isSelected ? 'ai-active-cell transition-all duration-300' : '';

    const todayObj2 = new Date();
    const todayS = getLocalYMD(todayObj2);
    const tomorrowObj2 = new Date(todayObj2); tomorrowObj2.setDate(tomorrowObj2.getDate() + 1);
    const tomorrowS = getLocalYMD(tomorrowObj2);

    let hasWeatherAlert = false;
    if (dateStr === todayS || dateStr === tomorrowS) {
        hasWeatherAlert = dayEvents.some(e => e.location && Object.keys(activeCWAAlerts).some(city => e.location.includes(city)));
    }

    if (hasWeatherAlert) {
        cellBgClass = 'bg-rose-50 border-rose-400';
        activeRingClass += ' ring-2 ring-rose-500 shadow-md'; 
    }

    const cell = document.createElement('div');
    cell.className = `day-cell border border-warm-100 rounded-xl p-1 flex flex-col gap-1 cursor-pointer relative ${cellBgClass} ${activeRingClass}`;
    
    cell.addEventListener('click', () => {
        document.querySelectorAll('.day-cell').forEach(c => c.classList.remove('ai-active-cell', 'transition-all', 'duration-300'));
        cell.classList.add('ai-active-cell', 'transition-all', 'duration-300');
        activeCellDate = dateStr;
        openDayModal(dateStr);
    });
    
    let dateNumColor = isToday ? 'bg-warm-500 text-white shadow-sm' : (isRedDay ? 'text-rose-600 font-extrabold' : 'text-gray-600');
    
    const [y, m, d] = dateStr.split('-').map(Number);
    const lunar = Lunar.fromDate(dateObj); 
    let lunarText = lunar.getDayInChinese(); 
    let isLunarHighlight = (lunarText === '初一' || lunarText === '十五');
    
    const festivals = lunar.getFestivals();
    const jieQi = lunar.getJieQi();
    
    if (festivals.length > 0) {
        lunarText = festivals[0];
        isLunarHighlight = true;
    } else if (jieQi) {
        lunarText = jieQi;
        isLunarHighlight = true;
    }
    
    const lunarStyle = isLunarHighlight ? 'text-rose-500 font-bold' : 'text-gray-400 font-medium';
    
    const alertBadgeHtml = hasWeatherAlert ? `<div class="absolute -top-1.5 -right-1.5 flex h-4 w-4 z-20"><span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75"></span><span class="relative inline-flex rounded-full h-4 w-4 bg-rose-600 text-white text-[8px] items-center justify-center"><i class="fas fa-exclamation-triangle"></i></span></div>` : '';

    cell.innerHTML = `
        ${alertBadgeHtml}
        <div class="flex flex-col px-0.5 w-full shrink-0">
            <div class="flex justify-between items-start w-full">
                <span class="text-xs font-bold w-5 h-5 flex items-center justify-center rounded-full ${dateNumColor} shrink-0">${dayNum}</span>
                <span class="text-[9px] ${lunarStyle} whitespace-nowrap pt-0.5">${lunarText}</span>
            </div>
            <span class="text-[8.5px] md:text-[9px] text-blue-500 leading-tight mt-0.5 whitespace-normal break-words">${weatherData[dateStr] || ''}</span>
        </div>`;

    const container = document.createElement('div');
    container.className = 'flex flex-col gap-0.5 overflow-y-auto flex-1 hide-scrollbar';
    dayEvents.forEach(evt => {
        const pollBadge = evt.isPoll ? ` <i class="fas fa-poll text-[9px]"></i>` : '';
        const el = document.createElement('div');
        el.className = `${evt.color} text-white text-xs md:text-sm font-bold px-1.5 py-1 rounded md:rounded-md shadow-sm transition-transform hover:scale-[1.02] leading-tight whitespace-normal break-words`;
        el.innerHTML = `${evt.icon ? evt.icon + ' ' : ''}${evt.title}${pollBadge}`;
        el.addEventListener('click', (ev) => { 
            ev.stopPropagation(); 
            document.querySelectorAll('.day-cell').forEach(c => c.classList.remove('ai-active-cell', 'transition-all', 'duration-300'));
            cell.classList.add('ai-active-cell', 'transition-all', 'duration-300');
            activeCellDate = dateStr; openViewModal(evt.id); 
        });
        container.appendChild(el);
    });
    cell.appendChild(container);
    return cell;
}

function openDayModal(dateStr, setGlobal = true) {
    if (setGlobal) selectedDateForModal = dateStr;
    document.getElementById('day-modal-title').innerText = `${dateStr} 行程`;
    const list = document.getElementById('day-modal-list');
    list.innerHTML = '';
    
    const dayEvts = events.filter(e => {
        const inRange = dateStr >= e.startDate && dateStr <= e.endDate;
        if (!inRange) return false;
        if (!searchQuery) return true;
        return (e.title && e.title.toLowerCase().includes(searchQuery)) || 
               (e.author && e.author.toLowerCase().includes(searchQuery)) || 
               (e.location && e.location.toLowerCase().includes(searchQuery));
    });

    if (dayEvts.length === 0) {
        list.innerHTML = '<p class="text-center text-gray-400 text-sm py-4">這一天沒有符合的行程</p>';
    } else {
        dayEvts.forEach(evt => {
            const item = document.createElement('div');
            item.className = 'p-3 rounded-xl border bg-warm-50/50 cursor-pointer flex justify-between items-center';
            const pollIcon = evt.isPoll ? ` <i class="fas fa-poll text-indigo-500"></i>` : '';
            const dayConf = findTimeConflicts(evt, evt.id);
            const dayWx = weatherAlerts[evt.id];
            const dayBadges = (dayConf.length ? `<span class="text-rose-500 text-xs font-bold shrink-0">⚠️時間重疊</span>` : '') + (dayWx ? `<span class="text-sky-600 text-xs font-bold shrink-0">🌧️降雨↑</span>` : '');
            item.innerHTML = `<div class="flex items-center gap-2"><div class="w-3 h-3 rounded-full ${evt.color}"></div><span class="font-bold text-sm">${evt.icon ? evt.icon + ' ' : ''}${evt.title}${pollIcon}</span>${dayBadges}</div><i class="fas fa-chevron-right text-xs text-gray-300"></i>`;
            item.addEventListener('click', () => { closeDayModal(); openViewModal(evt.id); });
            list.appendChild(item);
        });
    }
    document.getElementById('day-modal').classList.remove('hidden');
}
function closeDayModal() { document.getElementById('day-modal').classList.add('hidden'); }

function renderUpcoming() {
    const container = document.getElementById('upcoming-events');
    const empty = document.getElementById('no-upcoming');
    container.innerHTML = '';
    const todayObj = new Date(); todayObj.setHours(0, 0, 0, 0);
    const todayStr = getLocalYMD(todayObj);
    
    const upcoming = events.filter(e => {
        if (e.endDate < todayStr) return false;
        if (!searchQuery) return true;
        return (e.title && e.title.toLowerCase().includes(searchQuery)) || 
               (e.author && e.author.toLowerCase().includes(searchQuery)) || 
               (e.location && e.location.toLowerCase().includes(searchQuery));
    }).sort((a, b) => a.startDate.localeCompare(b.startDate)).slice(0, 5);
    
    empty.classList.toggle('hidden', upcoming.length > 0);
    upcoming.forEach(evt => {
        const el = document.createElement('div');
        el.className = 'bg-white p-3 md:p-4 rounded-xl border shadow-sm cursor-pointer flex items-center gap-3 md:gap-4 hover:bg-warm-50 transition-colors';
        el.addEventListener('click', () => openViewModal(evt.id));

        const [sY, sM, sD] = evt.startDate.split('-').map(Number);
        const startObj = new Date(sY, sM - 1, sD);
        const diffDays = Math.round((startObj - todayObj) / (1000 * 60 * 60 * 24));
        
        let countdownHtml = '';
        if (diffDays <= 0) countdownHtml = `<span class="px-2.5 py-1 bg-rose-500 text-white rounded-full text-xs font-extrabold animate-pulse">🎉 今天</span>`;
        else if (diffDays === 1) countdownHtml = `<span class="px-2.5 py-1 bg-orange-500 text-white rounded-full text-xs font-bold">🔥 明天</span>`;
        else if (diffDays <= 7) countdownHtml = `<span class="px-2.5 py-1 bg-amber-100 text-amber-800 rounded-full text-xs font-bold">⏳ 倒數 ${diffDays} 天</span>`;
        else countdownHtml = `<span class="px-2.5 py-1 bg-gray-100 text-gray-500 rounded-full text-xs font-bold">還有 ${diffDays} 天</span>`;

        const [y, m, d] = evt.startDate.split('-');
        el.innerHTML = `
            <div class="${evt.color} text-white rounded-xl w-12 h-12 md:w-14 md:h-14 flex flex-col items-center justify-center shrink-0 shadow-sm">
                <span class="text-[10px] md:text-xs">${m}月</span><span class="text-base md:text-xl font-bold">${d}</span>
            </div>
            <div class="flex-1 truncate">
                <div class="flex justify-between items-center gap-2">
                    <h4 class="font-bold text-gray-800 text-sm md:text-base truncate">${evt.icon ? evt.icon + ' ' : ''}${evt.title}</h4>
                    ${countdownHtml}
                </div>
                <span class="text-xs md:text-sm text-gray-500 mt-1 block">${evt.startDate}${evt.startTime ? ' ' + evt.startTime + (evt.endTime ? '～' + evt.endTime : '') : ''}</span>
                ${upcomingConflictHtml(evt)}
                ${upcomingWeatherHtml(evt)}
            </div>`;
        container.appendChild(el);
    });

    // 手機版即將到來橫條：不用開側邊欄，月曆上方直接看得到
    const mobList = document.getElementById('mobile-upcoming-list');
    const mobWrap = document.getElementById('mobile-upcoming');
    if (mobList && mobWrap) {
        mobList.innerHTML = '';
        if (!upcoming.length) { mobWrap.classList.add('hidden'); }
        else {
            mobWrap.classList.remove('hidden');
            upcoming.forEach(evt => {
                const [yy, mm, dd] = evt.startDate.split('-');
                const sObj = new Date(yy, mm - 1, dd);
                const diff = Math.round((sObj - todayObj) / (1000 * 60 * 60 * 24));
                const cd = diff <= 0 ? '今天' : diff === 1 ? '明天' : diff + '天後';
                const chip = document.createElement('button');
                chip.className = 'flex items-center gap-1.5 px-3 py-1.5 bg-warm-50 border border-warm-200 rounded-full text-xs font-bold text-warm-800 whitespace-nowrap shrink-0 active:scale-95 transition-all';
                chip.innerHTML = '<span>' + mm + '/' + dd + '</span><span>' + (evt.icon || '') + evt.title + '</span><span class="text-warm-500">' + cd + '</span>';
                chip.addEventListener('click', () => openViewModal(evt.id));
                mobList.appendChild(chip);
            });
        }
    }
}

const goToToday = () => {
    triggerHaptic();
    const now = new Date();
    currentDate = new Date(); 
    activeCellDate = getLocalYMD(now);
    renderCalendar();
};

document.getElementById('btn-prev-month').addEventListener('click', () => { currentDate.setMonth(currentDate.getMonth() - 1); renderCalendar(); });
document.getElementById('btn-next-month').addEventListener('click', () => { currentDate.setMonth(currentDate.getMonth() + 1); renderCalendar(); });
document.getElementById('btn-today').addEventListener('click', goToToday);
document.getElementById('btn-mob-prev').addEventListener('click', () => { currentDate.setMonth(currentDate.getMonth() - 1); renderCalendar(); });
document.getElementById('btn-mob-next').addEventListener('click', () => { currentDate.setMonth(currentDate.getMonth() + 1); renderCalendar(); });
document.getElementById('btn-mob-today').addEventListener('click', goToToday);

document.getElementById('btn-open-add').addEventListener('click', () => openModal());
document.getElementById('btn-mobile-add').addEventListener('click', () => openModal());
document.getElementById('event-start-date').addEventListener('change', checkDateConflict);
document.getElementById('event-end-date').addEventListener('change', checkDateConflict);
document.getElementById('event-start-time').addEventListener('change', checkDateConflict);
document.getElementById('event-end-time').addEventListener('change', checkDateConflict);
document.getElementById('btn-close-modal').addEventListener('click', closeModal);
document.getElementById('btn-cancel-modal').addEventListener('click', closeModal);
document.getElementById('btn-close-day-modal').addEventListener('click', closeDayModal);

document.getElementById('btn-close-view').addEventListener('click', () => { 
    document.getElementById('view-modal').classList.add('hidden');
    stopViewVideo(); 
});
document.getElementById('btn-edit-from-view').addEventListener('click', () => { 
    const id = currentViewingId; 
    document.getElementById('view-modal').classList.add('hidden'); 
    stopViewVideo(); openModal(id); 
});

const photoUrlInput = document.getElementById('event-photo-url');
if(photoUrlInput) {
    photoUrlInput.addEventListener('input', (e) => {
        const val = e.target.value.trim();
        const previewBox = document.getElementById('photo-preview');
        const imgEl = previewBox.querySelector('img');
        if (val) { imgEl.src = getDirectImageUrl(val); previewBox.classList.remove('hidden'); } 
        else { previewBox.classList.add('hidden'); imgEl.src = ''; }
    });
    
    document.getElementById('btn-remove-photo').addEventListener('click', () => {
        triggerHaptic();
        document.getElementById('event-photo-url').value = '';
        document.getElementById('photo-preview').classList.add('hidden');
        document.querySelector('#photo-preview img').src = '';
    });
}

// 同天行程提醒：建／編輯行程時，若選的日期區間已有其他行程，顯示提醒
function checkDateConflict() {
    const box = document.getElementById('event-date-conflict');
    if (!box) return;
    const s = document.getElementById('event-start-date').value;
    const e = document.getElementById('event-end-date').value || s;
    if (!s) { box.classList.add('hidden'); return; }
    const clash = events.filter(ev => {
        if (currentEditingId && ev.id === currentEditingId) return false;
        const es = ev.originalStart || ev.startDate;
        const ee = ev.endDate || es;
        return es <= e && ee >= s;
    });
    if (!clash.length) { box.classList.add('hidden'); return; }
    // v7.27：時間衝突——兩個行程都有寫開始／結束時間、且時段重疊才算衝突
    const stVal = document.getElementById('event-start-time').value;
    const enVal = document.getElementById('event-end-time').value;
    let timeWarn = '';
    if (stVal && enVal) {
        const tClash = clash.filter(ev => eventsOverlapTime({ startDate: s, endDate: e, startTime: stVal, endTime: enVal }, ev));
        if (tClash.length) {
            timeWarn = '<div class="font-bold mb-1 text-rose-700">⏰ 時間衝突：與 ' + tClash.map(ev => '「' + (ev.icon || '') + ev.title + '」').join('、') + ' 時間重疊，存檔時會再請你確認。</div>';
        }
    }
    box.classList.remove('hidden');
    box.innerHTML = timeWarn + '<div class="font-bold mb-1">⚠️ 這段時間已有 ' + clash.length + ' 個行程：</div>' + clash.map(ev => '<div class="truncate">• ' + ev.startDate + ((ev.endDate && ev.endDate !== ev.startDate) ? '～' + ev.endDate : '') + ' ' + (ev.icon || '') + ev.title + '</div>').join('');
}
function openModal(id = null) {
    document.getElementById('event-form').reset();
    document.getElementById('event-photo-url').value = '';
    document.getElementById('event-video-url').value = '';
    document.getElementById('photo-preview').classList.add('hidden');
    document.getElementById('event-file-url').value = '';
    document.getElementById('event-location').value = '';
    document.getElementById('event-map-url').value = '';
    document.getElementById('event-weather-loc').value = '';
    document.getElementById('event-start-time').value = '';
    document.getElementById('event-end-time').value = '';
    
    document.getElementById('event-is-wide').checked = false;

    checklistCheckbox.checked = false; checklistFields.classList.add('hidden'); checklistContainer.innerHTML = '';
    pollCheckbox.checked = false; pollFields.classList.add('hidden'); pollOptionsContainer.innerHTML = '';
    expenseCheckbox.checked = false; expenseFields.classList.add('hidden'); payersContainer.innerHTML = ''; sharersContainer.innerHTML = '';
    privateSettlementsContainer.innerHTML = ''; extraSharesContainer.innerHTML = '';

    currentEditingId = id;
    const authorSelect = document.getElementById('event-author');

    if (id) {
        document.getElementById('modal-title').innerText = '編輯活動';
        document.getElementById('btn-delete').classList.remove('hidden');
        const evt = events.find(e => e.id === id);
        if (evt) {
            authorSelect.innerHTML = getMemberOptions(evt.author, '請選擇建立者...');
            document.getElementById('event-title').value = evt.title || '';
            document.getElementById('event-icon').value = evt.icon || '';
            document.getElementById('event-start-date').value = evt.originalStart || evt.startDate;
            document.getElementById('event-end-date').value = evt.endDate || evt.startDate;
            if (evt.startTime) document.getElementById('event-start-time').value = evt.startTime;
            if (evt.endTime) document.getElementById('event-end-time').value = evt.endTime;
            document.getElementById('event-is-lunar-recurring').checked = evt.isLunarRecurring || false;
            document.querySelector(`input[name="event-color"][value="${evt.color}"]`).checked = true;
            
            if (evt.isWide) document.getElementById('event-is-wide').checked = true;

            if (evt.photoUrl) {
                document.getElementById('event-photo-url').value = evt.photoUrl;
                document.querySelector('#photo-preview img').src = getDirectImageUrl(evt.photoUrl);
                document.getElementById('photo-preview').classList.remove('hidden');
            }
            if (evt.videoUrl) document.getElementById('event-video-url').value = evt.videoUrl;
            if (evt.fileUrl) document.getElementById('event-file-url').value = evt.fileUrl;
            if (evt.location) document.getElementById('event-location').value = evt.location;
            if (evt.mapUrl) document.getElementById('event-map-url').value = evt.mapUrl;
            if (evt.weatherLoc) document.getElementById('event-weather-loc').value = evt.weatherLoc;
            if (evt.desc) document.getElementById('event-desc').value = evt.desc;
            
            if (evt.isChecklist && evt.checklist) {
                checklistCheckbox.checked = true; checklistFields.classList.remove('hidden');
                evt.checklist.forEach(item => addChecklistRow(item.text, item.assignee, item.done));
            }
            if (evt.isPoll && evt.pollOptions) {
                pollCheckbox.checked = true; pollFields.classList.remove('hidden');
                evt.pollOptions.forEach(o => addPollOptionRow(o.title));
            }
            if (evt.isExpense) {
                expenseCheckbox.checked = true; expenseFields.classList.remove('hidden');
                (evt.payers || []).forEach(p => addPayerRow(p.name, p.amount, p.note, p.items));
                (evt.sharers || []).forEach(s => addSharerRow(s.name, s.weight));
            }
            // v7.44：私下結算填表回填——有填表列用填表列；舊資料沒欄位就把備註認出的帶成列，存檔即轉填表
            getPrivateEntries(evt, parsePrivateSettlements(evt.desc || '')).forEach(en => addPrivateRow(en));
            (evt.extraShares || []).forEach(es => addExtraShareRow(es));
        }
    } else {
        document.getElementById('modal-title').innerText = '新增活動'; document.getElementById('btn-delete').classList.add('hidden');
        document.getElementById('event-start-date').value = getLocalYMD(currentDate);
        authorSelect.innerHTML = getMemberOptions('', '請選擇建立者...');
    }
    checkDateConflict();
    document.getElementById('event-modal').classList.remove('hidden');
}
function closeModal() { document.getElementById('event-modal').classList.add('hidden'); }

const twLocations = {
    // 常去地點（精確座標）
    "崑山國小":{lat:23.0068035,lng:120.2582346,elev:12},"圖書館總館":{lat:23.0244,lng:120.238,elev:23},"總圖":{lat:23.0244,lng:120.238,elev:23},
    "鈺鼎":{lat:23.0909537,lng:120.5116946,elev:306},"天艷宮":{lat:23.0831868,lng:120.5097292,elev:171},"小歇冰舖":{lat:23.07929,lng:120.48892,elev:81},
    "仙祖廟":{lat:23.33405,lng:120.50488,elev:357},"大凍山登山口":{lat:23.33478,lng:120.50051,elev:330},"關子嶺大凍山":{lat:23.33478,lng:120.50051,elev:330},
    "雲水山露營區":{lat:23.253989,lng:120.574372,elev:379},"雲水山社區露營區":{lat:23.253989,lng:120.574372,elev:379},"雲水山":{lat:23.253989,lng:120.574372,elev:379},
    "伊部落落露營區":{lat:22.8142827,lng:120.6358303,elev:150},"伊部落落":{lat:22.8142827,lng:120.6358303,elev:150},"伊部落露營區":{lat:22.8142827,lng:120.6358303,elev:150},"伊部落":{lat:22.8142827,lng:120.6358303,elev:150},
    "空島露營區":{lat:23.36925,lng:120.49586,elev:143},"空島":{lat:23.36925,lng:120.49586,elev:143},
    "田園小鎮":{lat:23.03097,lng:120.25134,elev:22},
    "現代原廠":{lat:23.03083,lng:120.22581,elev:10},"現代汽車原廠":{lat:23.03083,lng:120.22581,elev:10},
    // 地址寫法（行程地點若填完整地址，用路名／村里名對到精確座標）
    "西興村草嶺":{lat:23.253989,lng:120.574372,elev:379},"西興村":{lat:23.253989,lng:120.574372,elev:379},"草嶺9號":{lat:23.253989,lng:120.574372,elev:379},
    "三層村崎頭仔":{lat:23.36925,lng:120.49586,elev:143},"三層村":{lat:23.36925,lng:120.49586,elev:143},"崎頭仔":{lat:23.36925,lng:120.49586,elev:143},"崎頭仔7號":{lat:23.36925,lng:120.49586,elev:143},
    "青山村民族巷":{lat:22.8142827,lng:120.6358303,elev:150},"青山村":{lat:22.8142827,lng:120.6358303,elev:150},"民族巷":{lat:22.8142827,lng:120.6358303,elev:150},"民族巷111號":{lat:22.8142827,lng:120.6358303,elev:150},
    "中正路232號":{lat:23.03097,lng:120.25134,elev:22},"中正南路383號":{lat:23.03083,lng:120.22581,elev:10},
    // 台南行政區
    "永康區":{lat:23.0263249,lng:120.2570297,elev:17},"永康":{lat:23.0263249,lng:120.2570297,elev:17},
    "仁德區":{lat:22.972212,lng:120.25152,elev:13},"仁德":{lat:22.972212,lng:120.25152,elev:13},
    "關廟區":{lat:22.9623531,lng:120.3344937,elev:49},"關廟":{lat:22.9623531,lng:120.3344937,elev:49},
    "歸仁區":{lat:22.9671694,lng:120.293839,elev:29},"歸仁":{lat:22.9671694,lng:120.293839,elev:29},
    "龍崎區":{lat:22.9633399,lng:120.3647293,elev:98},"龍崎":{lat:22.9633399,lng:120.3647293,elev:98},
    // 鄉鎮
    "大埔鄉":{lat:23.2967692,lng:120.5937306,elev:250},"大埔":{lat:23.2967692,lng:120.5937306,elev:250},
    "南化區":{lat:23.0412513,lng:120.4776808,elev:102},"南化":{lat:23.0412513,lng:120.4776808,elev:102},
    "玉井區":{lat:23.1222269,lng:120.4574347,elev:56},"玉井":{lat:23.1222269,lng:120.4574347,elev:56},
    "白河區":{lat:23.351473,lng:120.4137451,elev:39},"白河":{lat:23.351473,lng:120.4137451,elev:39},
    // 縣市與景點
    "台北":{lat:25.033,lng:121.565,elev:8},"新北":{lat:25.011,lng:121.461,elev:15},"桃園":{lat:24.993,lng:121.301,elev:115},"台中":{lat:24.147,lng:120.673,elev:89},"台南":{lat:22.999,lng:120.227,elev:28},
    "高雄":{lat:22.627,lng:120.301,elev:14},"基隆":{lat:25.127,lng:121.739,elev:10},"新竹":{lat:24.813,lng:120.967,elev:25},"苗栗":{lat:24.56,lng:120.821,elev:59},"彰化":{lat:24.075,lng:120.544,elev:20},
    "南投":{lat:23.903,lng:120.693,elev:90},"埔里":{lat:23.966,lng:120.966,elev:450},"雲林":{lat:23.709,lng:120.431,elev:30},"嘉義":{lat:23.48,lng:120.453,elev:44},"屏東":{lat:22.668,lng:120.486,elev:27},
    "恆春":{lat:22.002,lng:120.741,elev:24},"宜蘭":{lat:24.757,lng:121.753,elev:16},"花蓮":{lat:23.987,lng:121.601,elev:16},"台東":{lat:22.758,lng:121.144,elev:18},"澎湖":{lat:23.571,lng:119.579,elev:20},
    "金門":{lat:24.449,lng:118.377,elev:30},"馬祖":{lat:26.16,lng:119.94,elev:0},"阿里山":{lat:23.508,lng:120.801,elev:2196},"合歡山":{lat:24.143,lng:121.271,elev:3379},"墾丁":{lat:21.944,lng:120.796,elev:6},
    "日月潭":{lat:23.852,lng:120.925,elev:747},"清境":{lat:24.058,lng:121.156,elev:1601},"武陵":{lat:24.364,lng:121.314,elev:1921},"太平山":{lat:24.492,lng:121.536,elev:1859},"拉拉山":{lat:24.721,lng:121.422,elev:1750},
    "小琉球":{lat:22.343,lng:120.368,elev:38},"綠島":{lat:22.661,lng:121.488,elev:207},"蘭嶼":{lat:22.057,lng:121.532,elev:290}
};

// 地名比對：長地名優先（最具體的先配到），避免永遠配到最大範圍的縣市；同長度時字典順序在前者優先
const twLocationKeys = Object.keys(twLocations).sort((a, b) => b.length - a.length);

// v7.31：行程地點轉座標（海拔高度用；只用內建字典，不解析短連結）
// v7.34：字典每筆含內建 elev，回傳值一併帶回，海拔優先用內建值
function getEventCoords(evt) {
    const query = (evt.location && evt.location.trim()) || (evt.weatherLoc && evt.weatherLoc.trim()) || '';
    if (!query) return null;
    const key = twLocationKeys.find(k => query.includes(k));
    return key ? twLocations[key] : null;
}

// v7.31：海拔快取（localStorage，key 為四捨五入後的座標）
const ELEV_CACHE_KEY = 'fc_elev_cache';
function getElevCache() {
    try { return JSON.parse(localStorage.getItem(ELEV_CACHE_KEY) || '{}'); } catch (e) { return {}; }
}
function setElevCache(map) {
    try { localStorage.setItem(ELEV_CACHE_KEY, JSON.stringify(map)); } catch (e) {}
}
// 台灣範圍（後備 geocoding 只取落在台灣內的結果，避免私人地名被配到台灣以外）
const isInTaiwan = (lat, lng) => lat >= 22.0 && lat <= 25.3 && lng >= 119.9 && lng <= 122.0;

// 逐小時預報條：取行程當天 06:00–23:00 的每小時溫度、降雨機率與天氣圖示
function buildHourlyStrip(wData, dateStr) {
    if (!wData.hourly || !wData.hourly.time) return '';
    const blocks = [];
    for (let i = 0; i < wData.hourly.time.length; i++) {
        const t = wData.hourly.time[i];
        if (!t.startsWith(dateStr)) continue;
        const hh = parseInt(t.slice(11, 13), 10);
        if (hh < 6 || hh > 23) continue;
        const code = wData.hourly.weathercode[i];
        const icon = (weatherDescMap[code] || '☁️ 陰天').split(' ')[0];
        const temp = wData.hourly.temperature_2m[i] != null ? Math.round(wData.hourly.temperature_2m[i]) + '°' : '—';
        const rain = wData.hourly.precipitation_probability[i] != null ? wData.hourly.precipitation_probability[i] + '%' : '—';
        blocks.push('<div class="flex flex-col items-center bg-white/70 rounded-lg px-2 py-1.5 min-w-[52px] shrink-0"><span class="text-[11px] font-bold text-gray-700">' + hh + '時</span><span class="text-base leading-tight">' + icon + '</span><span class="text-xs font-bold text-gray-800">' + temp + '</span><span class="text-[10px] text-sky-600 font-bold">💧' + rain + '</span></div>');
    }
    if (!blocks.length) return '';
    return '<div class="w-full mt-2"><div class="text-[11px] font-bold text-gray-500 mb-1 text-left px-1">⏰ 逐小時預報（' + dateStr + '）</div><div class="flex gap-1.5 overflow-x-auto pb-1 px-1">' + blocks.join('') + '</div></div>';
}
// v7.44：私下結算收起區（私下小表 + extraShares 正式分攤 + 完整版結算），預設收起點開才看；資料優先填表列
function renderPrivateSettlementBox(evt, parsedDesc) {
    const box = document.getElementById('view-private-container');
    if (!box) return;
    const entries = getPrivateEntries(evt, parsedDesc);
    const extraShares = (evt.extraShares || []).filter(es => (parseFloat(es.amount) || 0) > 0 && es.payer && (es.sharers || []).length);
    if (!entries.length && !extraShares.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    const unpaidTotal = entries.filter(en => !en.paid).reduce((s, en) => s + en.amount, 0);
    let rows = '';
    entries.forEach(en => {
        rows += `<div class="flex items-center justify-between gap-2 bg-white p-2.5 rounded-xl border border-violet-100 shadow-sm ${en.paid ? 'opacity-55' : ''}">
            <div class="min-w-0">
                <div class="font-bold text-sm text-gray-800">${getMemberEmoji(en.from)} ${escapeHtmlText(en.from)} <span class="text-gray-400 font-normal">→</span> ${getMemberEmoji(en.to)} ${escapeHtmlText(en.to)}${en.paid ? ' <span class="text-[10px] bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded-full font-extrabold">已收</span>' : ''}</div>
                ${en.raw ? `<div class="text-[11px] text-gray-500 truncate">${escapeHtmlText(en.raw)}</div>` : ''}
            </div>
            <div class="font-extrabold text-violet-600 text-base shrink-0">$${Math.round(en.amount).toLocaleString('en-US')}</div>
        </div>`;
    });
    let extraHtml = '';
    if (extraShares.length) {
        extraHtml = `<div class="text-[11px] font-bold text-violet-800 mt-3 mb-1">🧾 正式分攤（併入完整版結算）</div>` + extraShares.map(es => {
            const amt = parseFloat(es.amount) || 0;
            const names = es.sharers || [];
            return `<div class="bg-white p-2.5 rounded-xl border border-violet-100 shadow-sm text-xs text-gray-700">
                <div class="flex justify-between"><span><strong>${escapeHtmlText(es.title || '分攤')}</strong> $${Math.round(amt).toLocaleString('en-US')}（${getMemberEmoji(es.payer)} ${escapeHtmlText(es.payer)} 先付）</span><span class="font-bold text-violet-600">每人 $${Math.round(amt / names.length).toLocaleString('en-US')}</span></div>
                <div class="text-[11px] text-gray-500 mt-0.5">${names.map(n => escapeHtmlText(n)).join('、')} 共 ${names.length} 人分攤</div>
            </div>`;
        }).join('');
    }
    const fullTx = balancesToTransactions(computeFullBalances(evt, entries));
    let fullHtml = `<div class="text-[11px] font-bold text-violet-800 mt-3 mb-1">⚖️ 完整版結算（公開代墊＋正式分攤＋私下未收，已收不計）</div>`;
    if (!fullTx.length) {
        fullHtml += `<div class="text-center text-sm text-gray-500 py-2">🎉 無須互相轉帳，帳目已平衡！</div>`;
    } else {
        fullHtml += fullTx.map(t => `<div class="flex items-center justify-between bg-white p-2.5 rounded-xl border border-violet-100 shadow-sm">
            <div class="flex flex-col"><span class="font-bold text-sm text-gray-800">${getMemberEmoji(t.from)} ${escapeHtmlText(t.from)}</span>
            <span class="text-xs text-gray-500 mt-0.5">應轉給 <strong class="text-gray-700">${getMemberEmoji(t.to)} ${escapeHtmlText(t.to)}</strong></span></div>
            <div class="font-extrabold text-violet-600 text-base">$${t.amount.toLocaleString('en-US')}</div></div>`).join('');
    }
    box.innerHTML = `
        <button type="button" id="view-private-toggle" class="w-full flex items-center justify-between font-bold text-xs text-violet-800">
            <span><i class="fas fa-lock"></i> 私下結算${entries.length ? `（${entries.length} 筆，未收 $${Math.round(unpaidTotal).toLocaleString('en-US')}）` : ''}</span>
            <span id="view-private-toggle-label" class="text-[10px] bg-violet-200/70 text-violet-900 px-2 py-0.5 rounded-full">點開查看</span>
        </button>
        <div id="view-private-body" class="hidden space-y-1.5 mt-2">${rows}${extraHtml}${fullHtml}</div>`;
    box.classList.remove('hidden');
    const toggle = document.getElementById('view-private-toggle');
    if (toggle) toggle.addEventListener('click', () => {
        const body = document.getElementById('view-private-body');
        const label = document.getElementById('view-private-toggle-label');
        const opening = body.classList.contains('hidden');
        body.classList.toggle('hidden', !opening);
        if (label) label.textContent = opening ? '收起' : '點開查看';
    });
}
function openViewModal(id) {
    const evt = events.find(e => e.id === id);
    if (!evt) return;
    currentViewingId = id;
    document.getElementById('view-modal-header').className = `h-20 w-full ${evt.color}`;
    document.getElementById('view-title').innerText = (evt.icon ? evt.icon + ' ' : '') + evt.title;
    let viewDateText = evt.startDate === evt.endDate ? evt.startDate : `${evt.startDate} ~ ${evt.endDate}`;
    if (evt.startTime) viewDateText += ' ' + evt.startTime + (evt.endTime ? '～' + evt.endTime : '');
    document.getElementById('view-date').innerText = viewDateText;

    // v7.27：時間衝突提醒
    const viewConfBox = document.getElementById('view-conflict-box');
    const viewConflicts = findTimeConflicts(evt, evt.id);
    if (viewConfBox) {
        if (viewConflicts.length) {
            viewConfBox.classList.remove('hidden');
            viewConfBox.innerHTML = `<div class="p-3 bg-rose-50 border border-rose-300 rounded-xl text-sm text-rose-800"><div class="font-bold">⚠️ 時間衝突：與以下行程重疊</div>` + viewConflicts.map(c => `<div class="truncate">• ${c.startDate}${c.startTime ? ' ' + c.startTime + (c.endTime ? '～' + c.endTime : '') : ''} ${(c.icon || '')}${c.title}</div>`).join('') + `</div>`;
        } else {
            viewConfBox.classList.add('hidden');
            viewConfBox.innerHTML = '';
        }
    }
    
    // === 加入發起人的 Emoji ===
    document.getElementById('view-author').innerHTML = `建立者：${getMemberEmoji(evt.author)} ${evt.author}`;

    // v7.43：詳細備註自動認私下結算——公開備註只顯示非私下段，私下結算整理成小表預設收起
    const parsedDesc = parsePrivateSettlements(evt.desc || '');
    const dBox = document.getElementById('view-desc-container');
    if (parsedDesc.publicText) { dBox.classList.remove('hidden'); document.getElementById('view-desc').innerText = parsedDesc.publicText; } else { dBox.classList.add('hidden'); }
    renderPrivateSettlementBox(evt, parsedDesc);

    const pBox = document.getElementById('view-photo-container');
    if (evt.photoUrl) { pBox.classList.remove('hidden'); document.getElementById('view-photo').src = getDirectImageUrl(evt.photoUrl); } else pBox.classList.add('hidden');

    const vBox = document.getElementById('view-video-container');
    const vIframe = document.getElementById('view-video-iframe');
    const vElement = document.getElementById('view-video-element');
    
    if (evt.videoUrl) {
        let url = evt.videoUrl.trim(); 
        vIframe.classList.add('hidden'); 
        vElement.classList.add('hidden');
        
        vBox.style.cssText = "width: 100%; aspect-ratio: 16/9; background: #000; border-radius: 0.75rem; overflow: margin-top: 0.75rem; position: relative;";
        vIframe.style.cssText = "position: absolute; top: 0; left: 0; width: 100%; height: 100%; border: none;";
        vIframe.setAttribute('allow', 'autoplay; fullscreen; picture-in-picture');
        vIframe.setAttribute('allowfullscreen', 'true');
        vElement.style.cssText = "position: absolute; top: 0; left: 0; width: 100%; height: 100%; object-fit: contain; outline: none;";
        vElement.setAttribute('controls', 'true');
        
        let ytId = '';
        if (url.includes('youtube.com/watch?v=')) {
            ytId = new URL(url).searchParams.get('v');
        } else if (url.includes('youtu.be/')) {
            ytId = url.split('youtu.be/')[1].split('?')[0];
        } else if (url.includes('youtube.com/shorts/')) {
            ytId = url.split('youtube.com/shorts/')[1].split('?')[0];
            vBox.style.cssText = "width: 100%; max-width: 320px; aspect-ratio: 9/16; background: #000; border-radius: 0.75rem; overflow: hidden; margin: 0.75rem auto; position: relative;";
        }

        if (ytId) {
            vIframe.src = `https://www.youtube.com/embed/${ytId}?rel=0&playsinline=1`;
            vIframe.classList.remove('hidden');
        } else if (url.includes('drive.google.com')) {
            let fileId = '';
            if (url.includes('/d/')) fileId = url.split('/d/')[1].split('/')[0];
            else if (url.includes('id=')) fileId = new URL(url).searchParams.get('id');
            if (fileId) { vIframe.src = `https://drive.google.com/file/d/${fileId}/preview`; vIframe.classList.remove('hidden'); } 
            else { vIframe.src = url; vIframe.classList.remove('hidden'); }
        } else {
            vElement.src = url; 
            vElement.classList.remove('hidden');
        }
        vBox.classList.remove('hidden');
    } else { 
        vBox.classList.add('hidden'); 
        vIframe.src = ''; 
        vElement.src = '';
        vBox.style.cssText = "";
    }

    const fBox = document.getElementById('view-file-container');
    if (evt.fileUrl) { fBox.classList.remove('hidden'); document.getElementById('view-file-link').href = evt.fileUrl; } else fBox.classList.add('hidden');

    const mMapBox = document.getElementById('view-map-container');
    const mMapLink = document.getElementById('view-map-link');
    const mLocText = document.getElementById('view-location-text');
    
    let weatherBox = document.getElementById('view-weather-box');
    if (!weatherBox) {
        weatherBox = document.createElement('div');
        weatherBox.id = 'view-weather-box';
        mMapBox.appendChild(weatherBox);
    }
    weatherBox.classList.add('hidden');
    weatherBox.className = 'w-full py-2.5 bg-sky-50 text-sky-800 rounded-xl font-extrabold text-sm flex items-center justify-center gap-2 shadow-sm mt-2 px-2 text-center transition-all';
    let hourlyBox = document.getElementById('view-hourly-box');
    if (!hourlyBox) {
        hourlyBox = document.createElement('div');
        hourlyBox.id = 'view-hourly-box';
        mMapBox.appendChild(hourlyBox);
    }
    hourlyBox.classList.add('hidden');
    hourlyBox.innerHTML = '';

    // v7.27：天氣異動提醒標示區
    let wxAlertBox = document.getElementById('view-weather-alert-box');
    if (!wxAlertBox) {
        wxAlertBox = document.createElement('div');
        wxAlertBox.id = 'view-weather-alert-box';
        mMapBox.appendChild(wxAlertBox);
    }
    wxAlertBox.classList.add('hidden');
    wxAlertBox.innerHTML = '';

    // v7.31：海拔高度欄位（共用 getEventCoords；對不到座標就不顯示）
    // v7.33：移至天氣區正下方，緊貼天氣顯示
    let elevBox = document.getElementById('view-elev-box');
    if (!elevBox) {
        elevBox = document.createElement('div');
        elevBox.id = 'view-elev-box';
        elevBox.className = 'w-full py-2 bg-stone-50 text-stone-600 rounded-xl font-bold text-xs flex items-center justify-center gap-2 mt-2';
        weatherBox.after(elevBox);
    }
    elevBox.classList.add('hidden');

    if (evt.mapUrl || evt.location) {
        mLocText.innerText = evt.location || '點擊開啟地圖導航';
        mMapLink.href = evt.mapUrl || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(evt.location)}`;
        mMapBox.classList.remove('hidden');

        // v7.34：海拔優先用字典內建值，立刻顯示；查不到才走 API 備援（只用內建字典座標；mapUrl 短連結不解析）
        const evtCoords = getEventCoords(evt);
        if (evtCoords) {
            if (evtCoords.elev != null) {
                elevBox.innerHTML = `<i class="fas fa-mountain"></i> 海拔約 ${evtCoords.elev} 公尺`;
                elevBox.classList.remove('hidden');
            } else {
                const elevKey = `${evtCoords.lat.toFixed(4)},${evtCoords.lng.toFixed(4)}`;
                const elevCache = getElevCache();
                if (elevCache[elevKey] != null) {
                    elevBox.innerHTML = `<i class="fas fa-mountain"></i> 海拔約 ${elevCache[elevKey]} 公尺`;
                    elevBox.classList.remove('hidden');
                } else {
                    const elevCtrl = new AbortController();
                    const elevTimer = setTimeout(() => elevCtrl.abort(), 5000);
                    fetch(`https://api.opentopodata.org/v1/srtm90m?locations=${evtCoords.lat},${evtCoords.lng}`, { signal: elevCtrl.signal })
                        .then(r => r.json())
                        .then(d => {
                            clearTimeout(elevTimer);
                            const elev = d && d.results && d.results[0] && d.results[0].elevation;
                            if (typeof elev === 'number') {
                                const elevM = Math.round(elev);
                                const c = getElevCache(); c[elevKey] = elevM; setElevCache(c);
                                if (currentViewingId === evt.id) {
                                    elevBox.innerHTML = `<i class="fas fa-mountain"></i> 海拔約 ${elevM} 公尺`;
                                    elevBox.classList.remove('hidden');
                                }
                            }
                        })
                        .catch(() => { clearTimeout(elevTimer); });
                }
            }
        }

        if (evt.location && evt.startDate) {
            weatherBox.classList.remove('hidden');
            weatherBox.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 正在為您查詢當地氣象...';
            
            // 氣象查詢優先順序：氣象地點欄位 → 內建台灣地名字典比對 → Open-Meteo geocoding API
            const weatherQuery = (evt.weatherLoc && evt.weatherLoc.trim()) || evt.location;
            const dictKey = twLocationKeys.find(k => weatherQuery.includes(k));
            const fetchForecast = (latitude, longitude, name) => fetch(`https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&daily=weathercode,temperature_2m_max,temperature_2m_min,apparent_temperature_max,precipitation_probability_max&hourly=temperature_2m,precipitation_probability,weathercode&timezone=Asia%2FTaipei&forecast_days=16&past_days=7`)
                .then(r => r.json())
                .then(wData => ({ wData, locName: name }));
            const cacheKey = weatherQuery;
            const cachedWx = weatherCache[cacheKey];
            const geoPromise = (cachedWx && Date.now() - cachedWx.at < WEATHER_CACHE_TTL)
                ? Promise.resolve({ wData: cachedWx.wData, locName: cachedWx.locName })
                : (dictKey
                    ? fetchForecast(twLocations[dictKey].lat, twLocations[dictKey].lng, dictKey)
                    : fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(weatherQuery)}&count=5&language=zh`)
                        .then(r => r.json())
                        .then(geo => {
                            const hit = (geo.results || []).find(r => isInTaiwan(r.latitude, r.longitude));
                            if(hit) {
                                const { latitude, longitude, name } = hit;
                                return fetchForecast(latitude, longitude, name);
                            }
                            throw new Error('找不到地點');
                        }))
                  .then(res => { weatherCache[cacheKey] = { wData: res.wData, locName: res.locName, at: Date.now() }; return res; });
            geoPromise
                .then(({ wData, locName }) => {
                    const idx = wData.daily.time.indexOf(evt.startDate);
                    if (idx !== -1 && wData.daily.temperature_2m_max[idx] !== null) {
                        const wCode = wData.daily.weathercode[idx];
                        const desc = weatherDescMap[wCode] || '☁️ 未知';
                        const isRainy = [51,53,55,61,63,65,80,81,82,95].includes(wCode);
                        const max = Math.round(wData.daily.temperature_2m_max[idx]);
                        const min = Math.round(wData.daily.temperature_2m_min[idx]);
                        const feels = wData.daily.apparent_temperature_max[idx] != null ? Math.round(wData.daily.apparent_temperature_max[idx]) : null;
                        const rain = wData.daily.precipitation_probability_max[idx] != null ? wData.daily.precipitation_probability_max[idx] : null;
                        const weatherLine = `${desc} | ${min}~${max}°C${feels !== null ? ' 體感' + feels + '°' : ''}${rain !== null ? ' 💧' + rain + '%' : ''}`;
                        let weatherTips = isRainy ? "預計有雨，記得帶傘或雨棚！" : "天氣不錯喔！";

                        let localAlert = null;
                        for (const city in activeCWAAlerts) {
                            if ((evt.location && evt.location.includes(city)) || locName.includes(city)) {
                                localAlert = activeCWAAlerts[city]; 
                                break;
                            }
                        }

                        const todayS = getLocalYMD(new Date());
                        const tObj = new Date(); tObj.setDate(tObj.getDate() + 1);
                        const tomorrowS = getLocalYMD(tObj);
                        const isTodayOrTomorrow = (evt.startDate === todayS || evt.startDate === tomorrowS);

                        if (localAlert && isTodayOrTomorrow) {
                            weatherBox.className = 'w-full py-2.5 bg-rose-100 text-rose-900 rounded-xl font-extrabold text-sm flex items-center justify-center gap-2 shadow-md mt-2 px-2 text-center ring-2 ring-rose-500 animate-pulse transition-all';
                            weatherBox.innerHTML = `
                                <div class="flex flex-col items-center">
                                    <div class="flex items-center gap-1.5 text-rose-700 font-black"><i class="fas fa-exclamation-triangle text-base"></i> 氣象署特報生效中</div>
                                    <div class="text-base mt-0.5">${weatherLine}</div>
                                    <div class="bg-rose-600 text-white text-[11px] px-2.5 py-0.5 rounded-full mt-1 animate-bounce shadow-sm">${localAlert}</div>
                                </div>
                            `;
                        } else if (isRainy) {
                            weatherBox.className = 'w-full py-2.5 bg-indigo-100 text-indigo-900 rounded-xl font-extrabold text-sm flex items-center justify-center gap-2 shadow-md mt-2 px-2 text-center ring-2 ring-indigo-400 animate-pulse transition-all';
                            weatherBox.innerHTML = `
                                <div class="flex flex-col items-center">
                                    <div class="flex items-center gap-1.5"><i class="fas fa-map-marker-alt"></i> 成功定位 [${locName}]</div>
                                    <div class="text-base mt-0.5">${weatherLine}</div>
                                    <div class="text-[11px] opacity-80 mt-0.5">${weatherTips}</div>
                                </div>
                            `;
                        } else {
                            weatherBox.className = 'w-full py-2.5 bg-sky-50 text-sky-800 rounded-xl font-extrabold text-sm flex items-center justify-center gap-2 shadow-sm mt-2 px-2 text-center transition-all';
                            weatherBox.innerHTML = `
                                <div class="flex flex-col items-center">
                                    <div class="flex items-center gap-1.5"><i class="fas fa-map-marker-alt"></i> 成功定位 [${locName}]</div>
                                    <div class="text-base mt-0.5">${weatherLine}</div>
                                    <div class="text-[11px] opacity-80 mt-0.5">${weatherTips}</div>
                                </div>
                            `;
                        }
                        // v7.27：天氣異動提醒——降雨機率比上次高出 30 個百分點以上、或突破 50% 就標示
                        if (rain !== null) {
                            checkWeatherChange(evt, rain);
                            const wxA = weatherAlerts[evt.id];
                            if (wxA) {
                                wxAlertBox.className = 'w-full py-2 bg-rose-500 text-white rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 mt-2 shadow-sm px-2 text-center';
                                wxAlertBox.innerHTML = `⚠️ 天氣異動：降雨機率由 ${wxA.prev}% 升至 ${wxA.curr}%`;
                                wxAlertBox.classList.remove('hidden');
                            }
                        }

                        // 逐小時預報：行程當天 06:00–23:00
                        const hourlyHtml = buildHourlyStrip(wData, evt.startDate);
                        if (hourlyHtml) {
                            hourlyBox.innerHTML = hourlyHtml;
                            hourlyBox.classList.remove('hidden');
                        }
                    } else {
                        const tDate = new Date(evt.startDate);
                        const nDate = new Date();
                        const diff = Math.ceil((tDate - nDate) / (1000 * 60 * 60 * 24));
                        if (diff > 14) {
                            weatherBox.innerHTML = `<i class="fas fa-calendar-check text-sky-600"></i> 已定位 [${locName}]：預報僅支援14天內，快出發時再來看！`;
                        } else if (diff < -7) {
                            weatherBox.innerHTML = `<i class="fas fa-history text-sky-600"></i> 已定位 [${locName}]：這是過去的行程囉。`;
                        } else {
                            weatherBox.innerHTML = `<i class="fas fa-info-circle text-sky-600"></i> 已定位 [${locName}]：當日無氣象資料。`;
                        }
                    }
                })
                .catch(() => {
                    weatherBox.innerHTML = `<i class="fas fa-search-location text-amber-600"></i> 氣象站查無此地點，請在「氣象地點」欄位填縣市區（如：南投）`;
                    weatherBox.className = 'w-full py-2.5 bg-amber-50 text-amber-800 rounded-xl font-extrabold text-xs flex items-center justify-center gap-2 shadow-sm mt-2 px-2 text-center';
                });
        }
    } else { 
        mMapBox.classList.add('hidden'); 
    }

    const checkContainer = document.getElementById('view-checklist-container');
    const checkItems = document.getElementById('view-checklist-items');
    const checkProgress = document.getElementById('view-checklist-progress');
    if (evt.isChecklist && evt.checklist && evt.checklist.length > 0) {
        checkItems.innerHTML = ''; let doneCount = 0;
        evt.checklist.forEach((item, idx) => {
            if (item.done) doneCount++;
            const row = document.createElement('label');
            row.className = 'flex items-center justify-between bg-white p-2 rounded-xl border cursor-pointer';
            // === 加入任務負責人的 Emoji ===
            row.innerHTML = `
                <div class="flex items-center gap-2">
                    <input type="checkbox" ${item.done ? 'checked' : ''} class="w-4 h-4 text-emerald-600 rounded cursor-pointer">
                    <span class="${item.done ? 'line-through text-gray-400' : 'text-gray-700 font-bold'}">${item.text}</span>
                </div>
                <span class="text-[10px] bg-warm-50 text-warm-700 px-2 py-0.5 rounded-full font-bold flex items-center gap-1">${getMemberEmoji(item.assignee)} ${item.assignee || '未認領'}</span>
            `;
            row.querySelector('input').addEventListener('change', async (e) => {
                const cur = events.find(x => x.id === evt.id) || evt;
                let updatedChecklist = cur.checklist.map(it => ({ ...it }));
                updatedChecklist[idx].done = e.target.checked;
                await ghUpdateEvent(evt.id, { checklist: updatedChecklist });
                
                const newDoneCount = updatedChecklist.filter(i => i.done).length;
                if (newDoneCount === updatedChecklist.length && window.confetti) {
                    confetti({ particleCount: 150, spread: 80, origin: { y: 0.6 }, zIndex: 9999 });
                }
            });
            checkItems.appendChild(row);
        });
        checkProgress.innerText = `${doneCount}/${evt.checklist.length}`; checkContainer.classList.remove('hidden');
    } else { checkContainer.classList.add('hidden'); }

    const pollContainer = document.getElementById('view-poll-container');
    const pollOptionsEl = document.getElementById('view-poll-options');
    const voterSelect = document.getElementById('poll-voter-select');
    const finalizeBtn = document.getElementById('btn-finalize-poll');
    const votedMembersBanner = document.getElementById('voted-members-banner');

    if (evt.isPoll && evt.pollOptions && evt.pollOptions.length > 0) {
        pollOptionsEl.innerHTML = '';
        let allVotedMembersSet = new Set();
        evt.pollOptions.forEach(opt => opt.voters.forEach(name => allVotedMembersSet.add(name)));
        const allVotedMembersArr = Array.from(allVotedMembersSet);

        voterSelect.innerHTML = '<option value="" disabled selected>請選擇您是哪位成員...</option>';
        familyMembers.forEach(m => {
            const hasVoted = allVotedMembersArr.includes(m.name);
            const opt = document.createElement('option');
            opt.value = m.name;
            // Emoji 同步
            if (hasVoted) { opt.disabled = true; opt.textContent = `${m.emoji} ${m.name} (已投票)`; } else opt.textContent = `${m.emoji} ${m.name}`;
            voterSelect.appendChild(opt);
        });

        // === 投票成員加入 Emoji ===
        const votedWithEmoji = allVotedMembersArr.map(name => `${getMemberEmoji(name)}${name}`);
        votedMembersBanner.innerHTML = allVotedMembersArr.length > 0 ? `<i class="fas fa-check-circle text-emerald-600 mr-1"></i> 已投票：<strong>${votedWithEmoji.join(', ')}</strong>` : `<i class="far fa-clock text-indigo-500 mr-1"></i> 尚無成員投票`;

        let maxVotes = -1; evt.pollOptions.forEach(opt => { if (opt.voters.length > maxVotes) maxVotes = opt.voters.length; });

        evt.pollOptions.forEach((opt, idx) => {
            const row = document.createElement('div');
            row.className = 'bg-white p-2.5 rounded-xl border flex flex-col gap-1.5 shadow-sm';
            const isWinner = maxVotes > 0 && opt.voters.length === maxVotes;
            row.innerHTML = `
                <div class="flex justify-between items-center">
                    <span class="font-bold text-gray-800 flex items-center gap-1.5">${opt.title} ${isWinner ? '<span class="text-[10px] bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded-full font-extrabold">👑 最高票</span>' : ''}</span>
                    <button class="px-3 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-600 rounded-lg text-xs font-bold transition-all active:scale-95 shadow-sm">投一票 (${opt.voters.length} 票)</button>
                </div>`;
            row.querySelector('button').addEventListener('click', async () => {
                const currentVoter = voterSelect.value;
                if (!currentVoter) return alert('請先在上方選擇您是哪位成員！');
                const cur = events.find(e => e.id === evt.id) || evt;
                let updated = cur.pollOptions.map(o => ({ title: o.title, voters: [...o.voters] }));
                updated.forEach(o => o.voters = o.voters.filter(n => n !== currentVoter));
                updated[idx].voters.push(currentVoter);
                await ghUpdateEvent(evt.id, { pollOptions: updated });
            });
            pollOptionsEl.appendChild(row);
        });

        finalizeBtn.onclick = async () => {
            const cur = events.find(e => e.id === evt.id) || evt;
            const winnerOpt = cur.pollOptions.reduce((prev, curr) => (curr.voters.length > prev.voters.length) ? curr : prev);
            if (!winnerOpt || winnerOpt.voters.length === 0) return alert('目前還沒有人投票喔！');
            if (confirm(`【家族投票總結報告】\n\n🎯 最高票勝出選項：${winnerOpt.title}\n📊 獲得票數：${winnerOpt.voters.length} 票\n\n確定要將此結果拍板定案為正式行程標題嗎？`)) {
                await ghUpdateEvent(evt.id, { title: winnerOpt.title, isPoll: false });
                alert('🎉 已成功將最高票拍板定案！'); 
                document.getElementById('view-modal').classList.add('hidden');
                if (window.confetti) confetti({ particleCount: 200, spread: 100, origin: { y: 0.5 }, zIndex: 9999 });
            }
        };
        pollContainer.classList.remove('hidden');
    } else pollContainer.classList.add('hidden');

    const expenseContainer = document.getElementById('view-expense-container');
    const expenseDetails = document.getElementById('view-expense-details');
    if (evt.isExpense && evt.payers && evt.payers.length > 0) {
        // v7.43：公開版結算維持原算法（不含私下結算與 extraShares，完整版在私下收起區）
        const publicResult = computePublicBalances(evt);
        let totalExpense = publicResult.totalExpense;
        let transactions = balancesToTransactions(publicResult.balances);

        let detailsHtml = `<div class="mb-3 space-y-1.5 bg-white/60 p-2.5 rounded-xl border border-amber-200/60 shadow-sm">
                            <div class="text-[11px] font-bold text-amber-800 mb-1 flex items-center gap-1"><i class="fas fa-clipboard-list"></i> 代墊明細紀錄：</div>`;
        evt.payers.forEach(p => {
            // === v7.35：有品項明細就列品項（單價 × 數量＝小計），舊格式能解析也列；解析失敗才顯示原本備註 ===
            const storedItems = (Array.isArray(p.items) && p.items.length) ? p.items : null;
            const parsedItems = storedItems ? null : parseLegacyPayerItems(p.note, p.amount);
            const showItems = storedItems || (parsedItems && parsedItems.length > 1 ? parsedItems : null);
            // === 代墊紀錄加入 Emoji ===
            detailsHtml += `<div class="flex justify-between items-center text-xs">
                                <span class="text-gray-700"><strong>${getMemberEmoji(p.name)} ${p.name}</strong> 墊付${(!showItems && p.note) ? '：「<span class="text-amber-700 font-medium">'+p.note+'</span>」' : ''}</span>
                                <span class="font-bold text-amber-700">$${p.amount}</span>
                            </div>`;
            if (showItems) {
                showItems.forEach(it => {
                    const price = parseFloat(it.price) || 0;
                    const qty = parseFloat(it.qty) || 0;
                    detailsHtml += `<div class="flex justify-between items-center text-[11px] text-gray-500 pl-6">
                                        <span>${it.item || '未命名'}　$${price.toLocaleString('en-US')} × ${qty}</span>
                                        <span class="font-bold text-amber-700">$${Math.round(price * qty).toLocaleString('en-US')}</span>
                                    </div>`;
                });
            }
        });
        detailsHtml += `</div>`;

        let html = detailsHtml + `<div class="font-bold border-b border-amber-200 pb-2 mb-2 flex justify-between items-center">
                        <span>總計產生支出：$${Math.round(totalExpense).toLocaleString()}</span>
                        <span class="text-[10px] bg-amber-200/70 text-amber-900 px-2 py-0.5 rounded-full"><i class="fas fa-balance-scale"></i> 互抵結算</span>
                    </div>
                    <div class="space-y-2">`;
                    
        if (transactions.length === 0) {
            html += `<div class="text-center text-sm text-gray-500 py-3">🎉 無須互相轉帳，帳目已完美平衡！</div>`;
        } else {
            transactions.forEach(t => {
                // === 轉帳結算加入 Emoji ===
                html += `
                    <div class="flex items-center justify-between bg-white p-3 rounded-xl border border-amber-100 shadow-sm">
                        <div class="flex flex-col">
                            <span class="font-bold text-sm text-gray-800">${getMemberEmoji(t.from)} ${t.from}</span>
                            <span class="text-xs text-gray-500 mt-0.5">應轉給 <strong class="text-gray-700">${getMemberEmoji(t.to)} ${t.to}</strong></span>
                        </div>
                        <div class="font-extrabold text-amber-600 text-base">
                            $${t.amount.toLocaleString()}
                        </div>
                    </div>`;
            });
        }
        html += `</div>`;
        
        expenseDetails.innerHTML = html; 
        expenseContainer.classList.remove('hidden');
    } else {
        expenseContainer.classList.add('hidden');
    }

    document.getElementById('view-modal').classList.add('hidden'); document.getElementById('view-modal').classList.remove('hidden');
}

// === 新增功能：家族足跡地圖 ===
let footprintMap = null;
let mapMarkersLayer = null;

document.getElementById('btn-open-map').addEventListener('click', () => {
    triggerHaptic();
    document.getElementById('map-modal').classList.remove('hidden');
    renderFootprintMap();
    if (window.innerWidth < 768 && !document.getElementById('sidebar').classList.contains('-translate-x-full')) {
        toggleSidebar(); // 手機版開啟地圖時收起側邊欄
    }
});

document.getElementById('btn-close-map').addEventListener('click', () => {
    triggerHaptic();
    document.getElementById('map-modal').classList.add('hidden');
});

function renderFootprintMap() {
    if (!footprintMap) {
        // 初始化 Leaflet 地圖，預設視角為台灣中心
        footprintMap = L.map('map-container').setView([23.7, 120.9], 7);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '© OpenStreetMap contributors',
            maxZoom: 18
        }).addTo(footprintMap);
        mapMarkersLayer = L.markerClusterGroup().addTo(footprintMap);
    }
    
    // 清除舊標記
    mapMarkersLayer.clearLayers();
    
    // 解決 Modal 動畫導致地圖大小計算錯誤的問題
    setTimeout(() => { footprintMap.invalidateSize(); }, 300);

    // 建立簡易快取，避免重複請求 Open-Meteo
    if (!window.geocache) window.geocache = {};

    events.forEach(evt => {
        if (!evt.location) return;

        let locCoords = null;
        // 1. 先從內建字典尋找
        const matchKey = twLocationKeys.find(k => evt.location.includes(k));
        if (matchKey) {
            locCoords = twLocations[matchKey];
        }

        if (locCoords) {
            addMarkerToMap(locCoords, evt);
        } else {
            // 2. 找不到的話，看快取有沒有
            if (window.geocache[evt.location]) {
                addMarkerToMap(window.geocache[evt.location], evt);
            } else {
                // 3. 真的沒有才呼叫 API (背景默默執行)
                fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(evt.location)}&count=5&language=zh`)
                .then(r => r.json())
                .then(data => {
                    const hit = (data.results || []).find(r => isInTaiwan(r.latitude, r.longitude));
                    if (hit) {
                        const l = { lat: hit.latitude, lng: hit.longitude };
                        window.geocache[evt.location] = l;
                        addMarkerToMap(l, evt);
                    }
                    // 台灣範圍內找不到就不放圖釘，避免標到錯誤的地方
                }).catch(() => {}); // 找不到或斷線就算了
            }
        }
    });
}

function addMarkerToMap(coords, evt) {
    // 建立圖釘
    const marker = L.marker([coords.lat, coords.lng]).addTo(mapMarkersLayer);
    
    // 彈出視窗內容
    let imgHtml = '';
    if (evt.photoUrl) {
        imgHtml = `<img src="${getDirectImageUrl(evt.photoUrl)}" class="w-full h-24 object-cover rounded mt-2 mb-2 shadow-sm">`;
    }
    
    const popupContent = `
        <div class="text-center w-48 font-sans">
            <div class="font-extrabold text-sm text-gray-800">${evt.icon || ''} ${evt.title}</div>
            <div class="text-[10px] text-gray-500 font-bold mb-1">${evt.startDate}</div>
            ${imgHtml}
            <button class="w-full bg-emerald-500 text-white text-xs font-bold py-1.5 rounded mt-1 shadow-sm active:scale-95 transition-transform" 
                onclick="document.getElementById('map-modal').classList.add('hidden'); openViewModal('${evt.id}')">
                查看行程
            </button>
        </div>
    `;
    marker.bindPopup(popupContent);
}
// ===================================

document.getElementById('event-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    triggerHaptic();
    const titleVal = document.getElementById('event-title').value.trim();
    if (!titleVal) return alert('請輸入活動名稱！');

    const isRecurring = document.getElementById('event-is-lunar-recurring').checked;
    let lMonth = null, lDay = null; const startVal = document.getElementById('event-start-date').value;
    if (isRecurring && startVal) {
        const [y, m, d] = startVal.split('-').map(Number);
        const lunar = Solar.fromYmd(y, m, d).getLunar();
        lMonth = lunar.getMonth(); lDay = lunar.getDay();
    }

    let checklistArr = [];
    if (checklistCheckbox.checked) {
        document.querySelectorAll('.checklist-row').forEach(row => {
            const text = row.querySelector('.checklist-text').value.trim();
            const assignee = row.querySelector('.checklist-assignee').value.trim();
            const done = row.dataset.done === 'true';
            if (text) checklistArr.push({ text, assignee, done });
        });
    }

    let pollOpts = [];
    if (pollCheckbox.checked) {
        const existing = events.find(ev => ev.id === currentEditingId);
        document.querySelectorAll('.poll-row').forEach((row, idx) => {
            const t = row.querySelector('.poll-option-title').value.trim();
            if (t) {
                let voters = (existing && existing.pollOptions && existing.pollOptions[idx] && existing.pollOptions[idx].title === t) ? existing.pollOptions[idx].voters : [];
                pollOpts.push({ title: t, voters: voters });
            }
        });
    }

    let payersArr = []; let sharersArr = [];
    if (expenseCheckbox.checked) {
        document.querySelectorAll('.payer-card').forEach(card => {
            const name = card.querySelector('.payer-name').value.trim();
            const items = [];
            let amount = 0;
            card.querySelectorAll('.payer-item-row').forEach(row => {
                const item = row.querySelector('.item-name').value.trim();
                const price = parseFloat(row.querySelector('.item-price').value) || 0;
                const qty = parseFloat(row.querySelector('.item-qty').value) || 0;
                if (item || price > 0) { items.push({ item: item, price: price, qty: qty }); amount += price * qty; }
            });
            amount = Math.round(amount * 100) / 100;
            const note = card.dataset.note || '';
            if (name && amount > 0) payersArr.push({ name: name, amount: amount, note: note, items: items });
        });
        document.querySelectorAll('.sharer-row').forEach(row => {
            const name = row.querySelector('.sharer-name').value.trim(); const weight = parseFloat(row.querySelector('.sharer-weight').value) || 1;
            if (name) sharersArr.push({ name, weight });
        });
    }

    const isWideChecked = document.getElementById('event-is-wide').checked;

    // v7.27：時間衝突提醒——存檔前再確認一次
    const startTimeVal = document.getElementById('event-start-time').value;
    const endTimeVal = document.getElementById('event-end-time').value;
    const timeConflicts = findTimeConflicts({ startDate: startVal, endDate: document.getElementById('event-end-date').value || startVal, startTime: startTimeVal, endTime: endTimeVal }, currentEditingId);
    if (timeConflicts.length) {
        const names = timeConflicts.map(ev => '「' + (ev.icon || '') + ev.title + '」' + (ev.startTime ? ' ' + ev.startTime + (ev.endTime ? '～' + ev.endTime : '') : '')).join('、');
        if (!confirm('⏰ 時間衝突提醒：\n這個行程與 ' + names + ' 時間重疊。\n\n確定仍要儲存嗎？')) return;
    }

    const eventData = {
        title: titleVal, icon: document.getElementById('event-icon').value,
        startDate: startVal, endDate: document.getElementById('event-end-date').value || startVal,
        startTime: startTimeVal, endTime: endTimeVal,
        isLunarRecurring: isRecurring, lunarMonth: lMonth, lunarDay: lDay,
        author: document.getElementById('event-author').value.trim() || '家族成員',
        color: document.querySelector('input[name="event-color"]:checked').value,
        photoUrl: document.getElementById('event-photo-url').value.trim(),
        videoUrl: document.getElementById('event-video-url').value.trim(), fileUrl: document.getElementById('event-file-url').value.trim(),
        location: document.getElementById('event-location').value.trim(), mapUrl: document.getElementById('event-map-url').value.trim(),
        weatherLoc: document.getElementById('event-weather-loc').value.trim(),
        desc: document.getElementById('event-desc').value.trim(),
        isChecklist: checklistCheckbox.checked && checklistArr.length > 0, checklist: checklistArr,
        isPoll: pollCheckbox.checked && pollOpts.length > 0, pollOptions: pollOpts,
        isExpense: expenseCheckbox.checked && payersArr.length > 0, payers: payersArr, sharers: sharersArr,
        privateSettlements: collectPrivateSettlements(), extraShares: collectExtraShares(),
        isWide: isWideChecked
    };

    // v7.41：寫檔改背景執行，記憶體已更新就立刻關視窗，不等 GitHub
    try {
        if (currentEditingId) { ghUpdateEvent(currentEditingId, eventData); }
        else { ghAddEvent(eventData); }
    } catch (err) { console.warn('活動儲存失敗', err); }
    closeModal();
});

document.getElementById('btn-delete').addEventListener('click', () => {
    if (currentEditingId && confirm('確定要刪除嗎？')) { ghDeleteEvent(currentEditingId); closeModal(); }
});

// === 家族專屬：固定吸附式電台播放器 ===
function initRadioPlayer() {
    if (document.getElementById('radio-widget')) return;

    let stations = [
        { name: "🎤 A-Lin 抒情金曲串燒 (YouTube)", url: "https://www.youtube.com/watch?v=AzlzGLDMhJY", type: "live" },
        { name: "🏠 露營家族背景音樂 (Suno)", url: "https://github.com/magician780-collab/family-calendar/raw/refs/heads/main/%E9%9C%B2%E7%87%9F%E5%AE%B6%E6%97%8F%E8%83%8C%E6%99%AF%E9%9F%B3%E6%A8%82.mp3", type: "bgm" },
        { name: "📻 A-Line 青春電台 (FM 98.7)", url: "https://radoxo.com/stream/tok/52959.m3u8", type: "live" },
        { name: "📻 城市廣播網 (FM 97.1)", url: "https://stream.ginnet.cloud/live0130lo-yfyo/_definst_/fm/playlist.m3u8", type: "live" },
        { name: "😊 微微笑廣播網 (台南凱旋 FM 97.9)", url: "https://a.tunzilla.com/http://59.125.209.209:8081/", type: "live" }
    ];

    try {
        const customStations = JSON.parse(localStorage.getItem('my_custom_stations') || '[]');
        stations = [...stations, ...customStations];
    } catch (e) {}

    let currentStationIdx = 0;
    let hlsInstance = null; 
    let ytPlayer = null;
    let isPlaying = false;
    let isExpanded = true;
    let currentVolume = 0.4;

    // 等 YouTube IFrame API 載入完成（最多等 5 秒），再建立播放器
    function whenYTReady(cb) {
        if (typeof YT !== 'undefined' && YT.Player) { cb(); return; }
        let waited = 0;
        const timer = setInterval(() => {
            waited += 200;
            if (typeof YT !== 'undefined' && YT.Player) {
                clearInterval(timer);
                cb();
            } else if (waited >= 5000) {
                clearInterval(timer);
                cb(); // 超時也試著建立，若 YT 仍未定義會由呼叫端處理
            }
        }, 200);
    }

    function stopYTPlayer() {
        if (ytPlayer) {
            try { ytPlayer.stopVideo(); } catch (e) {}
            try { ytPlayer.destroy(); } catch (e) {}
            ytPlayer = null;
        }
        ytContainer.innerHTML = '';
    }

    const radioContainer = document.createElement('div');
    radioContainer.id = 'radio-widget';
    radioContainer.className = 'fixed right-4 bottom-24 md:bottom-8 z-[100] flex items-center bg-white/90 backdrop-blur-md rounded-full shadow-lg border border-warm-200 select-none transition-all duration-300 ease-in-out overflow-hidden';
    
    radioContainer.style.width = 'max-content';
    radioContainer.style.maxWidth = '300px';

    radioContainer.innerHTML = `
        <button id="btn-radio-toggle" class="w-10 h-10 shrink-0 flex items-center justify-center text-warm-500 hover:text-warm-700 bg-white/50 hover:bg-warm-100 transition-colors z-10 rounded-full cursor-pointer">
            <i class="fas fa-chevron-right text-xs transition-transform duration-300" id="radio-toggle-icon"></i>
        </button>
        <div id="radio-content" class="flex items-center gap-1.5 md:gap-2 pr-4 md:pr-4 py-1.5 md:py-2 opacity-100 transition-opacity duration-300 w-auto">
            <div id="btn-radio-play" class="relative flex items-center justify-center w-8 h-8 rounded-full bg-warm-100 hover:bg-warm-200 transition-colors shrink-0 cursor-pointer">
                <i id="radio-icon" class="fas fa-play text-warm-600 text-xs md:text-sm pl-0.5 pointer-events-none"></i>
            </div>
            <div class="flex flex-col justify-center min-w-[90px] max-w-[120px] pointer-events-none">
                <span id="radio-text" class="text-[10px] md:text-xs font-bold text-warm-700 truncate">${stations[0].name}</span>
                <span id="radio-status" class="text-[9px] md:text-[10px] text-warm-500 font-medium truncate">點擊播放</span>
            </div>
            <button id="btn-radio-menu" class="w-8 h-8 rounded-full text-warm-400 hover:text-warm-600 hover:bg-warm-50 flex items-center justify-center transition-colors shrink-0 cursor-pointer" title="開啟電台選單">
                <i class="fas fa-list-ul text-xs pointer-events-none"></i>
            </button>
            <div class="flex items-center gap-1 shrink-0" title="音量">
                <i class="fas fa-volume-up text-warm-400 text-[10px]"></i>
                <input id="radio-volume" type="range" min="0" max="100" value="40" class="w-14 md:w-16 cursor-pointer accent-amber-600">
            </div>
        </div>
        <audio id="radio-audio" preload="none"></audio>
        <div id="yt-radio-container" class="absolute w-[1px] h-[1px] opacity-0 pointer-events-none overflow-hidden"></div>
    `;
    document.body.appendChild(radioContainer);

    const menuContainer = document.createElement('div');
    menuContainer.id = 'radio-menu';
    menuContainer.className = 'fixed right-4 bottom-[calc(6rem+40px)] md:bottom-[calc(2rem+50px)] z-[101] bg-white/95 backdrop-blur-lg border border-warm-200 rounded-2xl shadow-xl p-2 w-64 max-h-[60vh] overflow-y-auto hidden animate-fade-in flex flex-col gap-1 hide-scrollbar';
    document.body.appendChild(menuContainer);
    
    const audio = document.getElementById('radio-audio');
    const ytContainer = document.getElementById('yt-radio-container');
    const playBtn = document.getElementById('btn-radio-play');
    const menuBtn = document.getElementById('btn-radio-menu');
    const toggleBtn = document.getElementById('btn-radio-toggle');
    const contentArea = document.getElementById('radio-content');
    const toggleIcon = document.getElementById('radio-toggle-icon');
    
    const icon = document.getElementById('radio-icon');
    const text = document.getElementById('radio-text');
    const statusText = document.getElementById('radio-status');
    const volumeSlider = document.getElementById('radio-volume');

    // 音量滑桿：同步控制 <audio> 與 YouTube 播放器
    volumeSlider.addEventListener('input', () => {
        currentVolume = volumeSlider.value / 100;
        audio.volume = currentVolume;
        if (ytPlayer) { try { ytPlayer.setVolume(Number(volumeSlider.value)); } catch (e) {} }
    });

    toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        triggerHaptic();
        isExpanded = !isExpanded;
        
        if (isExpanded) {
            radioContainer.style.maxWidth = '300px';
            contentArea.style.opacity = '1';
            contentArea.style.width = 'auto';
            contentArea.style.paddingRight = '1rem';
            toggleIcon.style.transform = 'rotate(0deg)'; 
        } else {
            radioContainer.style.maxWidth = '40px'; 
            contentArea.style.opacity = '0';
            contentArea.style.width = '0px';
            contentArea.style.paddingRight = '0px';
            toggleIcon.style.transform = 'rotate(180deg)'; 
            menuContainer.classList.add('hidden'); 
        }
    });

    function renderMenu() {
        menuContainer.innerHTML = '';
        stations.forEach((station, idx) => {
            const item = document.createElement('button');
            const isActive = (idx === currentStationIdx);
            item.className = `w-full text-left px-3 py-2 rounded-xl text-xs md:text-sm font-bold transition-colors flex items-center justify-between ${isActive ? 'bg-warm-50 text-warm-700' : 'text-gray-600 hover:bg-warm-50 hover:text-warm-700'}`;
            
            // v7.38：內建電台 5 台，自訂從 idx 5 開始
            const isCustom = idx >= 5; 
            const deleteBtnHtml = isCustom ? `<i class="fas fa-trash-alt text-rose-400 hover:text-rose-600 ml-2" data-delete="${idx}"></i>` : '';

            item.innerHTML = `
                <div class="flex items-center truncate">
                    <span class="truncate pr-2">${station.name}</span>
                </div>
                <div class="flex items-center shrink-0">
                    <i class="fas fa-volume-up text-warm-500 ${isActive ? 'opacity-100' : 'opacity-0'}"></i>
                    ${deleteBtnHtml}
                </div>
            `;
            
            item.addEventListener('click', (e) => {
                e.stopPropagation(); 
                if (e.target.dataset.delete) {
                    if (confirm(`確定要刪除自訂電台「${station.name}」嗎？`)) {
                        stations.splice(idx, 1);
                        const customStations = stations.slice(5);
                        localStorage.setItem('my_custom_stations', JSON.stringify(customStations));
                        
                        if (currentStationIdx === idx) {
                            audio.pause();
                            stopYTPlayer();
                            if(hlsInstance) hlsInstance.destroy();
                            isPlaying = false;
                            currentStationIdx = 0;
                            text.innerText = stations[0].name;
                            statusText.innerText = '點擊播放';
                            icon.className = 'fas fa-play text-warm-600 text-xs md:text-sm pl-0.5';
                            radioContainer.classList.remove('ring-2', 'ring-warm-400');
                        } else if (currentStationIdx > idx) currentStationIdx--;
                        
                        renderMenu();
                    }
                    return;
                }

                triggerHaptic();
                currentStationIdx = idx;
                renderMenu(); 
                loadAndPlayStation(idx);
                menuContainer.classList.add('hidden');
            });
            menuContainer.appendChild(item);
        });

        const addUrlBtn = document.createElement('button');
        addUrlBtn.className = 'w-full mt-2 px-3 py-2 bg-gray-50 hover:bg-gray-100 text-gray-500 rounded-xl text-xs md:text-sm font-bold border border-dashed border-gray-300 transition-colors flex items-center justify-center gap-1';
        addUrlBtn.innerHTML = '<i class="fas fa-link"></i> 輸入新電台/YouTube網址';
        addUrlBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const newName = prompt('請輸入新曲目名稱：');
            if (!newName) return;
            const newUrl = prompt('請貼上網址 (支援 YouTube 直播連結、.mp3 或 .m3u8)：\n例如：https://www.youtube.com/watch?v=...');
            if (!newUrl) return;
            
            const newStation = { name: '📺 ' + newName, url: newUrl, type: 'live' };
            stations.push(newStation);
            
            const custom = JSON.parse(localStorage.getItem('my_custom_stations') || '[]');
            custom.push(newStation);
            localStorage.setItem('my_custom_stations', JSON.stringify(custom));
            
            alert('🎉 新增成功！請在選單中點選播放。');
            renderMenu();
        });
        menuContainer.appendChild(addUrlBtn);
    }

    renderMenu();

    menuBtn.addEventListener('click', (e) => {
        e.stopPropagation(); 
        triggerHaptic();
        menuContainer.classList.toggle('hidden');
    });

    document.addEventListener('click', (e) => {
        if (!radioContainer.contains(e.target) && !menuContainer.contains(e.target)) {
            menuContainer.classList.add('hidden');
        }
    });

    function loadAndPlayStation(index) {
        const station = stations[index];
        text.innerText = station.name;
        audio.volume = currentVolume;
        statusText.innerText = '連線中...';
        icon.className = 'fas fa-spinner fa-spin text-warm-600 text-xs md:text-sm';
        isPlaying = true;

        audio.pause();
        if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
        stopYTPlayer();

        const onPlaySuccess = () => {
            icon.className = 'fas fa-music text-warm-600 text-xs md:text-sm animate-bounce';
            statusText.innerText = '正在播放';
            radioContainer.classList.add('ring-2', 'ring-warm-400');
        };

        const onPlayError = (e) => {
            console.log('Stream Error:', e);
            statusText.innerText = '網址失效或阻擋連線';
            icon.className = 'fas fa-exclamation-triangle text-rose-500 text-xs md:text-sm';
            radioContainer.classList.remove('ring-2', 'ring-warm-400');
            isPlaying = false;
        };

        let isYouTube = false;
        let ytId = '';
        if (station.url.includes('youtube.com/watch?v=')) {
            isYouTube = true;
            ytId = new URL(station.url).searchParams.get('v');
        } else if (station.url.includes('youtu.be/')) {
            isYouTube = true;
            ytId = station.url.split('youtu.be/')[1].split('?')[0];
        }

        if (isYouTube && ytId) {
            // 用 YouTube IFrame API 建立播放器，點按後以 playVideo() 播放（iOS 需由使用者手勢觸發）
            const holderId = 'yt-radio-player';
            ytContainer.innerHTML = `<div id="${holderId}"></div>`;
            whenYTReady(() => {
                if (typeof YT === 'undefined' || !YT.Player) {
                    onPlayError('YT API 未載入');
                    return;
                }
                try {
                    ytPlayer = new YT.Player(holderId, {
                        videoId: ytId,
                        playerVars: { autoplay: 1, playsinline: 1, rel: 0 },
                        events: {
                            onReady: (ev) => { ev.target.setVolume(currentVolume * 100); ev.target.playVideo(); },
                            onStateChange: (ev) => {
                                if (ev.data === YT.PlayerState.PLAYING) onPlaySuccess();
                            },
                            onError: (ev) => { onPlayError(ev.data); }
                        }
                    });
                    // 若 3 秒後仍未回報播放中，視為已播放（避免狀態卡住）
                    setTimeout(() => {
                        if (isPlaying && statusText.innerText === '連線中...') onPlaySuccess();
                    }, 3000);
                } catch (e) {
                    onPlayError(e);
                }
            });
        } else if (station.url.includes('.m3u8') && typeof Hls !== 'undefined' && Hls.isSupported()) {
            hlsInstance = new Hls();
            hlsInstance.loadSource(station.url);
            hlsInstance.attachMedia(audio);
            hlsInstance.on(Hls.Events.MANIFEST_PARSED, function() {
                audio.play().then(onPlaySuccess).catch(onPlayError);
            });
            hlsInstance.on(Hls.Events.ERROR, function (event, data) {
                if (data.fatal) onPlayError(data);
            });
        } else {
            audio.src = station.url;
            audio.loop = (station.type === 'bgm'); 
            audio.play().then(onPlaySuccess).catch(onPlayError);
        }
    }

    playBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        triggerHaptic();
        
        if (isPlaying) {
            audio.pause();
            if (ytPlayer) { try { ytPlayer.pauseVideo(); } catch (e) {} }
            icon.className = 'fas fa-play text-warm-600 text-xs md:text-sm pl-0.5';
            statusText.innerText = '已暫停';
            radioContainer.classList.remove('ring-2', 'ring-warm-400');
        } else {
            loadAndPlayStation(currentStationIdx);
        }
        isPlaying = !isPlaying;
    });

    audio.addEventListener('error', () => {
        if (isPlaying) {
            statusText.innerText = '電台斷線，請換台';
            icon.className = 'fas fa-exclamation-triangle text-rose-500 text-xs md:text-sm';
            isPlaying = false;
            radioContainer.classList.remove('ring-2', 'ring-warm-400');
        }
    });
}

function initFunAnimations() {
    if (document.getElementById('fun-animation-style')) return;
    
    if (!window.confetti) {
        const script = document.createElement('script');
        script.src = 'https://cdn.jsdelivr.net/npm/canvas-confetti@1.6.0/dist/confetti.browser.min.js';
        document.head.appendChild(script);
    }
    
    const style = document.createElement('style');
    style.id = 'fun-animation-style';
    style.innerHTML = `
    @keyframes driveCar { 0% { transform: translateX(120vw); } 100% { transform: translateX(-30vw); } }
    @keyframes bounceCar { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-3px) rotate(-1deg); } }
    @keyframes flyDrone { 0% { transform: translateX(-20vw) translateY(20px) rotate(5deg); } 25% { transform: translateX(30vw) translateY(-10px) rotate(0deg); } 50% { transform: translateX(70vw) translateY(15px) rotate(-5deg); } 100% { transform: translateX(120vw) translateY(-5px) rotate(0deg); } }
    
    .vehicle-wrapper { position: fixed; bottom: 90px; left: 0; z-index: 15; pointer-events: none; display: flex; align-items: flex-end; animation: driveCar 35s linear infinite; opacity: 0.85; }
    .vehicle-body { font-size: 3.5rem; animation: bounceCar 0.8s ease-in-out infinite; filter: drop-shadow(0 4px 6px rgba(0,0,0,0.15)); position: relative; z-index: 2; }
    
    .drone-wrapper { position: fixed; top: 15%; left: 0; z-index: 15; pointer-events: none; display: flex; flex-direction: column; align-items: center; animation: flyDrone 45s linear infinite; opacity: 0.75; filter: drop-shadow(0 15px 5px rgba(0,0,0,0.2)); }
    .drone-body { font-size: 2.5rem; animation: bounceCar 1.5s ease-in-out infinite alternate; }
    
    .click-ripple { position: fixed; border-radius: 50%; border: 2px solid var(--color-500); width: 20px; height: 20px; transform: translate(-50%, -50%); pointer-events: none; z-index: 9999; animation: rippleAnim 0.5s ease-out forwards; }
    @keyframes rippleAnim { 0% { width: 0; height: 0; opacity: 0.8; } 100% { width: 60px; height: 60px; opacity: 0; border-width: 0px; } }
    `;
    document.head.appendChild(style);

    const vehicleDiv = document.createElement('div');
    vehicleDiv.className = 'vehicle-wrapper';
    const isTesla = Math.random() > 0.5;
    if (isTesla) {
        vehicleDiv.innerHTML = `<div class="vehicle-body">🚗</div><div style="font-size:1.5rem; margin-left: 10px; animation: bounceCar 0.5s infinite">⚡</div>`;
    } else {
        vehicleDiv.innerHTML = `<div style="position: relative;"><div class="vehicle-body">🚐</div></div><div style="font-size: 2rem; margin-left: 20px; margin-bottom: 2px; animation: bounceCar 0.5s infinite;">🐕</div>`;
    }
    document.body.appendChild(vehicleDiv);

    if (Math.random() > 0.7) {
        const droneDiv = document.createElement('div');
        droneDiv.className = 'drone-wrapper';
        droneDiv.innerHTML = `<div class="drone-body">🚁</div><div style="font-size:0.7rem; background:white; padding:2px 6px; border-radius:10px; margin-top:-5px; font-weight:bold; color:#666; display:flex; align-items:center; gap:3px;"><span class="w-1.5 h-1.5 bg-red-500 rounded-full animate-pulse"></span>REC</div>`;
        document.body.appendChild(droneDiv);
    }

    document.addEventListener('click', function(e) {
        if (e.target.closest('#radio-widget') || e.target.closest('#radio-menu')) return;
        let ripple = document.createElement('div');
        ripple.className = 'click-ripple';
        ripple.style.left = e.clientX + 'px';
        ripple.style.top = e.clientY + 'px';
        document.body.appendChild(ripple);
        setTimeout(() => ripple.remove(), 500);
    });
}

initRadioPlayer();
initFunAnimations();

const exportIcsBtn = document.createElement('button');
exportIcsBtn.id = 'btn-export-ics';
exportIcsBtn.className = 'w-full py-2.5 bg-gray-800 hover:bg-gray-700 text-white rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 shadow-sm transition-all active:scale-95 cursor-pointer mt-3';
exportIcsBtn.innerHTML = '<i class="fab fa-apple text-base"></i> 匯出至 Apple Watch (iOS 行事曆)';

const localExportBtn = document.createElement('button');
localExportBtn.id = 'btn-export-local-json';
localExportBtn.className = 'w-full py-2.5 bg-purple-50 hover:bg-purple-100 text-purple-700 rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 shadow-sm transition-all active:scale-95 cursor-pointer border border-purple-200 mt-2';
localExportBtn.innerHTML = '<i class="fas fa-file-download"></i> 下載備份檔至本機 (手機/電腦)';

const changeTokenBtn = document.createElement('button');
changeTokenBtn.id = 'btn-change-token';
changeTokenBtn.className = 'w-full py-2.5 bg-gray-50 hover:bg-gray-100 text-gray-700 rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 shadow-sm transition-all active:scale-95 cursor-pointer border border-gray-200 mt-2';
changeTokenBtn.innerHTML = '<i class="fas fa-key"></i> 更換 GitHub token';
changeTokenBtn.addEventListener('click', () => {
    if (typeof triggerHaptic === 'function') triggerHaptic();
    showTokenModal('change');
});

const btnExportJson = document.getElementById('btn-export-json');
if (btnExportJson) {
    const backupSection = btnExportJson.closest('.space-y-2');
    if (backupSection) {
        backupSection.appendChild(localExportBtn); 
        backupSection.appendChild(exportIcsBtn);   
        backupSection.appendChild(changeTokenBtn);
    }
}

exportIcsBtn.addEventListener('click', () => {
    if (typeof triggerHaptic === 'function') triggerHaptic();
    requestAdminAccess(() => {
        if (events.length === 0) return alert('目前沒有任何行程可以匯出喔！');
        exportIcsBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 產生檔案中...';
        exportIcsBtn.style.pointerEvents = 'none';
        try {
            let ics = "BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//Family Calendar//TW\nCALSCALE:GREGORIAN\n";
            events.forEach(e => {
                const startStr = e.startDate.replace(/-/g, '');
                let endObj = new Date(e.endDate || e.startDate);
                endObj.setDate(endObj.getDate() + 1);
                const endStr = endObj.getFullYear() + String(endObj.getMonth()+1).padStart(2,'0') + String(endObj.getDate()).padStart(2,'0');
                
                ics += "BEGIN:VEVENT\n";
                ics += "UID:" + e.id + "@familycalendar\n";
                ics += "DTSTAMP:" + new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + "Z\n";
                ics += "SUMMARY:" + (e.icon ? e.icon + ' ' : '') + e.title + "\n";
                ics += "DTSTART;VALUE=DATE:" + startStr + "\n";
                ics += "DTEND;VALUE=DATE:" + endStr + "\n";
                if (e.location) ics += "LOCATION:" + e.location + "\n";
                if (e.author) ics += "DESCRIPTION:建立者：" + e.author + "\n";
                ics += "END:VEVENT\n";
            });
            ics += "END:VCALENDAR";

            const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `family_calendar_${new Date().toISOString().split('T')[0]}.ics`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            alert('🎉 成功匯出 iOS 行事曆檔案！');
        } catch (err) {
            alert('匯出失敗，請重試。');
        } finally {
            exportIcsBtn.innerHTML = '<i class="fab fa-apple text-base"></i> 匯出至 Apple Watch (iOS 行事曆)';
            exportIcsBtn.style.pointerEvents = 'auto';
        }
    });
});

localExportBtn.addEventListener('click', () => {
    if (typeof triggerHaptic === 'function') triggerHaptic();
    requestAdminAccess(() => {
        if (events.length === 0 && familyMembers.length === 0) return alert('目前沒有任何資料可以備份喔！');
        try {
            localExportBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 產生檔案中...';
            localExportBtn.style.pointerEvents = 'none';

            const backupData = { 
                exportDate: new Date().toISOString(), 
                events: events,
                familyMembers: familyMembers,
                note: document.getElementById('family-sticky-note').value
            };
            const dataStr = JSON.stringify(backupData, null, 2);
            
            const blob = new Blob([dataStr], { type: 'application/json;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            
            const a = document.createElement('a');
            a.href = url;
            a.download = `family_calendar_backup_${new Date().toISOString().split('T')[0]}.json`;
            
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            
            alert('🎉 成功下載包含「家族成員」的完整 JSON 備份檔案！');
        } catch (err) {
            alert('匯出失敗，請重試。');
        } finally {
            localExportBtn.innerHTML = '<i class="fas fa-file-download"></i> 下載備份檔至本機 (手機/電腦)';
            localExportBtn.style.pointerEvents = 'auto';
        }
    });
});
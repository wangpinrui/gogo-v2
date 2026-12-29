import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from 'firebase/auth';
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  query,
  where,
  onSnapshot,
  setDoc,
  updateDoc,
  deleteDoc,
  serverTimestamp
} from 'firebase/firestore';
import firebaseConfig from './firebase-applet-config.json';

const APP_VERSION = 'v38';
const MAX_PAYLOAD_BYTES = 480000;
const MAX_SHARE_BYTES = 290000;
const AUTO_SYNC_KEY = 'jp27-auto-sync';
const SHARE_CODE_KEY = 'jp27-share-code';
const FOLLOW_CODE_KEY = 'jp27-follow-code';
const SHARE_ALLOWED_KEYS = ['jp27-custom-itinerary', 'jp27-custom-rec', 'jp27-rec-state'];
const SHARE_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SHARE_CODE_RE = /^[A-Z0-9]{6,10}$/;

const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write'
});

const app = initializeApp(firebaseConfig);
const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
const auth = getAuth(app);

let currentUser = null;
let latestCloudDoc = null;
let followedCloudDoc = null;
let unsubSync = null;
let unsubFollow = null;
let needsStandaloneFallback = false;
let autoSyncTimer = null;
let autoShareTimer = null;
let lastPushedPayload = '';
let lastAutoSyncTimeLabel = '';
let pendingInviteCode = '';
let signInInFlight = false;

function handleFirestoreError(error, operationType, path) {
  const u = auth.currentUser;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: u?.uid ?? null,
      email: u?.email ?? null,
      emailVerified: u?.emailVerified ?? null,
      isAnonymous: u?.isAnonymous ?? null,
      tenantId: u?.tenantId ?? null,
      providerInfo: u?.providerData?.map((p) => ({
        providerId: p.providerId,
        email: p.email
      })) || []
    }
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

function getStandaloneUrl() {
  const url = new URL(window.location.href);
  if (url.hostname === '127.0.0.1') url.hostname = 'localhost';
  return url.toString();
}

function getShareBaseOrigin() {
  const h = window.location.hostname || '';
  if (h.endsWith('.cloud.run') || h.endsWith('.run.app')) return window.location.origin;
  return 'https://japan-trip27.cloud.run';
}

function normalizeLocalhostBeforeAuth() {
  const url = new URL(window.location.href);
  if (url.hostname === '127.0.0.1') {
    url.hostname = 'localhost';
    window.location.replace(url.toString());
    return true;
  }
  return false;
}

function notifyToast(msg, ms = 2600) {
  if (typeof window.showToast === 'function') window.showToast(msg, ms);
}

function safeReadLocal(k, fb = '') {
  try {
    const v = localStorage.getItem(k);
    return v !== null ? v : fb;
  } catch {
    return fb;
  }
}

function safeWriteLocal(k, v) {
  try {
    localStorage.setItem(k, String(v));
  } catch {}
}

function safeRemoveLocal(k) {
  try {
    localStorage.removeItem(k);
  } catch {}
}

function isAutoSyncEnabled() {
  return safeReadLocal(AUTO_SYNC_KEY, '1') !== '0';
}

function getMyShareCode() {
  const c = safeReadLocal(SHARE_CODE_KEY, '').toUpperCase().trim();
  return SHARE_CODE_RE.test(c) ? c : '';
}

function getFollowCode() {
  const c = safeReadLocal(FOLLOW_CODE_KEY, '').toUpperCase().trim();
  return SHARE_CODE_RE.test(c) ? c : '';
}

function generateShareCode() {
  const len = 8;
  const buf = new Uint8Array(len);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(buf);
  } else {
    for (let i = 0; i < len; i++) buf[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < len; i++) {
    out += SHARE_CODE_ALPHABET[buf[i] % SHARE_CODE_ALPHABET.length];
  }
  return out;
}

function formatSyncTime(ts) {
  try {
    const d = ts && typeof ts.toDate === 'function' ? ts.toDate() : (ts ? new Date(ts) : null);
    if (!d || Number.isNaN(d.getTime())) return '剛完成同步';
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}/${dd} ${hh}:${mi}`;
  } catch {
    return '剛完成同步';
  }
}

function formatClockHHMM() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function renderCloudSyncUI() {
  const statusEl = document.getElementById('cloud-sync-status');
  const signedOutBox = document.getElementById('cloud-sync-signed-out');
  const signedInBox = document.getElementById('cloud-sync-signed-in');
  const userLabel = document.getElementById('cloud-sync-user');
  const metaLabel = document.getElementById('cloud-sync-meta');
  const autoToggle = document.getElementById('cloud-auto-sync-toggle');
  const fallbackBox = document.getElementById('cloud-sync-fallback');
  const fallbackLink = document.getElementById('cloud-sync-fallback-link');
  const modalStatusEl = document.getElementById('modal-cloud-sync-status');

  const shareActiveBox = document.getElementById('cloud-share-active');
  const shareCodeText = document.getElementById('cloud-share-code-text');
  const followInput = document.getElementById('cloud-follow-input');
  const followBox = document.getElementById('cloud-follow-box');
  const followStatus = document.getElementById('cloud-follow-status');
  const inviteBanner = document.getElementById('share-invite-banner');
  const inviteCodeEl = document.getElementById('share-invite-code');

  if (autoToggle) autoToggle.checked = isAutoSyncEnabled();

  const isEmbedded = window.self !== window.top;
  const isIosStandalone = /iphone|ipad|ipod/i.test(navigator.userAgent || '') && Boolean(window.navigator?.standalone);
  if (fallbackBox && fallbackLink) {
    fallbackLink.href = getStandaloneUrl();
    fallbackBox.classList.toggle('hidden', !(needsStandaloneFallback || isEmbedded || isIosStandalone));
    const noteSpan = fallbackBox.querySelector('span');
    if (noteSpan && isIosStandalone) {
      noteSpan.textContent = '主畫面模式可能擋住登入彈窗，建議用 Safari 開啟登入：';
    }
  }

  const myCode = getMyShareCode();
  if (shareActiveBox && shareCodeText) {
    shareActiveBox.classList.toggle('hidden', !(currentUser && myCode));
    if (myCode) shareCodeText.textContent = myCode;
  }

  const fCode = getFollowCode();
  if (followInput && !followInput.value && (fCode || pendingInviteCode)) {
    followInput.value = fCode || pendingInviteCode;
  }
  if (followBox && followStatus) {
    followBox.classList.toggle('hidden', !(currentUser && fCode));
    if (fCode) {
      if (followedCloudDoc) {
        followStatus.textContent = `🤝 訂閱中（${fCode}）｜${followedCloudDoc.ownerName || '旅伴'}・${followedCloudDoc.daySummary || '行程同步'}・${formatSyncTime(followedCloudDoc.updatedAt)}`;
      } else {
        followStatus.textContent = `⏳ 正在連線共享行程（${fCode}）…（若找不到請確認代碼是否有效）`;
      }
    }
  }

  if (inviteBanner && inviteCodeEl) {
    const showInvite = Boolean(pendingInviteCode && pendingInviteCode !== fCode);
    inviteBanner.classList.toggle('hidden', !showInvite);
    if (showInvite) inviteCodeEl.textContent = pendingInviteCode;
  }

  if (currentUser) {
    signedOutBox?.classList.add('hidden');
    signedInBox?.classList.remove('hidden');
    const nameStr = currentUser.displayName || currentUser.email || '已登入 Google 帳號';
    if (userLabel) userLabel.textContent = nameStr;
    const syncedText = latestCloudDoc
      ? `☁️ 雲端已有備份（${latestCloudDoc.itemCount || 0} 筆・${formatSyncTime(latestCloudDoc.updatedAt)}）`
      : '☁️ 已登入，尚未上傳雲端備份';
    if (metaLabel) metaLabel.textContent = syncedText;
    if (statusEl) {
      statusEl.textContent = lastAutoSyncTimeLabel
        ? `已自動同步 ${lastAutoSyncTimeLabel}`
        : '已連線同步';
      statusEl.className = 'px-2.5 py-0.5 rounded-full text-[10px] font-black bg-emerald-500/20 text-emerald-800 dark:text-emerald-200 shrink-0';
    }
    if (modalStatusEl) modalStatusEl.textContent = `${nameStr}｜${syncedText}`;
  } else {
    signedOutBox?.classList.remove('hidden');
    signedInBox?.classList.add('hidden');
    if (statusEl) {
      statusEl.textContent = '未登入';
      statusEl.className = 'px-2.5 py-0.5 rounded-full text-[10px] font-black bg-slate-500/15 text-slate-600 dark:text-slate-300 shrink-0';
    }
    if (modalStatusEl) modalStatusEl.textContent = '尚未登入 Google 帳號（登入後即可自動跨裝置同步行程與筆記）';
  }
}

async function signInWithGoogleAccount() {
  if (normalizeLocalhostBeforeAuth()) return null;
  if (signInInFlight) {
    notifyToast('⏳ 正在開啟 Google 登入視窗，請稍候…', 2200);
    return null;
  }
  const btn = document.getElementById('btn-cloud-signin');
  const defaultBtnLabel = '🔐 Sign in with Google（登入開啟雲端同步）';
  signInInFlight = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ 正在開啟 Google 登入視窗…';
  }
  notifyToast('🔐 正在開啟 Google 登入視窗…', 2200);
  let timedOut = false;
  const slowTimer = setTimeout(() => {
    if (!signInInFlight) return;
    timedOut = true;
    needsStandaloneFallback = true;
    renderCloudSyncUI();
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔐 Sign in with Google（再試一次）';
    }
    notifyToast('⚠️ 若未跳出登入視窗（iPhone 請關閉阻擋彈出式視窗），請點下方「Open in Browser to Sign In」', 4200);
  }, 6000);
  try {
    const provider = new GoogleAuthProvider();
    const cred = await signInWithPopup(auth, provider);
    needsStandaloneFallback = false;
    notifyToast(`✅ 已登入：${cred.user.displayName || cred.user.email}`);
    return cred.user;
  } catch (err) {
    const code = err?.code || '';
    const fallbackCodes = new Set([
      'auth/popup-blocked',
      'auth/popup-closed-by-user',
      'auth/cancelled-popup-request',
      'auth/unauthorized-domain',
      'auth/operation-not-supported-in-this-environment',
      'auth/network-request-failed',
      'auth/internal-error'
    ]);
    if (fallbackCodes.has(code)) {
      needsStandaloneFallback = true;
      renderCloudSyncUI();
      let msg = '⚠️ 彈窗被阻擋，請關閉 Safari「阻擋彈出式視窗」或點下方「Open in Browser to Sign In」';
      if (code === 'auth/unauthorized-domain') {
        msg = '⏳ 網域剛啟用中，請稍候 1 分鐘重新整理或點「Open in Browser」登入';
      } else if (code === 'auth/popup-closed-by-user') {
        msg = '⚠️ 登入視窗已關閉，如需同步請再點一次或點下方「Open in Browser to Sign In」';
      } else if (code === 'auth/network-request-failed') {
        msg = '⚠️ 網路連線不穩無法開啟 Google 登入，請稍後再試或改用瀏覽器開啟';
      } else if (code === 'auth/operation-not-supported-in-this-environment') {
        msg = '⚠️ 此視窗模式不支援彈窗登入，請改用 Safari 瀏覽器開啟後再登入';
      } else if (code === 'auth/internal-error') {
        msg = '⚠️ 登入視窗初始化失敗，請改用 Safari 瀏覽器開啟或點下方「Open in Browser to Sign In」';
      }
      notifyToast(msg, 4200);
    } else {
      notifyToast(`⚠️ Google 登入失敗：${err?.message || '請稍後再試'}`, 3600);
    }
    return null;
  } finally {
    clearTimeout(slowTimer);
    signInInFlight = false;
    if (btn && !timedOut) {
      btn.disabled = false;
      btn.textContent = defaultBtnLabel;
    } else if (btn && timedOut && auth.currentUser) {
      btn.disabled = false;
      btn.textContent = defaultBtnLabel;
    }
  }
}

async function signOutGoogleAccount() {
  try {
    if (autoSyncTimer) { clearTimeout(autoSyncTimer); autoSyncTimer = null; }
    if (autoShareTimer) { clearTimeout(autoShareTimer); autoShareTimer = null; }
    if (unsubSync) { unsubSync(); unsubSync = null; }
    if (unsubFollow) { unsubFollow(); unsubFollow = null; }
    latestCloudDoc = null;
    followedCloudDoc = null;
    lastAutoSyncTimeLabel = '';
    await signOut(auth);
    renderCloudSyncUI();
    notifyToast('👋 已登出雲端同步帳號（本機離線資料仍保留）');
  } catch {
    notifyToast('⚠️ 登出時發生錯誤');
  }
}

function collectSafeLocalBackup() {
  const payloadObj = {};
  let itemCount = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (
        k &&
        k.startsWith('jp27-') &&
        k !== 'jp27-gemini-key' &&
        k !== FOLLOW_CODE_KEY
      ) {
        const val = localStorage.getItem(k);
        if (typeof val === 'string') {
          payloadObj[k] = val;
          itemCount++;
        }
      }
    }
  } catch {}
  return { payload: JSON.stringify(payloadObj), itemCount: Math.min(500, itemCount) };
}

function collectShareableItinerary() {
  const shared = {};
  let customDayCount = 0;
  let customRecCount = 0;
  SHARE_ALLOWED_KEYS.forEach((k) => {
    const val = safeReadLocal(k, '');
    if (val) shared[k] = val;
  });
  try {
    const itin = JSON.parse(shared['jp27-custom-itinerary'] || '{}');
    customDayCount = Object.keys(itin).filter((k) => Array.isArray(itin[k])).length;
  } catch {}
  try {
    const recs = JSON.parse(shared['jp27-custom-rec'] || '[]');
    customRecCount = Array.isArray(recs) ? recs.length : 0;
  } catch {}
  const itineraryJson = JSON.stringify(shared);
  const daySummary = `已微調 ${customDayCount} 天・口袋新增 ${customRecCount} 點`.slice(0, 120);
  return { itineraryJson, daySummary };
}

async function pushLocalStateToCloud(opts = {}) {
  const silent = Boolean(opts?.silent);
  let user = auth.currentUser;
  if (!user) {
    if (silent) return;
    user = await signInWithGoogleAccount();
    if (!user) return;
  }
  const { payload, itemCount } = collectSafeLocalBackup();
  if (silent && payload === lastPushedPayload) return;
  const payloadUtf8Bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(payload).length : payload.length * 3;
  if (payload.length > MAX_PAYLOAD_BYTES || payloadUtf8Bytes > 900000) {
    if (!silent) notifyToast('⚠️ 備份文字超過單筆上限，請改用本機 .json 下載備份');
    return;
  }
  const docPath = `tripBackups/${user.uid}`;
  const ref = doc(db, 'tripBackups', user.uid);
  let exists = false;
  try {
    const existingSnap = await getDoc(ref);
    exists = existingSnap.exists();
  } catch (err) {
    if (!silent) notifyToast('⚠️ 雲端狀態檢查失敗，請確認網路後重試');
    handleFirestoreError(err, OperationType.GET, docPath);
  }
  try {
    if (exists) {
      await updateDoc(ref, {
        payload,
        itemCount,
        appVersion: APP_VERSION,
        updatedAt: serverTimestamp()
      });
    } else {
      await setDoc(ref, {
        ownerId: user.uid,
        payload,
        itemCount,
        appVersion: APP_VERSION,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    }
    lastPushedPayload = payload;
    lastAutoSyncTimeLabel = formatClockHHMM();
    safeWriteLocal('jp27-last-backup', new Date().toISOString());
    renderCloudSyncUI();
    if (!silent) notifyToast(`☁️ 已同步 ${itemCount} 筆行程與設定至你的雲端帳號！`);
  } catch (err) {
    if (!silent) notifyToast('⚠️ 雲端同步失敗，請確認網路後重試');
    handleFirestoreError(err, exists ? OperationType.UPDATE : OperationType.CREATE, docPath);
  }
}

async function pullCloudStateToLocal() {
  let user = auth.currentUser;
  if (!user) {
    user = await signInWithGoogleAccount();
    if (!user) return;
  }
  if (!latestCloudDoc || typeof latestCloudDoc.payload !== 'string') {
    notifyToast('ℹ️ 你的雲端帳號目前尚無備份紀錄，可先點「立即同步至雲端」');
    return;
  }
  try {
    const parsed = JSON.parse(latestCloudDoc.payload);
    if (typeof window.restoreBackupData === 'function') {
      await window.restoreBackupData(parsed);
      lastPushedPayload = latestCloudDoc.payload;
      notifyToast('☁️ 已從雲端還原最新行程與設定！', 3000);
    }
  } catch {
    notifyToast('⚠️ 雲端備份解析失敗');
  }
}

async function deleteCloudBackupSnapshot() {
  const user = auth.currentUser;
  if (!user || !latestCloudDoc) return;
  const docPath = `tripBackups/${user.uid}`;
  try {
    await deleteDoc(doc(db, 'tripBackups', user.uid));
    latestCloudDoc = null;
    lastPushedPayload = '';
    renderCloudSyncUI();
    notifyToast('🗑️ 已清除雲端備份（手機本機資料不受影響）');
  } catch (err) {
    notifyToast('⚠️ 無法刪除雲端備份');
    handleFirestoreError(err, OperationType.DELETE, docPath);
  }
}

function toggleAutoSync(enabled) {
  safeWriteLocal(AUTO_SYNC_KEY, enabled ? '1' : '0');
  renderCloudSyncUI();
  notifyToast(enabled ? '⚡ 已開啟自動靜默同步（修改後 3.5 秒上傳）' : '⏸️ 已改為手動同步模式', 2200);
}

async function publishSharedTrip(noteArg, opts = {}) {
  const silent = Boolean(opts?.silent);
  let user = auth.currentUser;
  if (!user) {
    if (silent) return;
    user = await signInWithGoogleAccount();
    if (!user) return;
  }
  const noteInput = document.getElementById('cloud-share-note');
  const explicitNote = noteArg !== undefined ? String(noteArg).trim().slice(0, 300) : null;
  let note = (explicitNote !== null ? explicitNote : String(noteInput?.value || '').trim().slice(0, 300));
  const ownerName = String(user.displayName || '旅伴').trim().slice(0, 60) || '旅伴';
  const { itineraryJson, daySummary } = collectShareableItinerary();
  const shareUtf8Bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(itineraryJson).length : itineraryJson.length * 3;
  if (itineraryJson.length > MAX_SHARE_BYTES || shareUtf8Bytes > 850000) {
    if (!silent) notifyToast('⚠️ 共享行程資料超過上限，請刪減部分自訂口袋項目後再試');
    return;
  }

  let code = getMyShareCode() || generateShareCode();
  let ref = doc(db, 'sharedTrips', code);
  let exists = false;
  try {
    let snap = await getDoc(ref);
    let attempts = 0;
    while (snap.exists() && snap.data()?.ownerId !== user.uid && attempts < 5) {
      attempts++;
      code = generateShareCode();
      ref = doc(db, 'sharedTrips', code);
      snap = await getDoc(ref);
    }
    if (snap.exists() && snap.data()?.ownerId !== user.uid) {
      if (!silent) notifyToast('⚠️ 共享代碼產生衝突，請稍後重試');
      return;
    }
    exists = snap.exists() && snap.data()?.ownerId === user.uid;
    if (exists && silent && explicitNote === null && !note) {
      note = String(snap.data()?.note || '').trim().slice(0, 300);
    }
  } catch (err) {
    if (!silent) notifyToast('⚠️ 無法檢查共享代碼，請稍後重試');
    handleFirestoreError(err, OperationType.GET, `sharedTrips/${code}`);
  }

  try {
    if (exists) {
      await updateDoc(ref, {
        ownerName,
        itineraryJson,
        note,
        daySummary,
        updatedAt: serverTimestamp()
      });
    } else {
      await setDoc(ref, {
        ownerId: user.uid,
        ownerName,
        shareCode: code,
        itineraryJson,
        note,
        daySummary,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    }
    safeWriteLocal(SHARE_CODE_KEY, code);
    renderCloudSyncUI();
    if (!silent) notifyToast(`🤝 已發布旅伴共享行程！代碼：${code}`, 3200);
  } catch (err) {
    if (!silent) notifyToast('⚠️ 發布共享行程失敗，請稍後再試');
    handleFirestoreError(err, exists ? OperationType.UPDATE : OperationType.CREATE, `sharedTrips/${code}`);
  }
}

async function copyShareLink() {
  const code = getMyShareCode();
  if (!code) return notifyToast('⚠️ 請先產生旅伴共享碼');
  const link = `${getShareBaseOrigin()}/?share=${encodeURIComponent(code)}`;
  try {
    if (typeof window.copyToClipboardSafe === 'function') {
      const ok = await window.copyToClipboardSafe(link);
      notifyToast(ok ? `📋 已複製共享連結：${code}` : link, 2800);
      return;
    }
    await navigator.clipboard.writeText(link);
    notifyToast(`📋 已複製共享連結：${code}`, 2800);
  } catch {
    notifyToast(`共享代碼：${code}（可手動分享網址）`, 3200);
  }
}

async function stopSharedTrip() {
  const user = auth.currentUser;
  const code = getMyShareCode();
  if (!user || !code) return;
  try {
    await deleteDoc(doc(db, 'sharedTrips', code));
    safeRemoveLocal(SHARE_CODE_KEY);
    renderCloudSyncUI();
    notifyToast('🗑️ 已停止旅伴共享並移除雲端共享碼');
  } catch (err) {
    notifyToast('⚠️ 無法停止共享，請稍後重試');
    handleFirestoreError(err, OperationType.DELETE, `sharedTrips/${code}`);
  }
}

function attachFollowListener(code) {
  if (unsubFollow) {
    unsubFollow();
    unsubFollow = null;
  }
  followedCloudDoc = null;
  const user = auth.currentUser;
  if (!user || !SHARE_CODE_RE.test(code)) {
    renderCloudSyncUI();
    return;
  }
  const docPath = `sharedTrips/${code}`;
  unsubFollow = onSnapshot(
    doc(db, 'sharedTrips', code),
    (snap) => {
      followedCloudDoc = snap.exists() ? snap.data() : null;
      renderCloudSyncUI();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.GET, docPath);
      } catch {}
    }
  );
}

async function followSharedTrip(rawCode) {
  let user = auth.currentUser;
  if (!user) {
    user = await signInWithGoogleAccount();
    if (!user) return;
  }
  const input = document.getElementById('cloud-follow-input');
  const code = String(rawCode !== undefined ? rawCode : (input?.value || pendingInviteCode || '')).toUpperCase().trim();
  if (!SHARE_CODE_RE.test(code)) {
    notifyToast('⚠️ 請輸入正確的 6–10 碼英數共享代碼');
    return;
  }
  safeWriteLocal(FOLLOW_CODE_KEY, code);
  pendingInviteCode = '';
  if (input) input.value = code;
  attachFollowListener(code);
  renderCloudSyncUI();
  notifyToast(`🔗 已訂閱旅伴共享行程（${code}），載入後可點「套用最新行程」`, 3000);
}

async function applyFollowedTrip() {
  if (!followedCloudDoc || typeof followedCloudDoc.itineraryJson !== 'string') {
    notifyToast('⚠️ 尚未收到旅伴的共享行程資料，請確認代碼是否正確');
    return;
  }
  try {
    const data = JSON.parse(followedCloudDoc.itineraryJson);
    window.__jp27SuppressAutoSync = true;
    try {
      SHARE_ALLOWED_KEYS.forEach((k) => {
        if (typeof data[k] === 'string') safeWriteLocal(k, data[k]);
      });
    } finally {
      window.__jp27SuppressAutoSync = false;
    }
    if (typeof window.refreshItineraryAfterShareSync === 'function') {
      window.refreshItineraryAfterShareSync();
    }
    notifyToast(`⬇️ 已套用「${followedCloudDoc.ownerName || '旅伴'}」的最新行程！（個人保單／門牌／API 金鑰不受影響）`, 3400);
  } catch {
    notifyToast('⚠️ 共享行程格式解析失敗');
  }
}

function unfollowSharedTrip() {
  if (unsubFollow) {
    unsubFollow();
    unsubFollow = null;
  }
  followedCloudDoc = null;
  safeRemoveLocal(FOLLOW_CODE_KEY);
  const input = document.getElementById('cloud-follow-input');
  if (input) input.value = '';
  renderCloudSyncUI();
  notifyToast('👋 已解除訂閱旅伴共享行程');
}

function dismissInviteBanner() {
  pendingInviteCode = '';
  renderCloudSyncUI();
}

window.addEventListener('jp27-local-change', (e) => {
  if (!auth.currentUser || !isAutoSyncEnabled() || window.__jp27SuppressAutoSync) return;
  const changedKey = e?.detail?.key || '';
  if (autoSyncTimer) clearTimeout(autoSyncTimer);
  autoSyncTimer = setTimeout(() => {
    pushLocalStateToCloud({ silent: true }).catch(() => {});
  }, 3500);

  if (getMyShareCode() && SHARE_ALLOWED_KEYS.includes(changedKey)) {
    if (autoShareTimer) clearTimeout(autoShareTimer);
    autoShareTimer = setTimeout(() => {
      publishSharedTrip(undefined, { silent: true }).catch(() => {});
    }, 4500);
  }
});

onAuthStateChanged(auth, (user) => {
  if (unsubSync) {
    unsubSync();
    unsubSync = null;
  }
  if (unsubFollow) {
    unsubFollow();
    unsubFollow = null;
  }
  currentUser = user || null;
  latestCloudDoc = null;
  followedCloudDoc = null;
  renderCloudSyncUI();

  if (!user) return;

  const q = query(collection(db, 'tripBackups'), where('ownerId', '==', user.uid));
  unsubSync = onSnapshot(
    q,
    (snap) => {
      const ownDoc = snap.docs.find((d) => d.id === user.uid) || snap.docs[0];
      latestCloudDoc = ownDoc ? ownDoc.data() : null;
      if (latestCloudDoc?.payload && !lastPushedPayload) {
        lastPushedPayload = latestCloudDoc.payload;
      }
      renderCloudSyncUI();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, 'tripBackups');
      } catch {}
    }
  );

  const savedFollow = getFollowCode();
  if (savedFollow) attachFollowListener(savedFollow);
});

try {
  const qsShare = (new URLSearchParams(window.location.search).get('share') || '').toUpperCase().trim();
  if (SHARE_CODE_RE.test(qsShare)) pendingInviteCode = qsShare;
} catch {}

window.gogoCloudSync = {
  signIn: signInWithGoogleAccount,
  signOut: signOutGoogleAccount,
  push: pushLocalStateToCloud,
  pull: pullCloudStateToLocal,
  remove: deleteCloudBackupSnapshot,
  toggleAutoSync,
  publishShare: publishSharedTrip,
  copyShareLink,
  stopShare: stopSharedTrip,
  followShare: followSharedTrip,
  applyFollowed: applyFollowedTrip,
  unfollowShare: unfollowSharedTrip,
  dismissInviteBanner,
  refreshUI: renderCloudSyncUI
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', renderCloudSyncUI);
} else {
  renderCloudSyncUI();
}

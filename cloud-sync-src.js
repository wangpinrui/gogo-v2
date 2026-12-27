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

const APP_VERSION = 'v37';
const MAX_PAYLOAD_BYTES = 480000;

export const OperationType = Object.freeze({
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
let unsubSync = null;
let needsStandaloneFallback = false;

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

function renderCloudSyncUI() {
  const statusEl = document.getElementById('cloud-sync-status');
  const signedOutBox = document.getElementById('cloud-sync-signed-out');
  const signedInBox = document.getElementById('cloud-sync-signed-in');
  const userLabel = document.getElementById('cloud-sync-user');
  const metaLabel = document.getElementById('cloud-sync-meta');
  const fallbackBox = document.getElementById('cloud-sync-fallback');
  const fallbackLink = document.getElementById('cloud-sync-fallback-link');
  const modalStatusEl = document.getElementById('modal-cloud-sync-status');

  const isEmbedded = window.self !== window.top;
  if (fallbackBox && fallbackLink) {
    fallbackLink.href = getStandaloneUrl();
    fallbackBox.classList.toggle('hidden', !(needsStandaloneFallback || isEmbedded));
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
      statusEl.textContent = '已連線同步';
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
    if (modalStatusEl) modalStatusEl.textContent = '尚未登入 Google 帳號（登入後即可一鍵跨裝置同步行程與筆記）';
  }
}

async function signInWithGoogleAccount() {
  if (normalizeLocalhostBeforeAuth()) return null;
  try {
    const provider = new GoogleAuthProvider();
    const cred = await signInWithPopup(auth, provider);
    needsStandaloneFallback = false;
    notifyToast(`✅ 已登入：${cred.user.displayName || cred.user.email}`);
    return cred.user;
  } catch (err) {
    const code = err?.code || '';
    if (
      code === 'auth/popup-blocked' ||
      code === 'auth/popup-closed-by-user' ||
      code === 'auth/cancelled-popup-request' ||
      code === 'auth/unauthorized-domain'
    ) {
      needsStandaloneFallback = true;
      renderCloudSyncUI();
      notifyToast(
        code === 'auth/unauthorized-domain'
          ? '⏳ 網域剛啟用中，請稍候 1 分鐘重新整理或點「在新分頁開啟」登入'
          : '⚠️ 彈窗被阻擋，請點下方「在新分頁開啟以登入 Google」',
        3600
      );
    } else {
      notifyToast(`⚠️ Google 登入失敗：${err?.message || '請稍後再試'}`);
    }
    return null;
  }
}

async function signOutGoogleAccount() {
  try {
    if (unsubSync) { unsubSync(); unsubSync = null; }
    latestCloudDoc = null;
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
      if (k && k.startsWith('jp27-') && k !== 'jp27-gemini-key') {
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

async function pushLocalStateToCloud() {
  let user = auth.currentUser;
  if (!user) {
    user = await signInWithGoogleAccount();
    if (!user) return;
  }
  const { payload, itemCount } = collectSafeLocalBackup();
  if (payload.length > MAX_PAYLOAD_BYTES) {
    notifyToast('⚠️ 備份文字超過單筆上限，請改用本機 .json 下載備份');
    return;
  }
  const docPath = `tripBackups/${user.uid}`;
  const ref = doc(db, 'tripBackups', user.uid);
  let exists = false;
  try {
    const existingSnap = await getDoc(ref);
    exists = existingSnap.exists();
  } catch (err) {
    notifyToast('⚠️ 雲端狀態檢查失敗，請確認網路後重試');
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
    try { localStorage.setItem('jp27-last-backup', new Date().toISOString()); } catch {}
    notifyToast(`☁️ 已同步 ${itemCount} 筆行程與設定至你的雲端帳號！`);
  } catch (err) {
    notifyToast('⚠️ 雲端同步失敗，請確認網路後重試');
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
    renderCloudSyncUI();
    notifyToast('🗑️ 已清除雲端備份（手機本機資料不受影響）');
  } catch (err) {
    notifyToast('⚠️ 無法刪除雲端備份');
    handleFirestoreError(err, OperationType.DELETE, docPath);
  }
}

onAuthStateChanged(auth, (user) => {
  if (unsubSync) {
    unsubSync();
    unsubSync = null;
  }
  currentUser = user || null;
  latestCloudDoc = null;
  renderCloudSyncUI();

  if (!user) return;

  const q = query(collection(db, 'tripBackups'), where('ownerId', '==', user.uid));
  unsubSync = onSnapshot(
    q,
    (snap) => {
      const ownDoc = snap.docs.find((d) => d.id === user.uid) || snap.docs[0];
      latestCloudDoc = ownDoc ? ownDoc.data() : null;
      renderCloudSyncUI();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, 'tripBackups');
      } catch {}
    }
  );
});

window.gogoCloudSync = {
  signIn: signInWithGoogleAccount,
  signOut: signOutGoogleAccount,
  push: pushLocalStateToCloud,
  pull: pullCloudStateToLocal,
  remove: deleteCloudBackupSnapshot,
  refreshUI: renderCloudSyncUI
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', renderCloudSyncUI);
} else {
  renderCloudSyncUI();
}

// Google Sheets OAuth + sync
const CLIENT_ID = '58841586776-lbkpi48lsk19rb3e2d8icfcvammotacs.apps.googleusercontent.com';
// drive.file = the Sheet; photoslibrary.appendonly = upload-only access so food
// photos are saved to Google Photos as a safety net (reusable in an LLM chat if the
// AI estimator is down). The photoslibrary scope is already verified on the shared
// Google Cloud project (via the Gratitude app) — adding it here only needs a one-time
// reconnect/consent on this client to mint a token carrying the new scope.
const SCOPE = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/photoslibrary.appendonly openid email';
const SHEET_ID_KEY = 'fw.spike.sheetId';
const SHEET_GID_KEY = 'fw.spike.sheetGid';
const EMAIL_KEY = 'fw.spike.email';
const AI_CONTEXT_READY_KEY = 'fw.aiContext.ready';
const AI_CONTEXT_STORAGE_KEY = 'fw_gemini_context';
const FITNESS_CONTEXT_STORAGE_KEY = 'fw_gemini_fitness_context';
const DAILY_TARGETS_READY_KEY = 'fw.dailyTargets.ready';
// Access token cached in sessionStorage so SW-triggered reloads (clients.claim →
// controllerchange → reload) don't re-fire the silent OAuth flow on every load.
const TOKEN_CACHE_KEY = 'fw.sync.token';

const ENTRIES_HEADER_V1 = ['id', 'epoch', 'iso_date', 'type', 'value', 'notes', 'time_category', 'calories', 'synced_at'];
const ENTRIES_HEADER_V2 = ['uuid', 'epoch', 'iso_date', 'type', 'value', 'notes', 'time_category', 'calories', 'synced_at'];
const ENTRIES_HEADER_V3 = [
  ...ENTRIES_HEADER_V2,
  'raw_input',              // pre-AI user text (== value when no AI involved)
  'ai_suggested_title',     // Gemini's canonical title (blank when source=user)
  'ai_suggested_calories',  // Gemini's calorie estimate (blank when source=user)
  'calorie_source',         // 'user' | 'gemini'
  'calorie_confidence',     // 'low' | 'med' | 'high' (only when source=gemini)
  'effort',                 // 'low' | 'med' | 'high' (workout entries only)
];
// v5 adds Gemini's free-text reasoning so over/under-estimates can be reviewed
// later (read the sheet, look for items whose ai_suggested_calories differs from
// the final logged calories, and use ai_reasoning to spot which assumptions drove
// the gap — those become candidate facts for the Personal Diet Profile).
const ENTRIES_HEADER_V5 = [
  ...ENTRIES_HEADER_V3,
  'ai_reasoning',           // Gemini's brief explanation (only when source=gemini)
];
// Column-letter range covering the current header — bump when columns are added.
const ENTRIES_RANGE_ALL = 'Entries!A:P';
const ENTRIES_RANGE_HEADER = 'Entries!A1:P1';
const ENTRIES_ROW_RANGE = (rowNum) => `Entries!A${rowNum}:P${rowNum}`;

const DAILY_TARGETS_HEADER = ['date', 'target_kcal', 'weight_avg_kg', 'window_days'];
const DAILY_TARGETS_RANGE_ALL = 'DailyTargets!A:D';
const DAILY_TARGETS_RANGE_HEADER = 'DailyTargets!A1:D1';

const ENTRY_CONVENTION_NOTE = 'time_category is canonical for meal/activity ordering; epoch/iso_date is moment-of-entry and may not match the real meal/activity time. Weight entries are AM-fasted by convention (time_category=Morning, timestamp=noon-of-day). A type=day_context entry is an informational note about the day (e.g. giving blood, travelling) stored in column E (value) — it does not affect calorie tracking or indicate a skipped day.The DailyTargets tab records the per-day maintenance calorie target: Mifflin-St Jeor BMR × 1.2 (sedentary baseline), computed from the 7-day trailing average weight (the 7 calendar days strictly before the target date). Logged activity entries are additional kcal on top of this target — do not double-count.';

let tokenClient = null;
let accessToken = null;
let tokenExpiresAt = 0;
// True until we detect a sheet whose schema_version is newer than this build understands.
// While false, no reads/writes of the Entries tab are attempted — stalls both directions to
// avoid corrupting a forward-versioned sheet.
let schemaCompatible = true;

const syncUI = {
  url: document.getElementById('sync-url'),
  connect: document.getElementById('sync-connect'),
  refresh: document.getElementById('sync-refresh'),
  forget: document.getElementById('sync-forget'),
  link: document.getElementById('sync-sheet-link'),
  status: document.getElementById('sync-status'),
};

function getSheetId() { return localStorage.getItem(SHEET_ID_KEY); }
function setSheetId(id) { localStorage.setItem(SHEET_ID_KEY, id); }
function clearSheetId() { localStorage.removeItem(SHEET_ID_KEY); }

function getSheetGid() { const v = localStorage.getItem(SHEET_GID_KEY); return v !== null ? Number(v) : 0; }
function setSheetGid(gid) { localStorage.setItem(SHEET_GID_KEY, String(gid)); }
function clearSheetGid() { localStorage.removeItem(SHEET_GID_KEY); }

function getEmail() { return localStorage.getItem(EMAIL_KEY); }
function setEmail(e) { localStorage.setItem(EMAIL_KEY, e); }
function clearEmail() { localStorage.removeItem(EMAIL_KEY); }

function tokenValid() {
  return !!accessToken && Date.now() < tokenExpiresAt;
}

function loadCachedToken() {
  try {
    const raw = sessionStorage.getItem(TOKEN_CACHE_KEY);
    if (!raw) return false;
    const { token, expiresAt } = JSON.parse(raw);
    if (token && expiresAt && Date.now() < expiresAt) {
      accessToken = token;
      tokenExpiresAt = expiresAt;
      return true;
    }
    sessionStorage.removeItem(TOKEN_CACHE_KEY);
  } catch {
    sessionStorage.removeItem(TOKEN_CACHE_KEY);
  }
  return false;
}

function saveCachedToken() {
  if (!accessToken || !tokenExpiresAt) return;
  try {
    sessionStorage.setItem(TOKEN_CACHE_KEY, JSON.stringify({
      token: accessToken,
      expiresAt: tokenExpiresAt,
    }));
  } catch {}
}

function clearCachedToken() {
  try { sessionStorage.removeItem(TOKEN_CACHE_KEY); } catch {}
}

function setSyncStatus(text, tone) {
  if (!syncUI.status) return;
  syncUI.status.textContent = text || '';
  syncUI.status.classList.remove('is-error', 'is-info', 'is-ok');
  if (tone) syncUI.status.classList.add(`is-${tone}`);
}

function renderSyncUI() {
  const sheetId = getSheetId();
  const connected = !!sheetId;
  if (syncUI.link) {
    syncUI.link.hidden = !connected;
    if (connected) {
      syncUI.link.href = `https://docs.google.com/spreadsheets/d/${sheetId}/edit`;
      syncUI.link.textContent = 'Open sheet';
    }
  }
  if (syncUI.forget) syncUI.forget.hidden = !connected;
  if (syncUI.refresh) syncUI.refresh.disabled = !connected;
  // URL textbox + Connect button stay visible always — Connect adapts based on textbox content.
  if (syncUI.connect) {
    syncUI.connect.textContent = connected ? 'Reconnect' : 'Connect';
  }
}

function ensureClient() {
  if (tokenClient) return true;
  if (!window.google?.accounts?.oauth2) return false;
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CLIENT_ID,
    scope: SCOPE,
    use_fedcm_for_prompt: true,
    callback: () => {},
    error_callback: () => {},
  });
  return true;
}

function requestToken({ silent }) {
  return new Promise((resolve, reject) => {
    if (!ensureClient()) { reject(new Error('GIS not ready')); return; }
    let settled = false;
    const settle = (fn) => (...args) => { if (settled) return; settled = true; fn(...args); };

    tokenClient.callback = settle((resp) => {
      if (resp.error) { reject(new Error(`${resp.error}: ${resp.error_description || ''}`)); return; }
      accessToken = resp.access_token;
      tokenExpiresAt = Date.now() + (resp.expires_in - 60) * 1000;
      saveCachedToken();
      resolve(resp);
    });
    tokenClient.error_callback = settle((err) => {
      reject(new Error(`${err?.type || 'error'}: ${err?.message || JSON.stringify(err)}`));
    });
    if (silent) {
      setTimeout(settle(() => reject(new Error('silent attempt timed out'))), 8000);
    }
    const params = { prompt: silent ? '' : 'consent' };
    const hint = getEmail();
    if (hint) params.hint = hint;
    tokenClient.requestAccessToken(params);
  });
}

async function captureEmailIfNeeded() {
  if (getEmail()) return;
  try {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.email) {
      setEmail(data.email);
      console.log('[sync] Account pinned:', data.email);
    }
  } catch (err) {
    console.warn('[sync] Email capture failed:', err.message);
  }
}

// Best-effort: save a captured food photo to the user's Google Photos library so it
// survives an AI outage (and the original is recoverable to paste into an LLM chat for
// a manual estimate). Two-step Library API flow: upload raw bytes -> upload token ->
// mediaItems:batchCreate. Throws on failure so the caller can surface a quiet warning;
// a 401/403 here almost always means the token predates the photoslibrary scope and a
// reconnect in Settings is needed. base64Jpeg is the bare base64 (no data: prefix).
async function uploadPhotoToGooglePhotos(base64Jpeg, description) {
  await ensureFreshToken();

  const binary = atob(base64Jpeg);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

  const uploadRes = await fetch('https://photoslibrary.googleapis.com/v1/uploads', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/octet-stream',
      'X-Goog-Upload-Content-Type': 'image/jpeg',
      'X-Goog-Upload-Protocol': 'raw',
    },
    body: bytes,
  });
  if (!uploadRes.ok) throw new Error(`Photos upload failed (${uploadRes.status})`);
  const uploadToken = await uploadRes.text();

  const createRes = await fetch('https://photoslibrary.googleapis.com/v1/mediaItems:batchCreate', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      newMediaItems: [{
        description: description || 'Food & Weight log photo',
        simpleMediaItem: { fileName: `food-${Date.now()}.jpg`, uploadToken },
      }],
    }),
  });
  if (!createRes.ok) throw new Error(`Photos create failed (${createRes.status})`);
  const data = await createRes.json();
  const status = data.newMediaItemResults?.[0]?.status;
  if (status && status.code && status.code !== 0) {
    throw new Error(`Photos rejected: ${status.message || status.code}`);
  }
  return data.newMediaItemResults?.[0]?.mediaItem?.id || null;
}

async function ensureFreshToken() {
  if (tokenValid()) return accessToken;
  await requestToken({ silent: true });
  return accessToken;
}

async function apiCall(url, opts = {}) {
  const token = await ensureFreshToken();
  const res = await fetch(url, {
    ...opts,
    headers: {
      ...(opts.headers || {}),
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  });
  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Best-effort read that returns null on 404/400 instead of throwing — used for "does this tab/cell exist".
async function apiTryRead(url) {
  try {
    return await apiCall(url);
  } catch (err) {
    if (err.status === 400 || err.status === 404) return null;
    throw err;
  }
}

// Recover the Entries tab's numeric sheetId (gid) needed for deleteDimension calls.
async function fetchEntriesGid(spreadsheetId) {
  const data = await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties`
  );
  const sheet = (data.sheets || []).find(s => s.properties?.title === 'Entries');
  if (!sheet) throw new Error('No "Entries" tab found in spreadsheet');
  return sheet.properties.sheetId;
}

async function ensureSheet() {
  if (getSheetId()) return;
  console.log('[sync] Creating sheet…');
  const data = await apiCall('https://sheets.googleapis.com/v4/spreadsheets', {
    method: 'POST',
    body: JSON.stringify({
      properties: { title: 'Food & Weight log' },
      sheets: [
        { properties: { title: 'Entries' } },
        { properties: { title: 'AI_Context' } },
        { properties: { title: 'Metadata' } },
      ],
    }),
  });
  setSheetId(data.spreadsheetId);
  const entriesSheet = data.sheets.find(s => s.properties.title === 'Entries');
  setSheetGid(entriesSheet.properties.sheetId);
  localStorage.setItem(AI_CONTEXT_READY_KEY, '1');
  console.log('[sync] Sheet created:', data.spreadsheetId);
  const sid = data.spreadsheetId;
  await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sid}/values/Entries!A1:append?valueInputOption=RAW`,
    { method: 'POST', body: JSON.stringify({ values: [ENTRIES_HEADER_V5] }) }
  );
  await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sid}/values/AI_Context!A1:append?valueInputOption=RAW`,
    { method: 'POST', body: JSON.stringify({ values: [['Diet Context Profile', 'Fitness Context Profile']] }) }
  );
  await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sid}/values/Metadata!A1:B2?valueInputOption=RAW`,
    {
      method: 'PUT',
      body: JSON.stringify({
        values: [
          ['schema_version', SHEET_SCHEMA_VERSION],
          ['entry_conventions', ENTRY_CONVENTION_NOTE],
        ],
      }),
    }
  );
  schemaCompatible = true;
}

async function ensureAIContextSheet() {
  if (!getSheetId()) return;
  if (localStorage.getItem(AI_CONTEXT_READY_KEY)) return;
  const sheetId = getSheetId();
  try {
    await apiCall(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: 'AI_Context' } } }] }),
    });
    await apiCall(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/AI_Context!A1:append?valueInputOption=RAW`,
      { method: 'POST', body: JSON.stringify({ values: [['Diet Context Profile', 'Fitness Context Profile']] }) }
    );
    console.log('[sync] AI_Context sheet added');
  } catch (err) {
    console.log('[sync] AI_Context sheet check:', err.message.slice(0, 80));
  }
  localStorage.setItem(AI_CONTEXT_READY_KEY, '1');
}

async function ensureDailyTargetsSheet() {
  if (!getSheetId()) return;
  if (localStorage.getItem(DAILY_TARGETS_READY_KEY)) return;
  const sheetId = getSheetId();
  try {
    await apiCall(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: 'DailyTargets' } } }] }),
    });
    console.log('[sync] DailyTargets sheet added');
  } catch (err) {
    console.log('[sync] DailyTargets sheet check:', err.message.slice(0, 80));
  }
  try {
    await apiCall(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${DAILY_TARGETS_RANGE_HEADER}?valueInputOption=RAW`,
      { method: 'PUT', body: JSON.stringify({ values: [DAILY_TARGETS_HEADER] }) }
    );
  } catch (err) {
    console.log('[sync] DailyTargets header write failed:', err.message.slice(0, 80));
  }
  localStorage.setItem(DAILY_TARGETS_READY_KEY, '1');
}

async function pushContextToSheet(contextString) {
  if (!getSheetId() || !tokenValid() || !schemaCompatible) return;
  const sheetId = getSheetId();
  await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/AI_Context!A2?valueInputOption=RAW`,
    { method: 'PUT', body: JSON.stringify({ values: [[contextString]] }) }
  );
  console.log('[sync] diet context pushed to sheet');
}

async function pushFitnessContextToSheet(contextString) {
  if (!getSheetId() || !tokenValid() || !schemaCompatible) return;
  const sheetId = getSheetId();
  await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/AI_Context!B2?valueInputOption=RAW`,
    { method: 'PUT', body: JSON.stringify({ values: [[contextString]] }) }
  );
  console.log('[sync] fitness context pushed to sheet');
}

async function pullContextFromSheet() {
  if (!getSheetId()) return;
  try {
    const sheetId = getSheetId();
    const data = await apiCall(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/AI_Context!A2:B2`
    );
    const row = data.values?.[0] ?? [];
    const dietVal = row[0];
    const fitnessVal = row[1];
    if (dietVal !== undefined) {
      localStorage.setItem(AI_CONTEXT_STORAGE_KEY, dietVal);
      const textarea = document.getElementById('cfg-ai-context');
      if (textarea) textarea.value = dietVal;
    }
    if (fitnessVal !== undefined) {
      localStorage.setItem(FITNESS_CONTEXT_STORAGE_KEY, fitnessVal);
      const textarea = document.getElementById('cfg-ai-fitness-context');
      if (textarea) textarea.value = fitnessVal;
    }
    console.log('[sync] AI context pulled from sheet');
  } catch (err) {
    console.warn('[sync] pullContextFromSheet failed:', err.message);
  }
}

// Profile (sex/age/height) lives in Metadata!A3:B5 as key/value rows. Rows A6:B8
// formerly held a weekly-goal target (kg/wk, weekend ratio, weekend days), retired
// in v1.1.0 — the push blanks them so the stale values clear out and stay gone.
const PROFILE_GOAL_RANGE = 'Metadata!A3:B8';
const PROFILE_GOAL_KEY_TO_STORAGE = {
  profile_sex: 'fw_cal_sex',
  profile_age: 'fw_cal_age',
  profile_height_cm: 'fw_cal_height',
};

async function pushProfileAndGoalToSheet() {
  if (!getSheetId() || !tokenValid() || !schemaCompatible) return;
  const values = Object.entries(PROFILE_GOAL_KEY_TO_STORAGE).map(([sheetKey, storageKey]) => [
    sheetKey,
    localStorage.getItem(storageKey) ?? '',
  ]);
  // Blank the three retired weekly-goal rows (A6:B8) so old values don't linger.
  while (values.length < 6) values.push(['', '']);
  try {
    await apiCall(
      `https://sheets.googleapis.com/v4/spreadsheets/${getSheetId()}/values/${PROFILE_GOAL_RANGE}?valueInputOption=RAW`,
      { method: 'PUT', body: JSON.stringify({ values }) }
    );
    console.log('[sync] profile + goal pushed to sheet');
  } catch (err) {
    console.warn('[sync] pushProfileAndGoalToSheet failed:', err.message);
  }
}

async function pullProfileAndGoalFromSheet() {
  if (!getSheetId()) return;
  try {
    const data = await apiTryRead(
      `https://sheets.googleapis.com/v4/spreadsheets/${getSheetId()}/values/${PROFILE_GOAL_RANGE}`
    );
    const rows = data?.values ?? [];
    if (!rows.length) return;
    for (const row of rows) {
      const [k, v] = row;
      const storageKey = PROFILE_GOAL_KEY_TO_STORAGE[k];
      if (!storageKey) continue;
      if (v === undefined || v === '') continue;
      localStorage.setItem(storageKey, String(v));
    }
    // Reflect into any open Settings inputs so the user sees the synced values.
    if (typeof loadSettingsValues === 'function') {
      try { loadSettingsValues(); } catch (_) { /* settings not yet open */ }
    }
    console.log('[sync] profile + goal pulled from sheet');
  } catch (err) {
    console.warn('[sync] pullProfileAndGoalFromSheet failed:', err.message);
  }
}

// Returns the sheet's schema_version (number) or null if Metadata tab/cell missing.
async function readSheetSchemaVersion(sheetId) {
  const data = await apiTryRead(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Metadata!B1`
  );
  const raw = data?.values?.[0]?.[0];
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function headersMatch(row, expected) {
  if (!row || row.length < expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if ((row[i] || '').toLowerCase().trim() !== expected[i]) return false;
  }
  return true;
}

// One-shot v1 → v2 migration. Rewrites column A from int id to uuid for every data row,
// then creates the Metadata tab with schema_version=2. Returns true if migration ran.
async function migrateSheetV1ToV2() {
  const sheetId = getSheetId();
  if (!sheetId) return false;

  // Guard: only rewrite column A if the header is the exact legacy v1 shape.
  // If the header already reads "uuid" (a previous migration partially succeeded but
  // didn't get to create the Metadata tab), skip the rewrite and just finish the
  // Metadata step. Refuse on any other shape — we don't know what we're looking at.
  const headerRead = await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Entries!A1:I1`
  );
  const headerRow = headerRead.values?.[0] || [];
  const isV1 = headersMatch(headerRow, ENTRIES_HEADER_V1);
  const isV2 = headersMatch(headerRow, ENTRIES_HEADER_V2);
  if (!isV1 && !isV2) {
    throw new Error('Refusing to migrate: Entries header is neither v1 nor v2 shape');
  }

  if (!isV1) {
    console.log('[sync] Sheet already at v2 shape — just writing Metadata tab');
  } else {
    console.log('[sync] Migrating sheet v1→v2…');
  }
  if (isV1) {
  const all = await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Entries!A:I`
  );
  const rows = all.values || [];
  const dataRows = rows.slice(1);

  // Build a lookup of local entries by their old int id, so we can preserve uuid bindings.
  const localByOldId = new Map();
  const allLocal = await db.entries.toArray();
  for (const e of allLocal) {
    if (typeof e.id === 'number') localByOldId.set(e.id, e);
  }

  // Compute the new uuid for each row.
  const newUuids = dataRows.map((row) => {
    const oldId = Number(row[0]);
    if (Number.isFinite(oldId) && localByOldId.has(oldId)) {
      return localByOldId.get(oldId).uuid;
    }
    return crypto.randomUUID();
  });

  // Rewrite column A in one batch. Each row's range is Entries!A{n}.
  if (dataRows.length) {
    const updates = newUuids.map((uuid, i) => ({
      range: `Entries!A${i + 2}`,
      values: [[uuid]],
    }));
    // Also update the header cell A1 from "id" to "uuid".
    updates.unshift({ range: 'Entries!A1', values: [['uuid']] });
    await apiCall(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchUpdate`,
      {
        method: 'POST',
        body: JSON.stringify({
          valueInputOption: 'RAW',
          data: updates,
        }),
      }
    );
  } else {
    // Empty sheet — just rewrite the header.
    await apiCall(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Entries!A1?valueInputOption=RAW`,
      { method: 'PUT', body: JSON.stringify({ values: [['uuid']] }) }
    );
  }
  } // end if (isV1)

  // Create the Metadata tab (idempotent — ignore "already exists" errors).
  try {
    await apiCall(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: 'Metadata' } } }] }),
    });
  } catch (err) {
    if (!/already exists/i.test(err.message)) throw err;
  }
  // Hardcode 2 (not SHEET_SCHEMA_VERSION) so that if pull is interrupted between
  // migrations in a cascade, the next pull resumes at the correct point rather
  // than seeing a "v3" tag on a still-v2 header.
  await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Metadata!A1?valueInputOption=RAW`,
    { method: 'PUT', body: JSON.stringify({ values: [['schema_version', 2]] }) }
  );

  console.log('[sync] Sheet at v2');
  return true;
}

// v2 → v3: extend header with 6 new columns, backfill weight rows with
// time_category='Morning', backfill calorie_source='user' on rows with calories,
// backfill effort='low' on workout rows, and write the convention note + new
// schema_version to Metadata.
async function migrateSheetV2ToV3() {
  const sheetId = getSheetId();
  if (!sheetId) return false;

  const headerRead = await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${ENTRIES_RANGE_HEADER}`
  );
  const headerRow = headerRead.values?.[0] || [];
  const isV2 = headersMatch(headerRow, ENTRIES_HEADER_V2)
    && (headerRow.length === ENTRIES_HEADER_V2.length || !headerRow[ENTRIES_HEADER_V2.length]);
  const isV3 = headersMatch(headerRow, ENTRIES_HEADER_V3);
  if (!isV2 && !isV3) {
    throw new Error('Refusing to migrate: Entries header is neither v2 nor v3 shape');
  }

  if (!isV3) {
    console.log('[sync] Migrating sheet v2→v3…');

    // Read all v2 data so we can compute per-row backfills.
    const all = await apiCall(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Entries!A:I`
    );
    const dataRows = (all.values || []).slice(1);

    const updates = [
      // Header: write the full v3 header in one shot (overwrites existing A1:I1
      // identically, plus extends J1:O1).
      { range: ENTRIES_RANGE_HEADER, values: [ENTRIES_HEADER_V3] },
    ];

    for (let i = 0; i < dataRows.length; i++) {
      const row = dataRows[i];
      const rowNum = i + 2; // 1-based, +1 for header
      const type = row[3] || '';
      const value = row[4] || '';
      const timeCategory = row[6] || '';
      const calories = row[7];

      // Weight rows get time_category='Morning' if blank.
      if (type === 'weight' && !timeCategory) {
        updates.push({ range: `Entries!G${rowNum}`, values: [['Morning']] });
      }

      // J:O — raw_input, ai_suggested_title, ai_suggested_calories,
      // calorie_source, calorie_confidence, effort.
      const calorieSource = (calories !== '' && calories != null) ? 'user' : '';
      const effort = type === 'workout' ? 'low' : '';
      updates.push({
        range: `Entries!J${rowNum}:O${rowNum}`,
        values: [[value, '', '', calorieSource, '', effort]],
      });
    }

    await apiCall(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchUpdate`,
      {
        method: 'POST',
        body: JSON.stringify({ valueInputOption: 'RAW', data: updates }),
      }
    );
  } else {
    console.log('[sync] Sheet already at v3 shape — just bumping Metadata');
  }

  await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Metadata!A1:B2?valueInputOption=RAW`,
    {
      method: 'PUT',
      body: JSON.stringify({
        values: [
          ['schema_version', SHEET_SCHEMA_VERSION],
          ['entry_conventions', ENTRY_CONVENTION_NOTE],
        ],
      }),
    }
  );

  console.log('[sync] Sheet at v3');
  return true;
}

async function migrateSheetV3ToV4() {
  const sheetId = getSheetId();
  if (!sheetId) return false;

  console.log('[sync] Migrating sheet v3→v4…');

  // Create DailyTargets tab + header (idempotent).
  localStorage.removeItem(DAILY_TARGETS_READY_KEY);
  await ensureDailyTargetsSheet();

  // Collect all distinct ISO dates that have any logged entry.
  const allEntries = await db.entries.toArray();
  const dateSet = new Set();
  for (const e of allEntries) {
    if (e.type === 'day_context') continue;
    dateSet.add(new Date(e.timestamp).toISOString().slice(0, 10));
  }
  const sortedDates = [...dateSet].sort();

  const rows = [];
  for (const iso of sortedDates) {
    const info = await computeMaintenanceTarget(new Date(iso + 'T12:00:00'));
    if (!info) continue;
    rows.push([iso, info.targetKcal, Math.round(info.weightAvg * 100) / 100, WEIGHT_AVG_WINDOW_DAYS]);
  }

  if (rows.length > 0) {
    await apiCall(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/DailyTargets!A2:append?valueInputOption=RAW`,
      { method: 'POST', body: JSON.stringify({ values: rows }) }
    );
  }

  await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Metadata!A1:B2?valueInputOption=RAW`,
    {
      method: 'PUT',
      body: JSON.stringify({
        values: [
          ['schema_version', 4],
          ['entry_conventions', ENTRY_CONVENTION_NOTE],
        ],
      }),
    }
  );

  console.log('[sync] Sheet at v4, backfilled', rows.length, 'DailyTargets rows');
  return true;
}

// v4 → v5: extend the Entries header with a single new column P (ai_reasoning),
// so future Gemini estimates can record their explanation alongside the
// suggested calories. No per-row backfill — older rows simply have a blank cell.
async function migrateSheetV4ToV5() {
  const sheetId = getSheetId();
  if (!sheetId) return false;

  const headerRead = await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Entries!A1:P1`
  );
  const headerRow = headerRead.values?.[0] || [];
  const isV5 = headersMatch(headerRow, ENTRIES_HEADER_V5);
  const isV3Shape = headersMatch(headerRow, ENTRIES_HEADER_V3)
    && (headerRow.length === ENTRIES_HEADER_V3.length || !headerRow[ENTRIES_HEADER_V3.length]);
  if (!isV5 && !isV3Shape) {
    throw new Error('Refusing to migrate: Entries header is neither v3 nor v5 shape');
  }

  if (!isV5) {
    console.log('[sync] Migrating sheet v4→v5…');
    // Single-cell write: extend header to include column P. Existing rows leave
    // column P blank, which pullEntriesFromSheet reads as an empty aiReasoning.
    await apiCall(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Entries!P1?valueInputOption=RAW`,
      { method: 'PUT', body: JSON.stringify({ values: [['ai_reasoning']] }) }
    );
  } else {
    console.log('[sync] Sheet already at v5 shape — just bumping Metadata');
  }

  // Hardcode 5 (not SHEET_SCHEMA_VERSION) so that if a future migration ever
  // chains after this one and is interrupted, the sheet's recorded version
  // matches the actual on-disk shape, not the app's target.
  await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Metadata!A1:B2?valueInputOption=RAW`,
    {
      method: 'PUT',
      body: JSON.stringify({
        values: [
          ['schema_version', 5],
          ['entry_conventions', ENTRY_CONVENTION_NOTE],
        ],
      }),
    }
  );

  console.log('[sync] Sheet at v5');
  return true;
}

// Per-session cache: iso-date string → 1-based row number in DailyTargets sheet.
const dailyTargetsRowCache = new Map();

async function upsertDailyTargetForDate(date) {
  if (!getSheetId() || !tokenValid() || !schemaCompatible) return;
  if (!localStorage.getItem(DAILY_TARGETS_READY_KEY)) return;
  const info = await computeMaintenanceTarget(date);
  if (!info) return;

  const sheetId = getSheetId();
  const iso = new Date(date).toISOString().slice(0, 10);

  let rowNum = dailyTargetsRowCache.get(iso);
  if (!rowNum) {
    const colA = await apiCall(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/DailyTargets!A:A`
    );
    const col = colA.values || [];
    const idx = col.findIndex((r, i) => i > 0 && r[0] === iso);
    rowNum = idx !== -1 ? idx + 1 : col.length + 1;
    dailyTargetsRowCache.set(iso, rowNum);
  }

  await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/DailyTargets!A${rowNum}:D${rowNum}?valueInputOption=RAW`,
    {
      method: 'PUT',
      body: JSON.stringify({
        values: [[iso, info.targetKcal, Math.round(info.weightAvg * 100) / 100, WEIGHT_AVG_WINDOW_DAYS]],
      }),
    }
  );
  console.log('[sync] DailyTargets upserted for', iso);
}

async function upsertDailyTargetsForEntries(entries) {
  if (!localStorage.getItem(DAILY_TARGETS_READY_KEY)) return;
  const today = new Date();
  const datesToUpsert = new Set();

  for (const entry of entries) {
    if (!entry.timestamp) continue;
    const entryDate = new Date(entry.timestamp);
    const iso = entryDate.toISOString().slice(0, 10);

    if (entry.type === 'weight') {
      // Weight on D → targets for D+1 through D+7 use this weight. Update them.
      for (let i = 1; i <= WEIGHT_AVG_WINDOW_DAYS; i++) {
        const d = new Date(entryDate);
        d.setDate(d.getDate() + i);
        if (d <= today) datesToUpsert.add(d.toISOString().slice(0, 10));
      }
    } else if (entry.type === 'food' || entry.type === 'workout') {
      datesToUpsert.add(iso);
    }
  }

  for (const iso of datesToUpsert) {
    await upsertDailyTargetForDate(new Date(iso + 'T12:00:00')).catch(err =>
      console.warn('[sync] upsertDailyTargetForDate failed for', iso, ':', err.message)
    );
  }
}

// Pull entries from sheet → local, with sheet-wins merge by uuid. Local-only rows are
// left alone (the syncUnsynced path pushes them up). Returns the count of rows processed.
async function pullEntriesFromSheet() {
  if (!getSheetId()) return 0;
  const sheetId = getSheetId();

  try {
    const version = await readSheetSchemaVersion(sheetId);

    if (version == null) {
      // No Metadata tab → either legacy v1 or a foreign sheet. Header check + cascade migrate.
      await migrateSheetV1ToV2();
      await migrateSheetV2ToV3();
      await migrateSheetV3ToV4();
      await migrateSheetV4ToV5();
    } else if (version > SHEET_SCHEMA_VERSION) {
      schemaCompatible = false;
      console.warn('[sync] Sheet schema v' + version + ' is newer than this app understands (v' + SHEET_SCHEMA_VERSION + '). Pull & push disabled.');
      setSyncStatus(`Sheet was written by a newer app version (v${version}). Update the PWA to sync.`, 'error');
      return 0;
    } else if (version < SHEET_SCHEMA_VERSION) {
      if (version < 2) await migrateSheetV1ToV2();
      if (version < 3) await migrateSheetV2ToV3();
      if (version < 4) await migrateSheetV3ToV4();
      if (version < 5) await migrateSheetV4ToV5();
    }
    schemaCompatible = true;

    const data = await apiCall(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${ENTRIES_RANGE_ALL}`
    );
    const rows = data.values || [];
    if (rows.length <= 1) return 0;

    const sheetUuids = new Set();
    let added = 0, updated = 0;
    for (const row of rows.slice(1)) {
      const uuid = row[0];
      if (!uuid) continue;
      sheetUuids.add(uuid);
      const type = row[3] || 'food';
      const rawValue = row[4] || '';
      const fields = {
        uuid,
        timestamp: Number(row[1]) || Date.parse(row[2]) || Date.now(),
        type,
        notes: row[5] || '',
        timeCategory: row[6] || '',
        calories: row[7] ? Number(row[7]) : undefined,
        rawInput: row[9] || '',
        aiSuggestedTitle: row[10] || '',
        aiSuggestedCalories: row[11] !== '' && row[11] != null ? Number(row[11]) : undefined,
        calorieSource: row[12] || '',
        calorieConfidence: row[13] || '',
        effort: row[14] || '',
        aiReasoning: row[15] || '',
        synced: true,
      };
      if (TYPES[type]?.inputKind === 'text') {
        fields.text = rawValue;
        fields.value = undefined;
      } else {
        fields.value = rawValue !== '' ? Number(rawValue) : undefined;
        fields.text = undefined;
      }

      const existing = await db.entries.where('uuid').equals(uuid).first();
      if (existing?.dirty) continue; // local edit still to be pushed
      if (existing) {
        await db.entries.update(existing.id, fields);
        updated++;
      } else {
        await db.entries.add(fields);
        added++;
      }
    }
    // Propagate cross-device deletes: any local entry that was once in the sheet
    // (synced: true) but whose uuid is no longer in the sheet snapshot was deleted
    // on another device. Local-only entries (synced: false) are protected.
    const removed = await db.entries
      .filter((e) => e.synced === true && !e.dirty && e.uuid && !sheetUuids.has(e.uuid))
      .delete();

    console.log(`[sync] Pulled ${added + updated} entries (${added} new, ${updated} updated, ${removed} removed)`);
    if (typeof refreshList === 'function') refreshList();
    if (typeof rebuildFrequentFoods === 'function') rebuildFrequentFoods();
    return added + updated + removed;
  } catch (err) {
    console.warn('[sync] pullEntriesFromSheet failed:', err.message);
    setSyncStatus(`Pull failed: ${err.message.slice(0, 100)}`, 'error');
    return 0;
  }
}

function entryToRow(e) {
  const now = new Date().toISOString();
  return [
    e.uuid,
    e.timestamp,
    new Date(e.timestamp).toISOString(),
    e.type,
    e.value != null ? e.value : (e.text || ''),
    e.notes || '',
    e.timeCategory || '',
    e.calories || '',
    now,
    e.rawInput || '',
    e.aiSuggestedTitle || '',
    e.aiSuggestedCalories != null ? e.aiSuggestedCalories : '',
    e.calorieSource || '',
    e.calorieConfidence || '',
    e.effort || '',
    e.aiReasoning || '',
  ];
}

async function syncEntriesToSheet(entriesArray) {
  if (!entriesArray.length) return;
  if (!schemaCompatible) { console.warn('[sync] push blocked: sheet schema incompatible'); return; }
  await ensureFreshToken();
  await ensureSheet();
  const sheetId = getSheetId();
  const rows = entriesArray.map(entryToRow);
  await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Entries!A1:append?valueInputOption=RAW`,
    { method: 'POST', body: JSON.stringify({ values: rows }) }
  );
  renderSyncUI();
  console.log('[sync] Synced', rows.length, 'entries');
  upsertDailyTargetsForEntries(entriesArray).catch(() => {});
}

async function findRowIndexByUuid(sheetId, uuid) {
  const colA = await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Entries!A:A`
  );
  const rows = colA.values || [];
  return rows.findIndex((r, i) => i > 0 && String(r[0]) === String(uuid));
}

async function deleteEntryFromSheet(uuid) {
  if (!getSheetId() || !schemaCompatible) return;
  try {
    await ensureFreshToken();
    const sheetId = getSheetId();
    const rowIndex = await findRowIndexByUuid(sheetId, uuid);
    if (rowIndex === -1) {
      console.log('[sync] Entry not found in sheet, skipping row delete');
      return;
    }
    await apiCall(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({
        requests: [{
          deleteDimension: {
            range: {
              sheetId: getSheetGid(),
              dimension: 'ROWS',
              startIndex: rowIndex,
              endIndex: rowIndex + 1,
            },
          },
        }],
      }),
    });
    console.log('[sync] Row deleted from sheet');
  } catch (err) {
    console.warn('[sync] deleteEntryFromSheet failed:', err.message);
  }
}

async function updateEntryInSheet(entry) {
  if (!getSheetId() || !schemaCompatible) return;
  await ensureFreshToken();
  const sheetId = getSheetId();
  const rowIndex = await findRowIndexByUuid(sheetId, entry.uuid);
  if (rowIndex === -1) {
    console.log('[sync] updateEntryInSheet: entry not found in sheet');
    return;
  }
  const range = ENTRIES_ROW_RANGE(rowIndex + 1);
  await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}?valueInputOption=RAW`,
    { method: 'PUT', body: JSON.stringify({ values: [entryToRow(entry)] }) }
  );
  console.log('[sync] Row updated in sheet:', entry.uuid);
  upsertDailyTargetsForEntries([entry]).catch(() => {});
  return true;
}

function extractSheetId(input) {
  const trimmed = (input || '').trim();
  if (!trimmed) return null;
  const m = trimmed.match(/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  // Bare ID (Google sheet IDs are at least ~20 chars of base64url alphabet)
  if (/^[a-zA-Z0-9_-]{20,}$/.test(trimmed)) return trimmed;
  return null;
}

async function attachToSheet(input) {
  const sheetId = extractSheetId(input);
  if (!sheetId) throw new Error('Could not find a sheet ID in that URL');

  // Validate the target. We need a token before we can call anything.
  await ensureFreshToken();

  // Probe: does the sheet even open for us? Drive.file scope only grants files
  // this client previously created — a wrong-account or never-seen sheet 403s here.
  const meta = await apiCall(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=sheets.properties`
  );
  const entriesSheet = (meta.sheets || []).find(s => s.properties?.title === 'Entries');
  if (!entriesSheet) throw new Error('Sheet has no "Entries" tab — wrong file?');

  // Stash sheet ID + gid before any migration runs (migrateSheetV1ToV2 reads them).
  setSheetId(sheetId);
  setSheetGid(entriesSheet.properties.sheetId);

  // Validate schema. Missing Metadata → must be v1/v2 with a known header shape, or refuse.
  const version = await readSheetSchemaVersion(sheetId);
  if (version == null) {
    const headerRead = await apiCall(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${ENTRIES_RANGE_HEADER}`
    );
    const headerRow = headerRead.values?.[0] || [];
    if (!headersMatch(headerRow, ENTRIES_HEADER_V1)
      && !headersMatch(headerRow, ENTRIES_HEADER_V2)
      && !headersMatch(headerRow, ENTRIES_HEADER_V3)) {
      clearSheetId();
      clearSheetGid();
      throw new Error("Doesn't look like a Food & Weight sheet");
    }
  } else if (version > SHEET_SCHEMA_VERSION) {
    clearSheetId();
    clearSheetGid();
    throw new Error(`Sheet schema v${version} is newer than this app understands`);
  }

  // localStorage cookie so we won't try to add an AI_Context tab — assume the attached sheet has one
  // (legacy sheets do; ensureAIContextSheet handles the no-op case safely on its own).
  localStorage.setItem(AI_CONTEXT_READY_KEY, '1');
}

async function actionConnect() {
  setSyncStatus('');
  const inputVal = syncUI.url?.value || '';
  try {
    if (inputVal.trim()) {
      console.log('[sync] Attaching to existing sheet…');
      setSyncStatus('Attaching…', 'info');
      await requestToken({ silent: false });
      await captureEmailIfNeeded();
      await attachToSheet(inputVal);
      if (syncUI.url) syncUI.url.value = '';
      await ensureAIContextSheet();
      await ensureDailyTargetsSheet();
      await pullContextFromSheet();
      await pullProfileAndGoalFromSheet();
      const n = await pullEntriesFromSheet();
      renderSyncUI();
      queueSheetSync();
      setSyncStatus(`Attached. Pulled ${n} entries.`, 'ok');
    } else {
      console.log('[sync] Creating new sheet…');
      setSyncStatus('Creating sheet…', 'info');
      await requestToken({ silent: false });
      await captureEmailIfNeeded();
      await ensureSheet();
      await ensureAIContextSheet();
      await ensureDailyTargetsSheet();
      await pullContextFromSheet();
      await pullProfileAndGoalFromSheet();
      await pullEntriesFromSheet();
      renderSyncUI();
      queueSheetSync();
      // Push current profile/goal so a freshly created sheet has the values on first connect.
      pushProfileAndGoalToSheet().catch(() => {});
      setSyncStatus('Connected.', 'ok');
    }
  } catch (err) {
    console.warn('[sync] Connect failed:', err.message);
    setSyncStatus(`Connect failed: ${err.message.slice(0, 120)}`, 'error');
  }
}

async function actionRefresh() {
  if (!getSheetId()) { setSyncStatus('No sheet connected.', 'error'); return; }
  setSyncStatus('Refreshing…', 'info');
  try {
    await ensureFreshToken();
    await pullContextFromSheet();
    await pullProfileAndGoalFromSheet();
    const n = await pullEntriesFromSheet();
    setSyncStatus(`Refreshed ${n} entries.`, 'ok');
  } catch (err) {
    setSyncStatus(`Refresh failed: ${err.message.slice(0, 120)}`, 'error');
  }
}

function actionForget() {
  clearSheetId();
  clearSheetGid();
  clearEmail();
  localStorage.removeItem(AI_CONTEXT_READY_KEY);
  localStorage.removeItem(DAILY_TARGETS_READY_KEY);
  dailyTargetsRowCache.clear();
  accessToken = null;
  tokenExpiresAt = 0;
  clearCachedToken();
  schemaCompatible = true;
  db.entries.toCollection().modify({ synced: false }).catch(() => {});
  console.log('[sync] Local state cleared');
  renderSyncUI();
  setSyncStatus('Disconnected.', 'info');
}

if (syncUI.connect) syncUI.connect.addEventListener('click', actionConnect);
if (syncUI.refresh) syncUI.refresh.addEventListener('click', actionRefresh);
if (syncUI.forget) syncUI.forget.addEventListener('click', actionForget);

function initOnLoad() {
  if (!window.google?.accounts?.oauth2) {
    setTimeout(initOnLoad, 200);
    return;
  }
  renderSyncUI();
  if (!getSheetId()) return;

  const hadCachedToken = loadCachedToken();
  (async () => {
    if (!tokenValid()) {
      await requestToken({ silent: true });
      console.log('[sync] Silent re-auth ok');
    } else {
      console.log('[sync] Reusing cached token (skipping OAuth)');
    }
    await captureEmailIfNeeded();
    await ensureAIContextSheet();
    await ensureDailyTargetsSheet();
    await pullContextFromSheet();
    await pullProfileAndGoalFromSheet();
    await pullEntriesFromSheet();
    renderSyncUI();
    queueSheetSync();
  })().catch((err) => {
    console.warn('[sync] init failed:', err.message);
    if (hadCachedToken) {
      // Cached token may have been revoked server-side — drop it so next attempt re-auths.
      accessToken = null;
      tokenExpiresAt = 0;
      clearCachedToken();
    }
  });
}

initOnLoad();

/**
 * Personal Telegram File Backup Worker
 * ------------------------------------
 * A lightweight Cloudflare Worker that backs up local files from mobile,
 * laptop, or CLI watchers directly to a user's custom Telegram Chat ID.
 *
 * Not a media hosting engine: no D1 database, no R2 bucket, no public URLs.
 */

const DEFAULT_MAX_SIZE_MB = 50; // Telegram Bot API sendDocument limit (50 MB)
let tablesReady = false;
const seenFoldersCache = new Set();

export async function handleBackupScheduled(event, env, ctx) {
  ctx.waitUntil(purgeExpiredDeleted(env));
}

export async function handleBackupRoutes(request, env, ctx, authHelpers = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const { USERNAME, PASSWORD, authenticate } = authHelpers;

  try {
    if (path === '/backup' && request.method === 'GET') {
        return new Response(renderWebAppHtml(env), {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }

      if (path === '/backup-manifest.json' && request.method === 'GET') {
        return jsonResponse(buildManifest(), 200, {
          'Content-Type': 'application/manifest+json; charset=utf-8',
        });
      }

      if (path === '/api/health' && request.method === 'GET') {
        return jsonResponse({
          ok: true,
          service: 'telegram-file-backup',
          configured: Boolean(env.TG_BOT_TOKEN),
          auth_required: Boolean(env.ACCESS_KEY),
          d1_enabled: Boolean(env.DATABASE),
          max_size_mb: getMaxSizeMb(env),
        });
      }

      if (path === '/api/bot-info' && request.method === 'GET') {
        return await handleBotInfo(request, env);
      }

      if (path === '/api/verify-chat' && request.method === 'POST') {
        return await handleVerifyChat(request, env);
      }

      if (path === '/api/state' && request.method === 'GET') {
        return await handleGetState(request, env);
      }

      if (path === '/api/state' && request.method === 'POST') {
        return await handleSaveState(request, env);
      }

      if (path === '/api/checkpoint' && request.method === 'GET') {
        return await handleGetCheckpoint(request, env);
      }

      if (path === '/api/checkpoint' && request.method === 'POST') {
        return await handleSaveCheckpoint(request, env);
      }

      if (path === '/api/backup' && request.method === 'POST') {
        return await handleBackupUpload(request, env);
      }

      if (path === '/api/backup-group' && request.method === 'POST') {
        return await handleBackupGroupUpload(request, env);
      }

      if (path === '/api/log' && request.method === 'POST') {
        return await handleBackupLog(request, env);
      }

      if (path === '/api/setup-webhook' && request.method === 'GET') {
        return await handleSetupWebhook(request, env);
      }

      if (path === '/api/webhook-info' && request.method === 'GET') {
        const info = await telegramApi(env.TG_BOT_TOKEN, 'getWebhookInfo');
        return jsonResponse({ ok: true, webhook: info });
      }

      if (path === '/telegram-webhook' && request.method === 'POST') {
        return await handleTelegramWebhook(request, env);
      }

      if (path === '/admin/api/backups' && request.method === 'GET') {
        if (authenticate && !authenticate(request, USERNAME, PASSWORD)) {
          return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
        }
        return await handleAdminBackupsList(request, env);
      }

      if (path === '/admin/api/backup-download' && request.method === 'GET') {
        if (authenticate && !authenticate(request, USERNAME, PASSWORD)) {
          return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
        }
        return await handleAdminBackupDownload(request, env);
      }

      if (path === '/admin/api/backup-delete' && request.method === 'DELETE') {
        if (authenticate && !authenticate(request, USERNAME, PASSWORD)) {
          return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
        }
        return await handleAdminBackupDelete(request, env);
      }

      return null;
    } catch (err) {
      return jsonResponse(
        { ok: false, error: err?.message || 'Internal server error' },
        500
      );
    }
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Access-Key, Authorization',
  };
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(),
      ...extraHeaders,
    },
  });
}

function getMaxSizeMb(env) {
  const parsed = Number(env.MAX_SIZE_MB);
  if (Number.isFinite(parsed) && parsed > 0 && parsed <= 50) {
    return parsed;
  }
  return DEFAULT_MAX_SIZE_MB;
}

function generateUserKey() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `tg_${hex}`;
}

async function resolveAuth(request, env, formAccessKey = '') {
  const headerKey = (request.headers.get('X-Access-Key') || '').trim();
  const authHeader = (request.headers.get('Authorization') || '').trim();
  const bearerKey = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const provided = headerKey || bearerKey || (formAccessKey || '').trim();

  // Check per-user D1 key first (auto-resolves owner_id)
  if (provided.startsWith('tg_') && env.DATABASE) {
    try {
      await ensureD1Tables(env.DATABASE);
      const row = await env.DATABASE.prepare(
        `SELECT owner_id, is_revoked FROM user_keys WHERE api_key = ?`
      )
        .bind(provided)
        .first();
      if (row && !row.is_revoked) {
        return { ok: true, ownerId: String(row.owner_id) };
      }
    } catch {
      // Fall through to master key check
    }
  }

  const requiredKey = (env.ACCESS_KEY || '').trim();
  if (!requiredKey) {
    return { ok: true, ownerId: '' };
  }
  if (provided === requiredKey) {
    return { ok: true, ownerId: '' };
  }
  return { ok: false, ownerId: '' };
}

function normalizeChatId(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw).trim();
}

function isValidChatIdFormat(chatId) {
  // Numeric chat ID (positive for users, negative for groups/channels like -100...)
  // or @channelusername
  return /^-?\d{5,20}$/.test(chatId) || /^@[a-zA-Z0-9_]{5,32}$/.test(chatId);
}

async function telegramApi(botToken, method, body = null, isFormData = false) {
  const endpoint = `https://api.telegram.org/bot${botToken}/${method}`;
  const init = { method: body ? 'POST' : 'GET' };

  if (body) {
    if (isFormData) {
      init.body = body;
    } else {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
  }

  const res = await fetch(endpoint, init);
  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new Error(`Telegram API returned non-JSON response (${res.status})`);
  }

  if (!payload.ok) {
    const desc = payload.description || `Telegram API error (${res.status})`;
    const err = new Error(desc);
    err.telegramCode = payload.error_code || res.status;
    if (payload.parameters?.retry_after) {
      err.retryAfter = Number(payload.parameters.retry_after);
    }
    throw err;
  }

  return payload.result;
}

async function handleBotInfo(request, env) {
  if (!env.TG_BOT_TOKEN) {
    return jsonResponse(
      { ok: false, error: 'Worker is missing TG_BOT_TOKEN secret.' },
      500
    );
  }

  const bot = await telegramApi(env.TG_BOT_TOKEN, 'getMe');
  return jsonResponse({
    ok: true,
    bot: {
      id: bot.id,
      username: bot.username,
      first_name: bot.first_name,
    },
    auth_required: Boolean(env.ACCESS_KEY),
    max_size_mb: getMaxSizeMb(env),
  });
}

async function handleVerifyChat(request, env) {
  if (!env.TG_BOT_TOKEN) {
    return jsonResponse(
      { ok: false, error: 'Worker is missing TG_BOT_TOKEN secret.' },
      500
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400);
  }

  const auth = await resolveAuth(request, env, body?.access_key);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: 'Invalid or missing Access Key. Send /mykey to the bot to get yours.' }, 401);
  }

  const chatId = normalizeChatId(body?.chat_id || env.DEFAULT_CHAT_ID);
  if (!chatId || !isValidChatIdFormat(chatId)) {
    return jsonResponse(
      {
        ok: false,
        error:
          'Invalid Telegram Chat ID. Use a numeric ID like -1001234567890 (channel/group) or your user ID.',
      },
      400
    );
  }

  try {
    const [bot, chat] = await Promise.all([
      telegramApi(env.TG_BOT_TOKEN, 'getMe'),
      telegramApi(env.TG_BOT_TOKEN, 'getChat', { chat_id: chatId }),
    ]);

    let memberStatus = 'unknown';
    let isAdmin = false;
    let canPost = true;
    let canManageTopics = false;

    if (chat.type === 'private') {
      memberStatus = 'private_chat';
      isAdmin = true;
      canPost = true;
    } else {
      const member = await telegramApi(env.TG_BOT_TOKEN, 'getChatMember', {
        chat_id: chatId,
        user_id: bot.id,
      });
      memberStatus = member.status;
      isAdmin = member.status === 'administrator' || member.status === 'creator';
      canManageTopics =
        member.status === 'creator' || Boolean(member.can_manage_topics);

      if (chat.type === 'channel') {
        canPost = isAdmin && member.can_post_messages !== false;
      } else {
        // group or supergroup
        canPost = isAdmin || member.status === 'member';
      }
    }

    return jsonResponse({
      ok: true,
      bot_username: bot.username,
      chat: {
        id: chat.id,
        title: chat.title || chat.username || chat.first_name || String(chat.id),
        type: chat.type,
        is_forum: Boolean(chat.is_forum),
      },
      member_status: memberStatus,
      is_admin: isAdmin,
      can_post: canPost,
      can_manage_topics: canManageTopics,
    });
  } catch (err) {
    return jsonResponse(
      {
        ok: false,
        error: err.message,
        hint:
          'Make sure the bot is added to your channel/group as an Administrator (or you sent /start to the bot for private chat).',
      },
      400
    );
  }
}

async function ensureD1Tables(db) {
  if (tablesReady) return;
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS folder_hashes (
        chat_id TEXT NOT NULL,
        device TEXT NOT NULL,
        root_path TEXT NOT NULL,
        rel_dir TEXT NOT NULL,
        folder_hash TEXT NOT NULL,
        file_count INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (chat_id, device, root_path, rel_dir)
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS backed_up_files (
        chat_id TEXT NOT NULL,
        device TEXT NOT NULL,
        root_path TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime_ns TEXT NOT NULL,
        message_id INTEGER,
        updated_at TEXT NOT NULL,
        owner_id TEXT DEFAULT '',
        parent_dir TEXT DEFAULT '.',
        file_name TEXT DEFAULT '',
        tg_file_id TEXT DEFAULT '',
        PRIMARY KEY (chat_id, device, root_path, rel_path)
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS shelf_folders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        device TEXT NOT NULL,
        root_path TEXT NOT NULL,
        rel_dir TEXT NOT NULL,
        parent_dir TEXT NOT NULL,
        folder_name TEXT NOT NULL,
        thread_id INTEGER DEFAULT 0,
        updated_at TEXT NOT NULL,
        UNIQUE(owner_id, chat_id, device, root_path, rel_dir)
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS user_keys (
        owner_id TEXT PRIMARY KEY,
        api_key TEXT UNIQUE NOT NULL,
        username TEXT DEFAULT '',
        is_revoked INTEGER DEFAULT 0,
        created_at TEXT NOT NULL
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS recently_deleted (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        thread_id INTEGER DEFAULT 0,
        file_name TEXT DEFAULT '',
        deleted_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS usage_daily (
        day TEXT PRIMARY KEY,
        worker_requests INTEGER DEFAULT 0,
        d1_rows_read INTEGER DEFAULT 0,
        d1_rows_written INTEGER DEFAULT 0,
        db_size_bytes INTEGER DEFAULT 0
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS sync_checkpoints (
        chat_id TEXT NOT NULL,
        device TEXT NOT NULL,
        root_path TEXT NOT NULL,
        db_hash TEXT NOT NULL,
        snapshot_msg_id INTEGER DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (chat_id, device, root_path)
      )`
    ),
  ]);

  // Safe migrations for existing tables
  const alters = [
    "ALTER TABLE backed_up_files ADD COLUMN owner_id TEXT DEFAULT ''",
    "ALTER TABLE backed_up_files ADD COLUMN parent_dir TEXT DEFAULT '.'",
    "ALTER TABLE backed_up_files ADD COLUMN file_name TEXT DEFAULT ''",
    "ALTER TABLE backed_up_files ADD COLUMN tg_file_id TEXT DEFAULT ''",
    "ALTER TABLE shelf_folders ADD COLUMN thread_id INTEGER DEFAULT 0",
  ];
  for (const sql of alters) {
    try {
      await db.prepare(sql).run();
    } catch {
      // Column already exists
    }
  }
  tablesReady = true;
}

function splitRelPath(relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const idx = clean.lastIndexOf('/');
  if (idx === -1) {
    return { parentDir: '.', fileName: clean };
  }
  return {
    parentDir: clean.slice(0, idx) || '.',
    fileName: clean.slice(idx + 1),
  };
}

function getAncestorDirs(relDir) {
  const dirs = ['.'];
  if (!relDir || relDir === '.') return dirs;
  const parts = relDir.split('/').filter(Boolean);
  let acc = '';
  for (const p of parts) {
    acc = acc ? `${acc}/${p}` : p;
    dirs.push(acc);
  }
  return dirs;
}

async function upsertShelfFolders(db, ownerId, chatId, device, rootPath, relDirs) {
  if (!ownerId || !relDirs.length) return;
  const nowIso = new Date().toISOString();
  const seen = new Set();
  const stmts = [];

  for (const dir of relDirs) {
    for (const anc of getAncestorDirs(dir)) {
      if (seen.has(anc)) continue;
      seen.add(anc);
      const cacheKey = `${ownerId}|${chatId}|${device}|${rootPath}|${anc}`;
      if (seenFoldersCache.has(cacheKey)) continue;
      if (seenFoldersCache.size > 4000) seenFoldersCache.clear();
      seenFoldersCache.add(cacheKey);

      const { parentDir, fileName } = anc === '.'
        ? { parentDir: '', fileName: rootPath }
        : splitRelPath(anc);
      stmts.push(
        db.prepare(
          `INSERT OR IGNORE INTO shelf_folders (owner_id, chat_id, device, root_path, rel_dir, parent_dir, folder_name, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(ownerId, chatId, device, rootPath, anc, parentDir, fileName, nowIso)
      );
    }
  }

  for (let i = 0; i < stmts.length; i += 50) {
    await db.batch(stmts.slice(i, i + 50));
  }
}

async function handleGetCheckpoint(request, env) {
  const auth = await resolveAuth(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: 'Invalid or missing Access Key.' }, 401);
  }
  if (!env.DATABASE) {
    return jsonResponse({ ok: true, d1_enabled: false, db_hash: '' });
  }
  const url = new URL(request.url);
  const chatId = normalizeChatId(url.searchParams.get('chat_id') || env.DEFAULT_CHAT_ID);
  const device = (url.searchParams.get('device') || '').trim();
  const rootPath = (url.searchParams.get('root_path') || '').trim();
  if (!chatId || !device || !rootPath) {
    return jsonResponse({ ok: false, error: 'Missing chat_id, device, or root_path.' }, 400);
  }
  await ensureD1Tables(env.DATABASE);
  const row = await env.DATABASE.prepare(
    `SELECT db_hash, snapshot_msg_id, updated_at FROM sync_checkpoints
     WHERE chat_id = ? AND device = ? AND root_path = ?`
  )
    .bind(chatId, device, rootPath)
    .first();
  return jsonResponse({
    ok: true,
    d1_enabled: true,
    db_hash: row?.db_hash || '',
    snapshot_msg_id: row?.snapshot_msg_id || 0,
    updated_at: row?.updated_at || '',
  });
}

async function handleSaveCheckpoint(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400);
  }
  const auth = await resolveAuth(request, env, body?.access_key);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: 'Invalid or missing Access Key.' }, 401);
  }
  if (!env.DATABASE) {
    return jsonResponse({ ok: true, d1_enabled: false });
  }
  const chatId = normalizeChatId(body?.chat_id || env.DEFAULT_CHAT_ID);
  const device = String(body?.device || '').trim();
  const rootPath = String(body?.root_path || '').trim();
  const dbHash = String(body?.db_hash || '').trim();
  const snapshotMsgId = Number(body?.snapshot_msg_id || 0);
  if (!chatId || !device || !rootPath || !dbHash) {
    return jsonResponse({ ok: false, error: 'Missing required fields.' }, 400);
  }
  await ensureD1Tables(env.DATABASE);
  await env.DATABASE.prepare(
    `INSERT INTO sync_checkpoints (chat_id, device, root_path, db_hash, snapshot_msg_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(chat_id, device, root_path) DO UPDATE SET
       db_hash = excluded.db_hash,
       snapshot_msg_id = excluded.snapshot_msg_id,
       updated_at = excluded.updated_at`
  )
    .bind(chatId, device, rootPath, dbHash, snapshotMsgId, new Date().toISOString())
    .run();
  return jsonResponse({ ok: true, d1_enabled: true });
}

async function handleGetState(request, env) {
  const auth = await resolveAuth(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: 'Invalid or missing Access Key. Send /mykey to the bot to get yours.' }, 401);
  }
  if (!env.DATABASE) {
    return jsonResponse({ ok: true, d1_enabled: false, folders: {}, files: {} });
  }

  const url = new URL(request.url);
  const chatId = normalizeChatId(url.searchParams.get('chat_id') || env.DEFAULT_CHAT_ID);
  const device = (url.searchParams.get('device') || '').trim();
  const rootPath = (url.searchParams.get('root_path') || '').trim();

  if (!chatId || !device || !rootPath) {
    return jsonResponse(
      { ok: false, error: 'Missing chat_id, device, or root_path query parameter.' },
      400
    );
  }

  await ensureD1Tables(env.DATABASE);

  const [folderRows, fileRows] = await Promise.all([
    env.DATABASE.prepare(
      `SELECT rel_dir, folder_hash, file_count, total_bytes
       FROM folder_hashes WHERE chat_id = ? AND device = ? AND root_path = ?`
    )
      .bind(chatId, device, rootPath)
      .all(),
    env.DATABASE.prepare(
      `SELECT rel_path, size, mtime_ns, message_id
       FROM backed_up_files WHERE chat_id = ? AND device = ? AND root_path = ?`
    )
      .bind(chatId, device, rootPath)
      .all(),
  ]);

  const folders = {};
  for (const r of folderRows.results || []) {
    folders[r.rel_dir] = {
      folder_hash: r.folder_hash,
      file_count: r.file_count,
      total_bytes: r.total_bytes,
    };
  }

  const files = {};
  for (const r of fileRows.results || []) {
    files[r.rel_path] = {
      size: r.size,
      mtime_ns: r.mtime_ns,
      message_id: r.message_id,
    };
  }

  const rr = (folderRows.meta?.rows_read || 0) + (fileRows.meta?.rows_read || 0);
  const sz = fileRows.meta?.size_after || folderRows.meta?.size_after || 0;
  if (rr > 0 || sz > 0) {
    await recordDailyUsage(env, 0, rr, 0, sz);
  }

  return jsonResponse({ ok: true, d1_enabled: true, folders, files });
}

async function handleSaveState(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400);
  }

  const auth = await resolveAuth(request, env, body?.access_key);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: 'Invalid or missing Access Key. Send /mykey to the bot to get yours.' }, 401);
  }
  if (!env.DATABASE) {
    return jsonResponse({ ok: true, d1_enabled: false, saved: 0 });
  }

  const chatId = normalizeChatId(body?.chat_id || env.DEFAULT_CHAT_ID);
  const device = String(body?.device || '').trim();
  const rootPath = String(body?.root_path || '').trim();
  if (!chatId || !device || !rootPath) {
    return jsonResponse(
      { ok: false, error: 'Missing chat_id, device, or root_path.' },
      400
    );
  }

  await ensureD1Tables(env.DATABASE);
  const nowIso = new Date().toISOString();
  const stmts = [];

  const ownerId = auth.ownerId || normalizeChatId(body?.owner_id || '');
  const relDirsToSync = [];

  for (const f of body.folders || []) {
    const relDir = String(f.rel_dir);
    relDirsToSync.push(relDir);
    stmts.push(
      env.DATABASE.prepare(
        `INSERT INTO folder_hashes (chat_id, device, root_path, rel_dir, folder_hash, file_count, total_bytes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, device, root_path, rel_dir) DO UPDATE SET
           folder_hash = excluded.folder_hash,
           file_count = excluded.file_count,
           total_bytes = excluded.total_bytes,
           updated_at = excluded.updated_at`
      ).bind(
        chatId,
        device,
        rootPath,
        relDir,
        String(f.folder_hash),
        Number(f.file_count || 0),
        Number(f.total_bytes || 0),
        nowIso
      )
    );
  }

  for (const file of body.files || []) {
    const relPath = String(file.rel_path);
    const { parentDir, fileName } = splitRelPath(relPath);
    relDirsToSync.push(parentDir);
    stmts.push(
      env.DATABASE.prepare(
        `INSERT INTO backed_up_files (chat_id, device, root_path, rel_path, size, mtime_ns, message_id, updated_at, owner_id, parent_dir, file_name, tg_file_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, device, root_path, rel_path) DO UPDATE SET
           size = excluded.size,
           mtime_ns = excluded.mtime_ns,
           message_id = excluded.message_id,
           updated_at = excluded.updated_at,
           owner_id = COALESCE(NULLIF(excluded.owner_id, ''), backed_up_files.owner_id),
           parent_dir = excluded.parent_dir,
           file_name = excluded.file_name,
           tg_file_id = COALESCE(NULLIF(excluded.tg_file_id, ''), backed_up_files.tg_file_id)`
      ).bind(
        chatId,
        device,
        rootPath,
        relPath,
        Number(file.size || 0),
        String(file.mtime_ns || '0'),
        file.message_id ?? null,
        nowIso,
        ownerId,
        parentDir,
        fileName,
        String(file.tg_file_id || '')
      )
    );
  }

  // D1 batch limit safety: chunk into batches of 50 statements
  let totalRead = 0;
  let totalWritten = 0;
  let lastSize = 0;
  for (let i = 0; i < stmts.length; i += 50) {
    const batchRes = await env.DATABASE.batch(stmts.slice(i, i + 50));
    for (const r of batchRes || []) {
      totalRead += r.meta?.rows_read || 0;
      totalWritten += r.meta?.rows_written || 0;
      if (r.meta?.size_after) lastSize = r.meta.size_after;
    }
  }
  if (totalRead > 0 || totalWritten > 0 || lastSize > 0) {
    await recordDailyUsage(env, 0, totalRead, totalWritten, lastSize);
  }

  if (ownerId && relDirsToSync.length) {
    await upsertShelfFolders(env.DATABASE, ownerId, chatId, device, rootPath, relDirsToSync);
  }

  return jsonResponse({ ok: true, d1_enabled: true, saved: stmts.length });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatBytes(bytes) {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function buildTelegramLink(chatId, messageId = 0, threadId = 0) {
  const cid = String(chatId || '').trim();
  if (!cid.startsWith('-100')) return null;
  const internalId = cid.slice(4);
  if (threadId > 0 && messageId > 0) {
    return `https://t.me/c/${internalId}/${threadId}/${messageId}`;
  }
  if (messageId > 0) {
    return `https://t.me/c/${internalId}/${messageId}`;
  }
  if (threadId > 0) {
    return `https://t.me/c/${internalId}/${threadId}`;
  }
  return null;
}

async function resolveForumThreadId(
  env,
  chatId,
  ownerId,
  device,
  rootPath,
  relDir,
  explicitThreadId,
  autoTopic
) {
  if (explicitThreadId) return Number(explicitThreadId);
  if (!autoTopic) return 0;

  // Check D1 first if available
  if (env.DATABASE && ownerId) {
    try {
      await ensureD1Tables(env.DATABASE);
      const existing = await env.DATABASE.prepare(
        `SELECT thread_id FROM shelf_folders
         WHERE owner_id = ? AND chat_id = ? AND device = ? AND root_path = ? AND rel_dir = ?`
      )
        .bind(ownerId, chatId, device, rootPath, relDir)
        .first();
      if (existing?.thread_id > 0) {
        return existing.thread_id;
      }
    } catch {
      // Ignore D1 lookup errors
    }
  }

  // Create a new Forum Topic for this folder
  const topicName = (relDir === '.' ? `${device} (Root)` : relDir).slice(0, 128);
  try {
    const topic = await telegramApi(env.TG_BOT_TOKEN, 'createForumTopic', {
      chat_id: chatId,
      name: topicName,
    });
    const newThreadId = Number(topic.message_thread_id || 0);
    if (newThreadId > 0 && env.DATABASE && ownerId) {
      try {
        await upsertShelfFolders(env.DATABASE, ownerId, chatId, device, rootPath, [relDir]);
        await env.DATABASE.prepare(
          `UPDATE shelf_folders SET thread_id = ?
           WHERE owner_id = ? AND chat_id = ? AND device = ? AND root_path = ? AND rel_dir = ?`
        )
          .bind(newThreadId, ownerId, chatId, device, rootPath, relDir)
          .run();
      } catch {
        // Non-fatal
      }
    }
    return newThreadId;
  } catch {
    // Chat might not be a forum or bot lacks can_manage_topics
    return 0;
  }
}

async function handleBackupUpload(request, env) {
  if (!env.TG_BOT_TOKEN) {
    return jsonResponse(
      { ok: false, error: 'Worker is missing TG_BOT_TOKEN secret.' },
      500
    );
  }

  const contentType = request.headers.get('Content-Type') || '';
  if (!contentType.includes('multipart/form-data')) {
    return jsonResponse(
      { ok: false, error: 'Expected multipart/form-data request.' },
      400
    );
  }

  const form = await request.formData();
  const accessKeyField = form.get('access_key');
  const auth = await resolveAuth(request, env, typeof accessKeyField === 'string' ? accessKeyField : '');
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: 'Invalid or missing Access Key. Send /mykey to the bot to get yours.' }, 401);
  }

  const file = form.get('file');
  if (!file || typeof file === 'string') {
    return jsonResponse({ ok: false, error: 'Missing file field.' }, 400);
  }

  const chatId = normalizeChatId(form.get('chat_id') || env.DEFAULT_CHAT_ID);
  if (!chatId || !isValidChatIdFormat(chatId)) {
    return jsonResponse(
      {
        ok: false,
        error: 'Missing or invalid chat_id. Set your Telegram Chat ID first.',
      },
      400
    );
  }

  const maxMb = getMaxSizeMb(env);
  const maxBytes = maxMb * 1024 * 1024;
  if (file.size > maxBytes) {
    return jsonResponse(
      {
        ok: false,
        error: `File "${file.name}" is ${formatBytes(file.size)}, which exceeds the ${maxMb} MB Telegram Bot API limit.`,
      },
      413
    );
  }

  const device = String(form.get('device') || 'Web').trim().slice(0, 64);
  const relativePath = String(form.get('relative_path') || '').trim().slice(0, 260);
  const customNote = String(form.get('caption') || '').trim().slice(0, 400);
  const silent = String(form.get('silent') || 'true') === 'true';
  const threadIdRaw = String(form.get('message_thread_id') || form.get('topic_id') || '').trim();
  const threadId = /^\d+$/.test(threadIdRaw) && Number(threadIdRaw) > 0 ? threadIdRaw : '';
  const sha256 = String(form.get('sha256') || '').trim().slice(0, 64);
  const fileMtime = String(form.get('file_mtime') || '').trim().slice(0, 40);
  const mimeType = String(form.get('mime_type') || file.type || '').trim().slice(0, 120);
  const chunkInfo = String(form.get('chunk_info') || '').trim().slice(0, 32);
  const totalSizeRaw = Number(form.get('total_size') || 0);

  const rootPathForCaption = String(form.get('root_path') || '').trim().slice(0, 260);
  const fullPathForCaption =
    rootPathForCaption && rootPathForCaption !== 'Web Uploads'
      ? (rootPathForCaption.endsWith('\\') || rootPathForCaption.endsWith('/')
          ? `${rootPathForCaption}${relativePath || file.name}`
          : `${rootPathForCaption}/${relativePath || file.name}`)
      : (relativePath || file.name || 'unnamed');

  const folderName = relativePath.includes('/')
    ? relativePath.slice(0, relativePath.lastIndexOf('/'))
    : '';

  const nowIso = new Date().toISOString();
  const captionLines = [
    `<b>File Backup</b>`,
    `<b>Name:</b> <code>${escapeHtml(file.name || 'unnamed')}</code>`,
  ];
  if (folderName) {
    captionLines.push(`<b>Folder:</b> <code>${escapeHtml(folderName)}</code>`);
  }
  captionLines.push(`<b>Path:</b> <code>${escapeHtml(fullPathForCaption)}</code>`);
  if (chunkInfo && totalSizeRaw > 0) {
    captionLines.push(
      `<b>Part:</b> ${escapeHtml(chunkInfo)} (Chunk: ${escapeHtml(formatBytes(file.size))} / Total: ${escapeHtml(formatBytes(totalSizeRaw))})`
    );
  } else {
    captionLines.push(`<b>Size:</b> ${escapeHtml(formatBytes(file.size))}`);
  }
  if (mimeType) {
    captionLines.push(`<b>Type:</b> <code>${escapeHtml(mimeType)}</code>`);
  }
  if (fileMtime) {
    captionLines.push(`<b>Modified:</b> ${escapeHtml(fileMtime)}`);
  }
  if (sha256) {
    captionLines.push(`<b>SHA-256:</b> <code>${escapeHtml(sha256)}</code>`);
  }
  captionLines.push(
    `<b>Device:</b> ${escapeHtml(device)}`,
    `<b>Backed up:</b> ${escapeHtml(nowIso)}`
  );
  if (customNote) {
    captionLines.push(`<b>Note:</b> ${escapeHtml(customNote)}`);
  }

  const autoTopic = String(form.get('auto_topic') || 'false') === 'true';
  const ownerIdForTopic = auth.ownerId || normalizeChatId(form.get('owner_id') || '');
  const rootPathForTopic = String(form.get('root_path') || 'Web Uploads').trim().slice(0, 260);
  const effectiveRelDir = folderName || '.';
  const resolvedThreadId = await resolveForumThreadId(
    env,
    chatId,
    ownerIdForTopic,
    device,
    rootPathForTopic,
    effectiveRelDir,
    threadId,
    autoTopic
  );

  const tgForm = new FormData();
  tgForm.append('chat_id', chatId);
  if (resolvedThreadId > 0) {
    tgForm.append('message_thread_id', String(resolvedThreadId));
  }
  tgForm.append('document', file, file.name || 'backup.bin');
  tgForm.append('caption', captionLines.join('\n'));
  tgForm.append('parse_mode', 'HTML');
  tgForm.append('disable_content_type_detection', 'true');
  if (silent) {
    tgForm.append('disable_notification', 'true');
  }

  try {
    const result = await telegramApi(env.TG_BOT_TOKEN, 'sendDocument', tgForm, true);
    const tgFileId = result.document?.file_id || '';
    const ownerId = ownerIdForTopic;
    const rootPath = rootPathForTopic;
    const effectiveRelPath = relativePath || file.name || 'unnamed';

    if (env.DATABASE && ownerId) {
      try {
        await ensureD1Tables(env.DATABASE);
        const { parentDir, fileName } = splitRelPath(effectiveRelPath);
        await env.DATABASE.prepare(
          `INSERT INTO backed_up_files (chat_id, device, root_path, rel_path, size, mtime_ns, message_id, updated_at, owner_id, parent_dir, file_name, tg_file_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(chat_id, device, root_path, rel_path) DO UPDATE SET
             size = excluded.size,
             message_id = excluded.message_id,
             updated_at = excluded.updated_at,
             owner_id = excluded.owner_id,
             parent_dir = excluded.parent_dir,
             file_name = excluded.file_name,
             tg_file_id = excluded.tg_file_id`
        )
          .bind(
            chatId,
            device,
            rootPath,
            effectiveRelPath,
            file.size,
            fileMtime || nowIso,
            result.message_id,
            nowIso,
            ownerId,
            parentDir,
            fileName,
            tgFileId
          )
          .run();
        await upsertShelfFolders(env.DATABASE, ownerId, chatId, device, rootPath, [parentDir]);
        if (resolvedThreadId > 0) {
          await env.DATABASE.prepare(
            `UPDATE shelf_folders SET thread_id = ?
             WHERE owner_id = ? AND chat_id = ? AND device = ? AND root_path = ? AND rel_dir = ?`
          )
            .bind(resolvedThreadId, ownerId, chatId, device, rootPath, parentDir)
            .run();
        }
      } catch {
        // Non-fatal: Telegram backup succeeded even if D1 shelf indexing failed
      }
    }

    return jsonResponse({
      ok: true,
      message_id: result.message_id,
      thread_id: resolvedThreadId,
      tg_file_id: tgFileId,
      chat_id: result.chat?.id || chatId,
      file_name: file.name,
      size: file.size,
      size_formatted: formatBytes(file.size),
      uploaded_at: nowIso,
    });
  } catch (err) {
    const status = err.telegramCode === 429 ? 429 : 502;
    return jsonResponse(
      {
        ok: false,
        error: `Telegram upload failed: ${err.message}`,
        ...(err.retryAfter ? { retry_after: err.retryAfter } : {}),
      },
      status
    );
  }
}

async function handleBackupGroupUpload(request, env) {
  if (!env.TG_BOT_TOKEN) {
    return jsonResponse({ ok: false, error: 'Worker is missing TG_BOT_TOKEN secret.' }, 500);
  }
  const contentType = request.headers.get('Content-Type') || '';
  if (!contentType.includes('multipart/form-data')) {
    return jsonResponse({ ok: false, error: 'Expected multipart/form-data request.' }, 400);
  }

  const form = await request.formData();
  const accessKeyField = form.get('access_key');
  const auth = await resolveAuth(request, env, typeof accessKeyField === 'string' ? accessKeyField : '');
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: 'Invalid or missing Access Key. Send /mykey to the bot to get yours.' }, 401);
  }

  const chatId = normalizeChatId(form.get('chat_id') || env.DEFAULT_CHAT_ID);
  if (!chatId || !isValidChatIdFormat(chatId)) {
    return jsonResponse({ ok: false, error: 'Missing or invalid chat_id.' }, 400);
  }

  const files = form.getAll('files').filter((f) => f && typeof f !== 'string');
  if (files.length < 2 || files.length > 10) {
    return jsonResponse(
      { ok: false, error: 'sendMediaGroup requires between 2 and 10 chunk files.' },
      400
    );
  }

  const device = String(form.get('device') || 'Web').trim().slice(0, 64);
  const relativePath = String(form.get('relative_path') || '').trim().slice(0, 260);
  const originalName = String(form.get('original_name') || files[0].name).trim().slice(0, 200);
  const silent = String(form.get('silent') || 'true') === 'true';
  const threadIdRaw = String(form.get('message_thread_id') || form.get('topic_id') || '').trim();
  const threadId = /^\d+$/.test(threadIdRaw) && Number(threadIdRaw) > 0 ? threadIdRaw : '';
  const autoTopic = String(form.get('auto_topic') || 'false') === 'true';
  const sha256 = String(form.get('sha256') || '').trim().slice(0, 64);
  const fileMtime = String(form.get('file_mtime') || '').trim().slice(0, 40);
  const mimeType = String(form.get('mime_type') || '').trim().slice(0, 120);
  const chunkRange = String(form.get('chunk_range') || `1-${files.length}`).trim().slice(0, 32);
  const totalParts = String(form.get('total_parts') || files.length).trim().slice(0, 16);
  const totalSizeRaw = Number(form.get('total_size') || 0);
  const ownerId = auth.ownerId || normalizeChatId(form.get('owner_id') || '');
  const rootPath = String(form.get('root_path') || 'Web Uploads').trim().slice(0, 260);

  const folderName = relativePath.includes('/')
    ? relativePath.slice(0, relativePath.lastIndexOf('/'))
    : '';
  const effectiveRelDir = folderName || '.';
  const resolvedThreadId = await resolveForumThreadId(
    env,
    chatId,
    ownerId,
    device,
    rootPath,
    effectiveRelDir,
    threadId,
    autoTopic
  );

  const fullPathForCaption =
    rootPath && rootPath !== 'Web Uploads'
      ? (rootPath.endsWith('\\') || rootPath.endsWith('/')
          ? `${rootPath}${relativePath || originalName}`
          : `${rootPath}/${relativePath || originalName}`)
      : (relativePath || originalName);

  const nowIso = new Date().toISOString();
  const captionLines = [
    `<b>File Backup (Grouped Chunks)</b>`,
    `<b>Name:</b> <code>${escapeHtml(originalName)}</code>`,
  ];
  if (folderName) captionLines.push(`<b>Folder:</b> <code>${escapeHtml(folderName)}</code>`);
  captionLines.push(`<b>Path:</b> <code>${escapeHtml(fullPathForCaption)}</code>`);
  captionLines.push(
    `<b>Parts:</b> ${escapeHtml(chunkRange)} of ${escapeHtml(totalParts)}${
      totalSizeRaw > 0 ? ` (Total: ${escapeHtml(formatBytes(totalSizeRaw))})` : ''
    }`
  );
  if (mimeType) captionLines.push(`<b>Type:</b> <code>${escapeHtml(mimeType)}</code>`);
  if (fileMtime) captionLines.push(`<b>Modified:</b> ${escapeHtml(fileMtime)}`);
  if (sha256) captionLines.push(`<b>SHA-256:</b> <code>${escapeHtml(sha256)}</code>`);
  captionLines.push(`<b>Device:</b> ${escapeHtml(device)}`, `<b>Backed up:</b> ${escapeHtml(nowIso)}`);

  const tgForm = new FormData();
  tgForm.append('chat_id', chatId);
  if (resolvedThreadId > 0) {
    tgForm.append('message_thread_id', String(resolvedThreadId));
  }
  if (silent) {
    tgForm.append('disable_notification', 'true');
  }

  const mediaArray = files.map((f, idx) => {
    const attachKey = `part${idx}`;
    tgForm.append(attachKey, f, f.name || `part${idx + 1}.bin`);
    const item = {
      type: 'document',
      media: `attach://${attachKey}`,
      disable_content_type_detection: true,
    };
    if (idx === files.length - 1) {
      item.caption = captionLines.join('\n');
      item.parse_mode = 'HTML';
    }
    return item;
  });

  tgForm.append('media', JSON.stringify(mediaArray));

  try {
    const results = await telegramApi(env.TG_BOT_TOKEN, 'sendMediaGroup', tgForm, true);
    const firstMsg = results[0] || {};
    const firstMsgId = firstMsg.message_id;
    const firstFileId = firstMsg.document?.file_id || '';
    const effectiveRelPath = relativePath || originalName || 'unnamed';

    if (env.DATABASE && ownerId) {
      try {
        await ensureD1Tables(env.DATABASE);
        const { parentDir, fileName } = splitRelPath(effectiveRelPath);
        await env.DATABASE.prepare(
          `INSERT INTO backed_up_files (chat_id, device, root_path, rel_path, size, mtime_ns, message_id, updated_at, owner_id, parent_dir, file_name, tg_file_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(chat_id, device, root_path, rel_path) DO UPDATE SET
             size = excluded.size,
             message_id = excluded.message_id,
             updated_at = excluded.updated_at,
             owner_id = excluded.owner_id,
             parent_dir = excluded.parent_dir,
             file_name = excluded.file_name,
             tg_file_id = excluded.tg_file_id`
        )
          .bind(
            chatId,
            device,
            rootPath,
            effectiveRelPath,
            totalSizeRaw || files.reduce((a, b) => a + b.size, 0),
            fileMtime || nowIso,
            firstMsgId,
            nowIso,
            ownerId,
            parentDir,
            fileName,
            firstFileId
          )
          .run();
        await upsertShelfFolders(env.DATABASE, ownerId, chatId, device, rootPath, [parentDir]);
        if (resolvedThreadId > 0) {
          await env.DATABASE.prepare(
            `UPDATE shelf_folders SET thread_id = ?
             WHERE owner_id = ? AND chat_id = ? AND device = ? AND root_path = ? AND rel_dir = ?`
          )
            .bind(resolvedThreadId, ownerId, chatId, device, rootPath, parentDir)
            .run();
        }
      } catch {
        // Non-fatal
      }
    }

    return jsonResponse({
      ok: true,
      message_id: firstMsgId,
      message_ids: results.map((r) => r.message_id),
      thread_id: resolvedThreadId,
      tg_file_id: firstFileId,
      uploaded_at: nowIso,
    });
  } catch (err) {
    const status = err.telegramCode === 429 ? 429 : 502;
    return jsonResponse(
      {
        ok: false,
        error: `Telegram media group failed: ${err.message}`,
        ...(err.retryAfter ? { retry_after: err.retryAfter } : {}),
      },
      status
    );
  }
}

async function handleBackupLog(request, env) {
  if (!env.TG_BOT_TOKEN) {
    return jsonResponse({ ok: false, error: 'Missing TG_BOT_TOKEN' }, 500);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400);
  }
  const auth = await resolveAuth(request, env, body?.access_key);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: 'Invalid or missing Access Key.' }, 401);
  }
  const chatId = normalizeChatId(body?.chat_id || env.DEFAULT_CHAT_ID);
  const text = String(body?.text || '').trim().slice(0, 3500);
  if (!chatId || !text) {
    return jsonResponse({ ok: false, error: 'Missing chat_id or text.' }, 400);
  }
  const threadIdRaw = String(body?.message_thread_id || '').trim();
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_notification: true,
  };
  if (/^\d+$/.test(threadIdRaw) && Number(threadIdRaw) > 0) {
    payload.message_thread_id = Number(threadIdRaw);
  }
  try {
    const res = await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', payload);
    return jsonResponse({ ok: true, message_id: res.message_id });
  } catch (err) {
    const status = err.telegramCode === 429 ? 429 : 502;
    return jsonResponse({ ok: false, error: err.message }, status);
  }
}

async function handleSetupWebhook(request, env) {
  if (!env.TG_BOT_TOKEN) {
    return jsonResponse({ ok: false, error: 'Missing TG_BOT_TOKEN secret.' }, 500);
  }
  const url = new URL(request.url);
  const webhookUrl = `${url.origin}/telegram-webhook`;

  await telegramApi(env.TG_BOT_TOKEN, 'setWebhook', { url: webhookUrl });
  await telegramApi(env.TG_BOT_TOKEN, 'setMyCommands', {
    commands: [
      { command: 'shelf', description: 'Browse your backed-up files & folders' },
      { command: 'search', description: 'Fuzzy search files & folders (typos OK)' },
      { command: 'stats', description: 'Show Cloudflare Worker & D1 backup stats' },
      { command: 'mykey', description: 'Get your personal Backup Key for Web / PC app' },
      { command: 'revokekey', description: 'Rotate your personal Backup Key' },
      { command: 'myid', description: 'Show your Telegram User ID' },
      { command: 'start', description: 'Open your personal File Shelf' },
    ],
  });

  return jsonResponse({ ok: true, webhook_url: webhookUrl });
}

async function handleTelegramWebhook(request, env) {
  if (!env.TG_BOT_TOKEN) {
    return jsonResponse({ ok: false, error: 'Missing TG_BOT_TOKEN' }, 500);
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return jsonResponse({ ok: true });
  }

  try {
    if (update.message) {
      const msg = update.message;
      const chatId = msg.chat.id;
      const userId = String(msg.from?.id || chatId);
      const text = (msg.text || '').trim();

      if (text.startsWith('/mykey') || text.startsWith('/revokekey')) {
        if (!env.DATABASE) {
          await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', {
            chat_id: chatId,
            text: 'Cloudflare D1 is not bound on this Worker yet.',
          });
        } else {
          await ensureD1Tables(env.DATABASE);
          const rotate = text.startsWith('/revokekey');
          let apiKey = '';
          if (!rotate) {
            const existing = await env.DATABASE.prepare(
              `SELECT api_key FROM user_keys WHERE owner_id = ? AND is_revoked = 0`
            )
              .bind(userId)
              .first();
            if (existing?.api_key) apiKey = existing.api_key;
          }
          if (!apiKey) {
            apiKey = generateUserKey();
            const username = String(msg.from?.username || msg.from?.first_name || '').slice(0, 64);
            await env.DATABASE.prepare(
              `INSERT INTO user_keys (owner_id, api_key, username, is_revoked, created_at)
               VALUES (?, ?, ?, 0, ?)
               ON CONFLICT(owner_id) DO UPDATE SET
                 api_key = excluded.api_key,
                 username = excluded.username,
                 is_revoked = 0,
                 created_at = excluded.created_at`
            )
              .bind(userId, apiKey, username, new Date().toISOString())
              .run();
          }
          await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', {
            chat_id: chatId,
            text:
              `<b>${rotate ? '🔄 New Personal Backup Key' : '🔑 Your Personal Backup Key'}</b>\n\n` +
              `<code>${escapeHtml(apiKey)}</code>\n\n` +
              `Paste this into the <b>Access Key</b> field in the Web App or <b>TelegramBackup.exe</b>. ` +
              `It automatically authenticates you and links backups to your <code>/shelf</code>.`,
            parse_mode: 'HTML',
          });
        }
      } else if (text.startsWith('/myid')) {
        await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', {
          chat_id: chatId,
          text: `Your Telegram User ID is:\n<code>${escapeHtml(userId)}</code>\n\nEnter this ID in the Web App or Python watcher (<code>--owner-id ${escapeHtml(userId)}</code>) to view your File Shelf here.`,
          parse_mode: 'HTML',
        });
      } else if (text.startsWith('/start') || text.startsWith('/shelf') || text.startsWith('/files')) {
        await sendShelfRoots(env, chatId, userId, null);
      } else if (text.startsWith('/stats')) {
        await sendCloudflareStats(env, request, chatId, userId, null);
      } else if (text.startsWith('/search')) {
        const query = text.replace(/^\/search(@\S+)?\s*/i, '').trim();
        if (!query) {
          await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', {
            chat_id: chatId,
            text: '🔍 Send the file or folder name to search (typos are OK, e.g. <code>bueger</code> for <code>burger</code>):',
            parse_mode: 'HTML',
            reply_markup: { force_reply: true, selective: true },
          });
        } else {
          await sendShelfSearch(env, chatId, userId, query);
        }
      } else if (text && !text.startsWith('/') && msg.chat?.type === 'private') {
        await sendShelfSearch(env, chatId, userId, text);
      }
    } else if (update.callback_query) {
      const cq = update.callback_query;
      const userId = String(cq.from.id);
      const msgChatId = cq.message?.chat?.id;
      const msgId = cq.message?.message_id;
      const data = String(cq.data || '');

      await telegramApi(env.TG_BOT_TOKEN, 'answerCallbackQuery', {
        callback_query_id: cq.id,
      }).catch(() => {});

      const parts = data.split(':');
      if (parts[0] === 's') {
        if (parts[1] === 'r') {
          await sendShelfRoots(env, msgChatId, userId, msgId);
        } else if (parts[1] === 'f') {
          const folderId = Number(parts[2]);
          const page = Number(parts[3] || 0);
          await sendShelfFolder(env, msgChatId, userId, folderId, page, msgId);
        } else if (parts[1] === 'g') {
          const fileRowId = Number(parts[2]);
          await sendShelfFile(env, cq.from.id, userId, fileRowId);
        } else if (parts[1] === 'st') {
          await sendCloudflareStats(env, request, msgChatId, userId, msgId);
        } else if (parts[1] === 'q') {
          await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', {
            chat_id: msgChatId,
            text: '🔍 Send the file or folder name to search (typos are OK, e.g. <code>bueger</code> for <code>burger</code>):',
            parse_mode: 'HTML',
            reply_markup: { force_reply: true, selective: true },
          });
        } else if (parts[1] === 'x') {
          const fileRowId = Number(parts[2]);
          const folderId = Number(parts[3] || 0);
          const page = Number(parts[4] || 0);
          await moveFileToRecentlyDeleted(
            env,
            msgChatId,
            userId,
            fileRowId,
            folderId,
            page,
            msgId
          );
        }
      }
    }
  } catch (err) {
    // Always return 200 to Telegram so webhook doesn't retry endlessly
    console.error('Webhook error:', err);
    const errChatId = update?.message?.chat?.id || update?.callback_query?.message?.chat?.id;
    if (errChatId) {
      await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', {
        chat_id: errChatId,
        text: `Bot error: ${err?.message || 'Unknown error'}`,
      }).catch(() => {});
    }
  }

  return jsonResponse({ ok: true });
}

async function sendShelfRoots(env, chatId, ownerId, editMessageId = null) {
  if (!env.DATABASE) {
    await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', {
      chat_id: chatId,
      text: 'Cloudflare D1 (DATABASE binding) is not configured yet. Bind D1 to enable the File Shelf.',
    });
    return;
  }

  await ensureD1Tables(env.DATABASE);
  const rows = await env.DATABASE.prepare(
    `SELECT MIN(id) as root_id, chat_id, device, root_path, MAX(thread_id) as thread_id
     FROM shelf_folders
     WHERE owner_id = ? AND rel_dir = '.'
     GROUP BY chat_id, device, root_path
     ORDER BY device, root_path`
  )
    .bind(ownerId)
    .all();

  const roots = rows.results || [];
  if (roots.length === 0) {
    const text =
      `<b>Your File Shelf is empty</b>\n\n` +
      `Your Telegram User ID: <code>${escapeHtml(ownerId)}</code>\n` +
      `Enter this ID in the Web App or Python watcher (<code>--owner-id ${escapeHtml(ownerId)}</code>) and back up files to see your folders here.`;
    if (editMessageId) {
      await telegramApi(env.TG_BOT_TOKEN, 'editMessageText', {
        chat_id: chatId,
        message_id: editMessageId,
        text,
        parse_mode: 'HTML',
      });
    } else {
      await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', {
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
      });
    }
    return;
  }

  const keyboard = roots.slice(0, 40).map((r) => {
    const row = [
      {
        text: `💻 ${r.device} — ${r.root_path}`,
        callback_data: `s:f:${r.root_id}:0`,
      },
    ];
    const forumUrl =
      r.thread_id > 0 ? buildTelegramLink(r.chat_id, 0, r.thread_id) : null;
    if (forumUrl) {
      row.push({ text: '↗️', url: forumUrl });
    }
    return row;
  });
  keyboard.push([
    { text: '🔍 Search', callback_data: 's:q' },
    { text: '📊 Cloudflare Stats', callback_data: 's:st' },
  ]);

  const payload = {
    chat_id: chatId,
    text: `<b>📚 Personal File Shelf</b>\nSelect a device / backup root:`,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard },
  };

  if (editMessageId) {
    await telegramApi(env.TG_BOT_TOKEN, 'editMessageText', {
      ...payload,
      message_id: editMessageId,
    });
  } else {
    await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', payload);
  }
}

async function sendShelfFolder(env, chatId, ownerId, folderId, page = 0, editMessageId = null) {
  if (!env.DATABASE) return;
  await ensureD1Tables(env.DATABASE);

  const folder = await env.DATABASE.prepare(
    `SELECT id, owner_id, chat_id, device, root_path, rel_dir, parent_dir, folder_name, thread_id
     FROM shelf_folders WHERE id = ? AND owner_id = ?`
  )
    .bind(folderId, ownerId)
    .first();

  if (!folder) {
    await sendShelfRoots(env, chatId, ownerId, editMessageId);
    return;
  }

  const [subRows, fileRows, parentRow] = await Promise.all([
    env.DATABASE.prepare(
      `SELECT id, folder_name, thread_id
       FROM shelf_folders
       WHERE owner_id = ? AND chat_id = ? AND device = ? AND root_path = ? AND parent_dir = ? AND rel_dir != '.'
       ORDER BY folder_name`
    )
      .bind(ownerId, folder.chat_id, folder.device, folder.root_path, folder.rel_dir)
      .all(),
    env.DATABASE.prepare(
      `SELECT rowid as file_rowid, file_name, size, message_id
       FROM backed_up_files
       WHERE owner_id = ? AND chat_id = ? AND device = ? AND root_path = ? AND parent_dir = ?
       ORDER BY file_name`
    )
      .bind(ownerId, folder.chat_id, folder.device, folder.root_path, folder.rel_dir)
      .all(),
    folder.rel_dir !== '.'
      ? env.DATABASE.prepare(
          `SELECT id FROM shelf_folders
           WHERE owner_id = ? AND chat_id = ? AND device = ? AND root_path = ? AND rel_dir = ?`
        )
          .bind(ownerId, folder.chat_id, folder.device, folder.root_path, folder.parent_dir || '.')
          .first()
      : Promise.resolve(null),
  ]);

  const items = [];
  for (const s of subRows.results || []) {
    const row = [
      {
        text: `📁 ${s.folder_name}`,
        callback_data: `s:f:${s.id}:0`,
      },
    ];
    const subTopicUrl =
      s.thread_id > 0 ? buildTelegramLink(folder.chat_id, 0, s.thread_id) : null;
    if (subTopicUrl) {
      row.push({ text: '↗️', url: subTopicUrl });
    }
    items.push(row);
  }
  for (const f of fileRows.results || []) {
    const msgUrl = buildTelegramLink(folder.chat_id, f.message_id, folder.thread_id || 0);
    const delBtn = {
      text: '🗑️',
      callback_data: `s:x:${f.file_rowid}:${folder.id}:${page}`,
    };
    if (msgUrl) {
      items.push([
        {
          text: `📄 ${f.file_name} (${formatBytes(f.size)})`,
          url: msgUrl,
        },
        delBtn,
      ]);
    } else {
      items.push([
        {
          text: `📄 ${f.file_name} (${formatBytes(f.size)})`,
          callback_data: `s:g:${f.file_rowid}`,
        },
        delBtn,
      ]);
    }
  }

  const PAGE_SIZE = 12;
  const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const safePage = Math.min(Math.max(0, page), totalPages - 1);
  const pageItems = items.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const keyboard = [];
  const topicUrl =
    folder.thread_id > 0 ? buildTelegramLink(folder.chat_id, 0, folder.thread_id) : null;
  if (topicUrl) {
    keyboard.push([{ text: '💬 Open Folder Topic in Telegram', url: topicUrl }]);
  }
  for (const row of pageItems) {
    keyboard.push(row);
  }

  const navRow = [];
  if (safePage > 0) {
    navRow.push({ text: '⬅️ Prev', callback_data: `s:f:${folder.id}:${safePage - 1}` });
  }
  if (safePage < totalPages - 1) {
    navRow.push({ text: 'Next ➡️', callback_data: `s:f:${folder.id}:${safePage + 1}` });
  }
  if (navRow.length) keyboard.push(navRow);

  const backRow = [];
  if (parentRow?.id) {
    backRow.push({ text: '⬆️ Up', callback_data: `s:f:${parentRow.id}:0` });
  } else {
    backRow.push({ text: '⬆️ Devices', callback_data: 's:r' });
  }
  backRow.push({ text: '🔄 Refresh', callback_data: `s:f:${folder.id}:${safePage}` });
  backRow.push({ text: '🏠 Shelf', callback_data: 's:r' });
  keyboard.push(backRow);

  const pathDisplay = folder.rel_dir === '.' ? folder.root_path : `${folder.root_path}/${folder.rel_dir}`;
  const text =
    `<b>📁 ${escapeHtml(folder.device)}</b>\n` +
    `<code>${escapeHtml(pathDisplay)}</code>\n` +
    `Items: ${items.length} | Page ${safePage + 1}/${totalPages}`;

  const payload = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard },
  };

  if (editMessageId) {
    try {
      await telegramApi(env.TG_BOT_TOKEN, 'editMessageText', {
        ...payload,
        message_id: editMessageId,
      });
    } catch (err) {
      if (!String(err?.message || '').includes('message is not modified')) {
        throw err;
      }
    }
  } else {
    await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', payload);
  }
}

async function sendShelfFile(env, destUserId, ownerId, fileRowId) {
  if (!env.DATABASE) return;
  const file = await env.DATABASE.prepare(
    `SELECT chat_id, message_id, tg_file_id, file_name
     FROM backed_up_files WHERE rowid = ? AND owner_id = ?`
  )
    .bind(fileRowId, ownerId)
    .first();

  if (!file) return;

  if (file.chat_id && file.message_id) {
    try {
      await telegramApi(env.TG_BOT_TOKEN, 'copyMessage', {
        chat_id: destUserId,
        from_chat_id: file.chat_id,
        message_id: file.message_id,
      });
      return;
    } catch {
      // Fallback to tg_file_id if original message was deleted or unreachable
    }
  }

  if (file.tg_file_id) {
    await telegramApi(env.TG_BOT_TOKEN, 'sendDocument', {
      chat_id: destUserId,
      document: file.tg_file_id,
      caption: `<code>${escapeHtml(file.file_name)}</code>`,
      parse_mode: 'HTML',
    });
  }
}

async function resolveRecentlyDeletedThreadId(env, chatId, ownerId) {
  if (!env.DATABASE) return 0;
  try {
    const existing = await env.DATABASE.prepare(
      `SELECT thread_id FROM shelf_folders
       WHERE owner_id = ? AND chat_id = ? AND rel_dir = '__recently_deleted__'
       LIMIT 1`
    )
      .bind(ownerId, chatId)
      .first();
    if (existing?.thread_id > 0) return existing.thread_id;

    const topic = await telegramApi(env.TG_BOT_TOKEN, 'createForumTopic', {
      chat_id: chatId,
      name: 'Recently Deleted',
    });
    const newThreadId = Number(topic.message_thread_id || 0);
    if (newThreadId > 0) {
      await env.DATABASE.prepare(
        `INSERT INTO shelf_folders (owner_id, chat_id, device, root_path, rel_dir, parent_dir, folder_name, thread_id, updated_at)
         VALUES (?, ?, '__system__', '__trash__', '__recently_deleted__', '', 'Recently Deleted', ?, ?)
         ON CONFLICT(owner_id, chat_id, device, root_path, rel_dir) DO UPDATE SET
           thread_id = excluded.thread_id,
           updated_at = excluded.updated_at`
      )
        .bind(ownerId, chatId, newThreadId, new Date().toISOString())
        .run();
    }
    return newThreadId;
  } catch {
    return 0;
  }
}

async function moveFileToRecentlyDeleted(
  env,
  botChatId,
  ownerId,
  fileRowId,
  folderId,
  page,
  editMessageId
) {
  if (!env.DATABASE) return;
  await ensureD1Tables(env.DATABASE);

  const file = await env.DATABASE.prepare(
    `SELECT rowid as file_rowid, chat_id, device, root_path, rel_path, message_id, tg_file_id, file_name
     FROM backed_up_files WHERE rowid = ? AND owner_id = ?`
  )
    .bind(fileRowId, ownerId)
    .first();

  if (!file) {
    if (folderId > 0) {
      await sendShelfFolder(env, botChatId, ownerId, folderId, page, editMessageId);
    }
    return;
  }

  const trashThreadId = await resolveRecentlyDeletedThreadId(env, file.chat_id, ownerId);
  let trashedMsgId = 0;

  if (file.chat_id && file.message_id) {
    try {
      const copyPayload = {
        chat_id: file.chat_id,
        from_chat_id: file.chat_id,
        message_id: file.message_id,
      };
      if (trashThreadId > 0) {
        copyPayload.message_thread_id = trashThreadId;
      }
      const copied = await telegramApi(env.TG_BOT_TOKEN, 'copyMessage', copyPayload);
      trashedMsgId = Number(copied.message_id || 0);
    } catch {
      // Fallback to sendDocument if copyMessage fails
    }
  }

  if (!trashedMsgId && file.tg_file_id) {
    const docPayload = {
      chat_id: file.chat_id,
      document: file.tg_file_id,
      caption: `<b>Recently Deleted</b>\n<code>${escapeHtml(file.rel_path || file.file_name)}</code>\nAuto-purges in 7 days.`,
      parse_mode: 'HTML',
    };
    if (trashThreadId > 0) {
      docPayload.message_thread_id = trashThreadId;
    }
    const sent = await telegramApi(env.TG_BOT_TOKEN, 'sendDocument', docPayload);
    trashedMsgId = Number(sent.message_id || 0);
  }

  // Delete original message from active topic/chat
  if (file.chat_id && file.message_id) {
    await telegramApi(env.TG_BOT_TOKEN, 'deleteMessage', {
      chat_id: file.chat_id,
      message_id: file.message_id,
    }).catch(() => {});
  }

  const now = Date.now();
  const deletedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString();

  if (trashedMsgId > 0) {
    await env.DATABASE.prepare(
      `INSERT INTO recently_deleted (owner_id, chat_id, message_id, thread_id, file_name, deleted_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        ownerId,
        file.chat_id,
        trashedMsgId,
        trashThreadId,
        file.file_name,
        deletedAt,
        expiresAt
      )
      .run();
  }

  await env.DATABASE.prepare(
    `DELETE FROM backed_up_files WHERE rowid = ? AND owner_id = ?`
  )
    .bind(fileRowId, ownerId)
    .run();

  if (botChatId) {
    if (folderId > 0) {
      await sendShelfFolder(env, botChatId, ownerId, folderId, page, editMessageId);
    } else {
      await sendShelfRoots(env, botChatId, ownerId, editMessageId);
    }
  }
}

function damerauLevenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + cost);
      }
      dp[i][j] = val;
    }
  }
  return dp[m][n];
}

function fuzzyScore(query, target) {
  const q = String(query || '').toLowerCase().trim();
  const t = String(target || '').toLowerCase().trim();
  if (!q || !t) return 0;

  if (t === q) return 1000;
  if (t.includes(q)) return 850 - Math.min(200, t.length - q.length);

  // Split into words/tokens (handles filenames like my_burger_pic.png or folder/sub)
  const tokens = t.split(/[\s._\-/\\]+/).filter(Boolean);
  let best = 0;

  for (const tok of tokens) {
    if (tok === q) return 950;
    if (tok.includes(q)) {
      best = Math.max(best, 820 - Math.min(150, tok.length - q.length));
      continue;
    }
    if (q.length >= 2) {
      const maxDist = q.length <= 3 ? 1 : q.length <= 6 ? 2 : Math.floor(q.length * 0.35);
      if (Math.abs(tok.length - q.length) <= maxDist) {
        const dist = damerauLevenshtein(q, tok);
        if (dist <= maxDist) {
          best = Math.max(best, 720 - dist * 130 - Math.abs(tok.length - q.length) * 5);
        }
      }
    }
  }

  // Whole-string fuzzy check for multi-word or unsplit names
  if (q.length >= 3) {
    const maxDist = q.length <= 5 ? 2 : Math.floor(q.length * 0.35);
    if (Math.abs(t.length - q.length) <= maxDist) {
      const dist = damerauLevenshtein(q, t);
      if (dist <= maxDist) {
        best = Math.max(best, 700 - dist * 120);
      }
    }
  }

  // Ordered subsequence fallback (e.g. "bgr" -> "burger")
  if (best === 0 && q.length >= 3) {
    let qi = 0;
    let gaps = 0;
    for (let ti = 0; ti < t.length && qi < q.length; ti++) {
      if (t[ti] === q[qi]) {
        qi++;
      } else if (qi > 0) {
        gaps++;
      }
    }
    if (qi === q.length && gaps <= q.length * 2) {
      best = Math.max(best, 520 - gaps * 15);
    }
  }

  return best;
}

async function sendShelfSearch(env, chatId, ownerId, rawQuery) {
  if (!env.DATABASE) return;
  await ensureD1Tables(env.DATABASE);

  const query = String(rawQuery || '').trim().slice(0, 100);
  if (!query) return;

  const [folderRows, fileRows] = await Promise.all([
    env.DATABASE.prepare(
      `SELECT id, chat_id, device, root_path, rel_dir, folder_name, thread_id
       FROM shelf_folders
       WHERE owner_id = ? AND rel_dir != '__recently_deleted__' AND rel_dir != '.'
       LIMIT 2000`
    )
      .bind(ownerId)
      .all(),
    env.DATABASE.prepare(
      `SELECT rowid as file_rowid, chat_id, rel_path, file_name, size, message_id
       FROM backed_up_files
       WHERE owner_id = ?
       LIMIT 5000`
    )
      .bind(ownerId)
      .all(),
  ]);

  const matches = [];

  for (const f of folderRows.results || []) {
    const score = Math.max(
      fuzzyScore(query, f.folder_name),
      fuzzyScore(query, f.rel_dir) * 0.9
    );
    if (score >= 450) {
      matches.push({ kind: 'folder', score, item: f });
    }
  }

  for (const f of fileRows.results || []) {
    const score = Math.max(
      fuzzyScore(query, f.file_name),
      fuzzyScore(query, f.rel_path) * 0.9
    );
    if (score >= 450) {
      matches.push({ kind: 'file', score, item: f });
    }
  }

  matches.sort((a, b) => b.score - a.score);
  const top = matches.slice(0, 15);

  if (top.length === 0) {
    await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', {
      chat_id: chatId,
      text: `🔍 No matches found for <code>${escapeHtml(query)}</code>.`,
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{ text: '🏠 Shelf', callback_data: 's:r' }]],
      },
    });
    return;
  }

  const keyboard = [];
  for (const m of top) {
    if (m.kind === 'folder') {
      const f = m.item;
      const row = [
        {
          text: `📁 ${f.rel_dir} (${f.device})`,
          callback_data: `s:f:${f.id}:0`,
        },
      ];
      const topicUrl =
        f.thread_id > 0 ? buildTelegramLink(f.chat_id, 0, f.thread_id) : null;
      if (topicUrl) row.push({ text: '↗️', url: topicUrl });
      keyboard.push(row);
    } else {
      const f = m.item;
      const msgUrl = buildTelegramLink(f.chat_id, f.message_id, 0);
      if (msgUrl) {
        keyboard.push([
          {
            text: `📄 ${f.file_name} (${formatBytes(f.size)})`,
            url: msgUrl,
          },
        ]);
      } else {
        keyboard.push([
          {
            text: `📄 ${f.file_name} (${formatBytes(f.size)})`,
            callback_data: `s:g:${f.file_rowid}`,
          },
        ]);
      }
    }
  }

  keyboard.push([
    { text: '🔍 Search Again', callback_data: 's:q' },
    { text: '🏠 Shelf', callback_data: 's:r' },
  ]);

  await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', {
    chat_id: chatId,
    text: `<b>🔍 Search Results for</b> <code>${escapeHtml(query)}</code>\nFound ${top.length} match(es):`,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard },
  });
}

async function recordDailyUsage(env, reqCount = 0, rowsRead = 0, rowsWritten = 0, dbSizeBytes = 0) {
  if (!env.DATABASE || env.CF_API_TOKEN) return;
  try {
    await ensureD1Tables(env.DATABASE);
    const day = new Date().toISOString().slice(0, 10);
    await env.DATABASE.prepare(
      `INSERT INTO usage_daily (day, worker_requests, d1_rows_read, d1_rows_written, db_size_bytes)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET
         worker_requests = usage_daily.worker_requests + excluded.worker_requests,
         d1_rows_read = usage_daily.d1_rows_read + excluded.d1_rows_read,
         d1_rows_written = usage_daily.d1_rows_written + excluded.d1_rows_written,
         db_size_bytes = CASE WHEN excluded.db_size_bytes > 0 THEN excluded.db_size_bytes ELSE usage_daily.db_size_bytes END`
    )
      .bind(day, reqCount, rowsRead, rowsWritten, dbSizeBytes)
      .run();
  } catch {
    // Non-fatal
  }
}

function formatCount(n) {
  const num = Number(n || 0);
  if (num < 1000) return String(num);
  if (num < 1000000) return `${(num / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${(num / 1000000).toFixed(2).replace(/\.00$/, '')}M`;
}

function makeBar(used, limit) {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const filled = Math.round(pct / 10);
  return `${'█'.repeat(filled)}${'░'.repeat(10 - filled)} ${pct}%`;
}

async function fetchCfGraphqlUsage(env) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) return null;
  const now = new Date();
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const until = now.toISOString();
  const sinceDate = since.slice(0, 10);
  const untilDate = until.slice(0, 10);
  const dbFilter = env.D1_DATABASE_ID ? `, databaseId: "${env.D1_DATABASE_ID}"` : '';
  const query = `
    query ($accountTag: string!, $since: Time!, $until: Time!, $sinceDate: Date!, $untilDate: Date!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          workersInvocationsAdaptive(filter: { datetime_geq: $since, datetime_leq: $until }, limit: 100) {
            sum { requests }
          }
          d1AnalyticsAdaptiveGroups(filter: { date_geq: $sinceDate, date_leq: $untilDate${dbFilter} }, limit: 100) {
            sum { readQueries writeQueries rowsRead rowsWritten }
          }
        }
      }
    }
  `;
  try {
    const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.CF_API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query,
        variables: { accountTag: env.CF_ACCOUNT_ID, since, until, sinceDate, untilDate },
      }),
    });
    const json = await res.json();
    const acc = json?.data?.viewer?.accounts?.[0];
    if (!acc) return null;
    const reqs = (acc.workersInvocationsAdaptive || []).reduce(
      (s, x) => s + Number(x?.sum?.requests || 0),
      0
    );
    const d1Groups = acc.d1AnalyticsAdaptiveGroups || [];
    const read = d1Groups.reduce((s, x) => s + Number(x?.sum?.rowsRead || 0), 0);
    const written = d1Groups.reduce((s, x) => s + Number(x?.sum?.rowsWritten || 0), 0);
    const queries = d1Groups.reduce(
      (s, x) => s + Number(x?.sum?.readQueries || 0) + Number(x?.sum?.writeQueries || 0),
      0
    );
    return { reqs, read, written, queries };
  } catch {
    return null;
  }
}

async function sendCloudflareStats(env, request, chatId, ownerId, editMessageId = null) {
  const colo = request?.cf?.colo || 'Edge';
  const country = request?.cf?.country || '';
  const edgeLabel = country ? `${colo} (${country})` : colo;

  if (!env.DATABASE) {
    await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', {
      chat_id: chatId,
      text: `<b>☁️ Cloudflare Worker Stats</b>\nEdge PoP: <code>${escapeHtml(edgeLabel)}</code>\nD1 Database: <b>Not Bound</b>`,
      parse_mode: 'HTML',
    });
    return;
  }

  await ensureD1Tables(env.DATABASE);
  const today = new Date().toISOString().slice(0, 10);

  const [myFilesRes, myFoldersRes, myTrashRes, globalFilesRes, globalHashesRes, globalUsersRes, usageRes, cfGql] =
    await Promise.all([
      env.DATABASE.prepare(
        `SELECT COUNT(*) as cnt, COALESCE(SUM(size), 0) as bytes, COUNT(DISTINCT device || '|' || root_path) as roots
         FROM backed_up_files WHERE owner_id = ?`
      )
        .bind(ownerId)
        .all(),
      env.DATABASE.prepare(
        `SELECT COUNT(*) as cnt, SUM(CASE WHEN thread_id > 0 THEN 1 ELSE 0 END) as topics
         FROM shelf_folders WHERE owner_id = ? AND rel_dir != '__recently_deleted__'`
      )
        .bind(ownerId)
        .all(),
      env.DATABASE.prepare(
        `SELECT COUNT(*) as cnt FROM recently_deleted WHERE owner_id = ?`
      )
        .bind(ownerId)
        .all(),
      env.DATABASE.prepare(
        `SELECT COUNT(*) as cnt, COALESCE(SUM(size), 0) as bytes FROM backed_up_files`
      ).all(),
      env.DATABASE.prepare(
        `SELECT COUNT(*) as cnt FROM folder_hashes`
      ).all(),
      env.DATABASE.prepare(
        `SELECT COUNT(*) as cnt FROM user_keys WHERE is_revoked = 0`
      ).all(),
      env.DATABASE.prepare(
        `SELECT worker_requests, d1_rows_read, d1_rows_written, db_size_bytes
         FROM usage_daily WHERE day = ?`
      )
        .bind(today)
        .all(),
      fetchCfGraphqlUsage(env),
    ]);

  const myFiles = myFilesRes.results?.[0];
  const myFolders = myFoldersRes.results?.[0];
  const myTrash = myTrashRes.results?.[0];
  const globalFiles = globalFilesRes.results?.[0];
  const globalHashes = globalHashesRes.results?.[0];
  const globalUsers = globalUsersRes.results?.[0];
  const localUsage = usageRes.results?.[0] || {};

  const dbSizeBytes =
    globalFilesRes.meta?.size_after ||
    localUsage.db_size_bytes ||
    0;

  const workerReqs = cfGql ? cfGql.reqs : Number(localUsage.worker_requests || 0);
  const rowsRead = cfGql ? cfGql.read : Number(localUsage.d1_rows_read || 0);
  const rowsWritten = cfGql ? cfGql.written : Number(localUsage.d1_rows_written || 0);
  const totalQueries = cfGql ? cfGql.queries : null;
  const usageSource = cfGql ? 'Cloudflare Analytics (24h)' : 'Local D1 Counter (since deploy)';

  const LIMIT_REQ = 100000;
  const LIMIT_READ = 5000000;
  const LIMIT_WRITE = 100000;
  const LIMIT_DB_BYTES = 500 * 1024 * 1024;

  const text =
    `<b>☁️ Cloudflare Worker &amp; D1 Stats</b>\n\n` +
    `<b>Your Backups</b> (<code>${escapeHtml(ownerId)}</code>)\n` +
    `• Files Backed Up: <b>${myFiles?.cnt || 0}</b>\n` +
    `• Total Storage: <b>${escapeHtml(formatBytes(myFiles?.bytes || 0))}</b>\n` +
    `• Devices / Roots: <b>${myFiles?.roots || 0}</b>\n` +
    `• Folders Indexed: <b>${myFolders?.cnt || 0}</b> (${myFolders?.topics || 0} Forum topics)\n` +
    `• Recently Deleted: <b>${myTrash?.cnt || 0}</b> (7-day auto-purge)\n\n` +
    `<b>Cloudflare Free Tier Usage</b> (<i>${escapeHtml(usageSource)}</i>)\n` +
    `• Worker Requests: <b>${formatCount(workerReqs)} / 100k</b>\n  <code>${makeBar(workerReqs, LIMIT_REQ)}</code>\n` +
    (totalQueries !== null ? `• D1 Total Queries: <b>${formatCount(totalQueries)}</b>\n` : '') +
    `• D1 Rows Read: <b>${formatCount(rowsRead)} / 5M</b>\n  <code>${makeBar(rowsRead, LIMIT_READ)}</code>\n` +
    `• D1 Rows Written: <b>${formatCount(rowsWritten)} / 100k</b>\n  <code>${makeBar(rowsWritten, LIMIT_WRITE)}</code>\n` +
    `• D1 DB Size: <b>${escapeHtml(formatBytes(dbSizeBytes))} / 500 MB</b>\n  <code>${makeBar(dbSizeBytes, LIMIT_DB_BYTES)}</code>\n` +
    (!cfGql ? `\n<i>Tip: Run</i> <code>npx wrangler secret put CF_API_TOKEN</code> <i>(Account Analytics:Read) to show exact 24h Cloudflare Dashboard numbers.</i>\n` : '\n') +
    `<b>Platform Info</b>\n` +
    `• Edge PoP: <code>${escapeHtml(edgeLabel)}</code> | Users: <b>${globalUsers?.cnt || 0}</b>\n` +
    `• Global Files: <b>${globalFiles?.cnt || 0}</b> (${escapeHtml(formatBytes(globalFiles?.bytes || 0))})\n` +
    `• Merkle Hashes: <b>${globalHashes?.cnt || 0}</b> | Cron: <code>0 */6 * * *</code>`;

  const payload = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '🔄 Refresh Stats', callback_data: 's:st' },
          { text: '🏠 Shelf', callback_data: 's:r' },
        ],
      ],
    },
  };

  if (editMessageId) {
    try {
      await telegramApi(env.TG_BOT_TOKEN, 'editMessageText', {
        ...payload,
        message_id: editMessageId,
      });
    } catch (err) {
      if (!String(err?.message || '').includes('message is not modified')) {
        throw err;
      }
    }
  } else {
    await telegramApi(env.TG_BOT_TOKEN, 'sendMessage', payload);
  }
}

async function purgeExpiredDeleted(env) {
  if (!env.DATABASE || !env.TG_BOT_TOKEN) return;
  try {
    await ensureD1Tables(env.DATABASE);
    const nowIso = new Date().toISOString();
    const expired = await env.DATABASE.prepare(
      `SELECT id, chat_id, message_id FROM recently_deleted WHERE expires_at <= ? LIMIT 50`
    )
      .bind(nowIso)
      .all();

    for (const row of expired.results || []) {
      await telegramApi(env.TG_BOT_TOKEN, 'deleteMessage', {
        chat_id: row.chat_id,
        message_id: row.message_id,
      }).catch(() => {});
      await env.DATABASE.prepare(`DELETE FROM recently_deleted WHERE id = ?`)
        .bind(row.id)
        .run();
    }
  } catch (err) {
    console.error('Purge error:', err);
  }
}

function buildManifest() {
  return {
    name: 'Telegram Personal Backup',
    short_name: 'TG Backup',
    description: 'Automatic personal file backup to your own Telegram chat.',
    start_url: '/backup',
    display: 'standalone',
    background_color: '#0b1120',
    theme_color: '#0ea5e9',
    icons: [],
  };
}

function renderWebAppHtml(env) {
  const authRequired = Boolean(env.ACCESS_KEY);
  const maxMb = getMaxSizeMb(env);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0" />
  <meta name="theme-color" content="#0ea5e9" />
  <link rel="manifest" href="/backup-manifest.json" />
  <title>Telegram Personal File Backup</title>
  <style>
    :root {
      --bg: #0b1120;
      --surface: #111827;
      --surface-2: #1e293b;
      --border: #334155;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #0ea5e9;
      --accent-hover: #0284c7;
      --ok: #10b981;
      --warn: #f59e0b;
      --err: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      padding: 16px;
    }
    .container {
      max-width: 780px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    h1 { font-size: 1.35rem; margin: 0; }
    .subtitle { color: var(--muted); font-size: 0.9rem; margin: 2px 0 0; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 0.8rem;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .badge.ok { color: var(--ok); border-color: rgba(16, 185, 129, 0.4); }
    .badge.err { color: var(--err); border-color: rgba(239, 68, 68, 0.4); }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
    }
    .card h2 {
      font-size: 1rem;
      margin: 0 0 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    label {
      display: block;
      font-size: 0.85rem;
      color: var(--muted);
      margin-bottom: 4px;
    }
    input[type="text"], input[type="password"], select {
      width: 100%;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-size: 0.95rem;
    }
    .row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
    }
    @media (max-width: 600px) {
      .row { grid-template-columns: 1fr; }
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 12px;
    }
    button {
      cursor: pointer;
      border: none;
      border-radius: 8px;
      padding: 10px 14px;
      font-size: 0.9rem;
      font-weight: 600;
      background: var(--accent);
      color: #fff;
      transition: background 0.15s ease;
    }
    button:hover:not(:disabled) { background: var(--accent-hover); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    button.secondary {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
    }
    button.secondary:hover:not(:disabled) { background: #273549; }
    .dropzone {
      border: 2px dashed var(--border);
      border-radius: 12px;
      padding: 28px 16px;
      text-align: center;
      cursor: pointer;
      transition: border-color 0.15s, background 0.15s;
    }
    .dropzone.dragover {
      border-color: var(--accent);
      background: rgba(14, 165, 233, 0.08);
    }
    .dropzone p { margin: 4px 0; color: var(--muted); font-size: 0.9rem; }
    .toggle-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 0;
      border-bottom: 1px solid rgba(51, 65, 85, 0.5);
      font-size: 0.9rem;
    }
    .toggle-row:last-child { border-bottom: none; }
    .status-box {
      margin-top: 10px;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 0.85rem;
      background: var(--surface-2);
      border: 1px solid var(--border);
      display: none;
    }
    .status-box.show { display: block; }
    .status-box.ok { border-color: rgba(16, 185, 129, 0.5); color: #a7f3d0; }
    .status-box.warn { border-color: rgba(245, 158, 11, 0.5); color: #fde68a; }
    .status-box.err { border-color: rgba(239, 68, 68, 0.5); color: #fecaca; }
    .queue-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-height: 320px;
      overflow-y: auto;
    }
    .queue-item {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--bg);
      border: 1px solid var(--border);
      font-size: 0.85rem;
    }
    .queue-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .queue-meta { color: var(--muted); font-size: 0.8rem; white-space: nowrap; }
    .q-pending { color: var(--muted); }
    .q-uploading { color: var(--accent); }
    .q-done { color: var(--ok); }
    .q-error { color: var(--err); }
    .hint { color: var(--muted); font-size: 0.82rem; margin-top: 8px; }
    code {
      background: var(--bg);
      padding: 2px 6px;
      border-radius: 4px;
      font-size: 0.85em;
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>Personal Telegram Backup</h1>
        <p class="subtitle">Back up local files from mobile or laptop directly to your own Telegram chat.</p>
      </div>
      <span id="botBadge" class="badge">Connecting to bot...</span>
    </header>

    <section class="card">
      <h2>
        <span>1. Destination Telegram Chat</span>
        <span id="chatVerifiedBadge" class="badge">Not verified</span>
      </h2>
      <div class="row">
        <div>
          <label for="chatIdInput">Your Telegram Chat ID</label>
          <input id="chatIdInput" type="text" placeholder="-1001234567890" autocomplete="off" />
        </div>
        <div>
          <label for="threadIdInput">Forum Topic ID (Optional)</label>
          <input id="threadIdInput" type="text" placeholder="e.g. 42 (for Forum Topics)" autocomplete="off" />
        </div>
      </div>
      <div class="row" style="margin-top: 12px;">
        <div>
          <label for="ownerIdInput">Telegram User ID (auto with /mykey)</label>
          <input id="ownerIdInput" type="text" placeholder="Optional if using /mykey" autocomplete="off" />
        </div>
        <div>
          <label for="deviceInput">Device Name</label>
          <input id="deviceInput" type="text" placeholder="My Laptop / iPhone" />
        </div>
      </div>
      ${
        authRequired
          ? `<div style="margin-top: 12px;">
               <label for="accessKeyInput">Personal Backup Key (send /mykey to bot)</label>
               <input id="accessKeyInput" type="password" placeholder="tg_... (send /mykey to bot)" />
             </div>`
          : ''
      }
      <div class="actions">
        <button id="verifyBtn" type="button">Save &amp; Verify Bot Access</button>
        <button id="clearHistoryBtn" type="button" class="secondary">Reset Synced File Cache</button>
      </div>
      <div id="verifyStatus" class="status-box"></div>
      <p class="hint">
        Setup: Create a private Telegram channel or group, add <strong id="botUsernameText">this bot</strong> as an
        <strong>Administrator</strong> (with Post Messages permission), then paste your Chat ID above.
      </p>
    </section>

    <section class="card">
      <h2>2. Upload &amp; Auto-Backup</h2>
      <div id="dropzone" class="dropzone">
        <strong>Tap to select files or drag &amp; drop here</strong>
        <p>Supports any file type. Files &gt; ${maxMb} MB are automatically split into 20 MB grouped chunks.</p>
      </div>
      <input id="fileInput" type="file" multiple hidden />
      <input id="folderInput" type="file" webkitdirectory multiple hidden />

      <div class="actions">
        <button id="pickFilesBtn" type="button">Select Files</button>
        <button id="pickFolderBtn" type="button" class="secondary">Select Folder</button>
        <button id="watchFolderBtn" type="button" class="secondary" style="display:none;">Auto-Watch Folder</button>
        <button id="stopWatchBtn" type="button" class="secondary" style="display:none;">Stop Watching</button>
      </div>

      <div style="margin-top: 12px;">
        <div class="toggle-row">
          <span>Auto-upload immediately when files are added</span>
          <input id="autoUploadToggle" type="checkbox" checked />
        </div>
        <div class="toggle-row">
          <span>Skip files already backed up from this device</span>
          <input id="dedupToggle" type="checkbox" checked />
        </div>
        <div class="toggle-row">
          <span>Auto-create Forum Topic per folder (for Forum groups)</span>
          <input id="autoTopicToggle" type="checkbox" />
        </div>
        <div class="toggle-row">
          <span>Silent Telegram notifications</span>
          <input id="silentToggle" type="checkbox" checked />
        </div>
      </div>
      <div id="watchStatus" class="status-box"></div>
    </section>

    <section class="card">
      <h2>
        <span>3. Backup Queue</span>
        <span id="queueStats" class="badge">0 files</span>
      </h2>
      <div class="actions" style="margin-top: 0; margin-bottom: 12px;">
        <button id="startUploadBtn" type="button">Start Backup</button>
        <button id="clearDoneBtn" type="button" class="secondary">Clear Completed</button>
      </div>
      <div id="queueList" class="queue-list">
        <p class="hint" style="margin:0;">No files queued yet.</p>
      </div>
    </section>
  </div>

  <script>
    const STORAGE_KEYS = {
      chatId: 'tg_backup_chat_id',
      threadId: 'tg_backup_thread_id',
      ownerId: 'tg_backup_owner_id',
      device: 'tg_backup_device',
      accessKey: 'tg_backup_access_key',
      synced: 'tg_backup_synced_v1',
    };

    const state = {
      queue: [],
      uploading: false,
      dirHandle: null,
      watchTimer: null,
      syncedMap: loadSyncedMap(),
    };

    const el = (id) => document.getElementById(id);

    function loadSyncedMap() {
      try {
        return JSON.parse(localStorage.getItem(STORAGE_KEYS.synced) || '{}');
      } catch {
        return {};
      }
    }

    function saveSyncedMap() {
      try {
        const keys = Object.keys(state.syncedMap);
        if (keys.length > 5000) {
          keys.slice(0, keys.length - 5000).forEach((k) => delete state.syncedMap[k]);
        }
        localStorage.setItem(STORAGE_KEYS.synced, JSON.stringify(state.syncedMap));
      } catch {}
    }

    function fileFingerprint(file, relPath) {
      const chatId = el('chatIdInput').value.trim();
      return [chatId, relPath || file.name, file.size, file.lastModified].join('|');
    }

    function defaultDeviceName() {
      const ua = navigator.userAgent || '';
      if (/iPhone|iPad/i.test(ua)) return 'iOS';
      if (/Android/i.test(ua)) return 'Android';
      if (/Windows/i.test(ua)) return 'Windows PC';
      if (/Mac/i.test(ua)) return 'Mac';
      if (/Linux/i.test(ua)) return 'Linux';
      return 'Browser';
    }

    function initSettings() {
      el('chatIdInput').value = localStorage.getItem(STORAGE_KEYS.chatId) || '';
      el('threadIdInput').value = localStorage.getItem(STORAGE_KEYS.threadId) || '';
      el('ownerIdInput').value = localStorage.getItem(STORAGE_KEYS.ownerId) || '';
      el('deviceInput').value = localStorage.getItem(STORAGE_KEYS.device) || defaultDeviceName();
      if (el('accessKeyInput')) {
        el('accessKeyInput').value = localStorage.getItem(STORAGE_KEYS.accessKey) || '';
      }
      if ('showDirectoryPicker' in window) {
        el('watchFolderBtn').style.display = 'inline-block';
      }
    }

    function saveSettings() {
      localStorage.setItem(STORAGE_KEYS.chatId, el('chatIdInput').value.trim());
      localStorage.setItem(STORAGE_KEYS.threadId, el('threadIdInput').value.trim());
      localStorage.setItem(STORAGE_KEYS.ownerId, el('ownerIdInput').value.trim());
      localStorage.setItem(STORAGE_KEYS.device, el('deviceInput').value.trim());
      if (el('accessKeyInput')) {
        localStorage.setItem(STORAGE_KEYS.accessKey, el('accessKeyInput').value.trim());
      }
    }

    function showStatus(id, msg, type = 'ok') {
      const box = el(id);
      box.className = 'status-box show ' + type;
      box.textContent = msg;
    }

    async function loadBotInfo() {
      try {
        const res = await fetch('/api/bot-info');
        const data = await res.json();
        if (data.ok) {
          el('botBadge').textContent = '@' + data.bot.username;
          el('botBadge').className = 'badge ok';
          el('botUsernameText').textContent = '@' + data.bot.username;
        } else {
          el('botBadge').textContent = 'Bot error';
          el('botBadge').className = 'badge err';
        }
      } catch {
        el('botBadge').textContent = 'Offline';
        el('botBadge').className = 'badge err';
      }
    }

    async function verifyChat() {
      saveSettings();
      const chatId = el('chatIdInput').value.trim();
      const accessKey = el('accessKeyInput') ? el('accessKeyInput').value.trim() : '';
      if (!chatId) {
        showStatus('verifyStatus', 'Please enter your Telegram Chat ID.', 'err');
        return;
      }

      el('verifyBtn').disabled = true;
      try {
        const res = await fetch('/api/verify-chat', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(accessKey ? { 'X-Access-Key': accessKey } : {}),
          },
          body: JSON.stringify({ chat_id: chatId }),
        });
        const data = await res.json();
        if (!data.ok) {
          el('chatVerifiedBadge').textContent = 'Not verified';
          el('chatVerifiedBadge').className = 'badge err';
          showStatus('verifyStatus', data.error + (data.hint ? ' ' + data.hint : ''), 'err');
          return;
        }

        if (data.can_post) {
          el('chatVerifiedBadge').textContent = data.is_admin ? 'Admin Ready' : 'Connected';
          el('chatVerifiedBadge').className = 'badge ok';
          let forumNote = '';
          if (data.chat.is_forum) {
            el('autoTopicToggle').checked = Boolean(data.can_manage_topics);
            forumNote = data.can_manage_topics
              ? ' Forum enabled (bot has Manage Topics right and will auto-create a topic per folder).'
              : ' Forum enabled — grant the bot "Manage Topics" admin right to auto-create a topic per folder.';
          }
          showStatus(
            'verifyStatus',
            \`Connected to "\${data.chat.title}" (\${data.chat.type}). Bot status: \${data.member_status}.\${forumNote}\`,
            data.chat.is_forum && !data.can_manage_topics ? 'warn' : 'ok'
          );
        } else {
          el('chatVerifiedBadge').textContent = 'Needs Admin';
          el('chatVerifiedBadge').className = 'badge err';
          showStatus(
            'verifyStatus',
            \`Bot is in "\${data.chat.title}" (\${data.member_status}) but needs Admin + Post Messages permission.\`,
            'warn'
          );
        }
      } catch (err) {
        showStatus('verifyStatus', 'Verification failed: ' + err.message, 'err');
      } finally {
        el('verifyBtn').disabled = false;
      }
    }

    function formatBytes(bytes) {
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    }

    function enqueueFiles(fileEntries) {
      const dedup = el('dedupToggle').checked;
      let added = 0;

      for (const entry of fileEntries) {
        const file = entry.file || entry;
        const relPath = entry.relativePath || file.webkitRelativePath || file.name;
        const fp = fileFingerprint(file, relPath);

        if (dedup && state.syncedMap[fp]) continue;
        if (state.queue.some((q) => q.fp === fp && (q.status === 'pending' || q.status === 'uploading'))) {
          continue;
        }

        state.queue.push({
          id: Math.random().toString(36).slice(2),
          file,
          relPath,
          fp,
          status: 'pending',
          error: '',
        });
        added++;
      }

      renderQueue();
      if (added > 0 && el('autoUploadToggle').checked) {
        processQueue();
      }
    }

    function renderQueue() {
      const list = el('queueList');
      const total = state.queue.length;
      const done = state.queue.filter((q) => q.status === 'done').length;
      el('queueStats').textContent = \`\${done}/\${total} backed up\`;

      if (total === 0) {
        list.innerHTML = '<p class="hint" style="margin:0;">No files queued yet.</p>';
        return;
      }

      list.innerHTML = state.queue
        .slice(-100)
        .reverse()
        .map((item) => {
          const statusLabel =
            item.status === 'done'
              ? 'Backed up'
              : item.status === 'uploading'
              ? 'Uploading...'
              : item.status === 'error'
              ? item.error || 'Failed'
              : 'Pending';
          return \`
            <div class="queue-item">
              <span class="queue-name" title="\${escapeAttr(item.relPath)}">\${escapeHtml(item.relPath)}</span>
              <span class="queue-meta">\${formatBytes(item.file.size)}</span>
              <span class="queue-meta q-\${item.status}">\${escapeHtml(statusLabel)}</span>
            </div>
          \`;
        })
        .join('');
    }

    function escapeHtml(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    function escapeAttr(s) {
      return escapeHtml(s).replace(/"/g, '&quot;');
    }

    async function processQueue() {
      if (state.uploading) return;
      saveSettings();

      const chatId = el('chatIdInput').value.trim();
      if (!chatId) {
        showStatus('verifyStatus', 'Enter and verify your Telegram Chat ID before uploading.', 'err');
        return;
      }

      state.uploading = true;
      el('startUploadBtn').disabled = true;

      try {
        const SINGLE_LIMIT_BYTES = 45 * 1024 * 1024;
        const GROUP_CHUNK_BYTES = 20 * 1024 * 1024;
        const threadId = el('threadIdInput').value.trim();
        const ownerId = el('ownerIdInput').value.trim();
        const autoTopic = el('autoTopicToggle').checked ? 'true' : 'false';
        const deviceName = el('deviceInput').value.trim() || 'Web';
        const silent = el('silentToggle').checked ? 'true' : 'false';
        const accessKey = el('accessKeyInput') ? el('accessKeyInput').value.trim() : '';

        while (true) {
          const next = state.queue.find((q) => q.status === 'pending');
          if (!next) break;

          next.status = 'uploading';
          renderQueue();

          const mtimeIso = next.file.lastModified
            ? new Date(next.file.lastModified).toISOString()
            : '';

          try {
            if (next.file.size <= SINGLE_LIMIT_BYTES) {
              const form = new FormData();
              form.append('file', next.file, next.file.name);
              form.append('chat_id', chatId);
              if (threadId) form.append('message_thread_id', threadId);
              if (ownerId) form.append('owner_id', ownerId);
              form.append('auto_topic', autoTopic);
              form.append('device', deviceName);
              form.append('relative_path', next.relPath);
              if (mtimeIso) form.append('file_mtime', mtimeIso);
              if (next.file.type) form.append('mime_type', next.file.type);
              form.append('silent', silent);

              const res = await fetch('/api/backup', {
                method: 'POST',
                headers: accessKey ? { 'X-Access-Key': accessKey } : {},
                body: form,
              });
              const data = await res.json();
              if (!data.ok) throw new Error(data.error || 'Upload error');
            } else {
              const totalParts = Math.ceil(next.file.size / GROUP_CHUNK_BYTES);
              // Batch into groups of 2..4 chunks (<= 80MB per worker request)
              const batches = [];
              let idx = 0;
              while (idx < totalParts) {
                const rem = totalParts - idx;
                const take = rem === 5 ? 3 : Math.min(4, rem);
                batches.push([idx, idx + take]);
                idx += take;
              }

              for (const [bStart, bEnd] of batches) {
                const form = new FormData();
                for (let partIdx = bStart; partIdx < bEnd; partIdx++) {
                  const start = partIdx * GROUP_CHUNK_BYTES;
                  const end = Math.min(start + GROUP_CHUNK_BYTES, next.file.size);
                  const slice = next.file.slice(start, end);
                  const partNum = String(partIdx + 1).padStart(3, '0');
                  form.append('files', slice, \`\${next.file.name}.part\${partNum}\`);
                }
                form.append('chat_id', chatId);
                if (threadId) form.append('message_thread_id', threadId);
                if (ownerId) form.append('owner_id', ownerId);
                form.append('auto_topic', autoTopic);
                form.append('device', deviceName);
                form.append('original_name', next.file.name);
                form.append('relative_path', next.relPath);
                if (mtimeIso) form.append('file_mtime', mtimeIso);
                if (next.file.type) form.append('mime_type', next.file.type);
                form.append('chunk_range', \`\${bStart + 1}-\${bEnd}\`);
                form.append('total_parts', String(totalParts));
                form.append('total_size', String(next.file.size));
                form.append('silent', silent);

                const res = await fetch('/api/backup-group', {
                  method: 'POST',
                  headers: accessKey ? { 'X-Access-Key': accessKey } : {},
                  body: form,
                });
                const data = await res.json();
                if (!data.ok) throw new Error(data.error || 'Media group upload error');
              }
            }

            next.status = 'done';
            state.syncedMap[next.fp] = Date.now();
            saveSyncedMap();
          } catch (err) {
            next.status = 'error';
            next.error = err.message;
          }
          renderQueue();
        }
      } finally {
        state.uploading = false;
        el('startUploadBtn').disabled = false;
      }
    }

    async function scanDirectoryHandle(dirHandle, prefix = '') {
      const results = [];
      for await (const entry of dirHandle.values()) {
        if (entry.kind === 'file') {
          const file = await entry.getFile();
          results.push({ file, relativePath: prefix ? prefix + '/' + entry.name : entry.name });
        } else if (entry.kind === 'directory') {
          const sub = await scanDirectoryHandle(entry, prefix ? prefix + '/' + entry.name : entry.name);
          results.push(...sub);
        }
      }
      return results;
    }

    async function startFolderWatch() {
      try {
        state.dirHandle = await window.showDirectoryPicker({ mode: 'read' });
        el('watchFolderBtn').style.display = 'none';
        el('stopWatchBtn').style.display = 'inline-block';

        const runScan = async () => {
          if (!state.dirHandle) return;
          const files = await scanDirectoryHandle(state.dirHandle);
          enqueueFiles(files);
          showStatus(
            'watchStatus',
            \`Watching "\${state.dirHandle.name}" (\${files.length} files scanned, auto-syncing every 15s while tab is open).\`,
            'ok'
          );
        };

        await runScan();
        state.watchTimer = setInterval(runScan, 15000);
      } catch (err) {
        if (err.name !== 'AbortError') {
          showStatus('watchStatus', 'Could not watch folder: ' + err.message, 'err');
        }
      }
    }

    function stopFolderWatch() {
      if (state.watchTimer) clearInterval(state.watchTimer);
      state.watchTimer = null;
      state.dirHandle = null;
      el('watchFolderBtn').style.display = 'inline-block';
      el('stopWatchBtn').style.display = 'none';
      showStatus('watchStatus', 'Folder watching stopped.', 'warn');
    }

    // Event wiring
    el('verifyBtn').addEventListener('click', verifyChat);
    el('clearHistoryBtn').addEventListener('click', () => {
      state.syncedMap = {};
      localStorage.removeItem(STORAGE_KEYS.synced);
      showStatus('verifyStatus', 'Local synced-file cache cleared.', 'ok');
    });

    el('pickFilesBtn').addEventListener('click', () => el('fileInput').click());
    el('pickFolderBtn').addEventListener('click', () => el('folderInput').click());
    el('watchFolderBtn').addEventListener('click', startFolderWatch);
    el('stopWatchBtn').addEventListener('click', stopFolderWatch);
    el('startUploadBtn').addEventListener('click', processQueue);
    el('clearDoneBtn').addEventListener('click', () => {
      state.queue = state.queue.filter((q) => q.status !== 'done');
      renderQueue();
    });

    el('fileInput').addEventListener('change', (e) => {
      enqueueFiles(Array.from(e.target.files || []));
      e.target.value = '';
    });
    el('folderInput').addEventListener('change', (e) => {
      enqueueFiles(Array.from(e.target.files || []));
      e.target.value = '';
    });

    const dz = el('dropzone');
    dz.addEventListener('click', () => el('fileInput').click());
    dz.addEventListener('dragover', (e) => {
      e.preventDefault();
      dz.classList.add('dragover');
    });
    dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
      enqueueFiles(Array.from(e.dataTransfer?.files || []));
    });

    initSettings();
    loadBotInfo();
  </script>
</body>
</html>`;
}


async function handleAdminBackupsList(request, env) {
  if (!env.DATABASE) {
    return jsonResponse({ ok: false, error: 'D1 DATABASE is not bound.' }, 500);
  }
  await ensureD1Tables(env.DATABASE);

  const url = new URL(request.url);
  const folderId = Number(url.searchParams.get('folder_id') || 0);
  const q = (url.searchParams.get('q') || '').trim();

  if (q) {
    const [folderRows, fileRows] = await Promise.all([
      env.DATABASE.prepare(
        `SELECT id, owner_id, chat_id, device, root_path, rel_dir, folder_name, thread_id
         FROM shelf_folders
         WHERE rel_dir != '__recently_deleted__' AND rel_dir != '.'
         LIMIT 2000`
      ).all(),
      env.DATABASE.prepare(
        `SELECT rowid as file_rowid, owner_id, chat_id, device, root_path, rel_path, file_name, size, message_id, tg_file_id, updated_at
         FROM backed_up_files
         LIMIT 5000`
      ).all(),
    ]);

    const folders = [];
    for (const f of folderRows.results || []) {
      const score = Math.max(fuzzyScore(q, f.folder_name), fuzzyScore(q, f.rel_dir) * 0.9);
      if (score >= 450) folders.push({ ...f, score });
    }
    folders.sort((a, b) => b.score - a.score);

    const files = [];
    for (const f of fileRows.results || []) {
      const score = Math.max(fuzzyScore(q, f.file_name), fuzzyScore(q, f.rel_path) * 0.9);
      if (score >= 450) files.push({ ...f, score });
    }
    files.sort((a, b) => b.score - a.score);

    return jsonResponse({
      ok: true,
      mode: 'search',
      query: q,
      folders: folders.slice(0, 30),
      files: files.slice(0, 60),
    });
  }

  if (folderId > 0) {
    const folder = await env.DATABASE.prepare(
      `SELECT id, owner_id, chat_id, device, root_path, rel_dir, parent_dir, folder_name, thread_id
       FROM shelf_folders WHERE id = ?`
    )
      .bind(folderId)
      .first();

    if (!folder) {
      return jsonResponse({ ok: false, error: 'Folder not found' }, 404);
    }

    const [subRows, fileRows, parentRow] = await Promise.all([
      env.DATABASE.prepare(
        `SELECT id, folder_name, rel_dir, thread_id
         FROM shelf_folders
         WHERE owner_id = ? AND chat_id = ? AND device = ? AND root_path = ? AND parent_dir = ? AND rel_dir != '.'
         ORDER BY folder_name`
      )
        .bind(folder.owner_id, folder.chat_id, folder.device, folder.root_path, folder.rel_dir)
        .all(),
      env.DATABASE.prepare(
        `SELECT rowid as file_rowid, file_name, rel_path, size, message_id, tg_file_id, updated_at
         FROM backed_up_files
         WHERE owner_id = ? AND chat_id = ? AND device = ? AND root_path = ? AND parent_dir = ?
         ORDER BY file_name`
      )
        .bind(folder.owner_id, folder.chat_id, folder.device, folder.root_path, folder.rel_dir)
        .all(),
      folder.rel_dir !== '.'
        ? env.DATABASE.prepare(
            `SELECT id FROM shelf_folders
             WHERE owner_id = ? AND chat_id = ? AND device = ? AND root_path = ? AND rel_dir = ?`
          )
            .bind(folder.owner_id, folder.chat_id, folder.device, folder.root_path, folder.parent_dir || '.')
            .first()
        : Promise.resolve(null),
    ]);

    return jsonResponse({
      ok: true,
      mode: 'folder',
      folder,
      parent_id: parentRow?.id || 0,
      folders: subRows.results || [],
      files: fileRows.results || [],
    });
  }

  const rootsRes = await env.DATABASE.prepare(
    `SELECT MIN(s.id) as root_id, s.owner_id, s.chat_id, s.device, s.root_path, MAX(s.thread_id) as thread_id,
            (SELECT COUNT(*) FROM backed_up_files b WHERE b.owner_id = s.owner_id AND b.chat_id = s.chat_id AND b.device = s.device AND b.root_path = s.root_path) as file_count,
            (SELECT COALESCE(SUM(b.size), 0) FROM backed_up_files b WHERE b.owner_id = s.owner_id AND b.chat_id = s.chat_id AND b.device = s.device AND b.root_path = s.root_path) as total_bytes
     FROM shelf_folders s
     WHERE s.rel_dir = '.'
     GROUP BY s.owner_id, s.chat_id, s.device, s.root_path
     ORDER BY s.device, s.root_path`
  ).all();

  return jsonResponse({
    ok: true,
    mode: 'roots',
    roots: rootsRes.results || [],
  });
}

async function handleAdminBackupDownload(request, env) {
  if (!env.DATABASE || !env.TG_BOT_TOKEN) {
    return jsonResponse({ ok: false, error: 'Missing DATABASE or TG_BOT_TOKEN' }, 500);
  }
  const url = new URL(request.url);
  const fileRowId = Number(url.searchParams.get('id') || 0);
  if (!fileRowId) return jsonResponse({ ok: false, error: 'Missing id' }, 400);

  const file = await env.DATABASE.prepare(
    `SELECT file_name, tg_file_id, size FROM backed_up_files WHERE rowid = ?`
  )
    .bind(fileRowId)
    .first();

  if (!file || !file.tg_file_id) {
    return jsonResponse({ ok: false, error: 'File not found or missing Telegram file_id' }, 404);
  }

  const tgMeta = await telegramApi(env.TG_BOT_TOKEN, 'getFile', { file_id: file.tg_file_id });
  const filePath = tgMeta.file_path;
  if (!filePath) {
    return jsonResponse({ ok: false, error: 'Telegram getFile did not return file_path' }, 502);
  }

  const tgRes = await fetch(`https://api.telegram.org/file/bot${env.TG_BOT_TOKEN}/${filePath}`);
  if (!tgRes.ok) {
    return jsonResponse({ ok: false, error: 'Failed to stream file from Telegram' }, 502);
  }

  const safeName = String(file.file_name || 'download.bin').replace(/"/g, '');
  return new Response(tgRes.body, {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${safeName}"`,
    },
  });
}

async function handleAdminBackupDelete(request, env) {
  if (!env.DATABASE || !env.TG_BOT_TOKEN) {
    return jsonResponse({ ok: false, error: 'Missing DATABASE or TG_BOT_TOKEN' }, 500);
  }
  const url = new URL(request.url);
  const fileRowId = Number(url.searchParams.get('id') || 0);
  if (!fileRowId) return jsonResponse({ ok: false, error: 'Missing id' }, 400);

  const row = await env.DATABASE.prepare(
    `SELECT owner_id FROM backed_up_files WHERE rowid = ?`
  )
    .bind(fileRowId)
    .first();

  if (!row) return jsonResponse({ ok: false, error: 'File not found' }, 404);

  await moveFileToRecentlyDeleted(env, null, row.owner_id || '', fileRowId, 0, 0, null);
  return jsonResponse({ ok: true });
}

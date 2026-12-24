/**
 * Хмарний API-воркер «Перевірка КІАС» (Cloudflare Workers + D1).
 * Повністю ізольований від planer-bpd. Забезпечує:
 * - Індивідуальну авторизацію (PBKDF2-SHA256 + Bearer-сесії в D1 + захист від підбору)
 * - Серверне розмежування прав (RBAC): керівник бачить усе й керує користувачами, юрист — лише свої справи
 * - Повну синхронізацію 8 правил аудиту КІАС (RULES_VERSION = 3)
 * - Масовий імпорт CSV/JSON/XLSX, відмітки перевірки, резервні копії JSON
 */

const RULES_VERSION = 3;
const PBKDF2_ITERATIONS = 100000;
const SESSION_TTL_DAYS = 30;
const MAX_LOGIN_ATTEMPTS = 10;
const LOCK_MINUTES = 10;

const CENTRAL_OFFICE_BUREAU_LOWER = 'центральний офіс';
const CENTRAL_OFFICE_ALLOWED_JURISTS = new Set([
  'туровський ігор сергійович',
  'пучкова інна василівна'
]);
const CENTRAL_OFFICE_ALLOWED_SQL =
  "(LOWER(TRIM(bureau)) != 'центральний офіс' OR jurist_name_lower IN ('туровський ігор сергійович', 'пучкова інна василівна'))";

const KIAS_PENDING_STATES = new Set([
  'Очікування документів від клієнта',
  'Встановлення належності клієнта до вразливої категорії',
  'Прийнято заяву про надання БВПД',
  'Прийнято рішення про надання БВПД (наказ)',
  'Належність клієнта до вразливої категорії підтверджено',
  'Надання консультації'
]);

const KIAS_VALID_PRELIM_TYPES = new Set([
  'Надано БППД',
  'Прийнято заяву про надання БВПД'
]);

const KIAS_CRITICAL_RULES = new Set([
  'char_not_specified',
  'kias_service_empty',
  'kias_service_mismatch',
  'stuck_pending_30d'
]);

const KIAS_WARNING_RULES = new Set([
  'kias_service_summary_conflict',
  'empty_summary',
  'stuck_pending_14d',
  'same_day_dup'
]);

const ALL_RULE_CODES = [
  'char_not_specified',
  'kias_service_empty',
  'kias_service_mismatch',
  'kias_service_summary_conflict',
  'stuck_pending_30d',
  'stuck_pending_14d',
  'empty_summary',
  'same_day_dup'
];

const UA_TRANSLIT = {
  а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', є: 'ye',
  ж: 'zh', з: 'z', и: 'y', і: 'i', ї: 'yi', й: 'y', к: 'k', л: 'l',
  м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u',
  ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ь: '',
  ю: 'yu', я: 'ya', "'": '', '’': '', 'ʼ': ''
};

// ==================== Утиліти ====================

function kyivNow() {
  const d = new Date();
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
  const time = new Intl.DateTimeFormat('uk-UA', {
    timeZone: 'Europe/Kyiv',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(d);
  return { date, iso: `${date} ${time}`, utcIso: d.toISOString() };
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex) {
  const clean = String(hex || '').trim();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function randomHex(byteLen) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

function generateReadablePassword(len = 10) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += alphabet[buf[i] % alphabet.length];
  }
  return out;
}

async function sha256Bytes(text) {
  const enc = new TextEncoder();
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(text || ''))));
}

async function sha256Hex(text) {
  return bytesToHex(await sha256Bytes(text));
}

async function hashPassword(password, saltHex) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(password || '')),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: hexToBytes(saltHex),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    keyMaterial,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}

async function verifyPassword(password, saltHex, expectedHashHex) {
  if (!saltHex || !expectedHashHex) return false;
  const actualHex = await hashPassword(password, saltHex);
  const [a, b] = await Promise.all([sha256Bytes(actualHex), sha256Bytes(expectedHashHex)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function transliterateUa(raw) {
  const s = String(raw || '').toLowerCase();
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (Object.prototype.hasOwnProperty.call(UA_TRANSLIT, ch)) out += UA_TRANSLIT[ch];
    else if (/[a-z0-9]/.test(ch)) out += ch;
  }
  return out;
}

function normalizeUsername(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');
}

function buildUsernameFromFullName(fullName, existingSet) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  const last = transliterateUa(parts[0] || 'jurist');
  const firstInit = transliterateUa((parts[1] || '').charAt(0));
  const base = normalizeUsername(firstInit ? `${last}.${firstInit}` : last) || 'jurist';
  let candidate = base;
  let n = 2;
  while (existingSet.has(candidate)) {
    candidate = `${base}${n}`;
    n++;
  }
  existingSet.add(candidate);
  return candidate;
}

function normalizeKiasPersonName(raw) {
  const cleaned = String(raw || '')
    .replace(/[’ʼ`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return { display: '', lower: '' };
  const lower = cleaned.toLowerCase();
  const isAllLower = cleaned === lower;
  const display = isAllLower
    ? lower.replace(/(^|[\s-])([а-яіїєґa-z])/g, (m, sep, ch) => sep + ch.toUpperCase())
    : cleaned;
  return { display, lower };
}

function isCentralOfficeBureau(bureau) {
  return String(bureau || '').replace(/\s+/g, ' ').trim().toLowerCase() === CENTRAL_OFFICE_BUREAU_LOWER;
}

function isAllowedCentralOfficeRecord(bureau, juristName) {
  if (!isCentralOfficeBureau(bureau)) return true;
  return CENTRAL_OFFICE_ALLOWED_JURISTS.has(normalizeKiasPersonName(juristName).lower);
}

function normalizeSummaryForDup(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[’ʼ`]/g, "'")
    .replace(/[.,;:!?«»"()—–\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractKiasLinkInfo(rawHtmlOrUrl, directUuid) {
  const s = String(rawHtmlOrUrl || '').trim();
  let url = '';
  if (s) {
    const hrefMatch = s.match(/href\s*=\s*["']([^"']+)["']/i);
    url = hrefMatch ? hrefMatch[1].trim() : s;
  }
  if (url && !/^https:\/\/kias\.legalaid\.gov\.ua\//i.test(url)) {
    url = '';
  }
  let caseId = String(directUuid || '').trim();
  if (!caseId && url) {
    const idMatch = url.match(/caseId=([0-9a-f-]{16,})/i);
    if (idMatch) caseId = idMatch[1];
  }
  if (!url && caseId) {
    url = `https://kias.legalaid.gov.ua/CaseCard/ClientCaseGeneral?caseId=${encodeURIComponent(caseId)}`;
  }
  return { kiasCaseId: caseId, kiasUrl: url };
}

function extractKiasWrittenInfo(raw) {
  const s = String(raw || '').trim();
  if (!s) return { url: '', note: '', isWritten: false };
  let url = '';
  const hrefMatch = s.match(/href\s*=\s*["'](https?:\/\/[^"']+)["']/i);
  if (hrefMatch) {
    url = hrefMatch[1].trim();
  } else if (/^https?:\/\/\S+$/i.test(s)) {
    url = s;
  }
  const plain = s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  let note = '';
  if (plain && !/^[-—–.\s]+$/.test(plain)) {
    note = plain.slice(0, 400);
  }
  return { url, note, isWritten: true };
}

function parseKiasIsoDate(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw > 25000 && raw < 90000) {
      const utcMs = Math.round((raw - 25569) * 86400 * 1000);
      const dExcel = new Date(utcMs);
      if (!Number.isNaN(dExcel.getTime())) return dExcel.toISOString().slice(0, 10);
    }
    const ms = raw > 1e11 ? raw : raw * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Kyiv',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(d);
    }
  }
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const ua = s.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  if (ua) return `${ua[3]}-${ua[2]}-${ua[1]}`;
  return '';
}

function diffIsoDays(fromIso, toIso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromIso) || !/^\d{4}-\d{2}-\d{2}$/.test(toIso)) return 0;
  const a = Date.parse(`${fromIso}T00:00:00Z`);
  const b = Date.parse(`${toIso}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.floor((b - a) / 86400000);
}

function tokenizeSearchQuery(q) {
  return String(q || '')
    .toLowerCase()
    .replace(/[’ʼ`]/g, "'")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 8);
}

function computeSeverityAndCount(flagsArr) {
  let hasCrit = false;
  let hasWarn = false;
  let issuesCount = 0;
  for (let i = 0; i < flagsArr.length; i++) {
    const fl = flagsArr[i];
    if (KIAS_CRITICAL_RULES.has(fl)) {
      hasCrit = true;
      issuesCount++;
    } else if (KIAS_WARNING_RULES.has(fl)) {
      hasWarn = true;
      issuesCount++;
    }
  }
  const severity = hasCrit ? 'critical' : (hasWarn ? 'warning' : (flagsArr.length ? 'info' : 'ok'));
  return { severity, issuesCount };
}

function evaluateKiasQuality(rec, todayIso) {
  const flags = [];
  const prelim = String(rec.preliminary_review_type || '').trim();
  const aid = String(rec.aid_type || '').trim();
  const state = String(rec.case_state || '').trim();
  const summary = String(rec.question_summary || '').trim();
  const summaryLower = summary.toLowerCase();
  const category = String(rec.question_category || '').trim();
  const rawChar = String(rec.client_characteristics || '').trim();

  // 1. Додаткові характеристики клієнта (CRITICAL: лише порожньо / «Не зазначено в КІАС»)
  if (!rawChar || rawChar === 'Не зазначено в КІАС') {
    flags.push('char_not_specified');
  }

  // 2. Вид послуги КІАС (CRITICAL)
  if (!prelim || !aid || aid === 'Невідомо') {
    flags.push('kias_service_empty');
  } else if (!KIAS_VALID_PRELIM_TYPES.has(prelim)) {
    flags.push('kias_service_mismatch');
  } else if (prelim === 'Надано БППД' && (aid !== 'БППД' || state !== 'Надано БППД')) {
    flags.push('kias_service_mismatch');
  } else if (prelim === 'Прийнято заяву про надання БВПД' && (aid !== 'БВПД' || state === 'Надано БППД')) {
    flags.push('kias_service_mismatch');
  }

  // 3. Завислі проміжні стани
  if (KIAS_PENDING_STATES.has(state) && rec.registered_at) {
    const ageDays = diffIsoDays(rec.registered_at, todayIso);
    if (ageDays >= 30) {
      flags.push('stuck_pending_30d');
    } else if (ageDays >= 14) {
      flags.push('stuck_pending_14d');
    }
  }

  // 4. Конфлікт «Виду послуги КІАС» і суті питання (WARNING)
  if (prelim === 'Надано БППД' && summaryLower) {
    if (/(представництв[а-яіїєґ']*\s+інтерес|захист[а-яіїєґ']*\s+інтерес|призначен[а-яіїєґ']*\s+адвокат|уповноважен[а-яіїєґ']*\s+працівник|складенн[а-яіїєґ']*\s+документів\s+процесуальн)/i.test(summaryLower)) {
      flags.push('kias_service_summary_conflict');
    }
  } else if (prelim === 'Прийнято заяву про надання БВПД' && summaryLower) {
    if (/^(роз['’]яснено|надано\s+(усну|письмову)?\s*консультац)/i.test(summaryLower) &&
        !/(представництв|складенн|позов|захист|заяв)/i.test(summaryLower)) {
      flags.push('kias_service_summary_conflict');
    }
  }

  // 5. Порожня або закоротка суть (< 15 симв.) або без категорії (WARNING)
  if (summary.length < 15 || !category) {
    flags.push('empty_summary');
  }

  const calc = computeSeverityAndCount(flags);
  return { flags, severity: calc.severity, issuesCount: calc.issuesCount };
}

function buildSearchText(item) {
  return [
    item.registration_number,
    item.registered_at,
    item.bureau,
    item.jurist_name,
    item.client_full_name,
    item.client_characteristics,
    item.question_category,
    item.question_summary,
    item.preliminary_review_type,
    item.aid_type,
    item.case_state,
    item.consultation_unit
  ].join(' ').toLowerCase().replace(/[’ʼ`]/g, "'");
}

function mapRecordRow(r) {
  if (!r) return null;
  const flagsArr = r.quality_flags ? String(r.quality_flags).split(',').filter(Boolean) : [];
  return {
    registration_number: r.registration_number || '',
    registered_at: r.registered_at || '',
    record_year: r.record_year || '',
    record_month: r.record_month || '',
    management: r.management || '',
    department: r.department || '',
    bureau: r.bureau || '',
    jurist_name: r.jurist_name || '',
    jurist_name_lower: r.jurist_name_lower || '',
    client_characteristics: r.client_characteristics || '',
    client_full_name: r.client_full_name || '',
    client_full_name_lower: r.client_full_name_lower || '',
    question_category: r.question_category || '',
    question_summary: r.question_summary || '',
    preliminary_review_type: r.preliminary_review_type || '',
    aid_type: r.aid_type || '',
    case_state: r.case_state || '',
    prev_case_state: r.prev_case_state || '',
    state_changed_at: r.state_changed_at || '',
    written_file_url: r.written_file_url || '',
    written_note: r.written_note || '',
    is_written: Boolean(Number(r.is_written) || r.written_file_url || r.written_note),
    consultation_unit: r.consultation_unit || '',
    kias_case_id: r.kias_case_id || '',
    kias_url: r.kias_url || '',
    quality_flags: flagsArr,
    quality_severity: r.quality_severity || 'ok',
    issues_count: Number(r.issues_count) || 0,
    review_status: r.review_status || '',
    review_note: r.review_note || '',
    reviewed_by: r.reviewed_by || '',
    reviewed_at: r.reviewed_at || '',
    last_import_id: r.last_import_id || '',
    updated_at: r.updated_at || ''
  };
}

function mapUserPublic(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    full_name: u.full_name,
    jurist_name_lower: u.jurist_name_lower || '',
    role: u.role,
    is_active: Boolean(Number(u.is_active)),
    must_change_password: Boolean(Number(u.must_change_password)),
    created_at: u.created_at || '',
    updated_at: u.updated_at || '',
    last_login_at: u.last_login_at || ''
  };
}

// ==================== CORS & HTTP ====================

function getCorsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowedRaw = String(env.ALLOWED_ORIGINS || '');
  const allowedList = allowedRaw.split(',').map((s) => s.trim()).filter(Boolean);
  const headers = {
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400'
  };
  if (origin && (allowedList.includes(origin) || allowedList.includes('*'))) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(data, status, request, env) {
  const cors = getCorsHeaders(request, env);
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...cors
    }
  });
}

async function readJsonBody(request) {
  const text = await request.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Некоректний JSON у тілі запиту');
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ==================== Авторизація та сесії ====================

function extractBearerToken(request) {
  const auth = request.headers.get('Authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return m ? m[1].trim() : '';
}

async function getSessionUser(request, env) {
  const token = extractBearerToken(request);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const nowIso = new Date().toISOString();
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.full_name, u.jurist_name_lower, u.role, u.is_active,
            u.must_change_password, u.created_at, u.updated_at, u.last_login_at, s.expires_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND u.is_active = 1
     LIMIT 1`
  ).bind(tokenHash, nowIso).first();
  if (!row) return null;
  return { user: mapUserPublic(row), tokenHash };
}

function requireAuth(session) {
  if (!session || !session.user) {
    throw new HttpError(401, 'Потрібна авторизація');
  }
  return session.user;
}

function requireAdmin(session) {
  const user = requireAuth(session);
  if (user.role !== 'admin') {
    throw new HttpError(403, 'Доступ дозволено лише керівнику');
  }
  return user;
}

function resolveScope(user, params) {
  if (user.role !== 'admin') {
    return {
      isAdmin: false,
      ownJuristName: user.full_name,
      ownJuristLower: user.jurist_name_lower || normalizeKiasPersonName(user.full_name).lower
    };
  }
  const focus = String(params.get('focusJurist') || '').trim();
  if (focus && focus !== 'ALL') {
    const norm = normalizeKiasPersonName(focus);
    return {
      isAdmin: false,
      ownJuristName: norm.display,
      ownJuristLower: norm.lower
    };
  }
  return { isAdmin: true, ownJuristName: '', ownJuristLower: '' };
}

// ==================== Побудова SQL WHERE ====================

function buildFilterWhere(params, scope, skipExtra) {
  const clauses = [CENTRAL_OFFICE_ALLOWED_SQL];
  const binds = [];

  if (!scope.isAdmin) {
    clauses.push('jurist_name_lower = ?');
    binds.push(scope.ownJuristLower);
  } else {
    const jur = String(params.get('jurist') || '').trim();
    if (jur && jur !== 'ALL') {
      clauses.push('jurist_name_lower = ?');
      binds.push(normalizeKiasPersonName(jur).lower);
    }
  }

  const year = String(params.get('year') || '').trim();
  if (year && year !== 'ALL') {
    clauses.push('record_year = ?');
    binds.push(year);
  }

  const month = String(params.get('month') || '').trim();
  if (month && month !== 'ALL') {
    if (/^\d{4}-\d{2}$/.test(month)) {
      clauses.push('record_month = ?');
      binds.push(month);
    } else if (/^\d{2}$/.test(month)) {
      clauses.push('substr(record_month, 6, 2) = ?');
      binds.push(month);
    }
  }

  if (scope.isAdmin) {
    const bureau = String(params.get('bureau') || '').trim();
    if (bureau && bureau !== 'ALL') {
      if (bureau === '__NO_CENTRAL__') {
        clauses.push("LOWER(TRIM(bureau)) != 'центральний офіс'");
      } else {
        clauses.push('bureau = ?');
        binds.push(bureau);
      }
    }
  }

  const aidType = String(params.get('aidType') || '').trim();
  if (aidType && aidType !== 'ALL') {
    clauses.push('aid_type = ?');
    binds.push(aidType);
  }

  const prelimType = String(params.get('prelimType') || '').trim();
  if (prelimType && prelimType !== 'ALL') {
    if (prelimType === '__EMPTY__') {
      clauses.push("preliminary_review_type = ''");
    } else {
      clauses.push('preliminary_review_type = ?');
      binds.push(prelimType);
    }
  }

  const state = String(params.get('state') || '').trim();
  if (state && state !== 'ALL') {
    clauses.push('case_state = ?');
    binds.push(state);
  }

  const category = String(params.get('category') || '').trim();
  if (category && category !== 'ALL') {
    if (category === '__EMPTY__') {
      clauses.push("question_category = ''");
    } else {
      clauses.push('question_category = ?');
      binds.push(category);
    }
  }

  if (!skipExtra) {
    const reviewStatus = String(params.get('reviewStatus') || '').trim();
    if (reviewStatus && reviewStatus !== 'ALL') {
      if (reviewStatus === 'open') {
        clauses.push("(review_status = '' OR review_status = 'needs_fix')");
      } else if (reviewStatus === 'empty') {
        clauses.push("review_status = ''");
      } else {
        clauses.push('review_status = ?');
        binds.push(reviewStatus);
      }
    }

    const severity = String(params.get('severity') || '').trim();
    if (severity && severity !== 'ALL') {
      if (severity === 'issues') {
        clauses.push("quality_severity IN ('critical', 'warning')");
      } else {
        clauses.push('quality_severity = ?');
        binds.push(severity);
      }
    }

    const rule = String(params.get('rule') || '').trim();
    if (rule && rule !== 'ALL') {
      if (rule === 'ALL_ISSUES') {
        clauses.push("quality_severity IN ('critical', 'warning')");
      } else if (rule === 'critical' || rule === 'warning' || rule === 'info') {
        clauses.push('quality_severity = ?');
        binds.push(rule);
      } else if (ALL_RULE_CODES.includes(rule)) {
        clauses.push("(',' || quality_flags || ',') LIKE ?");
        binds.push(`%,${rule},%`);
      }
    }

    if (params.get('onlyWritten') === '1') {
      clauses.push("(is_written = 1 OR written_file_url != '' OR written_note != '')");
    }
    if (params.get('onlyRemote') === '1') {
      clauses.push("consultation_unit != ''");
    }
    if (params.get('onlyChanged') === '1') {
      clauses.push("prev_case_state != ''");
    }

    const tokens = tokenizeSearchQuery(params.get('q'));
    for (const tok of tokens) {
      clauses.push('search_text LIKE ?');
      binds.push(`%${tok}%`);
    }
  }

  return { whereSql: clauses.join(' AND '), binds };
}

// ==================== Дублі в один день ====================

async function recomputeSameDayDuplicates(env, importId) {
  // Кандидати: рядки, де (дата, клієнт, вид послуги) зустрічається >= 2 разів,
  // а також будь-які рядки, що раніше мали прапорець same_day_dup.
  const candRes = await env.DB.prepare(
    `SELECT r.registration_number, r.registered_at, r.client_full_name_lower, r.aid_type,
            r.question_summary, r.quality_flags, r.bureau, r.jurist_name
     FROM kias_records r
     WHERE (
       (r.registered_at != '' AND r.client_full_name_lower != '' AND (
         r.registered_at || '|' || r.client_full_name_lower || '|' || r.aid_type
       ) IN (
         SELECT registered_at || '|' || client_full_name_lower || '|' || aid_type
         FROM kias_records
         WHERE registered_at != '' AND client_full_name_lower != ''
           AND ${CENTRAL_OFFICE_ALLOWED_SQL}
         GROUP BY registered_at, client_full_name_lower, aid_type
         HAVING COUNT(*) > 1
       ))
       OR (',' || r.quality_flags || ',') LIKE '%,same_day_dup,%'
     )`
  ).all();

  const rows = candRes.results || [];
  const groups = new Map();
  for (const r of rows) {
    if (!r.client_full_name_lower || !r.registered_at) continue;
    if (!isAllowedCentralOfficeRecord(r.bureau, r.jurist_name)) continue;
    const normSum = normalizeSummaryForDup(r.question_summary);
    if (!normSum) continue;
    const key = [r.registered_at, r.client_full_name_lower, r.aid_type, normSum].join('\u0000');
    let arr = groups.get(key);
    if (!arr) {
      arr = [];
      groups.set(key, arr);
    }
    arr.push(r.registration_number);
  }

  const dupRegNums = new Set();
  groups.forEach((arr) => {
    if (arr.length > 1) {
      for (const reg of arr) dupRegNums.add(reg);
    }
  });

  const stmts = [];
  for (const r of rows) {
    const flags = r.quality_flags ? String(r.quality_flags).split(',').filter(Boolean) : [];
    const hasDup = flags.includes('same_day_dup');
    const shouldHaveDup = dupRegNums.has(r.registration_number);
    if (hasDup !== shouldHaveDup) {
      const nextFlags = flags.filter((f) => f !== 'same_day_dup');
      if (shouldHaveDup) nextFlags.push('same_day_dup');
      const calc = computeSeverityAndCount(nextFlags);
      stmts.push(
        env.DB.prepare(
          'UPDATE kias_records SET quality_flags = ?, quality_severity = ?, issues_count = ? WHERE registration_number = ?'
        ).bind(nextFlags.join(','), calc.severity, calc.issuesCount, r.registration_number)
      );
    }
  }

  for (let i = 0; i < stmts.length; i += 80) {
    await env.DB.batch(stmts.slice(i, i + 80));
  }

  let periodFrom = '';
  let periodTo = '';
  let sameDayDupRows = 0;
  if (importId) {
    const pRow = await env.DB.prepare(
      `SELECT MIN(NULLIF(registered_at, '')) AS p_from,
              MAX(NULLIF(registered_at, '')) AS p_to,
              SUM(CASE WHEN (',' || quality_flags || ',') LIKE '%,same_day_dup,%' THEN 1 ELSE 0 END) AS dup_cnt
       FROM kias_records WHERE last_import_id = ?`
    ).bind(importId).first();
    if (pRow) {
      periodFrom = pRow.p_from || '';
      periodTo = pRow.p_to || '';
      sameDayDupRows = Number(pRow.dup_cnt) || 0;
    }
  }

  return { periodFrom, periodTo, sameDayDupRows, changedCount: stmts.length };
}

function buildSummaryCacheKey(scope, params, wantOptions) {
  const prefix = scope.isAdmin ? 'all' : `own:${scope.ownJuristLower}`;
  return [
    prefix,
    params.get('year') || 'ALL',
    params.get('month') || 'ALL',
    scope.isAdmin ? (params.get('bureau') || 'ALL') : '',
    scope.isAdmin ? (params.get('jurist') || 'ALL') : '',
    params.get('aidType') || 'ALL',
    params.get('prelimType') || 'ALL',
    params.get('state') || 'ALL',
    params.get('category') || 'ALL',
    wantOptions ? '1' : '0'
  ].join('|');
}

function isUnfilteredSummary(scope, params) {
  const keys = ['year', 'month', 'aidType', 'prelimType', 'state', 'category'];
  if (scope.isAdmin) keys.push('bureau', 'jurist');
  for (const k of keys) {
    const v = String(params.get(k) || '').trim();
    if (v && v !== 'ALL') return false;
  }
  return true;
}

function stripDupFlag(flagsStr) {
  if (!flagsStr) return '';
  return String(flagsStr).split(',').filter((f) => f && f !== 'same_day_dup').sort().join(',');
}

function isRecordUnchanged(ex, item, newFlagsArr) {
  if (!ex) return false;
  if (Number(ex.rules_version) !== RULES_VERSION) return false;
  if ((ex.registered_at || '') !== item.registered_at) return false;
  if ((ex.management || '') !== item.management) return false;
  if ((ex.department || '') !== item.department) return false;
  if ((ex.bureau || '') !== item.bureau) return false;
  if ((ex.jurist_name || '') !== item.jurist_name) return false;
  if ((ex.client_characteristics || '') !== item.client_characteristics) return false;
  if ((ex.client_full_name || '') !== item.client_full_name) return false;
  if ((ex.question_category || '') !== item.question_category) return false;
  if ((ex.question_summary || '') !== item.question_summary) return false;
  if ((ex.preliminary_review_type || '') !== item.preliminary_review_type) return false;
  if ((ex.aid_type || '') !== item.aid_type) return false;
  if ((ex.case_state || '') !== item.case_state) return false;
  if ((ex.written_file_url || '') !== item.written_file_url) return false;
  if ((ex.written_note || '') !== item.written_note) return false;
  if (Number(ex.is_written || 0) !== item.is_written) return false;
  if ((ex.consultation_unit || '') !== item.consultation_unit) return false;
  if ((ex.kias_case_id || '') !== item.kias_case_id) return false;
  if ((ex.kias_url || '') !== item.kias_url) return false;
  const exNonDup = stripDupFlag(ex.quality_flags);
  const newNonDup = newFlagsArr.filter((f) => f && f !== 'same_day_dup').sort().join(',');
  return exNonDup === newNonDup;
}

// ==================== Роутинг запитів ====================

async function handleRoute(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: getCorsHeaders(request, env) });
  }

  if (method === 'GET' && path === '/health') {
    return jsonResponse({ ok: true, service: 'perevirka-kias-api', rulesVersion: RULES_VERSION }, 200, request, env);
  }

  // ---- Auth ----
  if (method === 'POST' && path === '/auth/login') {
    const body = await readJsonBody(request);
    const username = normalizeUsername(body.username);
    const password = String(body.password || '');
    if (!username || !password) {
      throw new HttpError(400, 'Введіть логін та пароль');
    }

    const attemptKey = `u:${username}`;
    const nowMs = Date.now();
    const attemptRow = await env.DB.prepare('SELECT attempts, locked_until FROM login_attempts WHERE key = ?')
      .bind(attemptKey).first();
    if (attemptRow && attemptRow.locked_until && Date.parse(attemptRow.locked_until) > nowMs) {
      throw new HttpError(429, 'Забагато невдалих спроб входу. Спробуйте за 10 хвилин.');
    }

    const userRow = await env.DB.prepare(
      'SELECT * FROM users WHERE username = ? AND is_active = 1 LIMIT 1'
    ).bind(username).first();

    const valid = userRow ? await verifyPassword(password, userRow.password_salt, userRow.password_hash) : false;
    if (!valid) {
      const nextAttempts = (attemptRow ? Number(attemptRow.attempts) : 0) + 1;
      const lockedUntil = nextAttempts >= MAX_LOGIN_ATTEMPTS
        ? new Date(nowMs + LOCK_MINUTES * 60 * 1000).toISOString()
        : '';
      await env.DB.prepare(
        `INSERT INTO login_attempts (key, attempts, locked_until, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET attempts = excluded.attempts, locked_until = excluded.locked_until, updated_at = excluded.updated_at`
      ).bind(attemptKey, nextAttempts >= MAX_LOGIN_ATTEMPTS ? 0 : nextAttempts, lockedUntil, new Date().toISOString()).run();
      throw new HttpError(401, 'Невірний логін або пароль');
    }

    const token = randomHex(32);
    const tokenHash = await sha256Hex(token);
    const expiresAt = new Date(nowMs + SESSION_TTL_DAYS * 86400 * 1000).toISOString();
    const now = kyivNow();

    await env.DB.batch([
      env.DB.prepare('DELETE FROM login_attempts WHERE key = ?').bind(attemptKey),
      env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now.utcIso),
      env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
        .bind(tokenHash, userRow.id, expiresAt, now.utcIso),
      env.DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(now.iso, userRow.id)
    ]);

    userRow.last_login_at = now.iso;
    return jsonResponse({ ok: true, token, expiresAt, user: mapUserPublic(userRow) }, 200, request, env);
  }

  const session = await getSessionUser(request, env);

  if (method === 'POST' && path === '/auth/logout') {
    if (session && session.tokenHash) {
      await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(session.tokenHash).run();
    }
    return jsonResponse({ ok: true }, 200, request, env);
  }

  if (method === 'GET' && path === '/auth/me') {
    const user = requireAuth(session);
    return jsonResponse({ ok: true, user }, 200, request, env);
  }

  if (method === 'POST' && path === '/auth/change-password') {
    const user = requireAuth(session);
    const body = await readJsonBody(request);
    const curPwd = String(body.currentPassword || '');
    const newPwd = String(body.newPassword || '');
    if (newPwd.length < 6) {
      throw new HttpError(400, 'Новий пароль має містити щонайменше 6 символів');
    }
    const row = await env.DB.prepare('SELECT password_salt, password_hash FROM users WHERE id = ?').bind(user.id).first();
    if (!row || !(await verifyPassword(curPwd, row.password_salt, row.password_hash))) {
      throw new HttpError(400, 'Поточний пароль невірний');
    }
    const newSalt = randomHex(16);
    const newHash = await hashPassword(newPwd, newSalt);
    const now = kyivNow();
    await env.DB.batch([
      env.DB.prepare(
        'UPDATE users SET password_salt = ?, password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?'
      ).bind(newSalt, newHash, now.iso, user.id),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').bind(user.id, session.tokenHash)
    ]);
    return jsonResponse({ ok: true }, 200, request, env);
  }

  // ---- Users (Admin only) ----
  if (method === 'GET' && path === '/users') {
    requireAdmin(session);
    const res = await env.DB.prepare(
      `SELECT id, username, full_name, jurist_name_lower, role, is_active,
              must_change_password, created_at, updated_at, last_login_at
       FROM users
       ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, full_name COLLATE NOCASE ASC`
    ).all();
    return jsonResponse({ ok: true, users: (res.results || []).map(mapUserPublic) }, 200, request, env);
  }

  if (method === 'POST' && path === '/users') {
    requireAdmin(session);
    const body = await readJsonBody(request);
    const username = normalizeUsername(body.username);
    const fullNameNorm = normalizeKiasPersonName(body.full_name || body.fullName || '');
    const role = body.role === 'admin' ? 'admin' : 'jurist';
    const plainPassword = body.password ? String(body.password) : generateReadablePassword(10);
    if (!username || username.length < 2) {
      throw new HttpError(400, 'Логін має містити щонайменше 2 латинські літери або цифри');
    }
    if (!fullNameNorm.display) {
      throw new HttpError(400, 'Вкажіть ПІБ користувача (як у КІАС)');
    }
    if (plainPassword.length < 6) {
      throw new HttpError(400, 'Пароль має містити щонайменше 6 символів');
    }
    const exists = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
    if (exists) {
      throw new HttpError(409, `Користувач із логіном «${username}» вже існує`);
    }
    const id = 'USR-' + crypto.randomUUID().slice(0, 12).toUpperCase();
    const salt = randomHex(16);
    const hash = await hashPassword(plainPassword, salt);
    const now = kyivNow();
    await env.DB.prepare(
      `INSERT INTO users (id, username, full_name, jurist_name_lower, role, password_salt, password_hash,
                          is_active, must_change_password, created_at, updated_at, last_login_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, '')`
    ).bind(id, username, fullNameNorm.display, fullNameNorm.lower, role, salt, hash, now.iso, now.iso).run();

    const created = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
    return jsonResponse({ ok: true, user: mapUserPublic(created), initialPassword: plainPassword }, 201, request, env);
  }

  if (method === 'POST' && path === '/users/bulk-from-kias') {
    requireAdmin(session);
    const [juristsRes, usersRes] = await env.DB.batch([
      env.DB.prepare(
        `SELECT DISTINCT jurist_name, jurist_name_lower
         FROM kias_records
         WHERE jurist_name_lower != '' AND ${CENTRAL_OFFICE_ALLOWED_SQL}
         ORDER BY jurist_name ASC`
      ),
      env.DB.prepare('SELECT username, jurist_name_lower FROM users')
    ]);
    const existingUsers = usersRes.results || [];
    const existingUsernames = new Set(existingUsers.map((u) => u.username));
    const existingJurists = new Set(existingUsers.map((u) => u.jurist_name_lower).filter(Boolean));
    const kiasJurists = juristsRes.results || [];

    const now = kyivNow();
    const created = [];
    let skippedCount = 0;
    const stmts = [];

    for (const j of kiasJurists) {
      if (existingJurists.has(j.jurist_name_lower)) {
        skippedCount++;
        continue;
      }
      const username = buildUsernameFromFullName(j.jurist_name, existingUsernames);
      const plainPassword = generateReadablePassword(10);
      const id = 'USR-' + crypto.randomUUID().slice(0, 12).toUpperCase();
      const salt = randomHex(16);
      const hash = await hashPassword(plainPassword, salt);
      stmts.push(
        env.DB.prepare(
          `INSERT INTO users (id, username, full_name, jurist_name_lower, role, password_salt, password_hash,
                              is_active, must_change_password, created_at, updated_at, last_login_at)
           VALUES (?, ?, ?, ?, 'jurist', ?, ?, 1, 1, ?, ?, '')`
        ).bind(id, username, j.jurist_name, j.jurist_name_lower, salt, hash, now.iso, now.iso)
      );
      existingJurists.add(j.jurist_name_lower);
      created.push({ id, username, full_name: j.jurist_name, password: plainPassword });
    }

    for (let i = 0; i < stmts.length; i += 40) {
      await env.DB.batch(stmts.slice(i, i + 40));
    }

    return jsonResponse({ ok: true, created, skippedCount }, 200, request, env);
  }

  const userIdMatch = /^\/users\/([^/]+)$/.exec(path);
  if (userIdMatch && (method === 'PATCH' || method === 'DELETE')) {
    const admin = requireAdmin(session);
    const targetId = decodeURIComponent(userIdMatch[1]);
    const target = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(targetId).first();
    if (!target) throw new HttpError(404, 'Користувача не знайдено');

    if (method === 'DELETE') {
      if (targetId === admin.id) throw new HttpError(400, 'Неможливо видалити власний акаунт');
      await env.DB.batch([
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetId),
        env.DB.prepare('DELETE FROM users WHERE id = ?').bind(targetId)
      ]);
      return jsonResponse({ ok: true }, 200, request, env);
    }

    const body = await readJsonBody(request);
    const now = kyivNow();
    const nextRole = body.role === 'admin' ? 'admin' : (body.role === 'jurist' ? 'jurist' : target.role);
    const nextActive = body.is_active !== undefined ? (body.is_active ? 1 : 0) : Number(target.is_active);
    const nextNameNorm = body.full_name ? normalizeKiasPersonName(body.full_name) : { display: target.full_name, lower: target.jurist_name_lower };

    if (targetId === admin.id && (nextRole !== 'admin' || !nextActive)) {
      const cntRow = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_active = 1"
      ).first();
      if (Number(cntRow && cntRow.cnt) <= 1) {
        throw new HttpError(400, 'Неможливо вимкнути або понизити останнього активного керівника');
      }
    }

    let resetPassword = '';
    const stmts = [];
    if (body.resetPassword) {
      resetPassword = (typeof body.resetPassword === 'string' && body.resetPassword.length >= 6)
        ? body.resetPassword
        : generateReadablePassword(10);
      const newSalt = randomHex(16);
      const newHash = await hashPassword(resetPassword, newSalt);
      stmts.push(
        env.DB.prepare(
          `UPDATE users SET full_name = ?, jurist_name_lower = ?, role = ?, is_active = ?,
                            password_salt = ?, password_hash = ?, must_change_password = 1, updated_at = ?
           WHERE id = ?`
        ).bind(nextNameNorm.display, nextNameNorm.lower, nextRole, nextActive, newSalt, newHash, now.iso, targetId)
      );
      stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetId));
    } else {
      stmts.push(
        env.DB.prepare(
          'UPDATE users SET full_name = ?, jurist_name_lower = ?, role = ?, is_active = ?, updated_at = ? WHERE id = ?'
        ).bind(nextNameNorm.display, nextNameNorm.lower, nextRole, nextActive, now.iso, targetId)
      );
      if (!nextActive) {
        stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetId));
      }
    }
    await env.DB.batch(stmts);
    const updated = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(targetId).first();
    const resp = { ok: true, user: mapUserPublic(updated) };
    if (resetPassword) resp.newPassword = resetPassword;
    return jsonResponse(resp, 200, request, env);
  }

  // ---- KIAS Data ----
  if (method === 'GET' && path === '/kias/jurists') {
    requireAdmin(session);
    const res = await env.DB.prepare(
      `SELECT DISTINCT jurist_name FROM kias_records
       WHERE jurist_name != '' AND ${CENTRAL_OFFICE_ALLOWED_SQL}`
    ).all();
    const jurists = (res.results || []).map((r) => r.jurist_name)
      .sort((a, b) => a.localeCompare(b, 'uk'));
    return jsonResponse({ ok: true, jurists }, 200, request, env);
  }

  if (method === 'GET' && path === '/kias/summary') {
    const user = requireAuth(session);
    const scope = resolveScope(user, url.searchParams);
    const wantOptions = url.searchParams.get('includeOptions') !== '0';
    const cacheKey = buildSummaryCacheKey(scope, url.searchParams, wantOptions);

    const cached = await env.DB.prepare('SELECT payload_json FROM summary_cache WHERE cache_key = ?')
      .bind(cacheKey).first();
    if (cached && cached.payload_json) {
      return jsonResponse(JSON.parse(cached.payload_json), 200, request, env);
    }

    const { whereSql, binds } = buildFilterWhere(url.searchParams, scope, false);
    const unfiltered = isUnfilteredSummary(scope, url.searchParams);

    const optWhere = scope.isAdmin
      ? CENTRAL_OFFICE_ALLOWED_SQL
      : `${CENTRAL_OFFICE_ALLOWED_SQL} AND jurist_name_lower = ?`;
    const optBinds = scope.isAdmin ? [] : [scope.ownJuristLower];

    const batchStmts = [
      env.DB.prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN aid_type = 'БППД' THEN 1 ELSE 0 END) AS bppd,
           SUM(CASE WHEN aid_type = 'БВПД' THEN 1 ELSE 0 END) AS bvpd,
           SUM(CASE WHEN aid_type NOT IN ('БППД', 'БВПД') THEN 1 ELSE 0 END) AS unknown_aid,
           COUNT(DISTINCT NULLIF(client_full_name_lower, '')) AS unique_clients,
           SUM(CASE WHEN LOWER(case_state) LIKE '%відмову%' THEN 1 ELSE 0 END) AS refusals,
           SUM(CASE WHEN is_written = 1 OR written_file_url != '' OR written_note != '' THEN 1 ELSE 0 END) AS written_count,
           SUM(CASE WHEN consultation_unit != '' THEN 1 ELSE 0 END) AS remote_count,
           SUM(CASE WHEN quality_severity = 'critical' THEN 1 ELSE 0 END) AS critical_count,
           SUM(CASE WHEN quality_severity = 'warning' THEN 1 ELSE 0 END) AS warning_count,
           SUM(CASE WHEN quality_severity = 'info' THEN 1 ELSE 0 END) AS info_count,
           SUM(CASE WHEN quality_severity IN ('critical', 'warning') AND (review_status = '' OR review_status = 'needs_fix') THEN 1 ELSE 0 END) AS open_issues_count,
           SUM(CASE WHEN review_status = 'fixed_waiting_sync' THEN 1 ELSE 0 END) AS fixed_waiting_count,
           SUM(CASE WHEN prev_case_state != '' THEN 1 ELSE 0 END) AS changed_count
         FROM kias_records WHERE ${whereSql}`
      ).bind(...binds),
      env.DB.prepare(
        `SELECT record_month AS month, COUNT(*) AS total,
                SUM(CASE WHEN aid_type = 'БВПД' THEN 1 ELSE 0 END) AS bvpd,
                SUM(CASE WHEN aid_type = 'БППД' THEN 1 ELSE 0 END) AS bppd,
                SUM(CASE WHEN quality_severity IN ('critical', 'warning') THEN 1 ELSE 0 END) AS issues
         FROM kias_records WHERE ${whereSql}
         GROUP BY record_month ORDER BY record_month ASC`
      ).bind(...binds),
      env.DB.prepare(
        `SELECT bureau, COUNT(*) AS total,
                SUM(CASE WHEN aid_type = 'БВПД' THEN 1 ELSE 0 END) AS bvpd,
                SUM(CASE WHEN aid_type = 'БППД' THEN 1 ELSE 0 END) AS bppd,
                SUM(CASE WHEN quality_severity IN ('critical', 'warning') THEN 1 ELSE 0 END) AS issues
         FROM kias_records WHERE ${whereSql}
         GROUP BY bureau ORDER BY total DESC`
      ).bind(...binds),
      env.DB.prepare(
        `SELECT preliminary_review_type AS prelim, aid_type, COUNT(*) AS cnt
         FROM kias_records WHERE ${whereSql}
         GROUP BY preliminary_review_type, aid_type ORDER BY cnt DESC`
      ).bind(...binds),
      env.DB.prepare(
        `SELECT case_state, COUNT(*) AS cnt
         FROM kias_records WHERE ${whereSql}
         GROUP BY case_state ORDER BY cnt DESC`
      ).bind(...binds),
      env.DB.prepare(
        `SELECT question_category, COUNT(*) AS cnt
         FROM kias_records WHERE ${whereSql}
         GROUP BY question_category ORDER BY cnt DESC LIMIT 25`
      ).bind(...binds),
      env.DB.prepare(
        `SELECT consultation_unit, COUNT(*) AS cnt
         FROM kias_records WHERE ${whereSql} AND consultation_unit != ''
         GROUP BY consultation_unit ORDER BY cnt DESC LIMIT 15`
      ).bind(...binds),
      env.DB.prepare(
        `SELECT client_characteristics, COUNT(*) AS cnt
         FROM kias_records WHERE ${whereSql}
         GROUP BY client_characteristics`
      ).bind(...binds),
      env.DB.prepare(
        `SELECT * FROM kias_imports ORDER BY uploaded_at DESC LIMIT ${scope.isAdmin ? 12 : 1}`
      )
    ];

    let idxJurist = -1;
    if (scope.isAdmin) {
      idxJurist = batchStmts.length;
      batchStmts.push(
        env.DB.prepare(
          `SELECT jurist_name_lower, MAX(jurist_name) AS jurist_name, MAX(bureau) AS bureau,
                  COUNT(*) AS total,
                  SUM(CASE WHEN aid_type = 'БППД' THEN 1 ELSE 0 END) AS bppd,
                  SUM(CASE WHEN aid_type = 'БВПД' THEN 1 ELSE 0 END) AS bvpd,
                  SUM(CASE WHEN is_written = 1 OR written_file_url != '' OR written_note != '' THEN 1 ELSE 0 END) AS written,
                  SUM(CASE WHEN LOWER(case_state) LIKE '%відмову%' THEN 1 ELSE 0 END) AS refusals,
                  SUM(CASE WHEN quality_severity = 'critical' THEN 1 ELSE 0 END) AS critical,
                  SUM(CASE WHEN quality_severity = 'warning' THEN 1 ELSE 0 END) AS warning,
                  SUM(CASE WHEN quality_severity IN ('critical', 'warning') AND (review_status = '' OR review_status = 'needs_fix') THEN 1 ELSE 0 END) AS openIssues
           FROM kias_records WHERE ${whereSql}
           GROUP BY jurist_name_lower ORDER BY total DESC`
        ).bind(...binds)
      );
    }

    let idxCatsOnly = -1;
    let idxOptStart = -1;
    if (unfiltered && wantOptions) {
      idxCatsOnly = batchStmts.length;
      batchStmts.push(
        env.DB.prepare(`SELECT DISTINCT question_category FROM kias_records WHERE ${optWhere} AND question_category != ''`).bind(...optBinds)
      );
    } else if (!unfiltered && wantOptions) {
      idxOptStart = batchStmts.length;
      batchStmts.push(env.DB.prepare(`SELECT DISTINCT record_year FROM kias_records WHERE ${optWhere} AND record_year != ''`).bind(...optBinds));
      batchStmts.push(env.DB.prepare(`SELECT DISTINCT bureau FROM kias_records WHERE ${optWhere} AND bureau != ''`).bind(...optBinds));
      batchStmts.push(env.DB.prepare(`SELECT DISTINCT case_state FROM kias_records WHERE ${optWhere} AND case_state != ''`).bind(...optBinds));
      batchStmts.push(env.DB.prepare(`SELECT DISTINCT question_category FROM kias_records WHERE ${optWhere} AND question_category != ''`).bind(...optBinds));
      batchStmts.push(env.DB.prepare(`SELECT DISTINCT preliminary_review_type FROM kias_records WHERE ${optWhere}`).bind(...optBinds));
      if (scope.isAdmin) {
        batchStmts.push(env.DB.prepare(`SELECT DISTINCT jurist_name FROM kias_records WHERE ${CENTRAL_OFFICE_ALLOWED_SQL} AND jurist_name != ''`));
      }
    }

    const res = await env.DB.batch(batchStmts);
    const kpi = (res[0].results && res[0].results[0]) || {};
    const byMonth = res[1].results || [];
    const byBureau = res[2].results || [];
    const byPrelim = res[3].results || [];
    const byState = res[4].results || [];

    const charMap = new Map();
    for (const row of (res[7].results || [])) {
      const rawCh = String(row.client_characteristics || '').trim();
      const cnt = Number(row.cnt) || 0;
      const parts = rawCh ? rawCh.split(';').map((t) => t.trim()).filter(Boolean) : ['(порожньо)'];
      for (const p of parts) {
        charMap.set(p, (charMap.get(p) || 0) + cnt);
      }
    }
    const byCharacteristics = Array.from(charMap.entries())
      .map(([name, cnt]) => ({ name, cnt }))
      .sort((a, b) => b.cnt - a.cnt);

    const byJurist = (scope.isAdmin && idxJurist !== -1)
      ? (res[idxJurist].results || []).map((j) => ({
          jurist_name_lower: j.jurist_name_lower || '',
          jurist_name: j.jurist_name || '(не вказано)',
          bureau: j.bureau || '',
          total: Number(j.total) || 0,
          bppd: Number(j.bppd) || 0,
          bvpd: Number(j.bvpd) || 0,
          written: Number(j.written) || 0,
          refusals: Number(j.refusals) || 0,
          critical: Number(j.critical) || 0,
          warning: Number(j.warning) || 0,
          openIssues: Number(j.openIssues) || 0,
          isActiveStaff: true
        }))
      : [];

    const sortUk = (a, b) => a.localeCompare(b, 'uk');
    let filterOptions = null;
    if (unfiltered && wantOptions) {
      filterOptions = {
        years: Array.from(new Set(byMonth.map((m) => String(m.month || '').slice(0, 4)).filter(Boolean))).sort().reverse(),
        bureaus: Array.from(new Set(byBureau.map((b) => b.bureau).filter(Boolean))).sort(sortUk),
        states: Array.from(new Set(byState.map((s) => s.case_state).filter(Boolean))).sort(sortUk),
        categories: (res[idxCatsOnly].results || []).map((x) => x.question_category).sort(sortUk),
        prelimTypes: Array.from(new Set(byPrelim.map((p) => p.prelim || ''))).sort(sortUk),
        jurists: scope.isAdmin ? Array.from(new Set(byJurist.map((j) => j.jurist_name).filter((n) => n && n !== '(не вказано)'))).sort(sortUk) : []
      };
    } else if (!unfiltered && wantOptions && idxOptStart !== -1) {
      filterOptions = {
        years: (res[idxOptStart].results || []).map((x) => x.record_year).sort().reverse(),
        bureaus: (res[idxOptStart + 1].results || []).map((x) => x.bureau).sort(sortUk),
        states: (res[idxOptStart + 2].results || []).map((x) => x.case_state).sort(sortUk),
        categories: (res[idxOptStart + 3].results || []).map((x) => x.question_category).sort(sortUk),
        prelimTypes: (res[idxOptStart + 4].results || []).map((x) => x.preliminary_review_type || '').sort(sortUk),
        jurists: scope.isAdmin ? (res[idxOptStart + 5].results || []).map((x) => x.jurist_name).sort(sortUk) : []
      };
    }

    const payload = {
      ok: true,
      scope: scope.isAdmin ? 'all' : 'own',
      ownJuristName: scope.ownJuristName,
      summary: {
        total: Number(kpi.total) || 0,
        bppd: Number(kpi.bppd) || 0,
        bvpd: Number(kpi.bvpd) || 0,
        unknownAid: Number(kpi.unknown_aid) || 0,
        uniqueClients: Number(kpi.unique_clients) || 0,
        refusals: Number(kpi.refusals) || 0,
        writtenCount: Number(kpi.written_count) || 0,
        remoteCount: Number(kpi.remote_count) || 0,
        criticalCount: Number(kpi.critical_count) || 0,
        warningCount: Number(kpi.warning_count) || 0,
        infoCount: Number(kpi.info_count) || 0,
        openIssuesCount: Number(kpi.open_issues_count) || 0,
        fixedWaitingCount: Number(kpi.fixed_waiting_count) || 0,
        changedCount: Number(kpi.changed_count) || 0,
        byMonth,
        byBureau,
        byPrelim,
        byState,
        byCategory: res[5].results || [],
        byRemoteUnit: res[6].results || [],
        byCharacteristics,
        byJurist
      },
      filterOptions,
      imports: res[8].results || []
    };

    const payloadJson = JSON.stringify(payload);
    ctx.waitUntil(
      env.DB.prepare(
        'INSERT OR REPLACE INTO summary_cache (cache_key, payload_json, updated_at) VALUES (?, ?, ?)'
      ).bind(cacheKey, payloadJson, kyivNow().iso).run().catch(() => {})
    );

    return jsonResponse(payload, 200, request, env);
  }

  if (method === 'GET' && path === '/kias/quality') {
    const user = requireAuth(session);
    const scope = resolveScope(user, url.searchParams);
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);

    const baseF = buildFilterWhere(url.searchParams, scope, true);
    const qParams = new URLSearchParams(url.searchParams);
    const reqRule = String(qParams.get('rule') || 'ALL_ISSUES').trim();
    if (!reqRule || reqRule === 'ALL') qParams.set('rule', 'ALL_ISSUES');
    const listF = buildFilterWhere(qParams, scope, false);

    const ruleSelectCols = ALL_RULE_CODES.map(
      (c) => `SUM(CASE WHEN (',' || quality_flags || ',') LIKE '%,${c},%' THEN 1 ELSE 0 END) AS r_${c}`
    ).join(', ');

    const res = await env.DB.batch([
      env.DB.prepare(
        `SELECT
           SUM(CASE WHEN quality_severity IN ('critical', 'warning') THEN 1 ELSE 0 END) AS ALL_ISSUES,
           SUM(CASE WHEN quality_severity = 'critical' THEN 1 ELSE 0 END) AS critical,
           SUM(CASE WHEN quality_severity = 'warning' THEN 1 ELSE 0 END) AS warning,
           SUM(CASE WHEN quality_severity = 'info' THEN 1 ELSE 0 END) AS info,
           SUM(CASE WHEN quality_severity IN ('critical', 'warning') AND (review_status = '' OR review_status = 'needs_fix') THEN 1 ELSE 0 END) AS open,
           SUM(CASE WHEN review_status = 'needs_fix' THEN 1 ELSE 0 END) AS needs_fix,
           SUM(CASE WHEN review_status = 'fixed_waiting_sync' THEN 1 ELSE 0 END) AS fixed_waiting_sync,
           SUM(CASE WHEN review_status = 'verified_ok' THEN 1 ELSE 0 END) AS verified_ok,
           ${ruleSelectCols}
         FROM kias_records WHERE ${baseF.whereSql}`
      ).bind(...baseF.binds),
      env.DB.prepare(`SELECT COUNT(*) AS total FROM kias_records WHERE ${listF.whereSql}`).bind(...listF.binds),
      env.DB.prepare(
        `SELECT * FROM kias_records WHERE ${listF.whereSql}
         ORDER BY CASE quality_severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 WHEN 'info' THEN 2 ELSE 3 END,
                  registered_at DESC, registration_number DESC
         LIMIT ? OFFSET ?`
      ).bind(...listF.binds, limit, offset)
    ]);

    const rawCounts = (res[0].results && res[0].results[0]) || {};
    const ruleCounts = {
      ALL_ISSUES: Number(rawCounts.ALL_ISSUES) || 0,
      critical: Number(rawCounts.critical) || 0,
      warning: Number(rawCounts.warning) || 0,
      info: Number(rawCounts.info) || 0,
      open: Number(rawCounts.open) || 0,
      needs_fix: Number(rawCounts.needs_fix) || 0,
      fixed_waiting_sync: Number(rawCounts.fixed_waiting_sync) || 0,
      verified_ok: Number(rawCounts.verified_ok) || 0
    };
    for (const c of ALL_RULE_CODES) {
      ruleCounts[c] = Number(rawCounts[`r_${c}`]) || 0;
    }

    const total = Number((res[1].results && res[1].results[0] && res[1].results[0].total) || 0);
    const items = (res[2].results || []).map(mapRecordRow);
    return jsonResponse({
      ok: true,
      scope: scope.isAdmin ? 'all' : 'own',
      ruleCounts,
      items,
      total,
      hasMore: offset + items.length < total
    }, 200, request, env);
  }

  if (method === 'GET' && path === '/kias/records') {
    const user = requireAuth(session);
    const scope = resolveScope(user, url.searchParams);
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);

    const listF = buildFilterWhere(url.searchParams, scope, false);
    const totalAllWhere = scope.isAdmin
      ? CENTRAL_OFFICE_ALLOWED_SQL
      : `${CENTRAL_OFFICE_ALLOWED_SQL} AND jurist_name_lower = ?`;
    const totalAllBinds = scope.isAdmin ? [] : [scope.ownJuristLower];

    const res = await env.DB.batch([
      env.DB.prepare(`SELECT COUNT(*) AS cnt FROM kias_records WHERE ${totalAllWhere}`).bind(...totalAllBinds),
      env.DB.prepare(`SELECT COUNT(*) AS total FROM kias_records WHERE ${listF.whereSql}`).bind(...listF.binds),
      env.DB.prepare(
        `SELECT * FROM kias_records WHERE ${listF.whereSql}
         ORDER BY registered_at DESC, registration_number DESC
         LIMIT ? OFFSET ?`
      ).bind(...listF.binds, limit, offset)
    ]);

    const totalAll = Number((res[0].results && res[0].results[0] && res[0].results[0].cnt) || 0);
    const total = Number((res[1].results && res[1].results[0] && res[1].results[0].total) || 0);
    const items = (res[2].results || []).map(mapRecordRow);
    return jsonResponse({
      ok: true,
      scope: scope.isAdmin ? 'all' : 'own',
      items,
      total,
      totalAll,
      hasMore: offset + items.length < total
    }, 200, request, env);
  }

  if (method === 'GET' && path === '/kias/clients') {
    const user = requireAuth(session);
    const scope = resolveScope(user, url.searchParams);
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    const minCases = Number(url.searchParams.get('minCases')) || 0;
    const onlyIssues = url.searchParams.get('onlyIssues') === '1';
    const sortKey = String(url.searchParams.get('sort') || 'cases').trim();

    const baseF = buildFilterWhere(url.searchParams, scope, true);
    const searchClauses = [baseF.whereSql, "client_full_name_lower != ''"];
    const searchBinds = baseF.binds.slice();
    const tokens = tokenizeSearchQuery(url.searchParams.get('q'));
    for (const tok of tokens) {
      searchClauses.push('search_text LIKE ?');
      searchBinds.push(`%${tok}%`);
    }
    const searchWhere = searchClauses.join(' AND ');

    const havingParts = [];
    const havingBinds = [];
    if (minCases >= 2) {
      havingParts.push('COUNT(*) >= ?');
      havingBinds.push(Math.floor(minCases));
    }
    if (onlyIssues) {
      havingParts.push("SUM(CASE WHEN quality_severity IN ('critical', 'warning') THEN 1 ELSE 0 END) > 0");
    }
    const havingSql = havingParts.length ? `HAVING ${havingParts.join(' AND ')}` : '';

    let orderSql = 'cases_count DESC, last_date DESC, client_full_name COLLATE NOCASE ASC';
    if (sortKey === 'last_date') {
      orderSql = 'last_date DESC, cases_count DESC, client_full_name COLLATE NOCASE ASC';
    } else if (sortKey === 'name') {
      orderSql = 'client_full_name COLLATE NOCASE ASC';
    } else if (sortKey === 'issues') {
      orderSql = 'issues_count DESC, critical_count DESC, cases_count DESC, last_date DESC';
    }

    const res = await env.DB.batch([
      env.DB.prepare(
        `SELECT COUNT(DISTINCT client_full_name_lower) AS cnt
         FROM kias_records WHERE ${baseF.whereSql} AND client_full_name_lower != ''`
      ).bind(...baseF.binds),
      env.DB.prepare(
        `SELECT COUNT(*) AS total FROM (
           SELECT 1 FROM kias_records WHERE ${searchWhere}
           GROUP BY client_full_name_lower ${havingSql}
         )`
      ).bind(...searchBinds, ...havingBinds),
      env.DB.prepare(
        `SELECT
           client_full_name_lower,
           MAX(client_full_name) AS client_full_name,
           COUNT(*) AS cases_count,
           SUM(CASE WHEN aid_type = 'БППД' THEN 1 ELSE 0 END) AS bppd_count,
           SUM(CASE WHEN aid_type = 'БВПД' THEN 1 ELSE 0 END) AS bvpd_count,
           SUM(CASE WHEN is_written = 1 OR written_file_url != '' OR written_note != '' THEN 1 ELSE 0 END) AS written_count,
           SUM(CASE WHEN quality_severity IN ('critical', 'warning') THEN 1 ELSE 0 END) AS issues_count,
           SUM(CASE WHEN quality_severity = 'critical' THEN 1 ELSE 0 END) AS critical_count,
           MIN(NULLIF(registered_at, '')) AS first_date,
           MAX(NULLIF(registered_at, '')) AS last_date,
           GROUP_CONCAT(DISTINCT REPLACE(NULLIF(bureau, ''), ',', ' ')) AS bureaus_csv,
           GROUP_CONCAT(DISTINCT REPLACE(NULLIF(jurist_name, ''), ',', ' ')) AS jurists_csv,
           MAX(CASE WHEN client_characteristics != '' AND client_characteristics != 'Клієнт не належить до жодної з запропонованих категорій' AND client_characteristics != 'Не зазначено в КІАС' THEN client_characteristics ELSE '' END) AS primary_char,
           MAX(client_characteristics) AS fallback_char,
           COUNT(DISTINCT NULLIF(client_characteristics, '')) AS distinct_chars
         FROM kias_records
         WHERE ${searchWhere}
         GROUP BY client_full_name_lower
         ${havingSql}
         ORDER BY ${orderSql}
         LIMIT ? OFFSET ?`
      ).bind(...searchBinds, ...havingBinds, limit, offset)
    ]);

    const totalAll = Number((res[0].results && res[0].results[0] && res[0].results[0].cnt) || 0);
    const total = Number((res[1].results && res[1].results[0] && res[1].results[0].total) || 0);
    const items = (res[2].results || []).map((r) => ({
      client_full_name_lower: r.client_full_name_lower || '',
      client_full_name: r.client_full_name || '',
      cases_count: Number(r.cases_count) || 0,
      bppd_count: Number(r.bppd_count) || 0,
      bvpd_count: Number(r.bvpd_count) || 0,
      written_count: Number(r.written_count) || 0,
      issues_count: Number(r.issues_count) || 0,
      critical_count: Number(r.critical_count) || 0,
      first_date: r.first_date || '',
      last_date: r.last_date || '',
      bureaus: r.bureaus_csv ? String(r.bureaus_csv).split(',').map((s) => s.trim()).filter(Boolean) : [],
      jurists: r.jurists_csv ? String(r.jurists_csv).split(',').map((s) => s.trim()).filter(Boolean) : [],
      client_characteristics: r.primary_char || r.fallback_char || '',
      distinct_chars: Number(r.distinct_chars) || 0
    }));

    return jsonResponse({
      ok: true,
      scope: scope.isAdmin ? 'all' : 'own',
      items,
      total,
      totalAll,
      hasMore: offset + items.length < total
    }, 200, request, env);
  }

  if (method === 'GET' && path === '/kias/client-cases') {
    const user = requireAuth(session);
    const scope = resolveScope(user, url.searchParams);
    const clientLower = normalizeKiasPersonName(url.searchParams.get('clientLower') || '').lower;
    if (!clientLower) {
      throw new HttpError(400, 'Не вказано клієнта');
    }
    const baseF = buildFilterWhere(url.searchParams, scope, true);
    const res = await env.DB.prepare(
      `SELECT * FROM kias_records
       WHERE ${baseF.whereSql} AND client_full_name_lower = ?
       ORDER BY registered_at DESC, registration_number DESC
       LIMIT 200`
    ).bind(...baseF.binds, clientLower).all();
    const items = (res.results || []).map(mapRecordRow);
    return jsonResponse({
      ok: true,
      client_full_name_lower: clientLower,
      items,
      total: items.length
    }, 200, request, env);
  }

  if (method === 'GET' && path === '/kias/per-jurist-issues') {
    requireAdmin(session);
    const p = new URLSearchParams(url.searchParams);
    p.set('rule', 'ALL_ISSUES');
    p.set('reviewStatus', 'open');
    const listF = buildFilterWhere(p, { isAdmin: true, ownJuristName: '', ownJuristLower: '' }, false);
    const res = await env.DB.prepare(
      `SELECT * FROM kias_records WHERE ${listF.whereSql}
       ORDER BY CASE quality_severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
                registered_at DESC, registration_number DESC`
    ).bind(...listF.binds).all();

    const rows = res.results || [];
    const byJurist = new Map();
    for (const r of rows) {
      const name = r.jurist_name || '(не вказано)';
      let entry = byJurist.get(name);
      if (!entry) {
        entry = { jurist_name: name, bureau: r.bureau || '', critical: 0, warning: 0, items: [] };
        byJurist.set(name, entry);
      } else if (!entry.bureau && r.bureau) {
        entry.bureau = r.bureau;
      }
      if (r.quality_severity === 'critical') entry.critical++;
      else if (r.quality_severity === 'warning') entry.warning++;
      entry.items.push(mapRecordRow(r));
    }

    const summaryRows = Array.from(byJurist.values()).sort((a, b) =>
      (b.critical - a.critical) || (b.items.length - a.items.length) || a.jurist_name.localeCompare(b.jurist_name, 'uk')
    );
    return jsonResponse({ ok: true, summaryRows, totalOpen: rows.length }, 200, request, env);
  }

  // ---- Import ----
  if (method === 'POST' && path === '/kias/import/start') {
    const admin = requireAdmin(session);
    const b = await readJsonBody(request);
    const now = kyivNow();
    const importId = `KIMP-${Date.now().toString(36).toUpperCase()}-${randomHex(2).toUpperCase()}`;
    const importMode = b.importMode === 'replace' ? 'replace' : 'upsert';
    const filename = String(b.filename || 'kias_export').slice(0, 200);
    const filtersJson = (b.filters && typeof b.filters === 'object') ? JSON.stringify(b.filters) : '{}';
    const totalRows = Math.max(0, Number(b.totalRows) || 0);

    const stmts = [];
    if (importMode === 'replace') {
      stmts.push(env.DB.prepare('DELETE FROM kias_records'));
      stmts.push(env.DB.prepare('DELETE FROM summary_cache'));
    }
    stmts.push(
      env.DB.prepare(
        `INSERT INTO kias_imports (id, filename, uploaded_by_name, uploaded_at, import_mode, filters_json,
                                   total_rows, inserted_count, updated_count, fixed_issues_count, period_from, period_to)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, '', '')`
      ).bind(importId, filename, admin.full_name, now.iso, importMode, filtersJson, totalRows)
    );
    await env.DB.batch(stmts);
    return jsonResponse({ ok: true, importId }, 200, request, env);
  }

  if (method === 'POST' && path === '/kias/import/batch') {
    requireAdmin(session);
    const b = await readJsonBody(request);
    const importId = String(b.importId || '').trim();
    const rawRows = Array.isArray(b.rows) ? b.rows : [];
    const centralOnlyAllowed = b.centralOnlyAllowed !== false;
    if (!importId) throw new HttpError(400, 'Відсутній importId');
    if (rawRows.length > 300) throw new HttpError(400, 'Занадто великий пакет (макс. 300 рядків)');

    const now = kyivNow();
    const todayIso = now.date;
    const seen = new Set();
    const prepared = [];

    for (const r of rawRows) {
      if (!r || typeof r !== 'object') continue;
      const regNum = String(r.registration_number || r['Номер справи'] || '').trim();
      if (!regNum || seen.has(regNum)) continue;
      const bureauVal = String(r.bureau || r['Бюро'] || '').trim();
      const jurNorm = normalizeKiasPersonName(r.jurist_name || r['Юрист'] || '');
      if (centralOnlyAllowed && !isAllowedCentralOfficeRecord(bureauVal, jurNorm.display)) {
        continue;
      }
      seen.add(regNum);

      const regDate = parseKiasIsoDate(r.registered_at !== undefined ? r.registered_at : r['Дата справи']);
      const clientNorm = normalizeKiasPersonName(r.client_full_name || r['ПІБ клієнта'] || '');
      const linkInfo = extractKiasLinkInfo(r.kias_url || r.case_link_html || r['Відкрити в КІАС'] || '', r.kias_case_id);
      const writtenInfo = extractKiasWrittenInfo(
        r.written_file_url ||
        r.written_consultation_file_url ||
        r['Файл письмової консультації'] ||
        r['Посилання на письмову консультацію'] ||
        ''
      );

      prepared.push({
        registration_number: regNum,
        registered_at: regDate,
        record_year: regDate ? regDate.slice(0, 4) : '',
        record_month: regDate ? regDate.slice(0, 7) : '',
        management: String(r.management || r['Управління'] || '').trim(),
        department: String(r.department || r['Відділ'] || '').trim(),
        bureau: bureauVal,
        jurist_name: jurNorm.display,
        jurist_name_lower: jurNorm.lower,
        client_characteristics: String(r.client_characteristics || r['Додаткові характеристики клієнта'] || '').trim(),
        client_full_name: clientNorm.display,
        client_full_name_lower: clientNorm.lower,
        question_category: String(r.question_category || r['Категорія питання'] || '').trim(),
        question_summary: String(r.question_summary || r['Коротка суть питання'] || '').trim(),
        preliminary_review_type: String(r.preliminary_review_type || r.preliminary_review_type_name || r['Вид послуги КІАС'] || '').trim(),
        aid_type: String(r.aid_type || r['Вид послуги'] || '').trim(),
        case_state: String(r.case_state || r['Стан справи'] || '').trim(),
        written_file_url: writtenInfo.url,
        written_note: writtenInfo.note,
        is_written: (writtenInfo.isWritten || r.is_written) ? 1 : 0,
        consultation_unit: String(r.consultation_unit || r['Дистанційний пункт доступу'] || '').trim(),
        kias_case_id: linkInfo.kiasCaseId,
        kias_url: linkInfo.kiasUrl
      });
    }

    // Fetch existing rows in chunks of 80 (SQLite 100-var limit)
    const existingMap = new Map();
    const regNums = prepared.map((x) => x.registration_number);
    for (let i = 0; i < regNums.length; i += 80) {
      const slice = regNums.slice(i, i + 80);
      const placeholders = slice.map(() => '?').join(',');
      const exRes = await env.DB.prepare(
        `SELECT registration_number, registered_at, management, department, bureau, jurist_name,
                client_characteristics, client_full_name, question_category, question_summary,
                preliminary_review_type, aid_type, case_state, prev_case_state, state_changed_at,
                written_file_url, written_note, is_written, consultation_unit, kias_case_id, kias_url,
                quality_flags, quality_severity, issues_count,
                review_status, review_note, reviewed_by, reviewed_at, rules_version
         FROM kias_records WHERE registration_number IN (${placeholders})`
      ).bind(...slice).all();
      for (const ex of (exRes.results || [])) {
        existingMap.set(ex.registration_number, ex);
      }
    }

    let insertedCount = 0;
    let updatedCount = 0;
    let unchangedCount = 0;
    let fixedIssuesCount = 0;
    const upsertStmts = [];

    for (const item of prepared) {
      const qEval = evaluateKiasQuality(item, todayIso);
      const ex = existingMap.get(item.registration_number);

      if (ex && isRecordUnchanged(ex, item, qEval.flags)) {
        unchangedCount++;
        continue;
      }

      let prevCaseState = '';
      let stateChangedAt = '';
      let reviewStatus = '';
      let reviewNote = '';
      let reviewedBy = '';
      let reviewedAt = '';

      if (ex) {
        updatedCount++;
        if (ex.case_state && ex.case_state !== item.case_state) {
          prevCaseState = ex.case_state;
          stateChangedAt = now.iso;
        } else {
          prevCaseState = ex.prev_case_state || '';
          stateChangedAt = ex.state_changed_at || '';
        }
        reviewStatus = ex.review_status || '';
        reviewNote = ex.review_note || '';
        reviewedBy = ex.reviewed_by || '';
        reviewedAt = ex.reviewed_at || '';

        const hadProblem = ex.quality_severity === 'critical' || ex.quality_severity === 'warning';
        const nowClean = qEval.severity === 'ok' || qEval.severity === 'info';
        if (hadProblem && nowClean) {
          fixedIssuesCount++;
          if (reviewStatus === 'fixed_waiting_sync' || reviewStatus === 'needs_fix') {
            reviewStatus = 'verified_ok';
            reviewedAt = now.iso;
          }
        }
      } else {
        insertedCount++;
      }

      const searchText = buildSearchText(item);
      upsertStmts.push(
        env.DB.prepare(
          `INSERT INTO kias_records (
             registration_number, registered_at, record_year, record_month,
             management, department, bureau, jurist_name, jurist_name_lower,
             client_characteristics, client_full_name, client_full_name_lower,
             question_category, question_summary, preliminary_review_type, aid_type,
             case_state, prev_case_state, state_changed_at,
             written_file_url, written_note, is_written, consultation_unit,
             kias_case_id, kias_url,
             quality_flags, quality_severity, issues_count,
             review_status, review_note, reviewed_by, reviewed_at,
             last_import_id, updated_at, search_text, rules_version
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(registration_number) DO UPDATE SET
             registered_at = excluded.registered_at,
             record_year = excluded.record_year,
             record_month = excluded.record_month,
             management = excluded.management,
             department = excluded.department,
             bureau = excluded.bureau,
             jurist_name = excluded.jurist_name,
             jurist_name_lower = excluded.jurist_name_lower,
             client_characteristics = excluded.client_characteristics,
             client_full_name = excluded.client_full_name,
             client_full_name_lower = excluded.client_full_name_lower,
             question_category = excluded.question_category,
             question_summary = excluded.question_summary,
             preliminary_review_type = excluded.preliminary_review_type,
             aid_type = excluded.aid_type,
             case_state = excluded.case_state,
             prev_case_state = excluded.prev_case_state,
             state_changed_at = excluded.state_changed_at,
             written_file_url = excluded.written_file_url,
             written_note = excluded.written_note,
             is_written = excluded.is_written,
             consultation_unit = excluded.consultation_unit,
             kias_case_id = excluded.kias_case_id,
             kias_url = excluded.kias_url,
             quality_flags = excluded.quality_flags,
             quality_severity = excluded.quality_severity,
             issues_count = excluded.issues_count,
             review_status = excluded.review_status,
             review_note = excluded.review_note,
             reviewed_by = excluded.reviewed_by,
             reviewed_at = excluded.reviewed_at,
             last_import_id = excluded.last_import_id,
             updated_at = excluded.updated_at,
             search_text = excluded.search_text,
             rules_version = excluded.rules_version`
        ).bind(
          item.registration_number, item.registered_at, item.record_year, item.record_month,
          item.management, item.department, item.bureau, item.jurist_name, item.jurist_name_lower,
          item.client_characteristics, item.client_full_name, item.client_full_name_lower,
          item.question_category, item.question_summary, item.preliminary_review_type, item.aid_type,
          item.case_state, prevCaseState, stateChangedAt,
          item.written_file_url, item.written_note, item.is_written, item.consultation_unit,
          item.kias_case_id, item.kias_url,
          qEval.flags.join(','), qEval.severity, qEval.issuesCount,
          reviewStatus, reviewNote, reviewedBy, reviewedAt,
          importId, now.iso, searchText, RULES_VERSION
        )
      );
    }

    for (let i = 0; i < upsertStmts.length; i += 50) {
      await env.DB.batch(upsertStmts.slice(i, i + 50));
    }

    return jsonResponse({
      ok: true,
      processed: prepared.length,
      insertedCount,
      updatedCount,
      unchangedCount,
      fixedIssuesCount
    }, 200, request, env);
  }

  if (method === 'POST' && path === '/kias/import/finalize') {
    requireAdmin(session);
    const b = await readJsonBody(request);
    const importId = String(b.importId || '').trim();
    if (!importId) throw new HttpError(400, 'Відсутній importId');

    const dupRes = await recomputeSameDayDuplicates(env, importId);
    const finalFrom = String(b.periodFrom || dupRes.periodFrom || '');
    const finalTo = String(b.periodTo || dupRes.periodTo || '');
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE kias_imports
         SET total_rows = ?, inserted_count = ?, updated_count = ?, fixed_issues_count = ?,
             period_from = ?, period_to = ?
         WHERE id = ?`
      ).bind(
        Math.max(0, Number(b.totalRows) || 0),
        Math.max(0, Number(b.insertedCount) || 0),
        Math.max(0, Number(b.updatedCount) || 0),
        Math.max(0, Number(b.fixedIssuesCount) || 0),
        finalFrom,
        finalTo,
        importId
      ),
      env.DB.prepare('DELETE FROM summary_cache')
    ]);

    const impRecord = await env.DB.prepare('SELECT * FROM kias_imports WHERE id = ?').bind(importId).first();
    return jsonResponse({ ok: true, importRecord, sameDayDupRows: dupRes.sameDayDupRows }, 200, request, env);
  }

  // ---- Review ----
  if (method === 'POST' && path === '/kias/review') {
    const user = requireAuth(session);
    const b = await readJsonBody(request);
    const regNum = String(b.registration_number || '').trim();
    const reviewStatus = String(b.review_status || '').trim();
    const reviewNote = String(b.review_note !== undefined ? b.review_note : '').trim().slice(0, 600);
    if (!regNum) throw new HttpError(400, 'Відсутній номер справи КІАС');

    const existing = await env.DB.prepare('SELECT * FROM kias_records WHERE registration_number = ?').bind(regNum).first();
    if (!existing) throw new HttpError(404, 'Запис КІАС не знайдено');

    if (user.role !== 'admin') {
      const ownLower = user.jurist_name_lower || normalizeKiasPersonName(user.full_name).lower;
      if (existing.jurist_name_lower !== ownLower) {
        throw new HttpError(403, 'Можна позначати лише власні справи');
      }
      if (reviewStatus !== '' && reviewStatus !== 'fixed_waiting_sync') {
        throw new HttpError(403, 'Юрист може встановити лише статус «Виправлено в КІАС»');
      }
    } else if (!['', 'needs_fix', 'fixed_waiting_sync', 'verified_ok'].includes(reviewStatus)) {
      throw new HttpError(400, 'Невірний статус перевірки');
    }

    const now = kyivNow();
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE kias_records
         SET review_status = ?, review_note = ?, reviewed_by = ?, reviewed_at = ?
         WHERE registration_number = ?`
      ).bind(reviewStatus, reviewNote, user.full_name, now.iso, regNum),
      env.DB.prepare(
        "DELETE FROM summary_cache WHERE cache_key LIKE 'all|%' OR cache_key LIKE ?"
      ).bind(`own:${existing.jurist_name_lower || ''}|%`)
    ]);

    const updated = await env.DB.prepare('SELECT * FROM kias_records WHERE registration_number = ?').bind(regNum).first();
    return jsonResponse({ ok: true, record: mapRecordRow(updated) }, 200, request, env);
  }

  // ---- Backup & Clear (Admin only) ----
  if (method === 'GET' && path === '/kias/backup') {
    requireAdmin(session);
    const limit = Math.min(2500, Math.max(100, Number(url.searchParams.get('limit')) || 2000));
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    const stmts = [
      env.DB.prepare('SELECT COUNT(*) AS total FROM kias_records'),
      env.DB.prepare('SELECT * FROM kias_records ORDER BY registration_number ASC LIMIT ? OFFSET ?').bind(limit, offset)
    ];
    if (offset === 0) {
      stmts.push(env.DB.prepare('SELECT * FROM kias_imports ORDER BY uploaded_at DESC'));
    }
    const res = await env.DB.batch(stmts);
    const total = Number((res[0].results && res[0].results[0] && res[0].results[0].total) || 0);
    const records = (res[1].results || []).map(mapRecordRow);
    return jsonResponse({
      ok: true,
      records,
      total,
      hasMore: offset + records.length < total,
      imports: offset === 0 ? (res[2].results || []) : undefined
    }, 200, request, env);
  }

  if (method === 'POST' && path === '/kias/backup/import-start') {
    requireAdmin(session);
    const b = await readJsonBody(request);
    const mode = b.mode === 'merge' ? 'merge' : 'replace';
    const stmts = [];
    if (mode === 'replace') {
      stmts.push(env.DB.prepare('DELETE FROM kias_records'));
      stmts.push(env.DB.prepare('DELETE FROM kias_imports'));
      stmts.push(env.DB.prepare('DELETE FROM summary_cache'));
    }
    if (Array.isArray(b.imports)) {
      for (const imp of b.imports) {
        if (!imp || !imp.id) continue;
        stmts.push(
          env.DB.prepare(
            `INSERT INTO kias_imports (id, filename, uploaded_by_name, uploaded_at, import_mode, filters_json,
                                       total_rows, inserted_count, updated_count, fixed_issues_count, period_from, period_to)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               total_rows = excluded.total_rows, inserted_count = excluded.inserted_count,
               updated_count = excluded.updated_count, fixed_issues_count = excluded.fixed_issues_count,
               period_from = excluded.period_from, period_to = excluded.period_to`
          ).bind(
            String(imp.id), String(imp.filename || ''), String(imp.uploaded_by_name || ''),
            String(imp.uploaded_at || ''), String(imp.import_mode || 'upsert'), String(imp.filters_json || '{}'),
            Number(imp.total_rows) || 0, Number(imp.inserted_count) || 0,
            Number(imp.updated_count) || 0, Number(imp.fixed_issues_count) || 0,
            String(imp.period_from || ''), String(imp.period_to || '')
          )
        );
      }
    }
    for (let i = 0; i < stmts.length; i += 50) {
      await env.DB.batch(stmts.slice(i, i + 50));
    }
    return jsonResponse({ ok: true }, 200, request, env);
  }

  if (method === 'POST' && path === '/kias/backup/import-batch') {
    requireAdmin(session);
    const b = await readJsonBody(request);
    const rows = Array.isArray(b.records) ? b.records : [];
    if (rows.length > 300) throw new HttpError(400, 'Занадто великий пакет резервної копії');
    const now = kyivNow();
    const stmts = [];
    let count = 0;
    for (const r of rows) {
      if (!r || typeof r !== 'object' || !r.registration_number) continue;
      const jurNorm = normalizeKiasPersonName(r.jurist_name || '');
      const clientNorm = normalizeKiasPersonName(r.client_full_name || '');
      const item = {
        registration_number: String(r.registration_number).trim(),
        registered_at: String(r.registered_at || '').trim(),
        record_year: String(r.record_year || '').trim(),
        record_month: String(r.record_month || '').trim(),
        management: String(r.management || '').trim(),
        department: String(r.department || '').trim(),
        bureau: String(r.bureau || '').trim(),
        jurist_name: jurNorm.display,
        jurist_name_lower: jurNorm.lower,
        client_characteristics: String(r.client_characteristics || '').trim(),
        client_full_name: clientNorm.display,
        client_full_name_lower: clientNorm.lower,
        question_category: String(r.question_category || '').trim(),
        question_summary: String(r.question_summary || '').trim(),
        preliminary_review_type: String(r.preliminary_review_type || '').trim(),
        aid_type: String(r.aid_type || '').trim(),
        case_state: String(r.case_state || '').trim(),
        prev_case_state: String(r.prev_case_state || '').trim(),
        state_changed_at: String(r.state_changed_at || '').trim(),
        written_file_url: String(r.written_file_url || '').trim(),
        written_note: String(r.written_note || '').trim(),
        is_written: (r.is_written || r.written_file_url || r.written_note) ? 1 : 0,
        consultation_unit: String(r.consultation_unit || '').trim(),
        kias_case_id: String(r.kias_case_id || '').trim(),
        kias_url: String(r.kias_url || '').trim(),
        review_status: String(r.review_status || '').trim(),
        review_note: String(r.review_note || '').trim(),
        reviewed_by: String(r.reviewed_by || '').trim(),
        reviewed_at: String(r.reviewed_at || '').trim(),
        last_import_id: String(r.last_import_id || '').trim(),
        updated_at: String(r.updated_at || now.iso).trim()
      };
      const qEval = evaluateKiasQuality(item, now.date);
      const searchText = buildSearchText(item);
      count++;
      stmts.push(
        env.DB.prepare(
          `INSERT INTO kias_records (
             registration_number, registered_at, record_year, record_month,
             management, department, bureau, jurist_name, jurist_name_lower,
             client_characteristics, client_full_name, client_full_name_lower,
             question_category, question_summary, preliminary_review_type, aid_type,
             case_state, prev_case_state, state_changed_at,
             written_file_url, written_note, is_written, consultation_unit,
             kias_case_id, kias_url,
             quality_flags, quality_severity, issues_count,
             review_status, review_note, reviewed_by, reviewed_at,
             last_import_id, updated_at, search_text, rules_version
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(registration_number) DO UPDATE SET
             registered_at=excluded.registered_at, record_year=excluded.record_year, record_month=excluded.record_month,
             management=excluded.management, department=excluded.department, bureau=excluded.bureau,
             jurist_name=excluded.jurist_name, jurist_name_lower=excluded.jurist_name_lower,
             client_characteristics=excluded.client_characteristics, client_full_name=excluded.client_full_name,
             client_full_name_lower=excluded.client_full_name_lower, question_category=excluded.question_category,
             question_summary=excluded.question_summary, preliminary_review_type=excluded.preliminary_review_type,
             aid_type=excluded.aid_type, case_state=excluded.case_state, prev_case_state=excluded.prev_case_state,
             state_changed_at=excluded.state_changed_at, written_file_url=excluded.written_file_url,
             written_note=excluded.written_note, is_written=excluded.is_written, consultation_unit=excluded.consultation_unit,
             kias_case_id=excluded.kias_case_id, kias_url=excluded.kias_url,
             quality_flags=excluded.quality_flags, quality_severity=excluded.quality_severity,
             issues_count=excluded.issues_count, review_status=excluded.review_status, review_note=excluded.review_note,
             reviewed_by=excluded.reviewed_by, reviewed_at=excluded.reviewed_at, last_import_id=excluded.last_import_id,
             updated_at=excluded.updated_at, search_text=excluded.search_text, rules_version=excluded.rules_version`
        ).bind(
          item.registration_number, item.registered_at, item.record_year, item.record_month,
          item.management, item.department, item.bureau, item.jurist_name, item.jurist_name_lower,
          item.client_characteristics, item.client_full_name, item.client_full_name_lower,
          item.question_category, item.question_summary, item.preliminary_review_type, item.aid_type,
          item.case_state, item.prev_case_state, item.state_changed_at,
          item.written_file_url, item.written_note, item.is_written, item.consultation_unit,
          item.kias_case_id, item.kias_url,
          qEval.flags.join(','), qEval.severity, qEval.issuesCount,
          item.review_status, item.review_note, item.reviewed_by, item.reviewed_at,
          item.last_import_id, item.updated_at, searchText, RULES_VERSION
        )
      );
    }
    for (let i = 0; i < stmts.length; i += 50) {
      await env.DB.batch(stmts.slice(i, i + 50));
    }
    return jsonResponse({ ok: true, count }, 200, request, env);
  }

  if (method === 'POST' && path === '/kias/backup/import-finalize') {
    requireAdmin(session);
    const dupRes = await recomputeSameDayDuplicates(env, '');
    await env.DB.prepare('DELETE FROM summary_cache').run();
    return jsonResponse({ ok: true, dupChanged: dupRes.changedCount }, 200, request, env);
  }

  if (method === 'POST' && path === '/kias/clear') {
    requireAdmin(session);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM kias_records'),
      env.DB.prepare('DELETE FROM kias_imports'),
      env.DB.prepare('DELETE FROM summary_cache')
    ]);
    return jsonResponse({ ok: true }, 200, request, env);
  }

  throw new HttpError(404, 'Маршрут не знайдено');
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handleRoute(request, env, ctx);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      const message = err && err.message ? err.message : 'Внутрішня помилка сервера';
      if (status >= 500) {
        console.error(JSON.stringify({
          level: 'error',
          message: 'unhandled_error',
          path: new URL(request.url).pathname,
          method: request.method,
          error: message
        }));
      }
      return jsonResponse({ ok: false, error: message }, status, request, env);
    }
  }
};

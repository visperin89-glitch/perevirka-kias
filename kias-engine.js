/**
 * Локальний рушій аналітики та аудиту КІАС (IndexedDB + 12 правил перевірки).
 * Працює повністю в браузері (GitHub Pages, без Cloudflare / бекенду).
 * Дані не покидають комп'ютер користувача.
 */
(function (global) {
  'use strict';

  var DB_NAME = 'PerevirkaKiasDB';
  var DB_VERSION = 1;
  var STORE_RECORDS = 'kias_records';
  var STORE_IMPORTS = 'kias_imports';
  var RULES_VERSION = 2;

  var CENTRAL_OFFICE_BUREAU_LOWER = 'центральний офіс';
  var CENTRAL_OFFICE_ALLOWED_JURISTS_DISPLAY = [
    'Туровський Ігор Сергійович',
    'Пучкова Інна Василівна'
  ];
  var CENTRAL_OFFICE_ALLOWED_JURISTS = new Set([
    'туровський ігор сергійович',
    'пучкова інна василівна'
  ]);

  var KIAS_PENDING_STATES = new Set([
    'Очікування документів від клієнта',
    'Встановлення належності клієнта до вразливої категорії',
    'Прийнято заяву про надання БВПД',
    'Прийнято рішення про надання БВПД (наказ)',
    'Належність клієнта до вразливої категорії підтверджено',
    'Надання консультації'
  ]);

  var KIAS_VALID_PRELIM_TYPES = new Set([
    'Надано БППД',
    'Прийнято заяву про надання БВПД'
  ]);

  var KIAS_CHAR_NEGATIVE_MARKERS = new Set([
    'Клієнт не належить до жодної з запропонованих категорій',
    'Клієнт не бажав надати інформацію',
    'Не зазначено в КІАС'
  ]);

  var KIAS_CRITICAL_RULES = new Set([
    'char_contradiction',
    'char_not_specified',
    'char_refused_bvpd',
    'kias_service_empty',
    'kias_service_mismatch',
    'stuck_pending_30d'
  ]);

  var KIAS_WARNING_RULES = new Set([
    'kias_service_summary_conflict',
    'empty_summary',
    'stuck_pending_14d',
    'same_day_dup'
  ]);

  var ALL_RULE_CODES = [
    'char_contradiction',
    'char_not_specified',
    'char_refused_bvpd',
    'char_summary_hint',
    'kias_service_empty',
    'kias_service_mismatch',
    'kias_service_summary_conflict',
    'stuck_pending_30d',
    'stuck_pending_14d',
    'empty_summary',
    'same_day_dup'
  ];

  var dbInstance = null;
  var initPromise = null;
  var recordsMap = new Map();
  var importsList = [];
  var isHydrated = false;

  function kyivNow() {
    var d = new Date();
    var date = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Kyiv',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(d);
    var time = new Intl.DateTimeFormat('uk-UA', {
      timeZone: 'Europe/Kyiv',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).format(d);
    return { date: date, iso: date + ' ' + time };
  }

  function normalizeKiasPersonName(raw) {
    var cleaned = String(raw || '')
      .replace(/[’ʼ`]/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return { display: '', lower: '' };
    var lower = cleaned.toLowerCase();
    var isAllLower = cleaned === lower;
    var display = isAllLower
      ? lower.replace(/(^|[\s-])([а-яіїєґa-z])/g, function (m, sep, ch) {
          return sep + ch.toUpperCase();
        })
      : cleaned;
    return { display: display, lower: lower };
  }

  function extractKiasLinkInfo(rawHtmlOrUrl, directUuid) {
    var s = String(rawHtmlOrUrl || '').trim();
    var url = '';
    if (s) {
      var hrefMatch = s.match(/href\s*=\s*["']([^"']+)["']/i);
      url = hrefMatch ? hrefMatch[1].trim() : s;
    }
    if (url && !/^https:\/\/kias\.legalaid\.gov\.ua\//i.test(url)) {
      url = '';
    }
    var caseId = String(directUuid || '').trim();
    if (!caseId && url) {
      var idMatch = url.match(/caseId=([0-9a-f-]{16,})/i);
      if (idMatch) caseId = idMatch[1];
    }
    if (!url && caseId) {
      url = 'https://kias.legalaid.gov.ua/CaseCard/ClientCaseGeneral?caseId=' + encodeURIComponent(caseId);
    }
    return { kiasCaseId: caseId, kiasUrl: url };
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

  function extractKiasWrittenInfo(raw) {
    var s = String(raw || '').trim();
    if (!s) return { url: '', note: '', isWritten: false };
    var url = '';
    var hrefMatch = s.match(/href\s*=\s*["'](https?:\/\/[^"']+)["']/i);
    if (hrefMatch) {
      url = hrefMatch[1].trim();
    } else if (/^https?:\/\/\S+$/i.test(s)) {
      url = s;
    }
    var plain = s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    var note = '';
    if (plain && !/^[-—–.\s]+$/.test(plain)) {
      note = plain.slice(0, 400);
    }
    return { url: url, note: note, isWritten: true };
  }

  function parseKiasIsoDate(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      if (raw > 25000 && raw < 90000) {
        var utcMs = Math.round((raw - 25569) * 86400 * 1000);
        var dExcel = new Date(utcMs);
        if (!Number.isNaN(dExcel.getTime())) return dExcel.toISOString().slice(0, 10);
      }
      var ms = raw > 1e11 ? raw : raw * 1000;
      var d = new Date(ms);
      if (!Number.isNaN(d.getTime())) {
        return new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Europe/Kyiv',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit'
        }).format(d);
      }
    }
    var s = String(raw || '').trim();
    if (!s) return '';
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    var ua = s.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
    if (ua) return ua[3] + '-' + ua[2] + '-' + ua[1];
    return '';
  }

  function diffIsoDays(fromIso, toIso) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromIso) || !/^\d{4}-\d{2}-\d{2}$/.test(toIso)) return 0;
    var a = Date.parse(fromIso + 'T00:00:00Z');
    var b = Date.parse(toIso + 'T00:00:00Z');
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    return Math.floor((b - a) / 86400000);
  }

  function tokenizeSearchQuery(q) {
    return String(q || '')
      .toLowerCase()
      .replace(/[’ʼ`]/g, "'")
      .split(/\s+/)
      .map(function (t) { return t.trim(); })
      .filter(Boolean);
  }

  function computeSeverityAndCount(flagsArr) {
    var hasCrit = false;
    var hasWarn = false;
    var issuesCount = 0;
    for (var i = 0; i < flagsArr.length; i++) {
      var fl = flagsArr[i];
      if (KIAS_CRITICAL_RULES.has(fl)) {
        hasCrit = true;
        issuesCount++;
      } else if (KIAS_WARNING_RULES.has(fl)) {
        hasWarn = true;
        issuesCount++;
      }
    }
    var severity = hasCrit ? 'critical' : (hasWarn ? 'warning' : (flagsArr.length ? 'info' : 'ok'));
    return { severity: severity, issuesCount: issuesCount };
  }

  function evaluateKiasQuality(rec, todayIso) {
    var flags = [];
    var prelim = String(rec.preliminary_review_type || '').trim();
    var aid = String(rec.aid_type || '').trim();
    var state = String(rec.case_state || '').trim();
    var summary = String(rec.question_summary || '').trim();
    var summaryLower = summary.toLowerCase();
    var category = String(rec.question_category || '').trim();
    var categoryLower = category.toLowerCase();
    var rawChar = String(rec.client_characteristics || '').trim();
    var charTokens = rawChar ? rawChar.split(';').map(function (t) { return t.trim(); }).filter(Boolean) : [];

    // 1. Додаткові характеристики клієнта (CRITICAL)
    if (!rawChar || charTokens.indexOf('Не зазначено в КІАС') !== -1) {
      flags.push('char_not_specified');
    }
    var hasNegChar = charTokens.some(function (t) { return KIAS_CHAR_NEGATIVE_MARKERS.has(t); });
    var hasPosChar = charTokens.some(function (t) { return !KIAS_CHAR_NEGATIVE_MARKERS.has(t); });
    if (charTokens.length > 1 && hasNegChar && hasPosChar) {
      flags.push('char_contradiction');
    }
    if (aid === 'БВПД' && charTokens.indexOf('Клієнт не бажав надати інформацію') !== -1) {
      flags.push('char_refused_bvpd');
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
      var ageDays = diffIsoDays(rec.registered_at, todayIso);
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

    // 5. Інфо-підказка: маркер вразливої категорії в суті/категорії (не є помилкою)
    var combinedHintText = summaryLower + ' ' + categoryLower;
    if (rawChar === 'Клієнт не належить до жодної з запропонованих категорій') {
      if (/(^|[^а-яіїєґa-z])(убд|впо)([^а-яіїєґa-z]|$)|(ветеран|військовослужб|учасник[а-яіїєґ']*\s+бойов|внутрішньо\s+переміщ|переселен|інвалід|мсек|домашн[а-яіїєґ']*\s+насильств|зникл[а-яіїєґ']*\s+безвісти|військовополон|загибл[а-яіїєґ']*\s+(захисн|військов))/i.test(combinedHintText)) {
        flags.push('char_summary_hint');
      }
    }

    // 6. Порожня або закоротка суть (< 15 симв.) або без категорії (WARNING)
    if (summary.length < 15 || !category) {
      flags.push('empty_summary');
    }

    var calc = computeSeverityAndCount(flags);
    return { flags: flags, severity: calc.severity, issuesCount: calc.issuesCount };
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

  function mapRecordForClient(r) {
    if (!r) return null;
    var flagsArr = Array.isArray(r.quality_flags)
      ? r.quality_flags.slice()
      : (r.quality_flags ? String(r.quality_flags).split(',').filter(Boolean) : []);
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
      is_written: Boolean(r.is_written || r.written_file_url || r.written_note),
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

  // ==================== IndexedDB ====================

  function openDb() {
    if (dbInstance) return Promise.resolve(dbInstance);
    return new Promise(function (resolve, reject) {
      if (!global.indexedDB) {
        reject(new Error('Ваш браузер не підтримує локальну базу даних IndexedDB'));
        return;
      }
      var req = global.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function (ev) {
        var db = ev.target.result;
        if (!db.objectStoreNames.contains(STORE_RECORDS)) {
          db.createObjectStore(STORE_RECORDS, { keyPath: 'registration_number' });
        }
        if (!db.objectStoreNames.contains(STORE_IMPORTS)) {
          db.createObjectStore(STORE_IMPORTS, { keyPath: 'id' });
        }
      };
      req.onsuccess = function (ev) {
        dbInstance = ev.target.result;
        resolve(dbInstance);
      };
      req.onerror = function () {
        reject(req.error || new Error('Не вдалося відкрити IndexedDB'));
      };
    });
  }

  function idbGetAll(storeName) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(storeName, 'readonly');
        var store = tx.objectStore(storeName);
        var req = store.getAll();
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { reject(req.error || new Error('Помилка читання ' + storeName)); };
      });
    });
  }

  function idbPutMany(storeName, items) {
    if (!items || !items.length) return Promise.resolve();
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(storeName, 'readwrite');
        var store = tx.objectStore(storeName);
        for (var i = 0; i < items.length; i++) {
          store.put(items[i]);
        }
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error || new Error('Помилка запису в ' + storeName)); };
        tx.onabort = function () { reject(tx.error || new Error('Транзакцію перервано')); };
      });
    });
  }

  function idbClearStore(storeName) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).clear();
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error || new Error('Помилка очищення ' + storeName)); };
      });
    });
  }

  async function recomputeSameDayDuplicates(importId) {
    var dupGroups = new Map();
    recordsMap.forEach(function (r) {
      if (!r.client_full_name_lower || !r.registered_at) return;
      if (!isAllowedCentralOfficeRecord(r.bureau, r.jurist_name)) return;
      var normSum = normalizeSummaryForDup(r.question_summary);
      if (!normSum) return;
      var key = [r.registered_at, r.client_full_name_lower, r.aid_type, normSum].join('\u0000');
      var arr = dupGroups.get(key);
      if (!arr) {
        arr = [];
        dupGroups.set(key, arr);
      }
      arr.push(r.registration_number);
    });

    var dupRegNums = new Set();
    dupGroups.forEach(function (arr) {
      if (arr.length > 1) {
        for (var i = 0; i < arr.length; i++) dupRegNums.add(arr[i]);
      }
    });

    var changedDupRecords = [];
    var periodFrom = '';
    var periodTo = '';
    var sameDayDupRows = 0;

    recordsMap.forEach(function (r) {
      var flags = r.quality_flags ? String(r.quality_flags).split(',').filter(Boolean) : [];
      var hasDupFlag = flags.indexOf('same_day_dup') !== -1;
      var shouldHaveDup = dupRegNums.has(r.registration_number);

      if (hasDupFlag !== shouldHaveDup) {
        var nextFlags = flags.filter(function (f) { return f !== 'same_day_dup'; });
        if (shouldHaveDup) nextFlags.push('same_day_dup');
        var calc = computeSeverityAndCount(nextFlags);
        r.quality_flags = nextFlags.join(',');
        r.quality_severity = calc.severity;
        r.issues_count = calc.issuesCount;
        changedDupRecords.push(r);
      }

      if (importId && r.last_import_id === importId) {
        if (r.registered_at) {
          if (!periodFrom || r.registered_at < periodFrom) periodFrom = r.registered_at;
          if (!periodTo || r.registered_at > periodTo) periodTo = r.registered_at;
        }
        if (shouldHaveDup) sameDayDupRows++;
      }
    });

    if (changedDupRecords.length) {
      for (var ci = 0; ci < changedDupRecords.length; ci += 500) {
        await idbPutMany(STORE_RECORDS, changedDupRecords.slice(ci, ci + 500));
      }
    }

    return {
      periodFrom: periodFrom,
      periodTo: periodTo,
      sameDayDupRows: sameDayDupRows
    };
  }

  async function migrateStoredRecordsIfNeeded() {
    var needsMigration = false;
    recordsMap.forEach(function (r) {
      if (needsMigration) return;
      if (r.rules_version !== RULES_VERSION || String(r.quality_flags || '').indexOf('bvpd_no_char') !== -1) {
        needsMigration = true;
      }
    });
    if (!needsMigration) return;

    var todayIso = kyivNow().date;
    var updated = [];
    recordsMap.forEach(function (r) {
      var qEval = evaluateKiasQuality(r, todayIso);
      r.quality_flags = qEval.flags.join(',');
      r.quality_severity = qEval.severity;
      r.issues_count = qEval.issuesCount;
      r.rules_version = RULES_VERSION;
      updated.push(r);
    });
    for (var ci = 0; ci < updated.length; ci += 500) {
      await idbPutMany(STORE_RECORDS, updated.slice(ci, ci + 500));
    }
    await recomputeSameDayDuplicates('');
  }

  function init() {
    if (isHydrated) return Promise.resolve();
    if (initPromise) return initPromise;
    initPromise = Promise.all([
      idbGetAll(STORE_RECORDS),
      idbGetAll(STORE_IMPORTS)
    ]).then(async function (results) {
      recordsMap = new Map();
      var recs = results[0] || [];
      for (var i = 0; i < recs.length; i++) {
        var r = recs[i];
        if (r && r.registration_number) {
          if (!r.search_text) r.search_text = buildSearchText(r);
          recordsMap.set(r.registration_number, r);
        }
      }
      importsList = (results[1] || []).slice().sort(function (a, b) {
        return String(b.uploaded_at || '').localeCompare(String(a.uploaded_at || ''));
      });
      await migrateStoredRecordsIfNeeded();
      isHydrated = true;
    }).catch(function (err) {
      initPromise = null;
      throw err;
    });
    return initPromise;
  }

  function normalizeScope(scope) {
    var isAdmin = !(scope && scope.isAdmin === false);
    var ownName = (scope && scope.ownJuristName) ? String(scope.ownJuristName).trim() : '';
    var ownLower = (scope && scope.ownJuristLower)
      ? String(scope.ownJuristLower)
      : normalizeKiasPersonName(ownName).lower;
    if (!isAdmin && !ownLower) {
      isAdmin = true;
    }
    return { isAdmin: isAdmin, ownJuristName: ownName, ownJuristLower: ownLower };
  }

  function filterRecords(params, scope, skipExtraFilters) {
    var p = params || {};
    var sc = normalizeScope(scope);

    var juristFilterLower = '';
    if (!sc.isAdmin) {
      juristFilterLower = sc.ownJuristLower;
    } else if (p.jurist && p.jurist !== 'ALL') {
      juristFilterLower = normalizeKiasPersonName(p.jurist).lower;
    }

    var year = (p.year && p.year !== 'ALL') ? String(p.year).trim() : '';
    var month = (p.month && p.month !== 'ALL') ? String(p.month).trim() : '';
    var monthIsFull = /^\d{4}-\d{2}$/.test(month);
    var bureau = (sc.isAdmin && p.bureau && p.bureau !== 'ALL') ? String(p.bureau).trim() : '';
    var aidType = (p.aidType && p.aidType !== 'ALL') ? String(p.aidType).trim() : '';
    var prelimType = (p.prelimType && p.prelimType !== 'ALL') ? String(p.prelimType).trim() : '';
    var state = (p.state && p.state !== 'ALL') ? String(p.state).trim() : '';
    var category = (p.category && p.category !== 'ALL') ? String(p.category).trim() : '';

    var reviewStatus = (!skipExtraFilters && p.reviewStatus && p.reviewStatus !== 'ALL') ? String(p.reviewStatus).trim() : '';
    var severity = (!skipExtraFilters && p.severity && p.severity !== 'ALL') ? String(p.severity).trim() : '';
    var rule = (!skipExtraFilters && p.rule && p.rule !== 'ALL') ? String(p.rule).trim() : '';
    var onlyWritten = !skipExtraFilters && String(p.onlyWritten || '') === '1';
    var onlyRemote = !skipExtraFilters && String(p.onlyRemote || '') === '1';
    var onlyChanged = !skipExtraFilters && String(p.onlyChanged || '') === '1';
    var tokens = (!skipExtraFilters && p.q) ? tokenizeSearchQuery(p.q) : [];

    var out = [];
    var allowAllCentral = p.centralMode === 'all';
    recordsMap.forEach(function (r) {
      if (!allowAllCentral && !isAllowedCentralOfficeRecord(r.bureau, r.jurist_name)) return;
      if (juristFilterLower && r.jurist_name_lower !== juristFilterLower) return;
      if (year && r.record_year !== year) return;
      if (month) {
        if (monthIsFull) {
          if (r.record_month !== month) return;
        } else if (/^\d{2}$/.test(month)) {
          if (!r.record_month || r.record_month.slice(5, 7) !== month) return;
        }
      }
      if (bureau) {
        if (bureau === '__NO_CENTRAL__') {
          if (isCentralOfficeBureau(r.bureau)) return;
        } else if (r.bureau !== bureau) {
          return;
        }
      }
      if (aidType && r.aid_type !== aidType) return;
      if (prelimType) {
        if (prelimType === '__EMPTY__') {
          if (r.preliminary_review_type !== '') return;
        } else if (r.preliminary_review_type !== prelimType) {
          return;
        }
      }
      if (state && r.case_state !== state) return;
      if (category) {
        if (category === '__EMPTY__') {
          if (r.question_category !== '') return;
        } else if (r.question_category !== category) {
          return;
        }
      }

      if (!skipExtraFilters) {
        if (reviewStatus) {
          if (reviewStatus === 'open') {
            if (r.review_status !== '' && r.review_status !== 'needs_fix') return;
          } else if (reviewStatus === 'empty') {
            if (r.review_status !== '') return;
          } else if (r.review_status !== reviewStatus) {
            return;
          }
        }
        if (severity) {
          if (severity === 'issues') {
            if (r.quality_severity !== 'critical' && r.quality_severity !== 'warning') return;
          } else if (r.quality_severity !== severity) {
            return;
          }
        }
        if (rule) {
          if (rule === 'ALL_ISSUES') {
            if (r.quality_severity !== 'critical' && r.quality_severity !== 'warning') return;
          } else if (rule === 'critical' || rule === 'warning' || rule === 'info') {
            if (r.quality_severity !== rule) return;
          } else {
            var qf = ',' + (r.quality_flags || '') + ',';
            if (qf.indexOf(',' + rule + ',') === -1) return;
          }
        }
        if (onlyWritten && !(r.is_written || r.written_file_url || r.written_note)) return;
        if (onlyRemote && !r.consultation_unit) return;
        if (onlyChanged && !r.prev_case_state) return;
        if (tokens.length) {
          var st = r.search_text || '';
          for (var t = 0; t < tokens.length; t++) {
            if (st.indexOf(tokens[t]) === -1) return;
          }
        }
      }
      out.push(r);
    });
    return out;
  }

  function buildFilterOptions(sc) {
    var yearsSet = new Set();
    var bureausSet = new Set();
    var statesSet = new Set();
    var catsSet = new Set();
    var prelimSet = new Set();
    var juristsSet = new Set();

    recordsMap.forEach(function (r) {
      if (!isAllowedCentralOfficeRecord(r.bureau, r.jurist_name)) return;
      if (!sc.isAdmin && r.jurist_name_lower !== sc.ownJuristLower) return;
      if (r.record_year) yearsSet.add(r.record_year);
      if (r.bureau) bureausSet.add(r.bureau);
      if (r.case_state) statesSet.add(r.case_state);
      if (r.question_category) catsSet.add(r.question_category);
      prelimSet.add(r.preliminary_review_type || '');
      if (sc.isAdmin && r.jurist_name) juristsSet.add(r.jurist_name);
    });

    return {
      years: Array.from(yearsSet).sort().reverse(),
      bureaus: Array.from(bureausSet).sort(function (a, b) { return a.localeCompare(b, 'uk'); }),
      states: Array.from(statesSet).sort(function (a, b) { return a.localeCompare(b, 'uk'); }),
      categories: Array.from(catsSet).sort(function (a, b) { return a.localeCompare(b, 'uk'); }),
      prelimTypes: Array.from(prelimSet).sort(function (a, b) { return a.localeCompare(b, 'uk'); }),
      jurists: Array.from(juristsSet).sort(function (a, b) { return a.localeCompare(b, 'uk'); })
    };
  }

  var SEVERITY_RANK = { critical: 0, warning: 1, info: 2, ok: 3 };

  function compareByDateDesc(a, b) {
    var dCmp = String(b.registered_at || '').localeCompare(String(a.registered_at || ''));
    if (dCmp !== 0) return dCmp;
    return String(b.registration_number || '').localeCompare(String(a.registration_number || ''));
  }

  // ==================== API-сумісні методи ====================

  async function getSummary(params, scope) {
    await init();
    var sc = normalizeScope(scope);
    var rows = filterRecords(params, sc, false);
    var filterOptions = buildFilterOptions(sc);

    var bppd = 0;
    var bvpd = 0;
    var unknownAid = 0;
    var refusals = 0;
    var writtenCount = 0;
    var remoteCount = 0;
    var criticalCount = 0;
    var warningCount = 0;
    var infoCount = 0;
    var openIssuesCount = 0;
    var fixedWaitingCount = 0;
    var changedCount = 0;
    var clientsSet = new Set();

    var monthMap = new Map();
    var bureauMap = new Map();
    var prelimMap = new Map();
    var stateMap = new Map();
    var catMap = new Map();
    var remoteMap = new Map();
    var charMap = new Map();
    var juristMap = new Map();

    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var isIssue = r.quality_severity === 'critical' || r.quality_severity === 'warning';

      if (r.aid_type === 'БППД') bppd++;
      else if (r.aid_type === 'БВПД') bvpd++;
      else unknownAid++;

      if (r.client_full_name_lower) clientsSet.add(r.client_full_name_lower);
      if (r.case_state && r.case_state.toLowerCase().indexOf('відмову') !== -1) refusals++;
      if (r.is_written || r.written_file_url || r.written_note) writtenCount++;
      if (r.consultation_unit) remoteCount++;

      if (r.quality_severity === 'critical') criticalCount++;
      else if (r.quality_severity === 'warning') warningCount++;
      else if (r.quality_severity === 'info') infoCount++;

      if (isIssue && (r.review_status === '' || r.review_status === 'needs_fix')) openIssuesCount++;
      if (r.review_status === 'fixed_waiting_sync') fixedWaitingCount++;
      if (r.prev_case_state) changedCount++;

      // byMonth
      var mk = r.record_month || '';
      var mObj = monthMap.get(mk);
      if (!mObj) {
        mObj = { month: mk, total: 0, bvpd: 0, bppd: 0, issues: 0 };
        monthMap.set(mk, mObj);
      }
      mObj.total++;
      if (r.aid_type === 'БВПД') mObj.bvpd++;
      if (r.aid_type === 'БППД') mObj.bppd++;
      if (isIssue) mObj.issues++;

      // byBureau
      var bk = r.bureau || '';
      var bObj = bureauMap.get(bk);
      if (!bObj) {
        bObj = { bureau: bk, total: 0, bvpd: 0, bppd: 0, issues: 0 };
        bureauMap.set(bk, bObj);
      }
      bObj.total++;
      if (r.aid_type === 'БВПД') bObj.bvpd++;
      if (r.aid_type === 'БППД') bObj.bppd++;
      if (isIssue) bObj.issues++;

      // byPrelim
      var pk = (r.preliminary_review_type || '') + '\u0000' + (r.aid_type || '');
      var pObj = prelimMap.get(pk);
      if (!pObj) {
        pObj = { prelim: r.preliminary_review_type || '', aid_type: r.aid_type || '', cnt: 0 };
        prelimMap.set(pk, pObj);
      }
      pObj.cnt++;

      // byState
      var sk = r.case_state || '';
      stateMap.set(sk, (stateMap.get(sk) || 0) + 1);

      // byCategory
      var ck = r.question_category || '';
      catMap.set(ck, (catMap.get(ck) || 0) + 1);

      // byRemoteUnit
      if (r.consultation_unit) {
        remoteMap.set(r.consultation_unit, (remoteMap.get(r.consultation_unit) || 0) + 1);
      }

      // byCharacteristics
      var rawCh = String(r.client_characteristics || '').trim();
      var parts = rawCh ? rawCh.split(';').map(function (t) { return t.trim(); }).filter(Boolean) : ['(порожньо)'];
      for (var pi = 0; pi < parts.length; pi++) {
        charMap.set(parts[pi], (charMap.get(parts[pi]) || 0) + 1);
      }

      // byJurist (manager mode)
      if (sc.isAdmin) {
        var jk = r.jurist_name_lower || '';
        var jObj = juristMap.get(jk);
        if (!jObj) {
          jObj = {
            jurist_name_lower: jk,
            jurist_name: r.jurist_name || '(не вказано)',
            bureau: r.bureau || '',
            total: 0,
            bppd: 0,
            bvpd: 0,
            written: 0,
            refusals: 0,
            critical: 0,
            warning: 0,
            openIssues: 0,
            isActiveStaff: true
          };
          juristMap.set(jk, jObj);
        } else if (!jObj.bureau && r.bureau) {
          jObj.bureau = r.bureau;
        }
        jObj.total++;
        if (r.aid_type === 'БППД') jObj.bppd++;
        if (r.aid_type === 'БВПД') jObj.bvpd++;
        if (r.is_written || r.written_file_url || r.written_note) jObj.written++;
        if (r.case_state && r.case_state.toLowerCase().indexOf('відмову') !== -1) jObj.refusals++;
        if (r.quality_severity === 'critical') jObj.critical++;
        if (r.quality_severity === 'warning') jObj.warning++;
        if (isIssue && (r.review_status === '' || r.review_status === 'needs_fix')) jObj.openIssues++;
      }
    }

    var byMonth = Array.from(monthMap.values()).sort(function (a, b) {
      return a.month.localeCompare(b.month);
    });
    var byBureau = Array.from(bureauMap.values()).sort(function (a, b) { return b.total - a.total; });
    var byPrelim = Array.from(prelimMap.values()).sort(function (a, b) { return b.cnt - a.cnt; });
    var byState = Array.from(stateMap.entries())
      .map(function (e) { return { case_state: e[0], cnt: e[1] }; })
      .sort(function (a, b) { return b.cnt - a.cnt; });
    var byCategory = Array.from(catMap.entries())
      .map(function (e) { return { question_category: e[0], cnt: e[1] }; })
      .sort(function (a, b) { return b.cnt - a.cnt; })
      .slice(0, 25);
    var byRemoteUnit = Array.from(remoteMap.entries())
      .map(function (e) { return { consultation_unit: e[0], cnt: e[1] }; })
      .sort(function (a, b) { return b.cnt - a.cnt; })
      .slice(0, 15);
    var byCharacteristics = Array.from(charMap.entries())
      .map(function (e) { return { name: e[0], cnt: e[1] }; })
      .sort(function (a, b) { return b.cnt - a.cnt; });
    var byJurist = sc.isAdmin
      ? Array.from(juristMap.values()).sort(function (a, b) { return b.total - a.total; })
      : [];

    return {
      ok: true,
      scope: sc.isAdmin ? 'all' : 'own',
      ownJuristName: sc.ownJuristName,
      summary: {
        total: rows.length,
        bppd: bppd,
        bvpd: bvpd,
        unknownAid: unknownAid,
        uniqueClients: clientsSet.size,
        refusals: refusals,
        writtenCount: writtenCount,
        remoteCount: remoteCount,
        criticalCount: criticalCount,
        warningCount: warningCount,
        infoCount: infoCount,
        openIssuesCount: openIssuesCount,
        fixedWaitingCount: fixedWaitingCount,
        changedCount: changedCount,
        byMonth: byMonth,
        byBureau: byBureau,
        byPrelim: byPrelim,
        byState: byState,
        byCategory: byCategory,
        byRemoteUnit: byRemoteUnit,
        byCharacteristics: byCharacteristics,
        byJurist: byJurist
      },
      filterOptions: filterOptions,
      imports: sc.isAdmin ? importsList.slice(0, 12) : importsList.slice(0, 1)
    };
  }

  async function getQuality(params, scope) {
    await init();
    var p = params || {};
    var sc = normalizeScope(scope);
    var limit = Math.min(200, Math.max(1, Number(p.limit) || 50));
    var offset = Math.max(0, Number(p.offset) || 0);

    var baseRows = filterRecords(p, sc, true);
    var ruleCounts = {
      ALL_ISSUES: 0,
      critical: 0,
      warning: 0,
      info: 0,
      open: 0,
      needs_fix: 0,
      fixed_waiting_sync: 0,
      verified_ok: 0
    };
    for (var rc = 0; rc < ALL_RULE_CODES.length; rc++) {
      ruleCounts[ALL_RULE_CODES[rc]] = 0;
    }

    for (var i = 0; i < baseRows.length; i++) {
      var r = baseRows[i];
      var isIssue = r.quality_severity === 'critical' || r.quality_severity === 'warning';
      if (isIssue) ruleCounts.ALL_ISSUES++;
      if (r.quality_severity === 'critical') ruleCounts.critical++;
      else if (r.quality_severity === 'warning') ruleCounts.warning++;
      else if (r.quality_severity === 'info') ruleCounts.info++;

      if (r.quality_flags) {
        var fList = String(r.quality_flags).split(',').filter(Boolean);
        for (var fi = 0; fi < fList.length; fi++) {
          if (Object.prototype.hasOwnProperty.call(ruleCounts, fList[fi])) {
            ruleCounts[fList[fi]]++;
          }
        }
      }

      if (isIssue && (r.review_status === '' || r.review_status === 'needs_fix')) ruleCounts.open++;
      if (r.review_status === 'needs_fix') ruleCounts.needs_fix++;
      if (r.review_status === 'fixed_waiting_sync') ruleCounts.fixed_waiting_sync++;
      if (r.review_status === 'verified_ok') ruleCounts.verified_ok++;
    }

    var filteredParams = Object.assign({}, p);
    var requestedRule = String(p.rule || 'ALL_ISSUES').trim();
    if (!requestedRule || requestedRule === 'ALL' || requestedRule === 'ALL_ISSUES') {
      filteredParams.rule = 'ALL_ISSUES';
    }
    var listRows = filterRecords(filteredParams, sc, false);
    listRows.sort(function (a, b) {
      var ra = Object.prototype.hasOwnProperty.call(SEVERITY_RANK, a.quality_severity) ? SEVERITY_RANK[a.quality_severity] : 3;
      var rb = Object.prototype.hasOwnProperty.call(SEVERITY_RANK, b.quality_severity) ? SEVERITY_RANK[b.quality_severity] : 3;
      if (ra !== rb) return ra - rb;
      return compareByDateDesc(a, b);
    });

    var slice = listRows.slice(offset, offset + limit).map(mapRecordForClient);
    return {
      ok: true,
      scope: sc.isAdmin ? 'all' : 'own',
      ruleCounts: ruleCounts,
      items: slice,
      total: listRows.length,
      hasMore: offset + slice.length < listRows.length
    };
  }

  async function getRecords(params, scope) {
    await init();
    var p = params || {};
    var sc = normalizeScope(scope);
    var limit = Math.min(200, Math.max(1, Number(p.limit) || 50));
    var offset = Math.max(0, Number(p.offset) || 0);

    var totalAll = 0;
    recordsMap.forEach(function (r) {
      if (!isAllowedCentralOfficeRecord(r.bureau, r.jurist_name)) return;
      if (sc.isAdmin || r.jurist_name_lower === sc.ownJuristLower) totalAll++;
    });

    var listRows = filterRecords(p, sc, false);
    listRows.sort(compareByDateDesc);
    var slice = listRows.slice(offset, offset + limit).map(mapRecordForClient);

    return {
      ok: true,
      scope: sc.isAdmin ? 'all' : 'own',
      items: slice,
      total: listRows.length,
      totalAll: totalAll,
      hasMore: offset + slice.length < listRows.length
    };
  }

  async function importStart(body) {
    await init();
    var b = body || {};
    var now = kyivNow();
    var importId = 'KIMP-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
    var importMode = b.importMode === 'replace' ? 'replace' : 'upsert';
    var filename = String(b.filename || 'kias_export').slice(0, 200);
    var filtersJson = (b.filters && typeof b.filters === 'object') ? JSON.stringify(b.filters) : '{}';
    var totalRows = Math.max(0, Number(b.totalRows) || 0);

    if (importMode === 'replace') {
      await idbClearStore(STORE_RECORDS);
      recordsMap.clear();
    }

    var impRecord = {
      id: importId,
      filename: filename,
      uploaded_by_name: 'Локально (браузер)',
      uploaded_at: now.iso,
      import_mode: importMode,
      filters_json: filtersJson,
      total_rows: totalRows,
      inserted_count: 0,
      updated_count: 0,
      fixed_issues_count: 0,
      period_from: '',
      period_to: ''
    };
    await idbPutMany(STORE_IMPORTS, [impRecord]);
    importsList.unshift(impRecord);
    return { ok: true, importId: importId };
  }

  async function importBatch(body) {
    await init();
    var b = body || {};
    var importId = String(b.importId || '').trim();
    var rawRows = Array.isArray(b.rows) ? b.rows : [];
    var centralOnlyAllowed = b.centralOnlyAllowed !== false;
    if (!importId) throw new Error('Відсутній importId');

    var now = kyivNow();
    var todayIso = now.date;
    var seenInBatch = new Set();
    var insertedCount = 0;
    var updatedCount = 0;
    var fixedIssuesCount = 0;
    var toSave = [];

    for (var i = 0; i < rawRows.length; i++) {
      var r = rawRows[i];
      if (!r || typeof r !== 'object') continue;
      var regNum = String(r.registration_number || r['Номер справи'] || '').trim();
      if (!regNum || seenInBatch.has(regNum)) continue;
      var bureauVal = String(r.bureau || r['Бюро'] || '').trim();
      var jurNorm = normalizeKiasPersonName(r.jurist_name || r['Юрист'] || '');
      if (centralOnlyAllowed && !isAllowedCentralOfficeRecord(bureauVal, jurNorm.display)) {
        continue;
      }
      seenInBatch.add(regNum);

      var regDate = parseKiasIsoDate(r.registered_at !== undefined ? r.registered_at : r['Дата справи']);
      var recYear = regDate ? regDate.slice(0, 4) : '';
      var recMonth = regDate ? regDate.slice(0, 7) : '';
      var clientNorm = normalizeKiasPersonName(r.client_full_name || r['ПІБ клієнта'] || '');
      var linkInfo = extractKiasLinkInfo(r.kias_url || r.case_link_html || r['Відкрити в КІАС'] || '', r.kias_case_id);
      var writtenInfo = extractKiasWrittenInfo(
        r.written_file_url ||
        r.written_consultation_file_url ||
        r['Файл письмової консультації'] ||
        r['Посилання на письмову консультацію'] ||
        ''
      );

      var item = {
        registration_number: regNum,
        registered_at: regDate,
        record_year: recYear,
        record_month: recMonth,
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
        is_written: Boolean(writtenInfo.isWritten || r.is_written),
        consultation_unit: String(r.consultation_unit || r['Дистанційний пункт доступу'] || '').trim(),
        kias_case_id: linkInfo.kiasCaseId,
        kias_url: linkInfo.kiasUrl
      };

      var qEval = evaluateKiasQuality(item, todayIso);
      var ex = recordsMap.get(regNum);

      var prevCaseState = '';
      var stateChangedAt = '';
      var reviewStatus = '';
      var reviewNote = '';
      var reviewedBy = '';
      var reviewedAt = '';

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

        var hadProblem = ex.quality_severity === 'critical' || ex.quality_severity === 'warning';
        var nowClean = qEval.severity === 'ok' || qEval.severity === 'info';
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

      var fullRec = {
        registration_number: item.registration_number,
        registered_at: item.registered_at,
        record_year: item.record_year,
        record_month: item.record_month,
        management: item.management,
        department: item.department,
        bureau: item.bureau,
        jurist_name: item.jurist_name,
        jurist_name_lower: item.jurist_name_lower,
        client_characteristics: item.client_characteristics,
        client_full_name: item.client_full_name,
        client_full_name_lower: item.client_full_name_lower,
        question_category: item.question_category,
        question_summary: item.question_summary,
        preliminary_review_type: item.preliminary_review_type,
        aid_type: item.aid_type,
        case_state: item.case_state,
        prev_case_state: prevCaseState,
        state_changed_at: stateChangedAt,
        written_file_url: item.written_file_url,
        written_note: item.written_note,
        is_written: item.is_written,
        consultation_unit: item.consultation_unit,
        kias_case_id: item.kias_case_id,
        kias_url: item.kias_url,
        quality_flags: qEval.flags.join(','),
        quality_severity: qEval.severity,
        issues_count: qEval.issuesCount,
        rules_version: RULES_VERSION,
        review_status: reviewStatus,
        review_note: reviewNote,
        reviewed_by: reviewedBy,
        reviewed_at: reviewedAt,
        last_import_id: importId,
        updated_at: now.iso,
        search_text: buildSearchText(item)
      };

      recordsMap.set(regNum, fullRec);
      toSave.push(fullRec);
    }

    await idbPutMany(STORE_RECORDS, toSave);
    return {
      ok: true,
      processed: toSave.length,
      insertedCount: insertedCount,
      updatedCount: updatedCount,
      fixedIssuesCount: fixedIssuesCount
    };
  }

  async function importFinalize(body) {
    await init();
    var b = body || {};
    var importId = String(b.importId || '').trim();
    if (!importId) throw new Error('Відсутній importId');

    // Перерахунок дублів в один день (same_day_dup) по суті питання
    var dupRes = await recomputeSameDayDuplicates(importId);

    var impRecord = importsList.find(function (x) { return x.id === importId; }) || null;
    if (impRecord) {
      impRecord.total_rows = Math.max(0, Number(b.totalRows) || 0);
      impRecord.inserted_count = Math.max(0, Number(b.insertedCount) || 0);
      impRecord.updated_count = Math.max(0, Number(b.updatedCount) || 0);
      impRecord.fixed_issues_count = Math.max(0, Number(b.fixedIssuesCount) || 0);
      impRecord.period_from = dupRes.periodFrom;
      impRecord.period_to = dupRes.periodTo;
      await idbPutMany(STORE_IMPORTS, [impRecord]);
    }

    return {
      ok: true,
      importRecord: impRecord,
      sameDayDupRows: dupRes.sameDayDupRows
    };
  }

  async function updateReview(body, scope) {
    await init();
    var b = body || {};
    var sc = normalizeScope(scope);
    var regNum = String(b.registration_number || '').trim();
    var reviewStatus = String(b.review_status || '').trim();
    var reviewNote = String(b.review_note !== undefined ? b.review_note : '').trim().slice(0, 600);
    if (!regNum) throw new Error('Відсутній номер справи КІАС');

    var existing = recordsMap.get(regNum);
    if (!existing) throw new Error('Запис КІАС не знайдено');

    if (!sc.isAdmin) {
      if (existing.jurist_name_lower !== sc.ownJuristLower) {
        throw new Error('У режимі фокусу можна позначати лише справи обраного юриста');
      }
      if (reviewStatus !== '' && reviewStatus !== 'fixed_waiting_sync') {
        throw new Error('Неприпустимий статус перевірки');
      }
    } else if (['', 'needs_fix', 'fixed_waiting_sync', 'verified_ok'].indexOf(reviewStatus) === -1) {
      throw new Error('Невірний статус перевірки');
    }

    var now = kyivNow();
    existing.review_status = reviewStatus;
    existing.review_note = reviewNote;
    existing.reviewed_by = sc.isAdmin ? 'Керівник' : (sc.ownJuristName || 'Юрист');
    existing.reviewed_at = now.iso;

    await idbPutMany(STORE_RECORDS, [existing]);
    return { ok: true, record: mapRecordForClient(existing) };
  }

  // ==================== Додаткові локальні методи ====================

  async function getJuristsList() {
    await init();
    var s = new Set();
    recordsMap.forEach(function (r) {
      if (!isAllowedCentralOfficeRecord(r.bureau, r.jurist_name)) return;
      if (r.jurist_name) s.add(r.jurist_name);
    });
    return Array.from(s).sort(function (a, b) { return a.localeCompare(b, 'uk'); });
  }

  async function getPerJuristIssues(params, scope) {
    await init();
    var sc = normalizeScope(scope);
    var p = Object.assign({}, params || {}, { rule: 'ALL_ISSUES', reviewStatus: 'open' });
    var rows = filterRecords(p, sc, false);
    rows.sort(function (a, b) {
      var ra = Object.prototype.hasOwnProperty.call(SEVERITY_RANK, a.quality_severity) ? SEVERITY_RANK[a.quality_severity] : 3;
      var rb = Object.prototype.hasOwnProperty.call(SEVERITY_RANK, b.quality_severity) ? SEVERITY_RANK[b.quality_severity] : 3;
      if (ra !== rb) return ra - rb;
      return compareByDateDesc(a, b);
    });

    var byJurist = new Map();
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var name = r.jurist_name || '(не вказано)';
      var entry = byJurist.get(name);
      if (!entry) {
        entry = { jurist_name: name, bureau: r.bureau || '', critical: 0, warning: 0, items: [] };
        byJurist.set(name, entry);
      } else if (!entry.bureau && r.bureau) {
        entry.bureau = r.bureau;
      }
      if (r.quality_severity === 'critical') entry.critical++;
      else if (r.quality_severity === 'warning') entry.warning++;
      entry.items.push(mapRecordForClient(r));
    }

    var summaryRows = Array.from(byJurist.values()).sort(function (a, b) {
      return (b.critical - a.critical) || (b.items.length - a.items.length) || a.jurist_name.localeCompare(b.jurist_name, 'uk');
    });
    return { summaryRows: summaryRows, totalOpen: rows.length };
  }

  async function exportBackupPayload() {
    await init();
    var records = [];
    recordsMap.forEach(function (r) { records.push(r); });
    return {
      schemaVersion: 1,
      app: 'PerevirkaKIAS',
      exportedAt: kyivNow().iso,
      recordsCount: records.length,
      importsCount: importsList.length,
      records: records,
      imports: importsList.slice()
    };
  }

  async function importBackupPayload(payload, mode) {
    await init();
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.records)) {
      throw new Error('Невірний формат файлу резервної копії JSON (відсутній масив records)');
    }
    var replace = mode === 'replace';
    if (replace) {
      await idbClearStore(STORE_RECORDS);
      await idbClearStore(STORE_IMPORTS);
      recordsMap.clear();
      importsList = [];
    }

    var validRecs = [];
    for (var i = 0; i < payload.records.length; i++) {
      var rec = payload.records[i];
      if (!rec || typeof rec !== 'object' || !rec.registration_number) continue;
      if (Array.isArray(rec.quality_flags)) {
        rec.quality_flags = rec.quality_flags.join(',');
      }
      if (!rec.search_text) rec.search_text = buildSearchText(rec);
      recordsMap.set(rec.registration_number, rec);
      validRecs.push(rec);
    }
    for (var ci = 0; ci < validRecs.length; ci += 500) {
      await idbPutMany(STORE_RECORDS, validRecs.slice(ci, ci + 500));
    }

    var validImps = [];
    if (Array.isArray(payload.imports)) {
      var existingImpIds = new Set(importsList.map(function (x) { return x.id; }));
      for (var j = 0; j < payload.imports.length; j++) {
        var imp = payload.imports[j];
        if (!imp || typeof imp !== 'object' || !imp.id) continue;
        validImps.push(imp);
        if (!existingImpIds.has(imp.id)) {
          importsList.push(imp);
          existingImpIds.add(imp.id);
        }
      }
      if (validImps.length) {
        await idbPutMany(STORE_IMPORTS, validImps);
      }
      importsList.sort(function (a, b) {
        return String(b.uploaded_at || '').localeCompare(String(a.uploaded_at || ''));
      });
    }

    await migrateStoredRecordsIfNeeded();
    return { ok: true, recordsCount: validRecs.length, importsCount: validImps.length };
  }

  async function clearAllData() {
    await init();
    await idbClearStore(STORE_RECORDS);
    await idbClearStore(STORE_IMPORTS);
    recordsMap.clear();
    importsList = [];
    return { ok: true };
  }

  global.KiasEngine = {
    init: init,
    getSummary: getSummary,
    getQuality: getQuality,
    getRecords: getRecords,
    importStart: importStart,
    importBatch: importBatch,
    importFinalize: importFinalize,
    updateReview: updateReview,
    getJuristsList: getJuristsList,
    getPerJuristIssues: getPerJuristIssues,
    exportBackupPayload: exportBackupPayload,
    importBackupPayload: importBackupPayload,
    clearAllData: clearAllData,
    normalizeKiasPersonName: normalizeKiasPersonName,
    evaluateKiasQuality: evaluateKiasQuality,
    isCentralOfficeBureau: isCentralOfficeBureau,
    isAllowedCentralOfficeRecord: isAllowedCentralOfficeRecord,
    CENTRAL_OFFICE_ALLOWED_JURISTS: CENTRAL_OFFICE_ALLOWED_JURISTS_DISPLAY.slice()
  };
})(window);

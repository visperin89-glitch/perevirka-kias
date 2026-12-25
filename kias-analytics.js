/**
 * Окрема аналітика та контроль якості КІАС (повністю ізольована від робочої бази Планера):
 * - Агрегації, динаміка по місяцях, рейтинг юристів та бюро
 * - Правила аудиту (Додаткові характеристики клієнта, Вид послуги КІАС, завислі стани, порожня суть, дублі)
 * - RBAC: керівник/В.о. бачить увесь відділ + майстер імпорту; юрист бачить виключно свої справи та помилки
 * - Щомісячний майстер імпорту CSV / JSON / XLSX із фільтрацією перед завантаженням і записом у локальну IndexedDB
 * - Автономний режим (GitHub Pages, без Cloudflare / бекенду)
 */
(function (global) {
  'use strict';

  var RULE_META = {
    char_not_specified: {
      code: 'char_not_specified',
      severity: 'critical',
      group: 'Додаткові характеристики клієнта',
      label: 'Порожня характеристика клієнта',
      desc: 'Поле «Додаткові характеристики клієнта» порожнє або «Не зазначено в КІАС».'
    },
    kias_service_empty: {
      code: 'kias_service_empty',
      severity: 'critical',
      group: 'Вид послуги КІАС',
      label: 'Порожній «Вид послуги КІАС» / «Невідомо»',
      desc: 'Не заповнено «Вид послуги КІАС» або «Вид послуги» = «Невідомо».'
    },
    kias_service_mismatch: {
      code: 'kias_service_mismatch',
      severity: 'critical',
      group: 'Вид послуги КІАС',
      label: 'Невідповідність «Виду послуги КІАС» і стану',
      desc: 'Конфлікт між полями «Вид послуги КІАС», «Вид послуги» та «Стан справи».'
    },
    stuck_pending_30d: {
      code: 'stuck_pending_30d',
      severity: 'critical',
      group: 'Стани справ та строки',
      label: 'Завислі проміжні стани (≥ 30 днів)',
      desc: 'Справа понад 30 днів у проміжному стані («Очікування документів», «Встановлення належності», «Наказ без призначення» тощо).'
    },
    kias_service_summary_conflict: {
      code: 'kias_service_summary_conflict',
      severity: 'warning',
      group: 'Вид послуги КІАС',
      label: 'Конфлікт «Виду послуги КІАС» і суті питання',
      desc: 'У «Надано БППД» суть звучить як представництво/складення процесуальних документів (або навпаки для БВПД).'
    },
    empty_summary: {
      code: 'empty_summary',
      severity: 'warning',
      group: 'Якість картки справи',
      label: 'Порожня або закоротка суть (< 15 симв.)',
      desc: 'Коротка суть питання порожня або менша за 15 символів, чи не вказано категорію питання.'
    },
    stuck_pending_14d: {
      code: 'stuck_pending_14d',
      severity: 'warning',
      group: 'Стани справ та строки',
      label: 'Завислі проміжні стани (14–29 днів)',
      desc: 'Справа 14–29 днів перебуває у проміжному стані.'
    },
    same_day_dup: {
      code: 'same_day_dup',
      severity: 'warning',
      group: 'Якість картки справи',
      label: 'Можливий дубль в один день',
      desc: 'Один і той самий клієнт зафіксований двічі чи більше в ту саму дату з однаковим видом послуги та однаковою суттю питання.'
    }
  };

  var REVIEW_STATUS_META = {
    '': { label: 'Не перевірено', cls: 'bg-light-surface-variant dark:bg-dark-surface-variant text-light-on-surface-variant dark:text-dark-on-surface-variant' },
    needs_fix: { label: 'Потребує виправлення', cls: 'bg-light-critical-container dark:bg-dark-critical-container text-light-on-critical-container dark:text-dark-on-critical-container' },
    fixed_waiting_sync: { label: 'Виправлено в КІАС (очікує файл)', cls: 'bg-light-warning-container dark:bg-dark-warning-container text-light-on-warning-container dark:text-dark-on-warning-container' },
    verified_ok: { label: 'Перевірено / ОК', cls: 'bg-light-safe-container dark:bg-dark-safe-container text-light-on-safe-container dark:text-dark-on-safe-container' }
  };

  var kiasState = {
    activeScopeKey: '',
    tab: '', // '' auto-picks: 'overview' for admin, 'quality' for regular jurist
    filters: {
      year: 'ALL',
      month: 'ALL',
      bureau: 'ALL',
      jurist: 'ALL',
      aidType: 'ALL',
      prelimType: 'ALL'
    },
    hideCentral: false,
    qualityRule: 'ALL_ISSUES',
    qualityReviewStatus: 'open',
    qualitySearch: '',
    qualityItems: [],
    qualityTotal: 0,
    qualityHasMore: false,
    qualityOffset: 0,
    qualityRuleCounts: {},
    qualityLoading: false,
    recordsSearch: '',
    recordsSeverity: 'ALL',
    recordsState: 'ALL',
    recordsCategory: 'ALL',
    recordsReviewStatus: 'ALL',
    recordsOnlyWritten: false,
    recordsOnlyRemote: false,
    recordsOnlyChanged: false,
    recordsItems: [],
    recordsTotal: 0,
    recordsTotalAll: 0,
    recordsHasMore: false,
    recordsOffset: 0,
    recordsLoading: false,
    recordsScrollLeft: 0,
    clientsSearch: '',
    clientsMinCases: 'ALL',
    clientsSort: 'cases',
    clientsOnlyIssues: false,
    clientsItems: [],
    clientsTotal: 0,
    clientsTotalAll: 0,
    clientsHasMore: false,
    clientsOffset: 0,
    clientsLoading: false,
    expandedClients: {},
    clientCasesCache: {},
    juristSort: 'total',
    juristOnlyActive: false,
    summaryData: null,
    filterOptions: null,
    imports: [],
    scope: 'own',
    ownJuristName: '',
    summaryLoading: false,
    summaryError: '',
    lastLoadedAt: 0
  };

  var searchTimers = { quality: null, records: null, clients: null };
  var recordsResizeObserver = null;
  var recordsWindowResizeHandler = null;

  function asArr(v) {
    return Array.isArray(v) ? v : [];
  }

  function normalizeNameLower(raw) {
    return String(raw || '').replace(/[’ʼ`]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function formatInt(n) {
    return Number(n || 0).toLocaleString('uk-UA');
  }

  function monthLabelUa(ym) {
    var s = String(ym || '');
    var months = ['Січ', 'Лют', 'Бер', 'Кві', 'Тра', 'Чер', 'Лип', 'Сер', 'Вер', 'Жов', 'Лис', 'Гру'];
    var m = /^(\d{4})-(\d{2})$/.exec(s);
    if (!m) return s;
    var idx = Number(m[2]) - 1;
    return (months[idx] || m[2]) + ' ' + m[1].slice(2);
  }

  function shortBureauName(b) {
    return String(b || '')
      .replace('Одеське бюро правової допомоги ', 'Бюро ')
      .replace('Одеське бюро правничої допомоги ', 'Бюро ')
      .replace(' бюро правової допомоги', '')
      .replace(' бюро правничої допомоги', '');
  }

  function severityBadgeHtml(sev, esc) {
    if (sev === 'critical') {
      return '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-label-sm font-label bg-light-critical-container dark:bg-dark-critical-container text-light-on-critical-container dark:text-dark-on-critical-container">Критично</span>';
    }
    if (sev === 'warning') {
      return '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-label-sm font-label bg-light-warning-container dark:bg-dark-warning-container text-light-on-warning-container dark:text-dark-on-warning-container">Попередження</span>';
    }
    if (sev === 'info') {
      return '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-label-sm font-label bg-light-primary-tint dark:bg-dark-primary-tint text-light-on-primary-tint dark:text-dark-on-primary-tint">Інфо</span>';
    }
    return '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-label-sm font-label bg-light-safe-container dark:bg-dark-safe-container text-light-on-safe-container dark:text-dark-on-safe-container">' + esc('ОК') + '</span>';
  }

  function buildQueryParams(extra) {
    var f = kiasState.filters;
    var params = {
      year: f.year || 'ALL',
      month: f.month || 'ALL',
      bureau: kiasState.hideCentral && f.bureau === 'ALL' ? '__NO_CENTRAL__' : (f.bureau || 'ALL'),
      jurist: f.jurist || 'ALL',
      aidType: f.aidType || 'ALL',
      prelimType: f.prelimType || 'ALL'
    };
    if (extra && typeof extra === 'object') {
      Object.keys(extra).forEach(function (k) { params[k] = extra[k]; });
    }
    return params;
  }

  function parseCsvText(text) {
    var src = String(text || '');
    if (src.charCodeAt(0) === 0xFEFF) src = src.slice(1);
    var firstNl = src.search(/\r?\n/);
    var headerSample = firstNl === -1 ? src : src.slice(0, firstNl);
    var commaCount = 0;
    var semiCount = 0;
    var hdrInQ = false;
    for (var hi = 0; hi < headerSample.length; hi++) {
      var hc = headerSample.charAt(hi);
      if (hc === '"') hdrInQ = !hdrInQ;
      else if (!hdrInQ) {
        if (hc === ',') commaCount++;
        else if (hc === ';') semiCount++;
      }
    }
    var delimiter = (semiCount > 0 && commaCount === 0) ? ';' : ',';
    var rows = [];
    var row = [];
    var cur = '';
    var inQuotes = false;
    for (var i = 0; i < src.length; i++) {
      var ch = src.charAt(i);
      if (inQuotes) {
        if (ch === '"') {
          if (i + 1 < src.length && src.charAt(i + 1) === '"') {
            cur += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          cur += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === delimiter) {
          row.push(cur);
          cur = '';
        } else if (ch === '\r') {
          if (i + 1 < src.length && src.charAt(i + 1) === '\n') i++;
          row.push(cur);
          rows.push(row);
          row = [];
          cur = '';
        } else if (ch === '\n') {
          row.push(cur);
          rows.push(row);
          row = [];
          cur = '';
        } else {
          cur += ch;
        }
      }
    }
    if (cur.length > 0 || row.length > 0) {
      row.push(cur);
      rows.push(row);
    }
    if (!rows.length) return [];
    var headers = rows[0].map(function (h) { return String(h || '').trim(); });
    var out = [];
    for (var r = 1; r < rows.length; r++) {
      var vals = rows[r];
      if (!vals || vals.length < 2) continue;
      var obj = {};
      for (var c = 0; c < headers.length; c++) {
        if (headers[c]) obj[headers[c]] = vals[c] !== undefined ? String(vals[c]).trim() : '';
      }
      if (obj['Номер справи'] || obj.registration_number) {
        out.push(obj);
      }
    }
    return out;
  }

  function excelDateOrIso(val) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      if (val > 1e11) {
        var dt = new Date(val);
        if (!isNaN(dt.getTime())) {
          return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit' }).format(dt);
        }
      }
      if (val > 25000 && val < 90000) {
        var utcMs = Math.round((val - 25569) * 86400 * 1000);
        var d2 = new Date(utcMs);
        if (!isNaN(d2.getTime())) return d2.toISOString().slice(0, 10);
      }
    }
    var s = String(val || '').trim();
    if (!s) return '';
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    var m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(s);
    if (m) return m[3] + '-' + m[2] + '-' + m[1];
    return '';
  }

  function normalizeParsedRow(raw) {
    var regNum = String(raw.registration_number || raw['Номер справи'] || '').trim();
    if (!regNum) return null;
    var regIso = excelDateOrIso(raw.registered_at !== undefined ? raw.registered_at : raw['Дата справи']);
    var linkRaw = String(raw.case_link_html || raw['Відкрити в КІАС'] || raw.kias_url || '').trim();
    var hrefMatch = /href\s*=\s*["']([^"']+)["']/i.exec(linkRaw);
    var kiasUrl = hrefMatch ? hrefMatch[1].trim() : linkRaw;
    var idMatch = /caseId=([0-9a-f-]{16,})/i.exec(kiasUrl);
    return {
      registered_at: regIso,
      record_year: regIso ? regIso.slice(0, 4) : '',
      registration_number: regNum,
      management: String(raw.management || raw['Управління'] || '').trim(),
      department: String(raw.department || raw['Відділ'] || '').trim(),
      bureau: String(raw.bureau || raw['Бюро'] || '').trim(),
      jurist_name: String(raw.jurist_name || raw['Юрист'] || '').trim(),
      client_characteristics: String(raw.client_characteristics || raw['Додаткові характеристики клієнта'] || '').trim(),
      client_full_name: String(raw.client_full_name || raw['ПІБ клієнта'] || '').trim(),
      question_category: String(raw.question_category || raw['Категорія питання'] || '').trim(),
      question_summary: String(raw.question_summary || raw['Коротка суть питання'] || '').trim(),
      preliminary_review_type: String(raw.preliminary_review_type_name || raw.preliminary_review_type || raw['Вид послуги КІАС'] || '').trim(),
      aid_type: String(raw.aid_type || raw['Вид послуги'] || '').trim(),
      case_state: String(raw.case_state || raw['Стан справи'] || '').trim(),
      written_file_url: String(
        raw.written_consultation_file_url ||
        raw.written_file_url ||
        raw['Файл письмової консультації'] ||
        raw['Посилання на письмову консультацію'] ||
        ''
      ).trim(),
      consultation_unit: String(raw.consultation_unit || raw['Дистанційний пункт доступу'] || '').trim(),
      kias_case_id: idMatch ? idMatch[1] : '',
      kias_url: kiasUrl
    };
  }

  function parseUploadedFile(file) {
    var name = String(file.name || '').toLowerCase();
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('Не вдалося прочитати файл')); };
      if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
        reader.onload = function (ev) {
          try {
            if (!global.XLSX) throw new Error('Бібліотека Excel (XLSX) не завантажена');
            var wb = global.XLSX.read(new Uint8Array(ev.target.result), { type: 'array' });
            var firstSheet = wb.SheetNames && wb.SheetNames[0];
            if (!firstSheet) throw new Error('У файлі Excel немає аркушів');
            var jsonRows = global.XLSX.utils.sheet_to_json(wb.Sheets[firstSheet], { defval: '' });
            var normalized = [];
            for (var i = 0; i < jsonRows.length; i++) {
              var nr = normalizeParsedRow(jsonRows[i]);
              if (nr) normalized.push(nr);
            }
            resolve(normalized);
          } catch (err) {
            reject(err);
          }
        };
        reader.readAsArrayBuffer(file);
        return;
      }

      reader.onload = function (ev) {
        try {
          var txt = String(ev.target.result || '');
          var rawList = [];
          if (name.endsWith('.json') || txt.trim().charAt(0) === '{' || txt.trim().charAt(0) === '[') {
            var parsed = JSON.parse(txt);
            if (Array.isArray(parsed)) rawList = parsed;
            else if (parsed && Array.isArray(parsed.result) && parsed.result[0] && Array.isArray(parsed.result[0].data)) {
              rawList = parsed.result[0].data;
            } else if (parsed && Array.isArray(parsed.data)) {
              rawList = parsed.data;
            } else {
              throw new Error('Невідома структура JSON файлу КІАС');
            }
          } else {
            rawList = parseCsvText(txt);
          }
          var normalized = [];
          for (var i = 0; i < rawList.length; i++) {
            var item = normalizeParsedRow(rawList[i]);
            if (item) normalized.push(item);
          }
          if (!normalized.length) throw new Error('У файлі не знайдено жодного запису з номером справи КІАС');
          resolve(normalized);
        } catch (err) {
          reject(err);
        }
      };
      reader.readAsText(file, 'utf-8');
    });
  }

  function openImportWizardModal(container, ctx) {
    if (!ctx.isAdmin || !ctx.isAdmin()) return;
    var esc = ctx.esc;
    var parsedRows = [];
    var filename = '';
    var selectedYears = {};
    var selectedBureaus = {};
    var selectedAids = {};
    var centralOnlyAllowed = true;
    var importMode = 'upsert';
    var isUploading = false;

    var modalHtml =
      '<div class="flex flex-col gap-gutter-md">' +
        '<div class="p-gutter-md rounded-lg border-2 border-dashed border-light-outline dark:border-dark-outline bg-light-surface-variant/30 dark:bg-dark-surface-variant/30 flex flex-col sm:flex-row sm:items-center justify-between gap-gutter-sm">' +
          '<div>' +
            '<p class="font-label text-label-lg text-light-on-surface dark:text-dark-on-surface">Оберіть офіційне вивантаження КІАС (.csv, .json або .xlsx)</p>' +
            '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Файл розбирається в браузері, а відфільтровані записи зберігаються у спільну хмарну базу (Cloudflare D1).</p>' +
          '</div>' +
          '<label class="inline-flex items-center gap-1.5 px-gutter-md py-2 rounded-md bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-md cursor-pointer shrink-0">' +
            '<span class="material-symbols-outlined text-[18px]">upload_file</span>' +
            '<span>Обрати файл</span>' +
            '<input id="kias-file-input" type="file" accept=".csv,.json,.xlsx,.xls" class="hidden" />' +
          '</label>' +
        '</div>' +
        '<div id="kias-import-config" class="hidden flex flex-col gap-gutter-md"></div>' +
        '<div id="kias-import-progress" class="hidden flex flex-col gap-gutter-xs p-gutter-md rounded-md border border-light-outline dark:border-dark-outline bg-light-surface-variant/40 dark:bg-dark-surface-variant/40"></div>' +
        '<div class="flex items-center justify-end gap-gutter-sm pt-2 border-t border-light-outline dark:border-dark-outline">' +
          '<button type="button" id="kias-import-cancel" class="px-gutter-md py-2 rounded border border-light-outline dark:border-dark-outline font-label text-label-md">Закрити</button>' +
          '<button type="button" id="kias-import-run" disabled class="inline-flex items-center gap-1.5 px-gutter-md py-2 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-md disabled:opacity-40">' +
            '<span class="material-symbols-outlined text-[18px]">cloud_upload</span>' +
            '<span id="kias-import-run-label">Завантажити в аналітику</span>' +
          '</button>' +
        '</div>' +
      '</div>';

    ctx.openModal('Оновлення бази аналітики КІАС', modalHtml, { maxWidthClass: 'max-w-3xl' });

    var fileInput = document.getElementById('kias-file-input');
    var configEl = document.getElementById('kias-import-config');
    var progressEl = document.getElementById('kias-import-progress');
    var runBtn = document.getElementById('kias-import-run');
    var runLabel = document.getElementById('kias-import-run-label');
    var cancelBtn = document.getElementById('kias-import-cancel');

    function isRowAllowedByCentralRule(r) {
      if (!centralOnlyAllowed) return true;
      if (global.KiasEngine && global.KiasEngine.isAllowedCentralOfficeRecord) {
        return global.KiasEngine.isAllowedCentralOfficeRecord(r.bureau, r.jurist_name);
      }
      var bur = String(r.bureau || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (bur !== 'центральний офіс') return true;
      var jur = normalizeNameLower(r.jurist_name);
      return jur === 'туровський ігор сергійович' || jur === 'пучкова інна василівна';
    }

    function isCentralOfficeRow(r) {
      if (global.KiasEngine && global.KiasEngine.isCentralOfficeBureau) {
        return global.KiasEngine.isCentralOfficeBureau(r.bureau);
      }
      return String(r.bureau || '').replace(/\s+/g, ' ').trim().toLowerCase() === 'центральний офіс';
    }

    function getFilteredRows() {
      return parsedRows.filter(function (r) {
        var yr = r.record_year || '(без року)';
        var bur = r.bureau || '(без бюро)';
        var aid = r.aid_type || 'Невідомо';
        if (!selectedYears[yr] || !selectedBureaus[bur] || !selectedAids[aid]) return false;
        return isRowAllowedByCentralRule(r);
      });
    }

    function updateCounter() {
      var matched = getFilteredRows().length;
      var summaryCountEl = document.getElementById('kias-import-match-count');
      if (summaryCountEl) summaryCountEl.textContent = formatInt(matched);
      if (runLabel) runLabel.textContent = 'Імпортувати (' + formatInt(matched) + ')';
      if (runBtn) runBtn.disabled = isUploading || matched === 0;
    }

    function buildFilterCheckboxes() {
      var yearCounts = {};
      var burCounts = {};
      var aidCounts = {};
      var centralTotalCount = 0;
      var centralAllowedCount = 0;
      parsedRows.forEach(function (r) {
        var yr = r.record_year || '(без року)';
        var bur = r.bureau || '(без бюро)';
        var aid = r.aid_type || 'Невідомо';
        yearCounts[yr] = (yearCounts[yr] || 0) + 1;
        burCounts[bur] = (burCounts[bur] || 0) + 1;
        aidCounts[aid] = (aidCounts[aid] || 0) + 1;
        if (isCentralOfficeRow(r)) {
          centralTotalCount++;
          var jurLower = normalizeNameLower(r.jurist_name);
          if (jurLower === 'туровський ігор сергійович' || jurLower === 'пучкова інна василівна') {
            centralAllowedCount++;
          }
        }
      });

      var yearsList = Object.keys(yearCounts).sort().reverse();
      var latestYear = yearsList[0] || '';
      selectedYears = {};
      yearsList.forEach(function (y) { selectedYears[y] = true; });

      var burList = Object.keys(burCounts).sort(function (a, b) { return burCounts[b] - burCounts[a]; });
      selectedBureaus = {};
      burList.forEach(function (b) { selectedBureaus[b] = true; });

      var aidList = Object.keys(aidCounts).sort(function (a, b) { return aidCounts[b] - aidCounts[a]; });
      selectedAids = {};
      aidList.forEach(function (a) { selectedAids[a] = true; });

      var html =
        '<div class="flex flex-wrap items-center justify-between gap-2 p-gutter-sm rounded-md bg-light-primary-tint/50 dark:bg-dark-primary-tint/30 border border-light-outline dark:border-dark-outline">' +
          '<div class="font-label text-label-md text-light-on-surface dark:text-dark-on-surface">Файл: <strong>' + esc(filename) + '</strong> · знайдено <strong>' + formatInt(parsedRows.length) + '</strong> записів</div>' +
          '<div class="font-label text-label-md text-light-primary dark:text-dark-primary">До імпорту: <strong id="kias-import-match-count">0</strong> із ' + formatInt(parsedRows.length) + '</div>' +
        '</div>' +

        '<div class="grid grid-cols-1 md:grid-cols-2 gap-gutter-md">' +
          '<div class="p-gutter-sm rounded-md border border-light-outline dark:border-dark-outline">' +
            '<div class="flex items-center justify-between mb-2">' +
              '<span class="font-label text-label-md font-semibold">Фільтр за роками</span>' +
              '<div class="flex gap-2">' +
                '<button type="button" id="kias-imp-years-all" class="font-label text-label-sm text-light-primary dark:text-dark-primary hover:underline">Усі</button>' +
                '<button type="button" id="kias-imp-years-last" class="font-label text-label-sm text-light-primary dark:text-dark-primary hover:underline">Лише ' + esc(latestYear) + '</button>' +
              '</div>' +
            '</div>' +
            '<div class="flex flex-wrap gap-2 max-h-36 overflow-y-auto">' +
              yearsList.map(function (y) {
                return '<label class="inline-flex items-center gap-1.5 px-2 py-1 rounded border border-light-outline dark:border-dark-outline font-label text-label-sm cursor-pointer">' +
                  '<input type="checkbox" class="kias-imp-year-cb rounded" value="' + esc(y) + '"' + (selectedYears[y] ? ' checked' : '') + ' />' +
                  '<span>' + esc(y) + ' (' + formatInt(yearCounts[y]) + ')</span>' +
                '</label>';
              }).join('') +
            '</div>' +
          '</div>' +

          '<div class="p-gutter-sm rounded-md border border-light-outline dark:border-dark-outline">' +
            '<span class="block font-label text-label-md font-semibold mb-2">Вид послуги та режим оновлення</span>' +
            '<div class="flex flex-wrap gap-2 mb-3">' +
              aidList.map(function (a) {
                return '<label class="inline-flex items-center gap-1.5 px-2 py-1 rounded border border-light-outline dark:border-dark-outline font-label text-label-sm cursor-pointer">' +
                  '<input type="checkbox" class="kias-imp-aid-cb rounded" value="' + esc(a) + '" checked />' +
                  '<span>' + esc(a) + ' (' + formatInt(aidCounts[a]) + ')</span>' +
                '</label>';
              }).join('') +
            '</div>' +
            '<div class="flex flex-col gap-1 pt-2 border-t border-light-outline dark:border-dark-outline">' +
              '<label class="inline-flex items-center gap-2 font-label text-label-sm cursor-pointer">' +
                '<input type="radio" name="kias-imp-mode" value="upsert" checked />' +
                '<span>Оновити та додати нові (відмітки перевірки збережуться)</span>' +
              '</label>' +
              '<label class="inline-flex items-center gap-2 font-label text-label-sm cursor-pointer text-light-critical dark:text-dark-critical">' +
                '<input type="radio" name="kias-imp-mode" value="replace" />' +
                '<span>Повна заміна таблиці КІАС (очистити старі дані)</span>' +
              '</label>' +
            '</div>' +
          '</div>' +
        '</div>' +

        '<div class="p-gutter-sm rounded-md border border-light-outline dark:border-dark-outline">' +
          '<div class="flex items-center justify-between mb-2">' +
            '<span class="font-label text-label-md font-semibold">Фільтр за підрозділом / бюро</span>' +
            '<div class="flex gap-2">' +
              '<button type="button" id="kias-imp-bur-all" class="font-label text-label-sm text-light-primary dark:text-dark-primary hover:underline">Усі</button>' +
              '<button type="button" id="kias-imp-bur-nocentral" class="font-label text-label-sm text-light-primary dark:text-dark-primary hover:underline">Без Центрального офісу</button>' +
            '</div>' +
          '</div>' +
          (centralTotalCount > 0
            ? '<label class="flex items-start gap-2 mb-2 p-2 rounded border border-light-primary/40 bg-light-primary-tint/40 dark:bg-dark-primary-tint/20 font-label text-label-sm cursor-pointer">' +
                '<input type="checkbox" id="kias-imp-central-allowed" class="rounded mt-0.5 shrink-0"' + (centralOnlyAllowed ? ' checked' : '') + ' />' +
                '<span>З «Центрального офісу» брати лише: <strong>Туровський Ігор Сергійович</strong> та <strong>Пучкова Інна Василівна</strong> (<span id="kias-imp-central-cnt" class="tabular-nums">' + formatInt(centralAllowedCount) + ' із ' + formatInt(centralTotalCount) + '</span>)</span>' +
              '</label>'
            : '') +
          '<div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-44 overflow-y-auto">' +
            burList.map(function (b) {
              return '<label class="flex items-center gap-1.5 px-2 py-1 rounded border border-light-outline dark:border-dark-outline font-label text-label-sm cursor-pointer">' +
                '<input type="checkbox" class="kias-imp-bur-cb rounded shrink-0" value="' + esc(b) + '" checked />' +
                '<span class="truncate">' + esc(b) + '</span>' +
                '<span class="ml-auto text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums shrink-0">' + formatInt(burCounts[b]) + '</span>' +
              '</label>';
            }).join('') +
          '</div>' +
        '</div>';

      configEl.innerHTML = html;
      configEl.classList.remove('hidden');

      configEl.querySelectorAll('.kias-imp-year-cb').forEach(function (cb) {
        cb.addEventListener('change', function () { selectedYears[cb.value] = cb.checked; updateCounter(); });
      });
      configEl.querySelectorAll('.kias-imp-bur-cb').forEach(function (cb) {
        cb.addEventListener('change', function () { selectedBureaus[cb.value] = cb.checked; updateCounter(); });
      });
      configEl.querySelectorAll('.kias-imp-aid-cb').forEach(function (cb) {
        cb.addEventListener('change', function () { selectedAids[cb.value] = cb.checked; updateCounter(); });
      });
      configEl.querySelectorAll('input[name="kias-imp-mode"]').forEach(function (rb) {
        rb.addEventListener('change', function () { if (rb.checked) importMode = rb.value; });
      });

      var btnYAll = document.getElementById('kias-imp-years-all');
      if (btnYAll) btnYAll.addEventListener('click', function () {
        configEl.querySelectorAll('.kias-imp-year-cb').forEach(function (cb) { cb.checked = true; selectedYears[cb.value] = true; });
        updateCounter();
      });
      var btnYLast = document.getElementById('kias-imp-years-last');
      if (btnYLast) btnYLast.addEventListener('click', function () {
        configEl.querySelectorAll('.kias-imp-year-cb').forEach(function (cb) {
          var keep = (cb.value === latestYear);
          cb.checked = keep;
          selectedYears[cb.value] = keep;
        });
        updateCounter();
      });
      var btnBAll = document.getElementById('kias-imp-bur-all');
      if (btnBAll) btnBAll.addEventListener('click', function () {
        configEl.querySelectorAll('.kias-imp-bur-cb').forEach(function (cb) { cb.checked = true; selectedBureaus[cb.value] = true; });
        updateCounter();
      });
      var btnBNoCentral = document.getElementById('kias-imp-bur-nocentral');
      if (btnBNoCentral) btnBNoCentral.addEventListener('click', function () {
        configEl.querySelectorAll('.kias-imp-bur-cb').forEach(function (cb) {
          var keep = (cb.value !== 'Центральний офіс');
          cb.checked = keep;
          selectedBureaus[cb.value] = keep;
        });
        updateCounter();
      });

      var centralAllowedCb = document.getElementById('kias-imp-central-allowed');
      if (centralAllowedCb) centralAllowedCb.addEventListener('change', function () {
        centralOnlyAllowed = centralAllowedCb.checked;
        updateCounter();
      });

      updateCounter();
    }

    if (fileInput) {
      fileInput.addEventListener('change', function () {
        var f = fileInput.files && fileInput.files[0];
        if (!f) return;
        filename = f.name || 'kias_export';
        configEl.classList.remove('hidden');
        configEl.innerHTML = '<p class="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant">Розбір файлу «' + esc(filename) + '»...</p>';
        runBtn.disabled = true;
        parseUploadedFile(f).then(function (rows) {
          parsedRows = rows;
          buildFilterCheckboxes();
        }).catch(function (err) {
          parsedRows = [];
          configEl.innerHTML = '<p class="font-body text-body-md text-light-critical dark:text-dark-critical">' + esc(err && err.message ? err.message : String(err)) + '</p>';
        });
      });
    }

    if (cancelBtn) {
      cancelBtn.addEventListener('click', function () {
        if (!isUploading) ctx.closeModal();
      });
    }

    if (runBtn) {
      runBtn.addEventListener('click', async function () {
        if (isUploading) return;
        var rowsToSend = getFilteredRows();
        if (!rowsToSend.length) return;
        isUploading = true;
        runBtn.disabled = true;
        if (cancelBtn) cancelBtn.disabled = true;
        progressEl.classList.remove('hidden');

        var totalToSend = rowsToSend.length;
        var processed = 0;
        var insertedTotal = 0;
        var updatedTotal = 0;
        var unchangedTotal = 0;
        var fixedTotal = 0;
        var periodFrom = '';
        var periodTo = '';
        for (var pi = 0; pi < rowsToSend.length; pi++) {
          var rd = rowsToSend[pi].registered_at || '';
          if (rd) {
            if (!periodFrom || rd < periodFrom) periodFrom = rd;
            if (!periodTo || rd > periodTo) periodTo = rd;
          }
        }

        function renderProg(statusText) {
          var pct = totalToSend ? Math.min(100, Math.round((processed / totalToSend) * 100)) : 0;
          progressEl.innerHTML =
            '<div class="flex items-center justify-between font-label text-label-md">' +
              '<span>' + esc(statusText) + '</span>' +
              '<span class="tabular-nums font-semibold">' + formatInt(processed) + ' / ' + formatInt(totalToSend) + ' (' + pct + '%)</span>' +
            '</div>' +
            '<div class="w-full h-2.5 rounded-full bg-light-outline/40 dark:bg-dark-outline/40 overflow-hidden">' +
              '<div class="h-full bg-light-primary dark:bg-dark-primary transition-all duration-150" style="width:' + pct + '%"></div>' +
            '</div>' +
            '<div class="flex flex-wrap gap-3 font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">' +
              '<span>Додано: <strong>' + formatInt(insertedTotal) + '</strong></span>' +
              '<span>Оновлено: <strong>' + formatInt(updatedTotal) + '</strong></span>' +
              (unchangedTotal ? '<span>Без змін: <strong>' + formatInt(unchangedTotal) + '</strong></span>' : '') +
              '<span>Виправлено зауважень: <strong class="text-light-safe dark:text-dark-safe">' + formatInt(fixedTotal) + '</strong></span>' +
            '</div>';
        }

        try {
          renderProg('Створення сесії імпорту...');
          var startRes = await ctx.apiPostJson('/kias/import/start', {
            filename: filename,
            importMode: importMode,
            totalRows: totalToSend,
            filters: {
              years: Object.keys(selectedYears).filter(function (k) { return selectedYears[k]; }),
              bureausExcluded: Object.keys(selectedBureaus).filter(function (k) { return !selectedBureaus[k]; }),
              aidTypes: Object.keys(selectedAids).filter(function (k) { return selectedAids[k]; }),
              centralOnlyAllowed: centralOnlyAllowed
            }
          });
          var importId = startRes.importId;
          var isCloud = ctx.getApiBase && ctx.getApiBase() !== 'local-indexeddb';
          var chunkSize = isCloud ? 150 : 500;
          for (var i = 0; i < totalToSend; i += chunkSize) {
            var slice = rowsToSend.slice(i, i + chunkSize);
            renderProg(isCloud ? 'Збереження пакету в хмарну базу (Cloudflare D1)...' : 'Збереження пакету в локальну базу (IndexedDB)...');
            var bRes = await ctx.apiPostJson('/kias/import/batch', { importId: importId, rows: slice, centralOnlyAllowed: centralOnlyAllowed });
            processed += Number(bRes.processed || slice.length);
            insertedTotal += Number(bRes.insertedCount || 0);
            updatedTotal += Number(bRes.updatedCount || 0);
            unchangedTotal += Number(bRes.unchangedCount || 0);
            fixedTotal += Number(bRes.fixedIssuesCount || 0);
            renderProg('Завантаження триває...');
            await new Promise(function (resolve) { setTimeout(resolve, 0); });
          }
          renderProg('Перевірка дублів та фіналізація...');
          var finRes = await ctx.apiPostJson('/kias/import/finalize', {
            importId: importId,
            totalRows: totalToSend,
            insertedCount: insertedTotal,
            updatedCount: updatedTotal,
            fixedIssuesCount: fixedTotal,
            periodFrom: periodFrom,
            periodTo: periodTo
          });
          renderProg('Імпорт успішно завершено!');
          ctx.showToast(
            'Імпорт КІАС завершено: додано ' + insertedTotal + ', оновлено ' + updatedTotal +
            (unchangedTotal ? (', без змін ' + unchangedTotal) : '') +
            (fixedTotal ? (', виправлено ' + fixedTotal) : '') +
            (finRes && finRes.sameDayDupRows ? (', знайдено дублів у день: ' + finRes.sameDayDupRows) : ''),
            'success'
          );
          if (kiasState.filters.year !== 'ALL') {
            var importedYears = Object.keys(selectedYears).filter(function (k) { return selectedYears[k]; });
            if (importedYears.length === 1) kiasState.filters.year = importedYears[0];
          }
          isUploading = false;
          if (cancelBtn) cancelBtn.disabled = false;
          if (ctx.onDataChanged) ctx.onDataChanged();
          setTimeout(function () {
            ctx.closeModal();
            loadAllAndRender(container, ctx);
          }, 500);
        } catch (err) {
          isUploading = false;
          if (cancelBtn) cancelBtn.disabled = false;
          runBtn.disabled = false;
          renderProg('Помилка: ' + (err && err.message ? err.message : String(err)));
          ctx.showToast('Помилка імпорту КІАС: ' + (err && err.message ? err.message : String(err)), 'error');
        }
      });
    }
  }

  async function exportToExcel(mode, ctx) {
    if (!global.XLSX) {
      ctx.showToast('Бібліотека Excel (XLSX) ще завантажується', 'warning');
      return;
    }
    try {
      ctx.showToast('Підготовка Excel-експорту...', 'info');
      var allItems = [];
      var offset = 0;
      var pageSize = 200;
      var maxRows = 100000;
      while (allItems.length < maxRows) {
        var subPath = mode === 'quality' ? '/kias/quality' : (mode === 'clients' ? '/kias/clients' : '/kias/records');
        var extra = mode === 'quality'
          ? {
              rule: kiasState.qualityRule || 'ALL_ISSUES',
              reviewStatus: kiasState.qualityReviewStatus || 'ALL',
              q: kiasState.qualitySearch || '',
              limit: pageSize,
              offset: offset
            }
          : (mode === 'clients'
            ? {
                minCases: kiasState.clientsMinCases !== 'ALL' ? kiasState.clientsMinCases : '',
                sort: kiasState.clientsSort || 'cases',
                onlyIssues: kiasState.clientsOnlyIssues ? '1' : '',
                q: kiasState.clientsSearch || '',
                limit: pageSize,
                offset: offset
              }
            : {
                severity: kiasState.recordsSeverity || 'ALL',
                state: kiasState.recordsState || 'ALL',
                category: kiasState.recordsCategory || 'ALL',
                reviewStatus: kiasState.recordsReviewStatus || 'ALL',
                onlyWritten: kiasState.recordsOnlyWritten ? '1' : '',
                onlyRemote: kiasState.recordsOnlyRemote ? '1' : '',
                onlyChanged: kiasState.recordsOnlyChanged ? '1' : '',
                q: kiasState.recordsSearch || '',
                limit: pageSize,
                offset: offset
              });
        var res = await ctx.apiGetJson(subPath, buildQueryParams(extra));
        var page = res.items || [];
        allItems = allItems.concat(page);
        if (!res.hasMore || !page.length) break;
        offset += page.length;
      }

      if (!allItems.length) {
        ctx.showToast('Немає записів за поточними фільтрами для експорту', 'warning');
        return;
      }

      var sheetRows;
      var sheetName = 'KIAS_Audit';
      if (mode === 'clients') {
        sheetName = 'KIAS_Clients';
        sheetRows = allItems.map(function (c) {
          return {
            'ПІБ клієнта': c.client_full_name,
            'Усього справ': c.cases_count,
            'БППД': c.bppd_count,
            'БВПД': c.bvpd_count,
            'Письмових': c.written_count,
            'Помилок (крит./попередж.)': c.issues_count,
            'Перше звернення': c.first_date,
            'Останнє звернення': c.last_date,
            'Додаткові характеристики': c.client_characteristics,
            'Бюро': asArr(c.bureaus).join('; '),
            'Юристи': asArr(c.jurists).join('; ')
          };
        });
      } else {
        sheetRows = allItems.map(function (r) {
          var flagsLabels = (r.quality_flags || []).map(function (fl) {
            return (RULE_META[fl] && RULE_META[fl].label) || fl;
          }).join('; ');
          var revObj = REVIEW_STATUS_META[r.review_status || ''] || REVIEW_STATUS_META[''];
          return {
            'Дата справи': r.registered_at,
            'Номер справи': r.registration_number,
            'Бюро': r.bureau,
            'Юрист': r.jurist_name,
            'Додаткові характеристики клієнта': r.client_characteristics,
            'ПІБ клієнта': r.client_full_name,
            'Категорія питання': r.question_category,
            'Коротка суть питання': r.question_summary,
            'Вид послуги КІАС': r.preliminary_review_type,
            'Вид послуги': r.aid_type,
            'Стан справи': r.case_state,
            'Файл письмової консультації': r.written_file_url || r.written_note || (r.is_written ? 'Письмова' : ''),
            'Дистанційний пункт доступу': r.consultation_unit,
            'Відкрити в КІАС': r.kias_url,
            'Рівень зауваження': r.quality_severity,
            'Виявлені помилки': flagsLabels,
            'Статус перевірки': revObj.label,
            'Коментар перевірки': r.review_note
          };
        });
      }

      var ws = global.XLSX.utils.json_to_sheet(sheetRows);
      var wb = global.XLSX.utils.book_new();
      global.XLSX.utils.book_append_sheet(wb, ws, sheetName);
      var todayStr = new Date().toISOString().slice(0, 10);
      var filePrefix = mode === 'quality' ? 'audit_' : (mode === 'clients' ? 'clients_' : 'records_');
      global.XLSX.writeFile(wb, 'kias_' + filePrefix + todayStr + '.xlsx');
      ctx.showToast('Експортовано рядків: ' + sheetRows.length, 'success');
    } catch (err) {
      ctx.showToast('Помилка експорту: ' + (err && err.message ? err.message : String(err)), 'error');
    }
  }

  function renderFilterBar(isAdm, esc) {
    var opts = kiasState.filterOptions || {};
    var years = asArr(opts.years);
    var bureaus = asArr(opts.bureaus);
    var prelimTypes = asArr(opts.prelimTypes);
    var jurists = asArr(opts.jurists);

    var html =
      '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline flex flex-wrap items-end gap-gutter-sm">' +
        '<label class="flex flex-col gap-1 font-label text-label-sm min-w-[100px]">Рік' +
          '<select id="kias-flt-year" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm">' +
            '<option value="ALL">Усі роки</option>' +
            years.map(function (y) {
              return '<option value="' + esc(y) + '"' + (kiasState.filters.year === y ? ' selected' : '') + '>' + esc(y) + '</option>';
            }).join('') +
          '</select>' +
        '</label>' +
        '<label class="flex flex-col gap-1 font-label text-label-sm min-w-[125px]">Місяць' +
          '<select id="kias-flt-month" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm">' +
            '<option value="ALL">Усі місяці</option>' +
            ['01','02','03','04','05','06','07','08','09','10','11','12'].map(function (m) {
              return '<option value="' + m + '"' + (kiasState.filters.month === m ? ' selected' : '') + '>' + esc(monthLabelUa('2026-' + m).replace(' 26', '')) + ' (' + m + ')</option>';
            }).join('') +
          '</select>' +
        '</label>' +
        '<label class="flex flex-col gap-1 font-label text-label-sm min-w-[130px]">Вид допомоги' +
          '<select id="kias-flt-aid" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm">' +
            '<option value="ALL">Усі види</option>' +
            '<option value="БВПД"' + (kiasState.filters.aidType === 'БВПД' ? ' selected' : '') + '>БВПД</option>' +
            '<option value="БППД"' + (kiasState.filters.aidType === 'БППД' ? ' selected' : '') + '>БППД</option>' +
            '<option value="Невідомо"' + (kiasState.filters.aidType === 'Невідомо' ? ' selected' : '') + '>Невідомо</option>' +
          '</select>' +
        '</label>' +
        '<label class="flex flex-col gap-1 font-label text-label-sm min-w-[200px] max-w-[260px]">Вид послуги КІАС' +
          '<select id="kias-flt-prelim" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm">' +
            '<option value="ALL">Усі значення</option>' +
            '<option value="__EMPTY__"' + (kiasState.filters.prelimType === '__EMPTY__' ? ' selected' : '') + '>(порожньо в КІАС)</option>' +
            prelimTypes.filter(Boolean).map(function (p) {
              return '<option value="' + esc(p) + '"' + (kiasState.filters.prelimType === p ? ' selected' : '') + '>' + esc(p) + '</option>';
            }).join('') +
          '</select>' +
        '</label>';

    if (isAdm) {
      html +=
        '<label class="flex flex-col gap-1 font-label text-label-sm min-w-[200px] max-w-[260px]">Бюро / підрозділ' +
          '<select id="kias-flt-bureau" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm">' +
            '<option value="ALL">Усі підрозділи</option>' +
            bureaus.map(function (b) {
              return '<option value="' + esc(b) + '"' + (kiasState.filters.bureau === b ? ' selected' : '') + '>' + esc(shortBureauName(b)) + '</option>';
            }).join('') +
          '</select>' +
        '</label>' +
        '<label class="flex flex-col gap-1 font-label text-label-sm min-w-[190px] max-w-[250px]">Юрист (КІАС)' +
          '<select id="kias-flt-jurist" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm">' +
            '<option value="ALL">Усі юристи</option>' +
            jurists.map(function (j) {
              return '<option value="' + esc(j) + '"' + (normalizeNameLower(kiasState.filters.jurist) === normalizeNameLower(j) ? ' selected' : '') + '>' + esc(j) + '</option>';
            }).join('') +
          '</select>' +
        '</label>' +
        '<button type="button" id="kias-toggle-nocentral" class="px-3 py-1.5 rounded border font-label text-label-sm transition-colors ' +
          (kiasState.hideCentral
            ? 'bg-light-primary-tint dark:bg-dark-primary-tint border-light-primary text-light-on-primary-tint dark:text-dark-on-primary-tint'
            : 'border-light-outline dark:border-dark-outline text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-variant dark:hover:bg-dark-surface-variant') +
          '">Без Центрального офісу</button>';
    }

    html +=
        '<button type="button" id="kias-flt-reset" class="ml-auto px-3 py-1.5 rounded border border-light-outline dark:border-dark-outline font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-variant dark:hover:bg-dark-surface-variant">Скинути</button>' +
      '</div>';

    return html;
  }

  function renderOverviewTab(isAdm, esc) {
    var s = kiasState.summaryData;
    if (!s) {
      return '<div class="p-gutter-lg rounded-lg border border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface text-center font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant">Завантаження аналітики КІАС...</div>';
    }
    if (!s.total && kiasState.imports.length === 0) {
      return '<div class="p-gutter-xl rounded-lg border border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface flex flex-col items-center gap-gutter-sm text-center">' +
        '<span class="material-symbols-outlined text-[42px] text-light-on-surface-variant dark:text-dark-on-surface-variant">analytics</span>' +
        '<h3 class="font-heading text-title-md">База аналітики КІАС поки порожня</h3>' +
        '<p class="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant max-w-xl">' +
          (isAdm
            ? 'Натисніть кнопку «Оновити дані КІАС» зверху, щоб завантажити CSV, JSON або Excel-вивантаження з КІАС.'
            : 'Адміністратор ще не завантажив вивантаження з КІАС. Щойно дані буде завантажено, тут з’являться ваші показники та перелік справ для виправлення.') +
        '</p>' +
      '</div>';
    }

    var bvpdPct = s.total ? Math.round((s.bvpd / s.total) * 100) : 0;
    var refusalPct = s.bvpd ? ((s.refusals / s.bvpd) * 100).toFixed(1) : '0.0';
    var openIssues = Number(s.openIssuesCount || 0);

    var html = '';

    // Alert banner for open issues
    if (s.criticalCount + s.warningCount > 0) {
      html +=
        '<div class="p-gutter-md rounded-lg border border-light-critical/40 dark:border-dark-critical/40 bg-light-critical-container/60 dark:bg-dark-critical-container/40 flex flex-wrap items-center justify-between gap-gutter-sm">' +
          '<div class="flex items-start gap-gutter-sm">' +
            '<span class="material-symbols-outlined text-[24px] text-light-on-critical-container dark:text-dark-on-critical-container">rule_folder</span>' +
            '<div>' +
              '<p class="font-label text-label-lg text-light-on-critical-container dark:text-dark-on-critical-container">Контроль якості КІАС: критичних — ' + formatInt(s.criticalCount) + ', попереджень — ' + formatInt(s.warningCount) + ' (відкритих до виправлення: ' + formatInt(openIssues) + ')</p>' +
              '<p class="font-body text-body-sm text-light-on-critical-container/90 dark:text-dark-on-critical-container/90">Перевірка полів «Додаткові характеристики клієнта», «Вид послуги КІАС», завислих станів та дублів. Очікує наступного імпорту після виправлення: ' + formatInt(s.fixedWaitingCount) + '.</p>' +
            '</div>' +
          '</div>' +
          '<button type="button" id="kias-jump-quality" class="px-gutter-md py-2 rounded bg-light-critical dark:bg-dark-critical text-white font-label text-label-md shrink-0">Перейти до виправлення →</button>' +
        '</div>';
    }

    // KPI Cards
    html +=
      '<div class="grid grid-cols-2 lg:grid-cols-6 gap-gutter-sm">' +
        '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline">' +
          '<p class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Усього в КІАС</p>' +
          '<p class="font-heading text-headline-sm tabular-nums mt-1">' + formatInt(s.total) + '</p>' +
          '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Клієнтів: ' + formatInt(s.uniqueClients) + '</p>' +
        '</div>' +
        '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline">' +
          '<p class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">БППД (консультації)</p>' +
          '<p class="font-heading text-headline-sm tabular-nums mt-1 text-light-primary dark:text-dark-primary">' + formatInt(s.bppd) + '</p>' +
          '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Письмових: ' + formatInt(s.writtenCount) + '</p>' +
        '</div>' +
        '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline">' +
          '<p class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">БВПД (справи)</p>' +
          '<p class="font-heading text-headline-sm tabular-nums mt-1 text-light-safe dark:text-dark-safe">' + formatInt(s.bvpd) + '</p>' +
          '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Частка: ' + bvpdPct + '%</p>' +
        '</div>' +
        '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline">' +
          '<p class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Відмови БВПД</p>' +
          '<p class="font-heading text-headline-sm tabular-nums mt-1">' + formatInt(s.refusals) + '</p>' +
          '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">' + refusalPct + '% від БВПД</p>' +
        '</div>' +
        '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline">' +
          '<p class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Дистанційні пункти</p>' +
          '<p class="font-heading text-headline-sm tabular-nums mt-1">' + formatInt(s.remoteCount) + '</p>' +
          '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Зміни стану: ' + formatInt(s.changedCount) + '</p>' +
        '</div>' +
        '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline">' +
          '<p class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Помилки в КІАС</p>' +
          '<p class="font-heading text-headline-sm tabular-nums mt-1 text-light-critical dark:text-dark-critical">' + formatInt(s.criticalCount + s.warningCount) + '</p>' +
          '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Крит.: ' + formatInt(s.criticalCount) + ' · Попередж.: ' + formatInt(s.warningCount) + '</p>' +
        '</div>' +
      '</div>';

    // Monthly bar chart
    var byMonth = asArr(s.byMonth).slice(-18);
    var maxM = 1;
    byMonth.forEach(function (m) { if (Number(m.total) > maxM) maxM = Number(m.total); });
    html +=
      '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline">' +
        '<div class="flex flex-wrap items-center justify-between gap-2 mb-3">' +
          '<h3 class="font-heading text-title-md">Помісячна динаміка звернень у КІАС</h3>' +
          '<div class="flex items-center gap-3 font-label text-label-sm">' +
            '<span class="inline-flex items-center gap-1"><span class="w-3 h-3 rounded-sm bg-light-primary dark:bg-dark-primary inline-block"></span>БППД</span>' +
            '<span class="inline-flex items-center gap-1"><span class="w-3 h-3 rounded-sm bg-light-safe dark:bg-dark-safe inline-block"></span>БВПД</span>' +
          '</div>' +
        '</div>' +
        (byMonth.length
          ? '<div class="grid gap-2 items-end pt-4 pb-1 overflow-x-auto" style="grid-template-columns: repeat(' + byMonth.length + ', minmax(46px, 1fr)); min-height: 180px;">' +
              byMonth.map(function (m) {
                var tot = Number(m.total) || 0;
                var bv = Number(m.bvpd) || 0;
                var bp = Number(m.bppd) || 0;
                var bvH = Math.max(bv ? 4 : 0, Math.round((bv / maxM) * 120));
                var bpH = Math.max(bp ? 4 : 0, Math.round((bp / maxM) * 120));
                return '<div class="flex flex-col items-center gap-1" title="' + esc(m.month) + ': Усього ' + tot + ' (БППД ' + bp + ', БВПД ' + bv + ', помилок ' + (m.issues || 0) + ')">' +
                  '<span class="font-label text-label-sm tabular-nums">' + formatInt(tot) + '</span>' +
                  '<div class="w-7 flex flex-col justify-end rounded-t overflow-hidden bg-light-surface-variant/30 dark:bg-dark-surface-variant/30" style="height:126px">' +
                    '<div class="w-full bg-light-primary dark:bg-dark-primary" style="height:' + bpH + 'px"></div>' +
                    '<div class="w-full bg-light-safe dark:bg-dark-safe" style="height:' + bvH + 'px"></div>' +
                  '</div>' +
                  '<span class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant whitespace-nowrap">' + esc(monthLabelUa(m.month)) + '</span>' +
                '</div>';
              }).join('') +
            '</div>'
          : '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Немає даних за обраний період</p>') +
      '</div>';

    // Grid of breakdowns
    var totalForPct = Math.max(1, Number(s.total) || 1);
    html += '<div class="grid grid-cols-1 lg:grid-cols-2 gap-gutter-md">';

    // 1. Вид послуги КІАС + Стан справи
    html +=
      '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline flex flex-col gap-gutter-sm">' +
        '<h3 class="font-heading text-title-md">Вид послуги КІАС та стани справ</h3>' +
        '<div class="flex flex-col gap-1.5">' +
          '<p class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant uppercase">Вид послуги КІАС ↔ Вид послуги</p>' +
          asArr(s.byPrelim).map(function (p) {
            var isErr = !p.prelim || !p.aid_type || p.aid_type === 'Невідомо' ||
              (p.prelim === 'Надано БППД' && p.aid_type !== 'БППД') ||
              (p.prelim === 'Прийнято заяву про надання БВПД' && p.aid_type !== 'БВПД');
            return '<div class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded border ' +
              (isErr ? 'border-light-critical/50 bg-light-critical-container/40 dark:bg-dark-critical-container/30' : 'border-light-outline/60 dark:border-dark-outline/60') + '">' +
              '<span class="font-body text-body-sm truncate">' + esc(p.prelim || '(порожньо)') + ' · <strong>' + esc(p.aid_type || 'Невідомо') + '</strong></span>' +
              '<span class="font-label text-label-md tabular-nums shrink-0">' + formatInt(p.cnt) + '</span>' +
            '</div>';
          }).join('') +
        '</div>' +
        '<div class="flex flex-col gap-1.5 pt-2 border-t border-light-outline dark:border-dark-outline">' +
          '<p class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant uppercase">Стан справи в КІАС</p>' +
          asArr(s.byState).map(function (st) {
            var pct = Math.max(2, Math.round((Number(st.cnt) / totalForPct) * 100));
            return '<div class="flex flex-col gap-0.5">' +
              '<div class="flex justify-between gap-2 font-body text-body-sm">' +
                '<span class="truncate">' + esc(st.case_state || '(порожньо)') + '</span>' +
                '<span class="font-label tabular-nums shrink-0">' + formatInt(st.cnt) + '</span>' +
              '</div>' +
              '<div class="w-full h-1.5 rounded-full bg-light-surface-variant dark:bg-dark-surface-variant overflow-hidden">' +
                '<div class="h-full bg-light-primary dark:bg-dark-primary" style="width:' + pct + '%"></div>' +
              '</div>' +
            '</div>';
          }).join('') +
        '</div>' +
      '</div>';

    // 2. Додаткові характеристики клієнта
    html +=
      '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline flex flex-col gap-gutter-sm">' +
        '<h3 class="font-heading text-title-md">Додаткові характеристики клієнта</h3>' +
        '<div class="flex flex-col gap-1.5 max-h-[380px] overflow-y-auto pr-1">' +
          asArr(s.byCharacteristics).map(function (ch) {
            var isWarnToken = ch.name === 'Не зазначено в КІАС' || ch.name === '(порожньо)';
            return '<div class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded border ' +
              (isWarnToken ? 'border-light-warning/60 bg-light-warning-container/40 dark:bg-dark-warning-container/30' : 'border-light-outline/60 dark:border-dark-outline/60') + '">' +
              '<span class="font-body text-body-sm">' + esc(ch.name) + '</span>' +
              '<span class="font-label text-label-md tabular-nums shrink-0">' + formatInt(ch.cnt) + '</span>' +
            '</div>';
          }).join('') +
        '</div>' +
      '</div>';

    // 3. Бюро (для адміна) або Топ категорій питань
    if (isAdm) {
      html +=
        '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline flex flex-col gap-gutter-sm">' +
          '<h3 class="font-heading text-title-md">Розподіл по підрозділах і бюро</h3>' +
          '<div class="flex flex-col gap-2">' +
            asArr(s.byBureau).map(function (b) {
              var tot = Number(b.total) || 0;
              var bv = Number(b.bvpd) || 0;
              var bp = Number(b.bppd) || 0;
              return '<div class="p-2 rounded border border-light-outline/60 dark:border-dark-outline/60 flex flex-col gap-1">' +
                '<div class="flex items-center justify-between gap-2">' +
                  '<span class="font-label text-label-md truncate">' + esc(b.bureau || '(не вказано)') + '</span>' +
                  '<span class="font-label text-label-md tabular-nums shrink-0">' + formatInt(tot) + '</span>' +
                '</div>' +
                '<div class="flex items-center justify-between font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">' +
                  '<span>БППД: ' + formatInt(bp) + ' · БВПД: ' + formatInt(bv) + '</span>' +
                  (Number(b.issues) ? '<span class="text-light-critical dark:text-dark-critical">Помилок: ' + formatInt(b.issues) + '</span>' : '<span class="text-light-safe dark:text-dark-safe">0 помилок</span>') +
                '</div>' +
              '</div>';
            }).join('') +
          '</div>' +
        '</div>';
    }

    // 4. Категорія питання + Дистанційні пункти
    html +=
      '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline flex flex-col gap-gutter-sm">' +
        '<h3 class="font-heading text-title-md">Категорії питань (топ-12) та дистанційні пункти</h3>' +
        '<div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">' +
          asArr(s.byCategory).slice(0, 12).map(function (cat) {
            return '<div class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded bg-light-surface-variant/40 dark:bg-dark-surface-variant/40">' +
              '<span class="font-body text-body-sm truncate">' + esc(cat.question_category || '(порожньо)') + '</span>' +
              '<span class="font-label text-label-sm tabular-nums shrink-0">' + formatInt(cat.cnt) + '</span>' +
            '</div>';
          }).join('') +
        '</div>' +
        (asArr(s.byRemoteUnit).length
          ? '<div class="pt-2 border-t border-light-outline dark:border-dark-outline flex flex-col gap-1">' +
              '<p class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant uppercase">Дистанційні пункти доступу</p>' +
              asArr(s.byRemoteUnit).map(function (ru) {
                return '<div class="flex items-center justify-between gap-2 font-body text-body-sm">' +
                  '<span class="truncate">' + esc(ru.consultation_unit) + '</span>' +
                  '<span class="font-label tabular-nums shrink-0">' + formatInt(ru.cnt) + '</span>' +
                '</div>';
              }).join('') +
            '</div>'
          : '') +
      '</div>';

    html += '</div>';

    // Import history (admin)
    if (isAdm && asArr(kiasState.imports).length) {
      html +=
        '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline">' +
          '<h3 class="font-heading text-title-md mb-2">Історія щомісячних оновлень КІАС</h3>' +
          '<div class="overflow-x-auto">' +
            '<table class="w-full text-left border-collapse font-body text-body-sm">' +
              '<thead><tr class="border-b border-light-outline dark:border-dark-outline font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">' +
                '<th class="py-1.5 pr-3">Дата завантаження</th>' +
                '<th class="py-1.5 pr-3">Файл</th>' +
                '<th class="py-1.5 pr-3">Період даних</th>' +
                '<th class="py-1.5 pr-3">Рядків</th>' +
                '<th class="py-1.5 pr-3">Додано / Оновл.</th>' +
                '<th class="py-1.5">Виправлено помилок</th>' +
              '</tr></thead>' +
              '<tbody>' +
                kiasState.imports.map(function (imp) {
                  return '<tr class="border-b border-light-outline/50 dark:border-dark-outline/50">' +
                    '<td class="py-1.5 pr-3 whitespace-nowrap">' + esc(imp.uploaded_at || '') + '</td>' +
                    '<td class="py-1.5 pr-3">' + esc(imp.filename || '') + '</td>' +
                    '<td class="py-1.5 pr-3 whitespace-nowrap">' + esc((imp.period_from || '—') + ' .. ' + (imp.period_to || '—')) + '</td>' +
                    '<td class="py-1.5 pr-3 tabular-nums">' + formatInt(imp.total_rows) + '</td>' +
                    '<td class="py-1.5 pr-3 tabular-nums">+' + formatInt(imp.inserted_count) + ' / ' + formatInt(imp.updated_count) + '</td>' +
                    '<td class="py-1.5 tabular-nums text-light-safe dark:text-dark-safe font-label">' + formatInt(imp.fixed_issues_count) + '</td>' +
                  '</tr>';
                }).join('') +
              '</tbody>' +
            '</table>' +
          '</div>' +
        '</div>';
    }

    return html;
  }

  function renderQualityTab(isAdm, esc) {
    var rc = kiasState.qualityRuleCounts || {};
    var ruleOrder = [
      'char_not_specified',
      'kias_service_empty', 'kias_service_mismatch', 'stuck_pending_30d',
      'kias_service_summary_conflict', 'empty_summary',
      'stuck_pending_14d', 'same_day_dup'
    ];

    var html =
      '<div class="flex flex-wrap items-center gap-2">' +
        '<button type="button" data-kias-rule="ALL_ISSUES" class="kias-rule-pill px-3 py-1.5 rounded-full border font-label text-label-sm ' +
          (kiasState.qualityRule === 'ALL_ISSUES' ? 'bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary border-transparent' : 'border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface') +
          '">Усі помилки (' + formatInt(rc.ALL_ISSUES || 0) + ')</button>' +
        '<button type="button" data-kias-rule="critical" class="kias-rule-pill px-3 py-1.5 rounded-full border font-label text-label-sm ' +
          (kiasState.qualityRule === 'critical' ? 'bg-light-critical dark:bg-dark-critical text-white border-transparent' : 'border-light-critical/40 bg-light-critical-container/50 dark:bg-dark-critical-container/40 text-light-on-critical-container dark:text-dark-on-critical-container') +
          '">Критичні (' + formatInt(rc.critical || 0) + ')</button>' +
        '<button type="button" data-kias-rule="warning" class="kias-rule-pill px-3 py-1.5 rounded-full border font-label text-label-sm ' +
          (kiasState.qualityRule === 'warning' ? 'bg-light-warning dark:bg-dark-warning text-white border-transparent' : 'border-light-warning/40 bg-light-warning-container/50 dark:bg-dark-warning-container/40 text-light-on-warning-container dark:text-dark-on-warning-container') +
          '">Попередження (' + formatInt(rc.warning || 0) + ')</button>' +
      '</div>';

    // Detailed rule tiles
    html += '<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-gutter-sm">';
    ruleOrder.forEach(function (code) {
      var meta = RULE_META[code];
      var cnt = Number(rc[code] || 0);
      var active = kiasState.qualityRule === code;
      var sevBorder = meta.severity === 'critical'
        ? 'border-light-critical/50 dark:border-dark-critical/50'
        : (meta.severity === 'warning' ? 'border-light-warning/50 dark:border-dark-warning/50' : 'border-light-outline dark:border-dark-outline');
      html +=
        '<button type="button" data-kias-rule="' + esc(code) + '" class="kias-rule-pill text-left p-gutter-sm rounded-lg border transition-all ' +
          (active ? 'ring-2 ring-light-primary dark:ring-dark-primary bg-light-primary-tint/40 dark:bg-dark-primary-tint/30 ' : 'bg-light-surface dark:bg-dark-surface hover:bg-light-surface-variant/40 dark:hover:bg-dark-surface-variant/40 ') +
          sevBorder + '">' +
          '<div class="flex items-start justify-between gap-2">' +
            '<span class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">' + esc(meta.group) + '</span>' +
            '<span class="font-heading text-title-sm tabular-nums ' + (cnt > 0 && meta.severity === 'critical' ? 'text-light-critical dark:text-dark-critical' : '') + '">' + formatInt(cnt) + '</span>' +
          '</div>' +
          '<p class="font-label text-label-md mt-0.5">' + esc(meta.label) + '</p>' +
          '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5 line-clamp-2">' + esc(meta.desc) + '</p>' +
        '</button>';
    });
    html += '</div>';

    // Review status & search bar
    html +=
      '<div class="p-gutter-sm rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline flex flex-wrap items-center gap-gutter-sm">' +
        '<select id="kias-q-review" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm">' +
          '<option value="open"' + (kiasState.qualityReviewStatus === 'open' ? ' selected' : '') + '>Відкриті до виправлення (' + formatInt(rc.open || 0) + ')</option>' +
          '<option value="needs_fix"' + (kiasState.qualityReviewStatus === 'needs_fix' ? ' selected' : '') + '>Позначено «Потребує виправлення» (' + formatInt(rc.needs_fix || 0) + ')</option>' +
          '<option value="fixed_waiting_sync"' + (kiasState.qualityReviewStatus === 'fixed_waiting_sync' ? ' selected' : '') + '>Виправлено в КІАС — чекає файл (' + formatInt(rc.fixed_waiting_sync || 0) + ')</option>' +
          '<option value="verified_ok"' + (kiasState.qualityReviewStatus === 'verified_ok' ? ' selected' : '') + '>Перевірено / ОК (' + formatInt(rc.verified_ok || 0) + ')</option>' +
          '<option value="ALL"' + (kiasState.qualityReviewStatus === 'ALL' ? ' selected' : '') + '>Усі статуси перевірки</option>' +
        '</select>' +
        '<input id="kias-q-search" type="search" value="' + esc(kiasState.qualitySearch) + '" placeholder="Пошук по № КІАС, ПІБ клієнта, характеристиці, суті..." class="flex-1 min-w-[220px] px-3 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm" />' +
        '<span class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Показано: ' + formatInt(kiasState.qualityItems.length) + ' із ' + formatInt(kiasState.qualityTotal) + '</span>' +
      '</div>';

    if (kiasState.qualityLoading && !kiasState.qualityItems.length) {
      return html + '<div class="p-gutter-lg rounded-lg border border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface text-center font-body text-body-md">Перевірка записів КІАС...</div>';
    }

    if (!kiasState.qualityItems.length) {
      return html + '<div class="p-gutter-lg rounded-lg border border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface text-center font-body text-body-md text-light-safe dark:text-dark-safe">За обраними критеріями помилок немає.</div>';
    }

    html += '<div class="flex flex-col gap-gutter-sm">';
    kiasState.qualityItems.forEach(function (item) {
      var rev = REVIEW_STATUS_META[item.review_status || ''] || REVIEW_STATUS_META[''];
      var flagsHtml = (item.quality_flags || []).map(function (fl) {
        var meta = RULE_META[fl];
        var lbl = meta ? meta.label : fl;
        var sev = meta ? meta.severity : 'warning';
        var cls = sev === 'critical'
          ? 'bg-light-critical-container dark:bg-dark-critical-container text-light-on-critical-container dark:text-dark-on-critical-container'
          : (sev === 'warning'
            ? 'bg-light-warning-container dark:bg-dark-warning-container text-light-on-warning-container dark:text-dark-on-warning-container'
            : 'bg-light-primary-tint dark:bg-dark-primary-tint text-light-on-primary-tint dark:text-dark-on-primary-tint');
        return '<span class="px-2 py-0.5 rounded font-label text-label-sm ' + cls + '">' + esc(lbl) + '</span>';
      }).join('');

      var hasCharIssue = (item.quality_flags || []).indexOf('char_not_specified') !== -1;
      var hasServiceIssue = (item.quality_flags || []).some(function (f) { return f.indexOf('kias_service_') === 0; });

      html +=
        '<div class="p-gutter-md rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline flex flex-col gap-2">' +
          '<div class="flex flex-wrap items-center justify-between gap-2">' +
            '<div class="flex flex-wrap items-center gap-2">' +
              severityBadgeHtml(item.quality_severity, esc) +
              '<span class="font-label text-label-md font-semibold tabular-nums">' + esc(item.registration_number) + '</span>' +
              '<span class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">' + esc(item.registered_at) + '</span>' +
              '<span class="font-body text-body-sm">· ' + esc(shortBureauName(item.bureau)) + '</span>' +
              '<span class="font-label text-label-sm">· ' + esc(item.jurist_name) + '</span>' +
            '</div>' +
            '<div class="flex flex-wrap items-center gap-2">' +
              '<span class="px-2 py-0.5 rounded font-label text-label-sm ' + rev.cls + '">' + esc(rev.label) + '</span>' +
              (item.kias_url
                ? '<a href="' + esc(item.kias_url) + '" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-sm">Відкрити в КІАС <span class="material-symbols-outlined text-[14px]">open_in_new</span></a>'
                : '') +
            '</div>' +
          '</div>' +
          '<div class="flex flex-wrap gap-1.5">' + flagsHtml + '</div>' +
          '<div class="grid grid-cols-1 md:grid-cols-2 gap-2 font-body text-body-sm pt-1">' +
            '<div class="p-2 rounded border ' + (hasCharIssue ? 'border-light-critical/60 bg-light-critical-container/30 dark:bg-dark-critical-container/20' : 'border-light-outline/50 dark:border-dark-outline/50') + '">' +
              '<span class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant block">Клієнт · Додаткові характеристики:</span>' +
              '<strong>' + esc(item.client_full_name || '—') + '</strong><br/>' +
              '<span>' + esc(item.client_characteristics || '(порожньо)') + '</span>' +
            '</div>' +
            '<div class="p-2 rounded border ' + (hasServiceIssue ? 'border-light-critical/60 bg-light-critical-container/30 dark:bg-dark-critical-container/20' : 'border-light-outline/50 dark:border-dark-outline/50') + '">' +
              '<span class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant block">Вид послуги КІАС · Стан:</span>' +
              '<strong>' + esc(item.preliminary_review_type || '(порожньо)') + '</strong> (' + esc(item.aid_type || 'Невідомо') + ')<br/>' +
              '<span>Стан: ' + esc(item.case_state || '—') + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">' +
            '<strong>' + esc(item.question_category || '(без категорії)') + ':</strong> ' + esc(item.question_summary || '(суть не зазначена)') +
          '</div>' +
          (item.review_note
            ? '<div class="px-2.5 py-1.5 rounded bg-light-surface-variant/50 dark:bg-dark-surface-variant/50 font-body text-body-sm"><strong>Коментар:</strong> ' + esc(item.review_note) + ' <span class="text-light-on-surface-variant dark:text-dark-on-surface-variant">(' + esc(item.reviewed_by || '') + ')</span></div>'
            : '') +
          '<div class="flex flex-wrap items-center gap-2 pt-1 border-t border-light-outline/50 dark:border-dark-outline/50">' +
            (isAdm
              ? '<button type="button" data-kias-act="needs_fix" data-kias-reg="' + esc(item.registration_number) + '" class="kias-review-btn px-2.5 py-1 rounded border border-light-critical/50 text-light-critical dark:text-dark-critical font-label text-label-sm hover:bg-light-critical-container/40">Потребує виправлення</button>' +
                '<button type="button" data-kias-act="verified_ok" data-kias-reg="' + esc(item.registration_number) + '" class="kias-review-btn px-2.5 py-1 rounded border border-light-safe/50 text-light-safe dark:text-dark-safe font-label text-label-sm hover:bg-light-safe-container/40">Перевірено / ОК</button>'
              : '<button type="button" data-kias-act="fixed_waiting_sync" data-kias-reg="' + esc(item.registration_number) + '" class="kias-review-btn px-2.5 py-1 rounded border border-light-safe/50 text-light-safe dark:text-dark-safe font-label text-label-sm hover:bg-light-safe-container/40">Виправлено в КІАС ✓</button>') +
            (item.review_status
              ? '<button type="button" data-kias-act="" data-kias-reg="' + esc(item.registration_number) + '" class="kias-review-btn px-2.5 py-1 rounded border border-light-outline dark:border-dark-outline font-label text-label-sm">Скинути статус</button>'
              : '') +
            '<button type="button" data-kias-act="note" data-kias-reg="' + esc(item.registration_number) + '" data-kias-cur="' + esc(item.review_status || '') + '" data-kias-note="' + esc(item.review_note || '') + '" class="kias-review-btn px-2.5 py-1 rounded border border-light-outline dark:border-dark-outline font-label text-label-sm">Коментар</button>' +
          '</div>' +
        '</div>';
    });
    html += '</div>';

    if (kiasState.qualityHasMore) {
      html +=
        '<div class="flex justify-center">' +
          '<button type="button" id="kias-q-more" class="px-gutter-lg py-2 rounded-md border border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface font-label text-label-md hover:bg-light-surface-variant dark:hover:bg-dark-surface-variant">Показати ще 50</button>' +
        '</div>';
    }
    return html;
  }

  function sanitizeSheetName(raw, usedSet) {
    var base = String(raw || 'Без імені')
      .replace(/[\\/?*\[\]:]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'Без імені';
    if (base.length > 31) base = base.slice(0, 31).trim();
    var candidate = base;
    var n = 2;
    while (usedSet.has(candidate.toLowerCase())) {
      var suffix = ' (' + n + ')';
      candidate = base.slice(0, Math.max(1, 31 - suffix.length)).trim() + suffix;
      n++;
    }
    usedSet.add(candidate.toLowerCase());
    return candidate;
  }

  async function exportPerJuristErrorsExcel(ctx) {
    if (!global.XLSX) {
      ctx.showToast('Бібліотека Excel (XLSX) ще завантажується', 'warning');
      return;
    }
    var isCloudMode = ctx.getApiBase && ctx.getApiBase() !== 'local-indexeddb';
    if (!isCloudMode && (!global.KiasEngine || !global.KiasEngine.getPerJuristIssues)) {
      ctx.showToast('Локальний рушій КІАС не підтримує звіт по юристах', 'error');
      return;
    }
    try {
      ctx.showToast('Формування багатоаркушного звіту по юристах...', 'info');
      var data = isCloudMode
        ? await ctx.apiGetJson('/kias/per-jurist-issues', buildQueryParams({}))
        : await global.KiasEngine.getPerJuristIssues(buildQueryParams({}), { isAdmin: true });
      if (!data.summaryRows.length) {
        ctx.showToast('За поточними фільтрами відкритих помилок не знайдено', 'warning');
        return;
      }

      var wb = global.XLSX.utils.book_new();
      var usedNames = new Set();

      var summarySheetRows = data.summaryRows.map(function (entry) {
        return {
          'Юрист (КІАС)': entry.jurist_name,
          'Бюро / підрозділ': entry.bureau,
          'Критичних': entry.critical,
          'Попереджень': entry.warning,
          'Усього відкритих': entry.items.length
        };
      });
      var wsSummary = global.XLSX.utils.json_to_sheet(summarySheetRows);
      usedNames.add('зведення');
      global.XLSX.utils.book_append_sheet(wb, wsSummary, 'Зведення');

      data.summaryRows.forEach(function (entry) {
        var rows = entry.items.map(function (r) {
          var flagsLabels = (r.quality_flags || []).map(function (fl) {
            return (RULE_META[fl] && RULE_META[fl].label) || fl;
          }).join('; ');
          var revObj = REVIEW_STATUS_META[r.review_status || ''] || REVIEW_STATUS_META[''];
          return {
            'Дата справи': r.registered_at,
            'Номер справи КІАС': r.registration_number,
            'Бюро': r.bureau,
            'ПІБ клієнта': r.client_full_name,
            'Додаткові характеристики клієнта': r.client_characteristics,
            'Вид послуги КІАС': r.preliminary_review_type,
            'Вид послуги': r.aid_type,
            'Стан справи': r.case_state,
            'Категорія питання': r.question_category,
            'Коротка суть питання': r.question_summary,
            'Рівень зауваження': r.quality_severity,
            'Виявлені помилки': flagsLabels,
            'Статус перевірки': revObj.label,
            'Коментар перевірки': r.review_note,
            'Посилання в КІАС': r.kias_url
          };
        });
        var sheetName = sanitizeSheetName(entry.jurist_name, usedNames);
        var ws = global.XLSX.utils.json_to_sheet(rows);
        global.XLSX.utils.book_append_sheet(wb, ws, sheetName);
      });

      var todayStr = new Date().toISOString().slice(0, 10);
      global.XLSX.writeFile(wb, 'kias_pomylky_po_yurystah_' + todayStr + '.xlsx');
      ctx.showToast('Збережено звіт: ' + data.summaryRows.length + ' юристів, ' + data.totalOpen + ' помилок', 'success');
    } catch (err) {
      ctx.showToast('Помилка формування звіту: ' + (err && err.message ? err.message : String(err)), 'error');
    }
  }

  function renderJuristsTab(esc) {
    var list = asArr(kiasState.summaryData && kiasState.summaryData.byJurist).slice();
    var sortKey = kiasState.juristSort || 'total';
    list.sort(function (a, b) {
      return (Number(b[sortKey]) || 0) - (Number(a[sortKey]) || 0);
    });

    var html =
      '<div class="p-gutter-sm rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline flex flex-wrap items-center justify-between gap-2">' +
        '<span class="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant">Усього юристів у вибірці: <strong class="text-light-on-surface dark:text-dark-on-surface">' + formatInt(list.length) + '</strong></span>' +
        '<div class="flex flex-wrap items-center gap-2 font-label text-label-sm">' +
          '<span>Сортувати:</span>' +
          [['total', 'Усього'], ['bvpd', 'БВПД'], ['critical', 'Критичні'], ['openIssues', 'Відкриті помилки']].map(function (pair) {
            return '<button type="button" data-kias-jsort="' + pair[0] + '" class="kias-jsort-btn px-2.5 py-1 rounded border ' +
              (sortKey === pair[0] ? 'bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary border-transparent' : 'border-light-outline dark:border-dark-outline') +
              '">' + pair[1] + '</button>';
          }).join('') +
        '</div>' +
      '</div>' +
      '<div class="rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline overflow-x-auto">' +
        '<table class="w-full text-left border-collapse font-body text-body-sm">' +
          '<thead><tr class="border-b border-light-outline dark:border-dark-outline font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">' +
            '<th class="p-2.5">Юрист (КІАС)</th>' +
            '<th class="p-2.5">Бюро</th>' +
            '<th class="p-2.5 text-right">Усього</th>' +
            '<th class="p-2.5 text-right">БППД</th>' +
            '<th class="p-2.5 text-right">БВПД</th>' +
            '<th class="p-2.5 text-right">Письм.</th>' +
            '<th class="p-2.5 text-right">Відмови</th>' +
            '<th class="p-2.5 text-right">Критичні</th>' +
            '<th class="p-2.5 text-right">Попередж.</th>' +
            '<th class="p-2.5 text-right">Дія</th>' +
          '</tr></thead>' +
          '<tbody>' +
            (list.length
              ? list.map(function (j) {
                  return '<tr class="border-b border-light-outline/50 dark:border-dark-outline/50 hover:bg-light-surface-variant/30 dark:hover:bg-dark-surface-variant/30">' +
                    '<td class="p-2.5 font-label text-label-md">' + esc(j.jurist_name) + '</td>' +
                    '<td class="p-2.5">' + esc(shortBureauName(j.bureau)) + '</td>' +
                    '<td class="p-2.5 text-right tabular-nums font-semibold">' + formatInt(j.total) + '</td>' +
                    '<td class="p-2.5 text-right tabular-nums">' + formatInt(j.bppd) + '</td>' +
                    '<td class="p-2.5 text-right tabular-nums">' + formatInt(j.bvpd) + '</td>' +
                    '<td class="p-2.5 text-right tabular-nums">' + formatInt(j.written) + '</td>' +
                    '<td class="p-2.5 text-right tabular-nums">' + formatInt(j.refusals) + '</td>' +
                    '<td class="p-2.5 text-right tabular-nums ' + (j.critical ? 'text-light-critical dark:text-dark-critical font-semibold' : '') + '">' + formatInt(j.critical) + '</td>' +
                    '<td class="p-2.5 text-right tabular-nums ' + (j.warning ? 'text-light-warning dark:text-dark-warning font-semibold' : '') + '">' + formatInt(j.warning) + '</td>' +
                    '<td class="p-2.5 text-right whitespace-nowrap">' +
                      '<button type="button" data-kias-pick-jurist="' + esc(j.jurist_name) + '" class="kias-pick-jurist-btn px-2 py-1 rounded border border-light-outline dark:border-dark-outline font-label text-label-sm hover:bg-light-surface-variant dark:hover:bg-dark-surface-variant">Помилки →</button>' +
                    '</td>' +
                  '</tr>';
                }).join('')
              : '<tr><td colspan="10" class="p-4 text-center text-light-on-surface-variant dark:text-dark-on-surface-variant">Немає даних по юристах</td></tr>') +
          '</tbody>' +
        '</table>' +
      '</div>';
    return html;
  }

  function renderRecordsTab(esc) {
    var opts = kiasState.filterOptions || {};
    var html =
      '<div class="p-gutter-sm rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline flex flex-wrap items-center gap-gutter-sm">' +
        '<input id="kias-rec-search" type="search" value="' + esc(kiasState.recordsSearch) + '" placeholder="Пошук по № КІАС, ПІБ клієнта, характеристиці, суті..." class="flex-1 min-w-[220px] px-3 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm" />' +
        '<select id="kias-rec-sev" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm">' +
          '<option value="ALL">Усі рівні якості</option>' +
          '<option value="issues"' + (kiasState.recordsSeverity === 'issues' ? ' selected' : '') + '>Лише з помилками</option>' +
          '<option value="critical"' + (kiasState.recordsSeverity === 'critical' ? ' selected' : '') + '>Лише критичні</option>' +
          '<option value="warning"' + (kiasState.recordsSeverity === 'warning' ? ' selected' : '') + '>Лише попередження</option>' +
          '<option value="ok"' + (kiasState.recordsSeverity === 'ok' ? ' selected' : '') + '>Без зауважень</option>' +
        '</select>' +
        '<select id="kias-rec-state" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm max-w-[230px]">' +
          '<option value="ALL">Усі стани КІАС</option>' +
          asArr(opts.states).map(function (st) {
            return '<option value="' + esc(st) + '"' + (kiasState.recordsState === st ? ' selected' : '') + '>' + esc(st) + '</option>';
          }).join('') +
        '</select>' +
        '<select id="kias-rec-cat" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm max-w-[200px]">' +
          '<option value="ALL">Усі галузі права</option>' +
          asArr(opts.categories).map(function (c) {
            return '<option value="' + esc(c) + '"' + (kiasState.recordsCategory === c ? ' selected' : '') + '>' + esc(c) + '</option>';
          }).join('') +
        '</select>' +
        '<label class="inline-flex items-center gap-1 font-label text-label-sm cursor-pointer"><input type="checkbox" id="kias-rec-written" class="rounded"' + (kiasState.recordsOnlyWritten ? ' checked' : '') + '/> Письмові</label>' +
        '<label class="inline-flex items-center gap-1 font-label text-label-sm cursor-pointer"><input type="checkbox" id="kias-rec-remote" class="rounded"' + (kiasState.recordsOnlyRemote ? ' checked' : '') + '/> Дистанц.</label>' +
        '<label class="inline-flex items-center gap-1 font-label text-label-sm cursor-pointer"><input type="checkbox" id="kias-rec-changed" class="rounded"' + (kiasState.recordsOnlyChanged ? ' checked' : '') + '/> Зміни стану</label>' +
        '<span class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant ml-auto">' + formatInt(kiasState.recordsItems.length) + ' / ' + formatInt(kiasState.recordsTotal) + ' (у базі: ' + formatInt(kiasState.recordsTotalAll) + ')</span>' +
      '</div>';

    if (kiasState.recordsLoading && !kiasState.recordsItems.length) {
      return html + '<div class="p-gutter-lg rounded-lg border border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface text-center font-body text-body-md">Завантаження реєстру...</div>';
    }

    html +=
      '<div class="rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline overflow-hidden">' +
        '<div id="kias-rec-scroll-bar" class="hidden px-2 py-1.5 bg-light-surface-variant dark:bg-dark-surface-variant border-b border-light-outline dark:border-dark-outline flex items-center gap-2">' +
          '<button type="button" id="kias-rec-scroll-left" title="Прокрутити таблицю вліво" aria-label="Прокрутити таблицю вліво" class="inline-flex items-center justify-center w-7 h-7 rounded border border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface hover:bg-light-primary-tint dark:hover:bg-dark-primary-tint disabled:opacity-40 disabled:cursor-not-allowed shrink-0 transition-colors">' +
            '<span class="material-symbols-outlined text-[18px]">chevron_left</span>' +
          '</button>' +
          '<div id="kias-rec-top-scroll" class="kias-top-scrollbar flex-1" aria-label="Горизонтальна прокрутка таблиці Реєстру КІАС">' +
            '<div id="kias-rec-top-scroll-inner" class="h-px"></div>' +
          '</div>' +
          '<button type="button" id="kias-rec-scroll-right" title="Прокрутити таблицю вправо" aria-label="Прокрутити таблицю вправо" class="inline-flex items-center justify-center w-7 h-7 rounded border border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface hover:bg-light-primary-tint dark:hover:bg-dark-primary-tint disabled:opacity-40 disabled:cursor-not-allowed shrink-0 transition-colors">' +
            '<span class="material-symbols-outlined text-[18px]">chevron_right</span>' +
          '</button>' +
        '</div>' +
        '<div id="kias-rec-table-wrap" class="kias-excel-scroll overflow-x-scroll overflow-y-auto max-h-[65vh]">' +
          '<table id="kias-rec-table" class="kias-excel-table w-full text-left border-collapse font-body text-body-sm">' +
          '<thead><tr class="border-b border-light-outline dark:border-dark-outline font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">' +
            '<th class="kias-col-date p-2 whitespace-nowrap">Дата справи</th>' +
            '<th class="kias-col-num p-2 whitespace-nowrap">Номер справи</th>' +
            '<th class="p-2 min-w-[190px]">Бюро</th>' +
            '<th class="p-2 min-w-[180px]">Юрист</th>' +
            '<th class="p-2 min-w-[220px] max-w-[300px]">Додаткові характеристики клієнта</th>' +
            '<th class="p-2 min-w-[180px]">ПІБ клієнта</th>' +
            '<th class="p-2 min-w-[170px]">Категорія питання</th>' +
            '<th class="p-2 min-w-[280px] max-w-[420px]">Коротка суть питання</th>' +
            '<th class="p-2 min-w-[170px]">Вид послуги КІАС</th>' +
            '<th class="p-2 whitespace-nowrap text-center">Вид послуги</th>' +
            '<th class="p-2 min-w-[200px]">Стан справи</th>' +
            '<th class="p-2 min-w-[150px] text-center">Файл письмової консультації</th>' +
            '<th class="p-2 min-w-[160px]">Дистанційний пункт доступу</th>' +
            '<th class="p-2 whitespace-nowrap text-center">Відкрити в КІАС</th>' +
          '</tr></thead>' +
          '<tbody>' +
            (kiasState.recordsItems.length
              ? kiasState.recordsItems.map(function (r) {
                  return '<tr class="border-b border-light-outline/50 dark:border-dark-outline/50 align-top hover:brightness-95 dark:hover:brightness-110 transition-all">' +
                    '<td class="kias-col-date p-2 whitespace-nowrap tabular-nums text-xs">' + esc(r.registered_at || '—') + '</td>' +
                    '<td class="kias-col-num p-2 whitespace-nowrap">' +
                      '<div class="font-label text-label-sm tabular-nums">' + esc(r.registration_number) + '</div>' +
                      '<div class="mt-0.5">' + severityBadgeHtml(r.quality_severity, esc) + '</div>' +
                    '</td>' +
                    '<td class="p-2 text-xs min-w-[190px]">' + esc(r.bureau || '—') + '</td>' +
                    '<td class="p-2 text-xs min-w-[180px] font-label">' + esc(r.jurist_name || '—') + '</td>' +
                    '<td class="p-2 text-xs min-w-[220px] max-w-[300px]">' + esc(r.client_characteristics || '(порожньо)') + '</td>' +
                    '<td class="p-2 text-xs min-w-[180px] font-semibold">' + esc(r.client_full_name || '—') + '</td>' +
                    '<td class="p-2 text-xs min-w-[170px]">' + esc(r.question_category || '(без категорії)') + '</td>' +
                    '<td class="p-2 text-xs min-w-[280px] max-w-[420px] text-light-on-surface-variant dark:text-dark-on-surface-variant">' + esc(r.question_summary || '(суть не зазначена)') + '</td>' +
                    '<td class="p-2 text-xs min-w-[170px]">' + esc(r.preliminary_review_type || '(порожньо)') + '</td>' +
                    '<td class="p-2 text-xs whitespace-nowrap font-label text-center">' + esc(r.aid_type || 'Невідомо') + '</td>' +
                    '<td class="p-2 text-xs min-w-[200px]">' +
                      '<div>' + esc(r.case_state || '—') + '</div>' +
                      (r.prev_case_state ? '<div class="text-light-primary dark:text-dark-primary mt-0.5">Було: ' + esc(r.prev_case_state) + '</div>' : '') +
                    '</td>' +
                    '<td class="p-2 text-xs min-w-[150px] text-center whitespace-nowrap">' +
                      (r.written_file_url
                        ? '<a href="' + esc(r.written_file_url) + '" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 px-2 py-1 rounded border border-light-outline dark:border-dark-outline font-label text-label-sm">Консультація ↗</a>'
                        : (r.is_written
                          ? '<span title="' + esc(r.written_note || 'Письмова консультація в КІАС') + '" class="inline-flex items-center px-2 py-1 rounded border border-light-outline dark:border-dark-outline font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Письмова</span>'
                          : '—')) +
                    '</td>' +
                    '<td class="p-2 text-xs min-w-[160px]">' + esc(r.consultation_unit || '—') + '</td>' +
                    '<td class="p-2 text-xs whitespace-nowrap text-center">' +
                      (r.kias_url
                        ? '<a href="' + esc(r.kias_url) + '" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-sm">Відкрити ↗</a>'
                        : '—') +
                    '</td>' +
                  '</tr>';
                }).join('')
              : '<tr><td colspan="14" class="p-4 text-center text-light-on-surface-variant dark:text-dark-on-surface-variant">Записів за обраними фільтрами не знайдено</td></tr>') +
          '</tbody>' +
        '</table>' +
        '</div>' +
      '</div>';

    if (kiasState.recordsHasMore) {
      html +=
        '<div class="flex justify-center">' +
          '<button type="button" id="kias-rec-more" class="px-gutter-lg py-2 rounded-md border border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface font-label text-label-md hover:bg-light-surface-variant dark:hover:bg-dark-surface-variant">Показати ще 50</button>' +
        '</div>';
    }
    return html;
  }

  function renderClientsTab(esc) {
    var html =
      '<div class="p-gutter-sm rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline flex flex-wrap items-center gap-gutter-sm">' +
        '<input id="kias-cli-search" type="search" value="' + esc(kiasState.clientsSearch) + '" placeholder="Пошук по ПІБ клієнта, № справи, характеристиці, суті..." class="flex-1 min-w-[220px] px-3 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm" />' +
        '<select id="kias-cli-min" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm">' +
          '<option value="ALL"' + (kiasState.clientsMinCases === 'ALL' ? ' selected' : '') + '>Усі клієнти</option>' +
          '<option value="2"' + (kiasState.clientsMinCases === '2' ? ' selected' : '') + '>Повторні (2+ справ)</option>' +
          '<option value="5"' + (kiasState.clientsMinCases === '5' ? ' selected' : '') + '>Часті (5+ справ)</option>' +
        '</select>' +
        '<select id="kias-cli-sort" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm">' +
          '<option value="cases"' + (kiasState.clientsSort === 'cases' ? ' selected' : '') + '>За кількістю справ</option>' +
          '<option value="last_date"' + (kiasState.clientsSort === 'last_date' ? ' selected' : '') + '>За останньою датою</option>' +
          '<option value="name"' + (kiasState.clientsSort === 'name' ? ' selected' : '') + '>За алфавітом (А–Я)</option>' +
          '<option value="issues"' + (kiasState.clientsSort === 'issues' ? ' selected' : '') + '>За кількістю помилок</option>' +
        '</select>' +
        '<label class="inline-flex items-center gap-1 font-label text-label-sm cursor-pointer"><input type="checkbox" id="kias-cli-issues" class="rounded"' + (kiasState.clientsOnlyIssues ? ' checked' : '') + '/> З помилками</label>' +
        '<span class="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant ml-auto tabular-nums">' + formatInt(kiasState.clientsItems.length) + ' / ' + formatInt(kiasState.clientsTotal) + ' (усього унікальних: ' + formatInt(kiasState.clientsTotalAll) + ')</span>' +
      '</div>';

    if (kiasState.clientsLoading && !kiasState.clientsItems.length) {
      return html + '<div class="p-gutter-lg rounded-lg border border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface text-center font-body text-body-md">Завантаження списку унікальних клієнтів...</div>';
    }

    html +=
      '<div class="rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline overflow-x-auto">' +
        '<table class="w-full text-left border-collapse font-body text-body-sm">' +
          '<thead><tr class="border-b border-light-outline dark:border-dark-outline font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">' +
            '<th class="p-2.5">Клієнт / Характеристика</th>' +
            '<th class="p-2.5 text-center whitespace-nowrap">Справи</th>' +
            '<th class="p-2.5 whitespace-nowrap">Період звернень</th>' +
            '<th class="p-2.5">Бюро / Юристи</th>' +
            '<th class="p-2.5 text-center whitespace-nowrap">Якість</th>' +
            '<th class="p-2.5 text-right whitespace-nowrap">Дія</th>' +
          '</tr></thead>' +
          '<tbody>';

    if (kiasState.clientsItems.length) {
      kiasState.clientsItems.forEach(function (c) {
        var key = c.client_full_name_lower || '';
        var isExp = Boolean(kiasState.expandedClients[key]);
        var periodStr = (c.first_date && c.last_date && c.first_date !== c.last_date)
          ? (c.first_date + ' → ' + c.last_date)
          : (c.last_date || c.first_date || '—');
        var bureausShort = asArr(c.bureaus).map(shortBureauName).join(', ');
        var juristsStr = asArr(c.jurists).join(', ');

        html +=
          '<tr data-kias-client="' + esc(key) + '" class="kias-client-toggle-row border-b border-light-outline/50 dark:border-dark-outline/50 cursor-pointer hover:bg-light-surface-variant/40 dark:hover:bg-dark-surface-variant/40 align-top transition-colors">' +
            '<td class="p-2.5 max-w-[300px]">' +
              '<div class="flex items-start gap-1.5">' +
                '<span class="material-symbols-outlined text-[18px] mt-0.5 text-light-on-surface-variant dark:text-dark-on-surface-variant shrink-0">' + (isExp ? 'expand_less' : 'expand_more') + '</span>' +
                '<div class="min-w-0">' +
                  '<div class="font-label text-label-md text-light-on-surface dark:text-dark-on-surface">' + esc(c.client_full_name || '—') + '</div>' +
                  '<div class="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">' + esc(c.client_characteristics || '(порожньо)') + '</div>' +
                '</div>' +
              '</div>' +
            '</td>' +
            '<td class="p-2.5 text-center whitespace-nowrap">' +
              '<div class="font-heading text-title-sm tabular-nums">' + formatInt(c.cases_count) + '</div>' +
              '<div class="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">БППД: ' + formatInt(c.bppd_count) + ' · БВПД: ' + formatInt(c.bvpd_count) + '</div>' +
            '</td>' +
            '<td class="p-2.5 whitespace-nowrap tabular-nums text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">' + esc(periodStr) + '</td>' +
            '<td class="p-2.5 max-w-[260px]">' +
              '<div class="text-xs font-label">' + esc(bureausShort || '—') + '</div>' +
              '<div class="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5 truncate" title="' + esc(juristsStr) + '">' + esc(juristsStr || '—') + '</div>' +
            '</td>' +
            '<td class="p-2.5 text-center whitespace-nowrap">' +
              (c.issues_count > 0
                ? '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-label-sm font-label ' +
                    (c.critical_count > 0
                      ? 'bg-light-critical-container dark:bg-dark-critical-container text-light-on-critical-container dark:text-dark-on-critical-container'
                      : 'bg-light-warning-container dark:bg-dark-warning-container text-light-on-warning-container dark:text-dark-on-warning-container') +
                  ' tabular-nums">' + formatInt(c.issues_count) + '</span>'
                : '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-label-sm font-label bg-light-safe-container dark:bg-dark-safe-container text-light-on-safe-container dark:text-dark-on-safe-container">ОК</span>') +
            '</td>' +
            '<td class="p-2.5 text-right whitespace-nowrap">' +
              '<button type="button" data-kias-client="' + esc(key) + '" class="kias-client-toggle-btn inline-flex items-center gap-1 px-2.5 py-1 rounded border border-light-primary/40 bg-light-primary-tint/40 dark:bg-dark-primary-tint/25 text-light-on-primary-tint dark:text-dark-on-primary-tint font-label text-label-sm">' +
                '<span>' + (isExp ? 'Згорнути' : ('Справи (' + formatInt(c.cases_count) + ')')) + '</span>' +
              '</button>' +
            '</td>' +
          '</tr>';

        if (isExp) {
          var cached = kiasState.clientCasesCache[key];
          var innerHtml = '';
          if (!cached || cached.loading) {
            innerHtml = '<p class="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant py-1">Завантаження справ клієнта...</p>';
          } else if (cached.error) {
            innerHtml = '<p class="text-xs text-light-critical dark:text-dark-critical py-1">' + esc(cached.error) + '</p>';
          } else if (!cached.items.length) {
            innerHtml = '<p class="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant py-1">Справ за поточними фільтрами не знайдено.</p>';
          } else {
            innerHtml = '<div class="flex flex-col gap-2">' +
              cached.items.map(function (r) {
                return '<div class="p-2.5 rounded-md bg-light-surface dark:bg-dark-surface border border-light-outline/70 dark:border-dark-outline/70 flex flex-wrap items-start justify-between gap-2">' +
                  '<div class="flex-1 min-w-[240px] flex flex-col gap-0.5">' +
                    '<div class="flex flex-wrap items-center gap-2">' +
                      '<span class="font-label text-label-sm tabular-nums font-semibold">' + esc(r.registration_number) + '</span>' +
                      '<span class="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">' + esc(r.registered_at) + '</span>' +
                      severityBadgeHtml(r.quality_severity, esc) +
                      '<span class="text-xs"><strong>' + esc(r.aid_type || 'Невідомо') + '</strong> · ' + esc(r.case_state || '—') + '</span>' +
                    '</div>' +
                    '<div class="text-xs text-light-on-surface dark:text-dark-on-surface"><strong>' + esc(r.question_category || '(без категорії)') + ':</strong> ' + esc(r.question_summary || '(суть не зазначена)') + '</div>' +
                    '<div class="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">' + esc(r.jurist_name || '—') + ' · ' + esc(shortBureauName(r.bureau)) + ' · ' + esc(r.client_characteristics || '(порожньо)') + '</div>' +
                  '</div>' +
                  '<div class="flex items-center gap-1.5 shrink-0">' +
                    (r.kias_url ? '<a href="' + esc(r.kias_url) + '" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-sm">КІАС ↗</a>' : '') +
                    (r.written_file_url
                      ? '<a href="' + esc(r.written_file_url) + '" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 px-2 py-1 rounded border border-light-outline dark:border-dark-outline font-label text-label-sm">Консультація ↗</a>'
                      : (r.is_written
                        ? '<span title="' + esc(r.written_note || 'Письмова консультація в КІАС') + '" class="inline-flex items-center px-2 py-1 rounded border border-light-outline dark:border-dark-outline font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Письмова</span>'
                        : '')) +
                  '</div>' +
                '</div>';
              }).join('') +
            '</div>';
          }

          html +=
            '<tr class="border-b border-light-outline dark:border-dark-outline">' +
              '<td colspan="6" class="p-3 bg-light-surface-variant/35 dark:bg-dark-surface-variant/25">' + innerHtml + '</td>' +
            '</tr>';
        }
      });
    } else {
      html += '<tr><td colspan="6" class="p-4 text-center text-light-on-surface-variant dark:text-dark-on-surface-variant">Клієнтів за обраними фільтрами не знайдено</td></tr>';
    }

    html += '</tbody></table></div>';

    if (kiasState.clientsHasMore) {
      html +=
        '<div class="flex justify-center">' +
          '<button type="button" id="kias-cli-more" class="px-gutter-lg py-2 rounded-md border border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface font-label text-label-md hover:bg-light-surface-variant dark:hover:bg-dark-surface-variant">Показати ще 50</button>' +
        '</div>';
    }
    return html;
  }

  function renderHtmlOnly(container, ctx) {
    var esc = ctx.esc;
    var isAdm = Boolean(ctx.isAdmin && ctx.isAdmin());
    if (!kiasState.tab) {
      kiasState.tab = isAdm ? 'overview' : 'quality';
    }
    if (!isAdm && kiasState.tab === 'jurists') {
      kiasState.tab = 'quality';
    }

    var mainEl = document.querySelector('main');
    if (mainEl) {
      if (kiasState.tab === 'records') {
        mainEl.classList.remove('max-w-7xl');
        mainEl.classList.add('max-w-[98vw]');
      } else {
        mainEl.classList.remove('max-w-[98vw]');
        mainEl.classList.add('max-w-7xl');
      }
    }

    var latestImp = kiasState.imports && kiasState.imports[0];
    var rc = kiasState.qualityRuleCounts || {};
    var summaryIssues = kiasState.summaryData ? (Number(kiasState.summaryData.openIssuesCount) || 0) : 0;
    var badgeCount = rc.open !== undefined ? Number(rc.open) : summaryIssues;

    var tabs = isAdm
      ? [
          { id: 'overview', label: 'Огляд та динаміка' },
          { id: 'quality', label: 'Контроль якості', badge: badgeCount },
          { id: 'jurists', label: 'Юристи та бюро' },
          { id: 'records', label: 'Реєстр КІАС' },
          { id: 'clients', label: 'Клієнти' }
        ]
      : [
          { id: 'quality', label: 'Контроль якості', badge: badgeCount },
          { id: 'overview', label: 'Моя статистика' },
          { id: 'records', label: 'Мої справи в КІАС' },
          { id: 'clients', label: 'Клієнти' }
        ];

    var bodyHtml = '';
    if (kiasState.summaryError) {
      bodyHtml =
        '<div class="p-gutter-md rounded-lg border border-light-critical dark:border-dark-critical bg-light-critical-container dark:bg-dark-critical-container text-light-on-critical-container dark:text-dark-on-critical-container font-body text-body-md">' +
          esc(kiasState.summaryError) +
        '</div>';
    } else if (kiasState.tab === 'overview') {
      bodyHtml = renderOverviewTab(isAdm, esc);
    } else if (kiasState.tab === 'quality') {
      bodyHtml = renderQualityTab(isAdm, esc);
    } else if (kiasState.tab === 'jurists' && isAdm) {
      bodyHtml = renderJuristsTab(esc);
    } else if (kiasState.tab === 'clients') {
      bodyHtml = renderClientsTab(esc);
    } else {
      bodyHtml = renderRecordsTab(esc);
    }

    var headerHtml =
      '<div class="flex flex-wrap items-center justify-between gap-gutter-sm">' +
        '<div class="flex flex-wrap items-center gap-2">' +
          (isAdm
            ? '<span class="px-2.5 py-1 rounded-full bg-light-primary-tint dark:bg-dark-primary-tint text-light-on-primary-tint dark:text-dark-on-primary-tint font-label text-label-sm">Режим керівника · повна аналітика КІАС</span>'
            : '<span class="px-2.5 py-1 rounded-full bg-light-primary-tint dark:bg-dark-primary-tint text-light-on-primary-tint dark:text-dark-on-primary-tint font-label text-label-sm">Особистий кабінет КІАС · ' + esc(kiasState.ownJuristName || (ctx.getCurrentUser() && ctx.getCurrentUser().full_name) || '') + ' (лише ваші справи)</span>') +
          (latestImp
            ? '<span class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Останнє оновлення: ' + esc(latestImp.uploaded_at || '') + ' (' + esc(latestImp.filename || '') + ')</span>'
            : '') +
        '</div>' +
        '<div class="flex flex-wrap items-center gap-2">' +
          (isAdm
            ? '<button type="button" id="kias-import-open-btn" class="inline-flex items-center gap-1.5 px-gutter-md py-2 rounded-md bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-md">' +
                '<span class="material-symbols-outlined text-[18px]">upload_file</span>' +
                '<span>Оновити дані КІАС (CSV / JSON / XLSX)</span>' +
              '</button>' +
              '<button type="button" id="kias-export-jurists-btn" class="inline-flex items-center gap-1.5 px-gutter-md py-2 rounded-md border border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface font-label text-label-md hover:bg-light-surface-variant dark:hover:bg-dark-surface-variant">' +
                '<span class="material-symbols-outlined text-[18px]">group_work</span>' +
                '<span>Помилки по юристах (.xlsx)</span>' +
              '</button>'
            : '') +
          '<button type="button" id="kias-export-btn" class="inline-flex items-center gap-1.5 px-gutter-md py-2 rounded-md border border-light-outline dark:border-dark-outline bg-light-surface dark:bg-dark-surface font-label text-label-md hover:bg-light-surface-variant dark:hover:bg-dark-surface-variant">' +
            '<span class="material-symbols-outlined text-[18px]">download</span>' +
            '<span>' + (isAdm ? 'Експорт у Excel' : 'Експорт моїх справ (.xlsx)') + '</span>' +
          '</button>' +
        '</div>' +
      '</div>';

    var tabsHtml =
      '<div class="flex flex-wrap items-center gap-1 border-b border-light-outline dark:border-dark-outline pb-1">' +
        tabs.map(function (t) {
          var active = kiasState.tab === t.id;
          return '<button type="button" data-kias-tab="' + esc(t.id) + '" class="kias-tab-btn inline-flex items-center gap-1.5 px-gutter-md py-2 rounded-t-md font-label text-label-md transition-colors ' +
            (active
              ? 'bg-light-primary-tint dark:bg-dark-primary-tint text-light-on-primary-tint dark:text-dark-on-primary-tint border-b-2 border-light-primary dark:border-dark-primary'
              : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-variant dark:hover:bg-dark-surface-variant') + '">' +
            '<span>' + esc(t.label) + '</span>' +
            (t.badge !== undefined && t.badge > 0
              ? '<span class="px-1.5 py-0.5 rounded-full bg-light-critical dark:bg-dark-critical text-white text-label-sm tabular-nums">' + formatInt(t.badge) + '</span>'
              : '') +
          '</button>';
        }).join('') +
      '</div>';

    var curUser = ctx.getCurrentUser ? ctx.getCurrentUser() : null;
    var pwdReminderHtml = (curUser && curUser.must_change_password)
      ? '<div class="p-gutter-sm rounded-md border border-light-warning/50 bg-light-warning-container/60 dark:bg-dark-warning-container/40 text-light-on-warning-container dark:text-dark-on-warning-container font-body text-body-sm flex items-center gap-2">' +
          '<span class="material-symbols-outlined text-[18px]">password</span>' +
          '<span>Ви використовуєте тимчасовий пароль. Для безпеки натисніть кнопку <strong>«Пароль»</strong> у верхній панелі та задайте власний.</span>' +
        '</div>'
      : '';

    container.innerHTML =
      '<div class="flex flex-col gap-gutter-md">' +
        pwdReminderHtml +
        headerHtml +
        renderFilterBar(isAdm, esc) +
        tabsHtml +
        bodyHtml +
      '</div>';

    bindEvents(container, ctx);
  }

  function bindEvents(container, ctx) {
    var impBtn = document.getElementById('kias-import-open-btn');
    if (impBtn) {
      impBtn.addEventListener('click', function () { openImportWizardModal(container, ctx); });
    }
    var expJurBtn = document.getElementById('kias-export-jurists-btn');
    if (expJurBtn) {
      expJurBtn.addEventListener('click', function () { exportPerJuristErrorsExcel(ctx); });
    }
    var expBtn = document.getElementById('kias-export-btn');
    if (expBtn) {
      expBtn.addEventListener('click', function () {
        var expMode = kiasState.tab === 'quality' ? 'quality' : (kiasState.tab === 'clients' ? 'clients' : 'records');
        exportToExcel(expMode, ctx);
      });
    }

    container.querySelectorAll('.kias-tab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var nextTab = btn.getAttribute('data-kias-tab');
        if (!nextTab || nextTab === kiasState.tab) return;
        kiasState.tab = nextTab;
        if (nextTab === 'quality') loadQualityData(container, ctx, false);
        else if (nextTab === 'records') loadRecordsData(container, ctx, false);
        else if (nextTab === 'clients') loadClientsData(container, ctx, false);
        else renderHtmlOnly(container, ctx);
      });
    });

    var jumpBtn = document.getElementById('kias-jump-quality');
    if (jumpBtn) {
      jumpBtn.addEventListener('click', function () {
        kiasState.tab = 'quality';
        loadQualityData(container, ctx, false);
      });
    }

    // Global filter listeners
    function onGlobalFilterChange() {
      loadAllAndRender(container, ctx);
    }
    [
      ['kias-flt-year', 'year'],
      ['kias-flt-month', 'month'],
      ['kias-flt-aid', 'aidType'],
      ['kias-flt-prelim', 'prelimType'],
      ['kias-flt-bureau', 'bureau'],
      ['kias-flt-jurist', 'jurist']
    ].forEach(function (pair) {
      var el = document.getElementById(pair[0]);
      if (el) {
        el.addEventListener('change', function () {
          kiasState.filters[pair[1]] = el.value;
          if (pair[1] === 'bureau' && el.value !== 'ALL') kiasState.hideCentral = false;
          onGlobalFilterChange();
        });
      }
    });

    var noCentralBtn = document.getElementById('kias-toggle-nocentral');
    if (noCentralBtn) {
      noCentralBtn.addEventListener('click', function () {
        kiasState.hideCentral = !kiasState.hideCentral;
        if (kiasState.hideCentral) kiasState.filters.bureau = 'ALL';
        onGlobalFilterChange();
      });
    }

    var resetBtn = document.getElementById('kias-flt-reset');
    if (resetBtn) {
      resetBtn.addEventListener('click', function () {
        kiasState.filters = { year: 'ALL', month: 'ALL', bureau: 'ALL', jurist: 'ALL', aidType: 'ALL', prelimType: 'ALL' };
        kiasState.hideCentral = false;
        onGlobalFilterChange();
      });
    }

    // Quality tab events
    container.querySelectorAll('.kias-rule-pill').forEach(function (btn) {
      btn.addEventListener('click', function () {
        kiasState.qualityRule = btn.getAttribute('data-kias-rule') || 'ALL_ISSUES';
        loadQualityData(container, ctx, false);
      });
    });

    var qRevSel = document.getElementById('kias-q-review');
    if (qRevSel) {
      qRevSel.addEventListener('change', function () {
        kiasState.qualityReviewStatus = qRevSel.value;
        loadQualityData(container, ctx, false);
      });
    }

    var qSearchEl = document.getElementById('kias-q-search');
    if (qSearchEl) {
      qSearchEl.addEventListener('input', function () {
        kiasState.qualitySearch = qSearchEl.value;
        clearTimeout(searchTimers.quality);
        searchTimers.quality = setTimeout(function () {
          loadQualityData(container, ctx, false);
        }, 320);
      });
    }

    var qMoreBtn = document.getElementById('kias-q-more');
    if (qMoreBtn) {
      qMoreBtn.addEventListener('click', function () { loadQualityData(container, ctx, true); });
    }

    container.querySelectorAll('.kias-review-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var act = btn.getAttribute('data-kias-act');
        var regNum = btn.getAttribute('data-kias-reg');
        if (!regNum) return;
        if (act === 'note') {
          var curStatus = btn.getAttribute('data-kias-cur') || '';
          var curNote = btn.getAttribute('data-kias-note') || '';
          var htmlNote =
            '<form id="kias-note-form" class="flex flex-col gap-gutter-sm">' +
              '<p class="font-label text-label-md">Справа КІАС: <strong>' + ctx.esc(regNum) + '</strong></p>' +
              '<textarea id="kias-note-input" rows="3" placeholder="Вкажіть що саме потрібно виправити або результат перевірки..." class="w-full p-2.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-md">' + ctx.esc(curNote) + '</textarea>' +
              '<div class="flex justify-end gap-2">' +
                '<button type="button" id="kias-note-cancel" class="px-3 py-1.5 rounded border border-light-outline dark:border-dark-outline font-label text-label-md">Скасувати</button>' +
                '<button type="submit" class="px-4 py-1.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-md">Зберегти</button>' +
              '</div>' +
            '</form>';
          ctx.openModal('Коментар до запису КІАС', htmlNote, { maxWidthClass: 'max-w-lg' });
          var cancelN = document.getElementById('kias-note-cancel');
          if (cancelN) cancelN.addEventListener('click', function () { ctx.closeModal(); });
          var formN = document.getElementById('kias-note-form');
          if (formN) {
            formN.addEventListener('submit', function (ev) {
              ev.preventDefault();
              var txt = (document.getElementById('kias-note-input') || {}).value || '';
              submitReviewUpdate(regNum, curStatus, txt, container, ctx).then(function () {
                ctx.closeModal();
              });
            });
          }
          return;
        }
        var existingItem = kiasState.qualityItems.find(function (x) { return x.registration_number === regNum; });
        submitReviewUpdate(regNum, act, existingItem ? existingItem.review_note : '', container, ctx);
      });
    });

    // Jurists tab events
    container.querySelectorAll('.kias-jsort-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        kiasState.juristSort = btn.getAttribute('data-kias-jsort') || 'total';
        renderHtmlOnly(container, ctx);
      });
    });
    container.querySelectorAll('.kias-pick-jurist-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        kiasState.filters.jurist = btn.getAttribute('data-kias-pick-jurist') || 'ALL';
        kiasState.tab = 'quality';
        loadAllAndRender(container, ctx);
      });
    });

    // Records tab events
    var recSearchEl = document.getElementById('kias-rec-search');
    if (recSearchEl) {
      recSearchEl.addEventListener('input', function () {
        kiasState.recordsSearch = recSearchEl.value;
        clearTimeout(searchTimers.records);
        searchTimers.records = setTimeout(function () {
          loadRecordsData(container, ctx, false);
        }, 320);
      });
    }
    [
      ['kias-rec-sev', 'recordsSeverity'],
      ['kias-rec-state', 'recordsState'],
      ['kias-rec-cat', 'recordsCategory']
    ].forEach(function (pair) {
      var el = document.getElementById(pair[0]);
      if (el) {
        el.addEventListener('change', function () {
          kiasState[pair[1]] = el.value;
          loadRecordsData(container, ctx, false);
        });
      }
    });
    [
      ['kias-rec-written', 'recordsOnlyWritten'],
      ['kias-rec-remote', 'recordsOnlyRemote'],
      ['kias-rec-changed', 'recordsOnlyChanged']
    ].forEach(function (pair) {
      var el = document.getElementById(pair[0]);
      if (el) {
        el.addEventListener('change', function () {
          kiasState[pair[1]] = el.checked;
          loadRecordsData(container, ctx, false);
        });
      }
    });
    var recMoreBtn = document.getElementById('kias-rec-more');
    if (recMoreBtn) {
      recMoreBtn.addEventListener('click', function () { loadRecordsData(container, ctx, true); });
    }

    // Cleanup previous Records horizontal scroll listeners/observers
    if (recordsResizeObserver) {
      recordsResizeObserver.disconnect();
      recordsResizeObserver = null;
    }
    if (recordsWindowResizeHandler) {
      window.removeEventListener('resize', recordsWindowResizeHandler);
      recordsWindowResizeHandler = null;
    }

    var recWrap = document.getElementById('kias-rec-table-wrap');
    var recTable = document.getElementById('kias-rec-table');
    var recScrollBar = document.getElementById('kias-rec-scroll-bar');
    var recTopScroll = document.getElementById('kias-rec-top-scroll');
    var recTopInner = document.getElementById('kias-rec-top-scroll-inner');
    var recScrollLeftBtn = document.getElementById('kias-rec-scroll-left');
    var recScrollRightBtn = document.getElementById('kias-rec-scroll-right');
    if (recWrap && recScrollBar && recTopScroll && recTopInner) {
      var syncingRecScroll = false;

      var updateRecScrollButtons = function (maxScroll) {
        if (recScrollLeftBtn) recScrollLeftBtn.disabled = recWrap.scrollLeft <= 1;
        if (recScrollRightBtn) recScrollRightBtn.disabled = recWrap.scrollLeft >= maxScroll - 1;
      };

      var syncScrollGeometry = function () {
        var maxTableScroll = Math.max(0, recWrap.scrollWidth - recWrap.clientWidth);
        var needsScroll = maxTableScroll > 2;
        recScrollBar.classList.toggle('hidden', !needsScroll);
        if (needsScroll) {
          recTopInner.style.width = (recTopScroll.clientWidth + maxTableScroll) + 'px';
        }
        var targetLeft = Math.max(0, Math.min(maxTableScroll, Number(kiasState.recordsScrollLeft) || 0));
        syncingRecScroll = true;
        recWrap.scrollLeft = targetLeft;
        recTopScroll.scrollLeft = targetLeft;
        kiasState.recordsScrollLeft = targetLeft;
        syncingRecScroll = false;
        updateRecScrollButtons(maxTableScroll);
      };

      recTopScroll.addEventListener('scroll', function () {
        if (syncingRecScroll) return;
        syncingRecScroll = true;
        recWrap.scrollLeft = recTopScroll.scrollLeft;
        kiasState.recordsScrollLeft = recWrap.scrollLeft;
        syncingRecScroll = false;
        updateRecScrollButtons(Math.max(0, recWrap.scrollWidth - recWrap.clientWidth));
      });

      recWrap.addEventListener('scroll', function () {
        if (syncingRecScroll) return;
        syncingRecScroll = true;
        recTopScroll.scrollLeft = recWrap.scrollLeft;
        kiasState.recordsScrollLeft = recWrap.scrollLeft;
        syncingRecScroll = false;
        updateRecScrollButtons(Math.max(0, recWrap.scrollWidth - recWrap.clientWidth));
      });

      if (recScrollLeftBtn) {
        recScrollLeftBtn.addEventListener('click', function () {
          recWrap.scrollBy({ left: -420, behavior: 'smooth' });
        });
      }
      if (recScrollRightBtn) {
        recScrollRightBtn.addEventListener('click', function () {
          recWrap.scrollBy({ left: 420, behavior: 'smooth' });
        });
      }

      recWrap.addEventListener('wheel', function (ev) {
        if (ev.shiftKey && Math.abs(ev.deltaY) > 0 && ev.deltaX === 0) {
          ev.preventDefault();
          recWrap.scrollLeft += ev.deltaY;
        }
      }, { passive: false });

      if (typeof ResizeObserver !== 'undefined') {
        recordsResizeObserver = new ResizeObserver(function () {
          syncScrollGeometry();
        });
        recordsResizeObserver.observe(recWrap);
        if (recTable) recordsResizeObserver.observe(recTable);
      }
      recordsWindowResizeHandler = function () {
        syncScrollGeometry();
      };
      window.addEventListener('resize', recordsWindowResizeHandler);
      if (typeof requestAnimationFrame !== 'undefined') {
        requestAnimationFrame(syncScrollGeometry);
      } else {
        syncScrollGeometry();
      }
    }

    // Clients tab events
    var cliSearchEl = document.getElementById('kias-cli-search');
    if (cliSearchEl) {
      cliSearchEl.addEventListener('input', function () {
        kiasState.clientsSearch = cliSearchEl.value;
        clearTimeout(searchTimers.clients);
        searchTimers.clients = setTimeout(function () {
          loadClientsData(container, ctx, false);
        }, 320);
      });
    }
    var cliMinEl = document.getElementById('kias-cli-min');
    if (cliMinEl) {
      cliMinEl.addEventListener('change', function () {
        kiasState.clientsMinCases = cliMinEl.value;
        loadClientsData(container, ctx, false);
      });
    }
    var cliSortEl = document.getElementById('kias-cli-sort');
    if (cliSortEl) {
      cliSortEl.addEventListener('change', function () {
        kiasState.clientsSort = cliSortEl.value;
        loadClientsData(container, ctx, false);
      });
    }
    var cliIssuesEl = document.getElementById('kias-cli-issues');
    if (cliIssuesEl) {
      cliIssuesEl.addEventListener('change', function () {
        kiasState.clientsOnlyIssues = cliIssuesEl.checked;
        loadClientsData(container, ctx, false);
      });
    }
    var cliMoreBtn = document.getElementById('kias-cli-more');
    if (cliMoreBtn) {
      cliMoreBtn.addEventListener('click', function () { loadClientsData(container, ctx, true); });
    }
    container.querySelectorAll('.kias-client-toggle-row').forEach(function (row) {
      row.addEventListener('click', function (ev) {
        if (ev.target && ev.target.closest('a')) return;
        var clientLower = row.getAttribute('data-kias-client');
        if (clientLower) toggleClientExpand(clientLower, container, ctx);
      });
    });
  }

  async function submitReviewUpdate(regNum, reviewStatus, reviewNote, container, ctx) {
    try {
      var res = await ctx.apiPostJson('/kias/review', {
        registration_number: regNum,
        review_status: reviewStatus,
        review_note: reviewNote
      });
      var updated = res.record;
      if (updated) {
        var idx = kiasState.qualityItems.findIndex(function (x) { return x.registration_number === regNum; });
        if (idx !== -1) kiasState.qualityItems[idx] = updated;
      }
      ctx.showToast('Статус перевірки оновлено', 'success');
      await loadQualityData(container, ctx, false);
    } catch (err) {
      ctx.showToast('Помилка збереження статусу: ' + (err && err.message ? err.message : String(err)), 'error');
    }
  }

  async function loadSummaryData(ctx) {
    kiasState.summaryLoading = true;
    kiasState.summaryError = '';
    try {
      var res = await ctx.apiGetJson('/kias/summary', buildQueryParams({
        includeOptions: kiasState.filterOptions ? '0' : '1'
      }));
      kiasState.summaryData = res.summary || null;
      if (res.summary) kiasState.lastLoadedAt = Date.now();
      if (res.filterOptions) kiasState.filterOptions = res.filterOptions;
      kiasState.imports = res.imports || [];
      kiasState.scope = res.scope || 'own';
      kiasState.ownJuristName = res.ownJuristName || '';
    } catch (err) {
      kiasState.summaryError = err && err.message ? err.message : String(err);
    } finally {
      kiasState.summaryLoading = false;
    }
  }

  async function loadQualityData(container, ctx, append) {
    var nextOffset = append ? kiasState.qualityOffset : 0;
    kiasState.qualityLoading = true;
    if (!append) renderHtmlOnly(container, ctx);
    try {
      var res = await ctx.apiGetJson('/kias/quality', buildQueryParams({
        rule: kiasState.qualityRule || 'ALL_ISSUES',
        reviewStatus: kiasState.qualityReviewStatus || 'open',
        q: kiasState.qualitySearch || '',
        limit: 50,
        offset: nextOffset
      }));
      kiasState.qualityRuleCounts = res.ruleCounts || {};
      var qItems = asArr(res.items);
      kiasState.qualityItems = append ? kiasState.qualityItems.concat(qItems) : qItems;
      kiasState.qualityTotal = Number(res.total || 0);
      kiasState.qualityHasMore = Boolean(res.hasMore);
      kiasState.qualityOffset = nextOffset + qItems.length;
    } catch (err) {
      ctx.showToast('Помилка завантаження контролю якості: ' + (err && err.message ? err.message : String(err)), 'error');
    } finally {
      kiasState.qualityLoading = false;
      renderHtmlOnly(container, ctx);
    }
  }

  async function loadRecordsData(container, ctx, append) {
    var nextOffset = append ? kiasState.recordsOffset : 0;
    kiasState.recordsLoading = true;
    if (!append) renderHtmlOnly(container, ctx);
    try {
      var res = await ctx.apiGetJson('/kias/records', buildQueryParams({
        severity: kiasState.recordsSeverity || 'ALL',
        state: kiasState.recordsState || 'ALL',
        category: kiasState.recordsCategory || 'ALL',
        reviewStatus: kiasState.recordsReviewStatus || 'ALL',
        onlyWritten: kiasState.recordsOnlyWritten ? '1' : '',
        onlyRemote: kiasState.recordsOnlyRemote ? '1' : '',
        onlyChanged: kiasState.recordsOnlyChanged ? '1' : '',
        q: kiasState.recordsSearch || '',
        limit: 50,
        offset: nextOffset
      }));
      var rItems = asArr(res.items);
      kiasState.recordsItems = append ? kiasState.recordsItems.concat(rItems) : rItems;
      kiasState.recordsTotal = Number(res.total || 0);
      kiasState.recordsTotalAll = Number(res.totalAll || 0);
      kiasState.recordsHasMore = Boolean(res.hasMore);
      kiasState.recordsOffset = nextOffset + rItems.length;
    } catch (err) {
      ctx.showToast('Помилка завантаження реєстру КІАС: ' + (err && err.message ? err.message : String(err)), 'error');
    } finally {
      kiasState.recordsLoading = false;
      renderHtmlOnly(container, ctx);
    }
  }

  async function loadClientsData(container, ctx, append) {
    var nextOffset = append ? kiasState.clientsOffset : 0;
    kiasState.clientsLoading = true;
    if (!append) renderHtmlOnly(container, ctx);
    try {
      var res = await ctx.apiGetJson('/kias/clients', buildQueryParams({
        minCases: kiasState.clientsMinCases !== 'ALL' ? kiasState.clientsMinCases : '',
        sort: kiasState.clientsSort || 'cases',
        onlyIssues: kiasState.clientsOnlyIssues ? '1' : '',
        q: kiasState.clientsSearch || '',
        limit: 50,
        offset: nextOffset
      }));
      var cItems = asArr(res.items);
      kiasState.clientsItems = append ? kiasState.clientsItems.concat(cItems) : cItems;
      kiasState.clientsTotal = Number(res.total || 0);
      kiasState.clientsTotalAll = Number(res.totalAll || 0);
      kiasState.clientsHasMore = Boolean(res.hasMore);
      kiasState.clientsOffset = nextOffset + cItems.length;
    } catch (err) {
      ctx.showToast('Помилка завантаження клієнтів: ' + (err && err.message ? err.message : String(err)), 'error');
    } finally {
      kiasState.clientsLoading = false;
      renderHtmlOnly(container, ctx);
    }
  }

  async function toggleClientExpand(clientLower, container, ctx) {
    if (kiasState.expandedClients[clientLower]) {
      delete kiasState.expandedClients[clientLower];
      renderHtmlOnly(container, ctx);
      return;
    }
    kiasState.expandedClients[clientLower] = true;
    var cached = kiasState.clientCasesCache[clientLower];
    if (cached && !cached.error && !cached.loading) {
      renderHtmlOnly(container, ctx);
      return;
    }
    kiasState.clientCasesCache[clientLower] = { loading: true, error: '', items: [] };
    renderHtmlOnly(container, ctx);
    try {
      var res = await ctx.apiGetJson('/kias/client-cases', buildQueryParams({
        clientLower: clientLower
      }));
      kiasState.clientCasesCache[clientLower] = {
        loading: false,
        error: '',
        items: asArr(res.items)
      };
    } catch (err) {
      kiasState.clientCasesCache[clientLower] = {
        loading: false,
        error: err && err.message ? err.message : String(err),
        items: []
      };
    }
    renderHtmlOnly(container, ctx);
  }

  async function loadAllAndRender(container, ctx) {
    kiasState.expandedClients = {};
    kiasState.clientCasesCache = {};
    renderHtmlOnly(container, ctx);
    await loadSummaryData(ctx);
    if (kiasState.tab === 'quality') {
      await loadQualityData(container, ctx, false);
    } else if (kiasState.tab === 'records') {
      await loadRecordsData(container, ctx, false);
    } else if (kiasState.tab === 'clients') {
      await loadClientsData(container, ctx, false);
    } else {
      renderHtmlOnly(container, ctx);
    }
  }

  function invalidateCache() {
    kiasState.activeScopeKey = '';
    kiasState.summaryData = null;
    kiasState.qualityItems = [];
    kiasState.recordsItems = [];
    kiasState.recordsScrollLeft = 0;
    kiasState.clientsItems = [];
    kiasState.expandedClients = {};
    kiasState.clientCasesCache = {};
    kiasState.qualityRuleCounts = {};
    kiasState.filterOptions = null;
    kiasState.imports = [];
    kiasState.lastLoadedAt = 0;
  }

  function renderView(container, ctx) {
    if (!container || !ctx) return;
    var isAdm = Boolean(ctx.isAdmin && ctx.isAdmin());
    var curU = ctx.getCurrentUser ? ctx.getCurrentUser() : null;
    var scopeKey = (curU && curU.id ? curU.id : '') + '|' + (isAdm ? '1' : '0');
    if (kiasState.activeScopeKey !== scopeKey) {
      kiasState.activeScopeKey = scopeKey;
      kiasState.tab = isAdm ? 'overview' : 'quality';
      kiasState.filters = { year: 'ALL', month: 'ALL', bureau: 'ALL', jurist: 'ALL', aidType: 'ALL', prelimType: 'ALL' };
      kiasState.hideCentral = false;
      kiasState.qualityRule = 'ALL_ISSUES';
      kiasState.qualityReviewStatus = 'open';
      kiasState.qualityItems = [];
      kiasState.recordsItems = [];
      kiasState.recordsScrollLeft = 0;
      kiasState.summaryData = null;
      kiasState.lastLoadedAt = 0;
    } else if (!kiasState.tab) {
      kiasState.tab = isAdm ? 'overview' : 'quality';
    }
    if (kiasState.summaryData && kiasState.lastLoadedAt && (Date.now() - kiasState.lastLoadedAt < 300000) && !kiasState.summaryLoading) {
      renderHtmlOnly(container, ctx);
      return;
    }
    loadAllAndRender(container, ctx);
  }

  global.KiasAnalytics = {
    renderView: renderView,
    invalidateCache: invalidateCache
  };
})(window);

/**
 * Оболонка автономного веб-додатку «Перевірка КІАС» (GitHub Pages + IndexedDB).
 * Керує темою, модальними вікнами, тостами, перемикачем режиму
 * («Режим керівника» / «Фокус на юриста») та резервним копіюванням JSON.
 */
(function (global) {
  'use strict';

  var THEME_KEY = 'kias_theme_v1';
  var FOCUS_KEY = 'kias_focus_jurist_v1';

  var focusJurist = '';
  try {
    focusJurist = localStorage.getItem(FOCUS_KEY) || '';
  } catch (ignore) {}

  function esc(val) {
    return String(val === null || val === undefined ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(message, type) {
    var box = document.getElementById('toast-container');
    if (!box) return;
    var palette = {
      success: 'bg-light-safe-container dark:bg-dark-safe-container border-light-safe/40 dark:border-dark-safe/40 text-light-on-safe-container dark:text-dark-on-safe-container',
      error: 'bg-light-critical-container dark:bg-dark-critical-container border-light-critical/40 dark:border-dark-critical/40 text-light-on-critical-container dark:text-dark-on-critical-container',
      warning: 'bg-light-warning-container dark:bg-dark-warning-container border-light-warning/40 dark:border-dark-warning/40 text-light-on-warning-container dark:text-dark-on-warning-container',
      info: 'bg-light-surface dark:bg-dark-surface border-light-outline dark:border-dark-outline text-light-on-surface dark:text-dark-on-surface'
    };
    var cls = palette[type] || palette.info;
    var el = document.createElement('div');
    el.className = 'pointer-events-auto px-gutter-md py-3 rounded-md border shadow-lg font-label text-label-md transition-opacity duration-200 ' + cls;
    el.textContent = String(message || '');
    box.appendChild(el);
    setTimeout(function () {
      el.style.opacity = '0';
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 220);
    }, 4200);
  }

  function closeModal() {
    var root = document.getElementById('modal-root');
    if (!root) return;
    root.classList.add('hidden');
    root.innerHTML = '';
  }

  function openModal(title, bodyHtml, opts) {
    var root = document.getElementById('modal-root');
    if (!root) return;
    var maxW = (opts && opts.maxWidthClass) ? opts.maxWidthClass : 'max-w-2xl';
    root.innerHTML =
      '<div class="kias-modal-backdrop fixed inset-0 bg-black/50"></div>' +
      '<div class="relative z-10 w-full ' + maxW + ' bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline rounded-lg shadow-xl overflow-hidden my-auto max-h-[90vh] flex flex-col">' +
        '<div class="px-gutter-md py-3 border-b border-light-outline dark:border-dark-outline flex items-center justify-between gap-2 shrink-0">' +
          '<h2 class="font-heading text-title-lg text-light-on-surface dark:text-dark-on-surface">' + esc(title) + '</h2>' +
          '<button type="button" id="kias-modal-close-btn" aria-label="Закрити" class="w-8 h-8 rounded flex items-center justify-center hover:bg-light-surface-variant dark:hover:bg-dark-surface-variant text-light-on-surface-variant dark:text-dark-on-surface-variant">' +
            '<span class="material-symbols-outlined text-[20px]">close</span>' +
          '</button>' +
        '</div>' +
        '<div class="p-gutter-md overflow-y-auto">' + bodyHtml + '</div>' +
      '</div>';
    root.classList.remove('hidden');

    var closeBtn = document.getElementById('kias-modal-close-btn');
    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    var backdrop = root.querySelector('.kias-modal-backdrop');
    if (backdrop) backdrop.addEventListener('click', closeModal);
  }

  function getScopeObject() {
    if (!focusJurist || focusJurist === 'ALL') {
      return { isAdmin: true, ownJuristName: '', ownJuristLower: '' };
    }
    var norm = global.KiasEngine.normalizeKiasPersonName(focusJurist);
    return {
      isAdmin: false,
      ownJuristName: norm.display,
      ownJuristLower: norm.lower
    };
  }

  var ctx = {
    esc: esc,
    showToast: showToast,
    openModal: openModal,
    closeModal: closeModal,
    getApiBase: function () { return 'local-indexeddb'; },
    isAdmin: function () { return !focusJurist || focusJurist === 'ALL'; },
    getCurrentUser: function () {
      if (!focusJurist || focusJurist === 'ALL') {
        return { id: 'manager', full_name: 'Керівник' };
      }
      var norm = global.KiasEngine.normalizeKiasPersonName(focusJurist);
      return { id: 'jurist:' + norm.lower, full_name: norm.display };
    },
    apiGetJson: function (path, params) {
      var scope = getScopeObject();
      if (path === '/kias/summary') return global.KiasEngine.getSummary(params, scope);
      if (path === '/kias/quality') return global.KiasEngine.getQuality(params, scope);
      if (path === '/kias/records') return global.KiasEngine.getRecords(params, scope);
      return Promise.reject(new Error('Невідомий маршрут GET: ' + path));
    },
    apiPostJson: function (path, body) {
      var scope = getScopeObject();
      if (path === '/kias/import/start') return global.KiasEngine.importStart(body);
      if (path === '/kias/import/batch') return global.KiasEngine.importBatch(body);
      if (path === '/kias/import/finalize') return global.KiasEngine.importFinalize(body);
      if (path === '/kias/review') return global.KiasEngine.updateReview(body, scope);
      return Promise.reject(new Error('Невідомий маршрут POST: ' + path));
    },
    onDataChanged: function () {
      refreshJuristSelect();
    }
  };

  function updateThemeUi() {
    var isDark = document.documentElement.classList.contains('dark');
    var iconEl = document.getElementById('theme-icon');
    var labelEl = document.getElementById('theme-label');
    if (iconEl) iconEl.textContent = isDark ? 'light_mode' : 'dark_mode';
    if (labelEl) labelEl.textContent = isDark ? 'Світла' : 'Темна';
  }

  function toggleTheme() {
    var isDark = document.documentElement.classList.toggle('dark');
    try {
      localStorage.setItem(THEME_KEY, isDark ? 'dark' : 'light');
    } catch (ignore) {}
    updateThemeUi();
  }

  async function refreshJuristSelect() {
    var sel = document.getElementById('shell-scope-select');
    if (!sel) return;
    var jurists = await global.KiasEngine.getJuristsList();
    if (focusJurist && focusJurist !== 'ALL' && jurists.indexOf(focusJurist) === -1) {
      focusJurist = '';
      try { localStorage.removeItem(FOCUS_KEY); } catch (ignore) {}
    }
    var html = '<option value="ALL"' + (!focusJurist || focusJurist === 'ALL' ? ' selected' : '') + '>Режим керівника (усі юристи)</option>';
    if (jurists.length) {
      html += '<optgroup label="Фокус на юриста">';
      jurists.forEach(function (j) {
        html += '<option value="' + esc(j) + '"' + (focusJurist === j ? ' selected' : '') + '>' + esc(j) + '</option>';
      });
      html += '</optgroup>';
    }
    sel.innerHTML = html;
  }

  function renderMain() {
    var root = document.getElementById('kias-root');
    if (!root) return;
    global.KiasAnalytics.renderView(root, ctx);
  }

  async function handleExportBackup() {
    try {
      var payload = await global.KiasEngine.exportBackupPayload();
      var blob = new Blob([JSON.stringify(payload)], { type: 'application/json;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      var todayStr = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = 'kias-backup-' + todayStr + '.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      showToast('Збережено копію БД: ' + payload.recordsCount + ' записів', 'success');
    } catch (err) {
      showToast('Помилка експорту БД: ' + (err && err.message ? err.message : String(err)), 'error');
    }
  }

  function openBackupImportModal() {
    var html =
      '<div class="flex flex-col gap-gutter-md">' +
        '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Оберіть файл резервної копії <code>kias-backup-*.json</code>, щоб перенести дані та відмітки перевірки з іншого ПК.</p>' +
        '<div class="flex flex-col gap-1.5">' +
          '<label class="inline-flex items-center gap-2 font-label text-label-sm cursor-pointer">' +
            '<input type="radio" name="bkp-mode" value="replace" checked />' +
            '<span>Повністю замінити поточну локальну базу</span>' +
          '</label>' +
          '<label class="inline-flex items-center gap-2 font-label text-label-sm cursor-pointer">' +
            '<input type="radio" name="bkp-mode" value="merge" />' +
            '<span>Об’єднати з поточними даними (оновити за номером справи)</span>' +
          '</label>' +
        '</div>' +
        '<div class="flex items-center justify-end gap-2 pt-2 border-t border-light-outline dark:border-dark-outline">' +
          '<button type="button" id="bkp-cancel" class="px-gutter-md py-2 rounded border border-light-outline dark:border-dark-outline font-label text-label-md">Скасувати</button>' +
          '<label class="inline-flex items-center gap-1.5 px-gutter-md py-2 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-md cursor-pointer">' +
            '<span class="material-symbols-outlined text-[18px]">upload</span>' +
            '<span>Обрати JSON-файл</span>' +
            '<input type="file" id="bkp-modal-file" accept=".json,application/json" class="hidden" />' +
          '</label>' +
        '</div>' +
      '</div>';
    openModal('Імпорт резервної копії БД (.json)', html, { maxWidthClass: 'max-w-lg' });

    var cancelBtn = document.getElementById('bkp-cancel');
    if (cancelBtn) cancelBtn.addEventListener('click', closeModal);

    var fileEl = document.getElementById('bkp-modal-file');
    if (fileEl) {
      fileEl.addEventListener('change', function () {
        var f = fileEl.files && fileEl.files[0];
        if (!f) return;
        var modeEl = document.querySelector('input[name="bkp-mode"]:checked');
        var mode = modeEl ? modeEl.value : 'replace';
        var reader = new FileReader();
        reader.onload = async function (ev) {
          try {
            var parsed = JSON.parse(String(ev.target.result || ''));
            var res = await global.KiasEngine.importBackupPayload(parsed, mode);
            closeModal();
            global.KiasAnalytics.invalidateCache();
            await refreshJuristSelect();
            renderMain();
            showToast('Імпортовано з резервної копії: ' + res.recordsCount + ' записів', 'success');
          } catch (err) {
            showToast('Помилка читання копії JSON: ' + (err && err.message ? err.message : String(err)), 'error');
          }
        };
        reader.onerror = function () {
          showToast('Не вдалося прочитати файл копії', 'error');
        };
        reader.readAsText(f, 'utf-8');
      });
    }
  }

  function openClearDbModal() {
    var html =
      '<div class="flex flex-col gap-gutter-md">' +
        '<p class="font-body text-body-md">Ви дійсно хочете видалити <strong>усі записи КІАС та історію імпортів</strong> з локального сховища браузера (IndexedDB)?</p>' +
        '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Порада: перед очищенням за потреби натисніть «Експорт БД (.json)», щоб зберегти резервну копію.</p>' +
        '<div class="flex items-center justify-end gap-2 pt-2 border-t border-light-outline dark:border-dark-outline">' +
          '<button type="button" id="clr-cancel" class="px-gutter-md py-2 rounded border border-light-outline dark:border-dark-outline font-label text-label-md">Скасувати</button>' +
          '<button type="button" id="clr-confirm" class="px-gutter-md py-2 rounded bg-light-critical dark:bg-dark-critical text-white font-label text-label-md">Так, очистити БД</button>' +
        '</div>' +
      '</div>';
    openModal('Очищення локальної бази КІАС', html, { maxWidthClass: 'max-w-md' });

    var cancelBtn = document.getElementById('clr-cancel');
    if (cancelBtn) cancelBtn.addEventListener('click', closeModal);
    var confirmBtn = document.getElementById('clr-confirm');
    if (confirmBtn) {
      confirmBtn.addEventListener('click', async function () {
        try {
          await global.KiasEngine.clearAllData();
          focusJurist = '';
          try { localStorage.removeItem(FOCUS_KEY); } catch (ignore) {}
          closeModal();
          global.KiasAnalytics.invalidateCache();
          await refreshJuristSelect();
          renderMain();
          showToast('Локальну базу КІАС очищено', 'info');
        } catch (err) {
          showToast('Помилка очищення БД: ' + (err && err.message ? err.message : String(err)), 'error');
        }
      });
    }
  }

  function bindShellEvents() {
    var themeBtn = document.getElementById('btn-theme-toggle');
    if (themeBtn) themeBtn.addEventListener('click', toggleTheme);

    var scopeSel = document.getElementById('shell-scope-select');
    if (scopeSel) {
      scopeSel.addEventListener('change', function () {
        focusJurist = scopeSel.value === 'ALL' ? '' : scopeSel.value;
        try {
          if (focusJurist) localStorage.setItem(FOCUS_KEY, focusJurist);
          else localStorage.removeItem(FOCUS_KEY);
        } catch (ignore) {}
        global.KiasAnalytics.invalidateCache();
        renderMain();
      });
    }

    var expBkpBtn = document.getElementById('btn-backup-export');
    if (expBkpBtn) expBkpBtn.addEventListener('click', handleExportBackup);

    var impBkpBtn = document.getElementById('btn-backup-import');
    if (impBkpBtn) impBkpBtn.addEventListener('click', openBackupImportModal);

    var clearBtn = document.getElementById('btn-clear-db');
    if (clearBtn) clearBtn.addEventListener('click', openClearDbModal);

    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') closeModal();
    });
  }

  async function bootstrap() {
    updateThemeUi();
    bindShellEvents();
    try {
      await global.KiasEngine.init();
      await refreshJuristSelect();
      renderMain();
    } catch (err) {
      var root = document.getElementById('kias-root');
      if (root) {
        root.innerHTML =
          '<div class="p-gutter-lg rounded-lg border border-light-critical bg-light-critical-container text-light-on-critical-container font-body text-body-md">' +
            'Не вдалося ініціалізувати локальну базу IndexedDB: ' + esc(err && err.message ? err.message : String(err)) +
          '</div>';
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
})(window);

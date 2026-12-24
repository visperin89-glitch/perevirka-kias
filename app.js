/**
 * Оболонка веб-додатку «Перевірка КІАС» (GitHub Pages + Cloudflare Workers / D1).
 * Забезпечує:
 * - Індивідуальний вхід за логіном і паролем (Bearer-сесії в D1)
 * - Розмежування прав: керівник бачить усе, керує користувачами, імпортом та резервними копіями;
 *   юрист бачить і позначає виключно власні справи
 * - Перемикач «Фокус на юриста» для керівника, світлу/темну тему, модальні вікна та тости
 */
(function (global) {
  'use strict';

  var API_BASE = global.KIAS_API_BASE || 'https://perevirka-kias-api.odesa-bpd.workers.dev';
  var THEME_KEY = 'kias_theme_v1';
  var TOKEN_KEY = 'kias_auth_token_v1';
  var FOCUS_KEY = 'kias_focus_jurist_v1';

  var authToken = '';
  var currentUser = null;
  var focusJurist = '';
  var juristsCache = [];

  try { authToken = localStorage.getItem(TOKEN_KEY) || ''; } catch (ignore) {}
  try { focusJurist = localStorage.getItem(FOCUS_KEY) || ''; } catch (ignore) {}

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
    }, 4500);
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

  function saveToken(token) {
    authToken = token || '';
    try {
      if (authToken) localStorage.setItem(TOKEN_KEY, authToken);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (ignore) {}
  }

  function clearSessionAndShowLogin(message) {
    saveToken('');
    currentUser = null;
    focusJurist = '';
    juristsCache = [];
    try { localStorage.removeItem(FOCUS_KEY); } catch (ignore) {}
    if (global.KiasAnalytics && global.KiasAnalytics.invalidateCache) {
      global.KiasAnalytics.invalidateCache();
    }
    closeModal();
    renderHeaderControls();
    renderLoginView(message || '');
  }

  async function apiFetch(method, path, params, body, opts) {
    var url = API_BASE + path;
    if (params && typeof params === 'object') {
      var qs = new URLSearchParams();
      Object.keys(params).forEach(function (k) {
        var v = params[k];
        if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      });
      var qsStr = qs.toString();
      if (qsStr) url += '?' + qsStr;
    }

    var headers = {};
    if (authToken) headers['Authorization'] = 'Bearer ' + authToken;
    var fetchOpts = { method: method, headers: headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      fetchOpts.body = JSON.stringify(body);
    }

    var resp = await fetch(url, fetchOpts);
    var data = null;
    try {
      data = await resp.json();
    } catch (ignore) {}

    if (resp.status === 401 && !(opts && opts.skipAuthRedirect)) {
      clearSessionAndShowLogin('Сесію завершено. Увійдіть знову.');
      throw new Error((data && data.error) || 'Потрібна авторизація');
    }
    if (!resp.ok || (data && data.ok === false)) {
      throw new Error((data && data.error) || ('Помилка сервера (' + resp.status + ')'));
    }
    return data || { ok: true };
  }

  function isRealAdmin() {
    return Boolean(currentUser && currentUser.role === 'admin');
  }

  function isEffectiveAdmin() {
    return isRealAdmin() && (!focusJurist || focusJurist === 'ALL');
  }

  var ctx = {
    esc: esc,
    showToast: showToast,
    openModal: openModal,
    closeModal: closeModal,
    getApiBase: function () { return API_BASE; },
    isAdmin: isEffectiveAdmin,
    getCurrentUser: function () {
      if (!currentUser) return null;
      if (isRealAdmin() && focusJurist && focusJurist !== 'ALL') {
        return {
          id: 'focus:' + focusJurist.toLowerCase(),
          full_name: focusJurist,
          role: 'jurist',
          must_change_password: currentUser.must_change_password
        };
      }
      return currentUser;
    },
    apiGetJson: function (path, params) {
      var p = Object.assign({}, params || {});
      if (isRealAdmin() && focusJurist && focusJurist !== 'ALL' &&
          (path === '/kias/summary' || path === '/kias/quality' || path === '/kias/records' ||
           path === '/kias/clients' || path === '/kias/client-cases')) {
        p.focusJurist = focusJurist;
      }
      return apiFetch('GET', path, p);
    },
    apiPostJson: function (path, body) {
      return apiFetch('POST', path, null, body);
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
    try { localStorage.setItem(THEME_KEY, isDark ? 'dark' : 'light'); } catch (ignore) {}
    updateThemeUi();
  }

  function renderHeaderControls() {
    var box = document.getElementById('shell-auth-controls');
    if (!box) return;
    if (!currentUser) {
      box.innerHTML = '';
      return;
    }

    var html = '';
    if (isRealAdmin()) {
      html +=
        '<label class="inline-flex items-center gap-1.5 font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">' +
          '<span class="hidden sm:inline">Режим:</span>' +
          '<select id="shell-scope-select" aria-label="Режим перегляду" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background text-light-on-surface dark:text-dark-on-surface font-body text-body-sm max-w-[220px]">' +
            '<option value="ALL">Режим керівника (усі юристи)</option>' +
          '</select>' +
        '</label>' +
        '<button type="button" id="btn-users-manage" title="Керування логінами та паролями юристів" class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-light-primary/40 bg-light-primary-tint/50 dark:bg-dark-primary-tint/30 text-light-on-primary-tint dark:text-dark-on-primary-tint hover:bg-light-primary-tint font-label text-label-sm transition-colors">' +
          '<span class="material-symbols-outlined text-[16px]">manage_accounts</span>' +
          '<span class="hidden sm:inline">Користувачі</span>' +
        '</button>' +
        '<button type="button" id="btn-backup-export" title="Зберегти резервну копію бази у JSON" class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-surface-variant dark:bg-dark-surface-variant hover:bg-light-primary-tint dark:hover:bg-dark-primary-tint font-label text-label-sm transition-colors">' +
          '<span class="material-symbols-outlined text-[16px]">save</span>' +
          '<span class="hidden xl:inline">Експорт БД</span>' +
        '</button>' +
        '<button type="button" id="btn-backup-import" title="Завантажити резервну копію JSON" class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-surface-variant dark:bg-dark-surface-variant hover:bg-light-primary-tint dark:hover:bg-dark-primary-tint font-label text-label-sm transition-colors">' +
          '<span class="material-symbols-outlined text-[16px]">restore</span>' +
          '<span class="hidden xl:inline">Імпорт БД</span>' +
        '</button>' +
        '<button type="button" id="btn-clear-db" title="Очистити базу КІАС" class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-light-critical/40 dark:border-dark-critical/40 text-light-critical dark:text-dark-critical hover:bg-light-critical-container dark:hover:bg-dark-critical-container font-label text-label-sm transition-colors">' +
          '<span class="material-symbols-outlined text-[16px]">delete_outline</span>' +
        '</button>';
    } else {
      html +=
        '<span class="px-2.5 py-1 rounded-full bg-light-primary-tint dark:bg-dark-primary-tint text-light-on-primary-tint dark:text-dark-on-primary-tint font-label text-label-sm max-w-[240px] truncate" title="' + esc(currentUser.full_name) + '">' +
          esc(currentUser.full_name) +
        '</span>';
    }

    html +=
      '<button type="button" id="btn-change-password" title="Змінити пароль" class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-surface-variant dark:bg-dark-surface-variant hover:bg-light-primary-tint dark:hover:bg-dark-primary-tint font-label text-label-sm transition-colors">' +
        '<span class="material-symbols-outlined text-[16px]">key</span>' +
        '<span class="hidden md:inline">Пароль</span>' +
      '</button>' +
      '<button type="button" id="btn-logout" title="Вийти з акаунту" class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-surface-variant dark:bg-dark-surface-variant hover:bg-light-critical-container dark:hover:bg-dark-critical-container font-label text-label-sm transition-colors">' +
        '<span class="material-symbols-outlined text-[16px]">logout</span>' +
        '<span class="hidden md:inline">Вийти</span>' +
      '</button>';

    box.innerHTML = html;

    var scopeSel = document.getElementById('shell-scope-select');
    if (scopeSel) {
      populateJuristSelect(scopeSel);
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

    var usersBtn = document.getElementById('btn-users-manage');
    if (usersBtn) usersBtn.addEventListener('click', openUsersModal);

    var expBkpBtn = document.getElementById('btn-backup-export');
    if (expBkpBtn) expBkpBtn.addEventListener('click', handleExportBackup);

    var impBkpBtn = document.getElementById('btn-backup-import');
    if (impBkpBtn) impBkpBtn.addEventListener('click', openBackupImportModal);

    var clearBtn = document.getElementById('btn-clear-db');
    if (clearBtn) clearBtn.addEventListener('click', openClearDbModal);

    var pwdBtn = document.getElementById('btn-change-password');
    if (pwdBtn) pwdBtn.addEventListener('click', openChangePasswordModal);

    var logoutBtn = document.getElementById('btn-logout');
    if (logoutBtn) logoutBtn.addEventListener('click', handleLogout);
  }

  function populateJuristSelect(sel) {
    if (!sel) return;
    if (focusJurist && focusJurist !== 'ALL' && juristsCache.indexOf(focusJurist) === -1) {
      focusJurist = '';
      try { localStorage.removeItem(FOCUS_KEY); } catch (ignore) {}
    }
    var html = '<option value="ALL"' + (!focusJurist || focusJurist === 'ALL' ? ' selected' : '') + '>Режим керівника (усі юристи)</option>';
    if (juristsCache.length) {
      html += '<optgroup label="Фокус на юриста">';
      juristsCache.forEach(function (j) {
        html += '<option value="' + esc(j) + '"' + (focusJurist === j ? ' selected' : '') + '>' + esc(j) + '</option>';
      });
      html += '</optgroup>';
    }
    sel.innerHTML = html;
  }

  async function refreshJuristSelect() {
    if (!isRealAdmin()) return;
    try {
      var res = await apiFetch('GET', '/kias/jurists');
      juristsCache = Array.isArray(res.jurists) ? res.jurists : [];
      populateJuristSelect(document.getElementById('shell-scope-select'));
    } catch (ignore) {}
  }

  function renderLoginView(errorMsg) {
    var root = document.getElementById('kias-root');
    if (!root) return;
    root.innerHTML =
      '<div class="max-w-md mx-auto my-8 p-gutter-lg rounded-lg bg-light-surface dark:bg-dark-surface border border-light-outline dark:border-dark-outline shadow-sm flex flex-col gap-gutter-md">' +
        '<div class="flex flex-col items-center text-center gap-2">' +
          '<img src="./assets/logo-color.svg" alt="Логотип БПД" class="bpd-logo-light h-14 w-auto">' +
          '<img src="./assets/logo-white.svg" alt="Логотип БПД" class="bpd-logo-dark h-14 w-auto">' +
          '<h2 class="font-heading text-headline-sm text-light-on-surface dark:text-dark-on-surface">Вхід до системи «Перевірка КІАС»</h2>' +
          '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Спільна хмарна база для керівника та юристів. Усі зміни синхронізуються автоматично.</p>' +
        '</div>' +
        (errorMsg
          ? '<div id="login-error" class="p-2.5 rounded border border-light-critical/40 bg-light-critical-container dark:bg-dark-critical-container text-light-on-critical-container dark:text-dark-on-critical-container font-body text-body-sm">' + esc(errorMsg) + '</div>'
          : '<div id="login-error" class="hidden p-2.5 rounded border border-light-critical/40 bg-light-critical-container dark:bg-dark-critical-container text-light-on-critical-container dark:text-dark-on-critical-container font-body text-body-sm"></div>') +
        '<form id="login-form" class="flex flex-col gap-gutter-sm">' +
          '<label class="flex flex-col gap-1 font-label text-label-sm">Логін' +
            '<input id="login-username" name="username" type="text" autocomplete="username" required placeholder="наприклад: admin або puchkova.i" class="px-3 py-2 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-md" />' +
          '</label>' +
          '<label class="flex flex-col gap-1 font-label text-label-sm">Пароль' +
            '<input id="login-password" name="password" type="password" autocomplete="current-password" required placeholder="Введіть пароль" class="px-3 py-2 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-md" />' +
          '</label>' +
          '<button type="submit" id="login-submit" class="mt-2 inline-flex items-center justify-center gap-1.5 px-gutter-md py-2.5 rounded-md bg-light-primary dark:bg-dark-primary hover:bg-light-primary-hover text-light-on-primary dark:text-dark-on-primary font-label text-label-lg transition-colors">' +
            '<span class="material-symbols-outlined text-[18px]">login</span>' +
            '<span>Увійти</span>' +
          '</button>' +
        '</form>' +
      '</div>';

    var form = document.getElementById('login-form');
    if (form) {
      form.addEventListener('submit', async function (ev) {
        ev.preventDefault();
        var btn = document.getElementById('login-submit');
        var errBox = document.getElementById('login-error');
        var username = (document.getElementById('login-username') || {}).value || '';
        var password = (document.getElementById('login-password') || {}).value || '';
        if (errBox) errBox.classList.add('hidden');
        if (btn) btn.disabled = true;
        try {
          var res = await apiFetch('POST', '/auth/login', null, { username: username.trim(), password: password }, { skipAuthRedirect: true });
          saveToken(res.token);
          currentUser = res.user;
          focusJurist = '';
          try { localStorage.removeItem(FOCUS_KEY); } catch (ignore) {}
          global.KiasAnalytics.invalidateCache();
          renderHeaderControls();
          await refreshJuristSelect();
          renderMain();
          showToast('Вітаємо, ' + currentUser.full_name + '!', 'success');
        } catch (err) {
          if (errBox) {
            errBox.textContent = err && err.message ? err.message : 'Не вдалося увійти';
            errBox.classList.remove('hidden');
          }
        } finally {
          if (btn) btn.disabled = false;
        }
      });
    }
  }

  async function handleLogout() {
    try {
      await apiFetch('POST', '/auth/logout', null, {}, { skipAuthRedirect: true });
    } catch (ignore) {}
    clearSessionAndShowLogin('');
    showToast('Ви вийшли з системи', 'info');
  }

  function renderMain() {
    var root = document.getElementById('kias-root');
    if (!root) return;
    if (!currentUser) {
      renderLoginView('');
      return;
    }
    global.KiasAnalytics.renderView(root, ctx);
  }

  // ==================== Зміна пароля ====================

  function openChangePasswordModal() {
    var html =
      '<form id="pwd-change-form" class="flex flex-col gap-gutter-sm">' +
        '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Введіть поточний та новий пароль (щонайменше 6 символів).</p>' +
        '<label class="flex flex-col gap-1 font-label text-label-sm">Поточний пароль' +
          '<input id="pwd-cur" type="password" required autocomplete="current-password" class="px-3 py-2 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-md" />' +
        '</label>' +
        '<label class="flex flex-col gap-1 font-label text-label-sm">Новий пароль' +
          '<input id="pwd-new" type="password" required minlength="6" autocomplete="new-password" class="px-3 py-2 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-md" />' +
        '</label>' +
        '<label class="flex flex-col gap-1 font-label text-label-sm">Повторіть новий пароль' +
          '<input id="pwd-new2" type="password" required minlength="6" autocomplete="new-password" class="px-3 py-2 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-md" />' +
        '</label>' +
        '<div id="pwd-err" class="hidden p-2 rounded border border-light-critical/40 bg-light-critical-container text-light-on-critical-container font-body text-body-sm"></div>' +
        '<div class="flex justify-end gap-2 pt-2 border-t border-light-outline dark:border-dark-outline">' +
          '<button type="button" id="pwd-cancel" class="px-4 py-2 rounded border border-light-outline dark:border-dark-outline font-label text-label-md">Скасувати</button>' +
          '<button type="submit" id="pwd-save" class="px-4 py-2 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-md">Зберегти пароль</button>' +
        '</div>' +
      '</form>';
    openModal('Зміна пароля', html, { maxWidthClass: 'max-w-md' });

    var cBtn = document.getElementById('pwd-cancel');
    if (cBtn) cBtn.addEventListener('click', closeModal);
    var form = document.getElementById('pwd-change-form');
    if (form) {
      form.addEventListener('submit', async function (ev) {
        ev.preventDefault();
        var curP = (document.getElementById('pwd-cur') || {}).value || '';
        var newP = (document.getElementById('pwd-new') || {}).value || '';
        var newP2 = (document.getElementById('pwd-new2') || {}).value || '';
        var errEl = document.getElementById('pwd-err');
        if (errEl) errEl.classList.add('hidden');
        if (newP !== newP2) {
          if (errEl) { errEl.textContent = 'Нові паролі не збігаються'; errEl.classList.remove('hidden'); }
          return;
        }
        try {
          await apiFetch('POST', '/auth/change-password', null, { currentPassword: curP, newPassword: newP });
          if (currentUser) currentUser.must_change_password = false;
          closeModal();
          renderMain();
          showToast('Пароль успішно змінено', 'success');
        } catch (err) {
          if (errEl) { errEl.textContent = err && err.message ? err.message : String(err); errEl.classList.remove('hidden'); }
        }
      });
    }
  }

  // ==================== Керування користувачами (Admin) ====================

  function showGeneratedPasswordsModal(title, rows) {
    var textBlock = rows.map(function (r) {
      return r.full_name + ' | Логін: ' + r.username + ' | Пароль: ' + r.password;
    }).join('\n');

    var html =
      '<div class="flex flex-col gap-gutter-md">' +
        '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Збережіть або передайте ці доступи юристам. Паролі показуються лише один раз (у базі зберігаються лише їхні криптографічні хеші).</p>' +
        '<div class="overflow-x-auto max-h-72 border border-light-outline dark:border-dark-outline rounded">' +
          '<table class="w-full text-left border-collapse font-body text-body-sm">' +
            '<thead><tr class="border-b border-light-outline dark:border-dark-outline bg-light-surface-variant/60 dark:bg-dark-surface-variant/60 font-label text-label-sm">' +
              '<th class="p-2">ПІБ</th><th class="p-2">Логін</th><th class="p-2">Тимчасовий пароль</th>' +
            '</tr></thead>' +
            '<tbody>' +
              rows.map(function (r) {
                return '<tr class="border-b border-light-outline/40 dark:border-dark-outline/40">' +
                  '<td class="p-2">' + esc(r.full_name) + '</td>' +
                  '<td class="p-2 font-mono text-mono-sm">' + esc(r.username) + '</td>' +
                  '<td class="p-2 font-mono text-mono-sm font-semibold">' + esc(r.password) + '</td>' +
                '</tr>';
              }).join('') +
            '</tbody>' +
          '</table>' +
        '</div>' +
        '<div class="flex flex-wrap justify-end gap-2 pt-2 border-t border-light-outline dark:border-dark-outline">' +
          '<button type="button" id="gen-pwd-copy" class="inline-flex items-center gap-1 px-3 py-1.5 rounded border border-light-outline dark:border-dark-outline font-label text-label-sm">' +
            '<span class="material-symbols-outlined text-[16px]">content_copy</span><span>Копіювати список</span>' +
          '</button>' +
          (global.XLSX
            ? '<button type="button" id="gen-pwd-xlsx" class="inline-flex items-center gap-1 px-3 py-1.5 rounded border border-light-primary/40 bg-light-primary-tint/50 font-label text-label-sm">' +
                '<span class="material-symbols-outlined text-[16px]">download</span><span>Завантажити Excel (.xlsx)</span>' +
              '</button>'
            : '') +
          '<button type="button" id="gen-pwd-back" class="px-4 py-1.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-sm">Повернутися до користувачів</button>' +
        '</div>' +
      '</div>';
    openModal(title, html, { maxWidthClass: 'max-w-2xl' });

    var copyBtn = document.getElementById('gen-pwd-copy');
    if (copyBtn) {
      copyBtn.addEventListener('click', function () {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(textBlock).then(function () {
            showToast('Список скопійовано в буфер обміну', 'success');
          }).catch(function () { showToast('Не вдалося скопіювати', 'warning'); });
        }
      });
    }
    var xlsxBtn = document.getElementById('gen-pwd-xlsx');
    if (xlsxBtn) {
      xlsxBtn.addEventListener('click', function () {
        var sheet = rows.map(function (r) {
          return { 'ПІБ (як у КІАС)': r.full_name, 'Логін': r.username, 'Тимчасовий пароль': r.password, 'Посилання': global.location.origin + global.location.pathname };
        });
        var ws = global.XLSX.utils.json_to_sheet(sheet);
        var wb = global.XLSX.utils.book_new();
        global.XLSX.utils.book_append_sheet(wb, ws, 'Доступи КІАС');
        global.XLSX.writeFile(wb, 'kias-passwords-' + new Date().toISOString().slice(0, 10) + '.xlsx');
      });
    }
    var backBtn = document.getElementById('gen-pwd-back');
    if (backBtn) backBtn.addEventListener('click', openUsersModal);
  }

  async function openUsersModal() {
    openModal('Керування користувачами', '<p class="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant">Завантаження списку користувачів...</p>', { maxWidthClass: 'max-w-4xl' });
    try {
      var [usersRes, juristsRes] = await Promise.all([
        apiFetch('GET', '/users'),
        apiFetch('GET', '/kias/jurists').catch(function () { return { jurists: [] }; })
      ]);
      var users = usersRes.users || [];
      juristsCache = juristsRes.jurists || juristsCache;

      var html =
        '<div class="flex flex-col gap-gutter-md">' +
          '<div class="p-gutter-sm rounded-md border border-light-outline dark:border-dark-outline bg-light-surface-variant/40 dark:bg-dark-surface-variant/40 flex flex-col gap-2">' +
            '<div class="flex flex-wrap items-center justify-between gap-2">' +
              '<span class="font-label text-label-md font-semibold">Додати користувача</span>' +
              '<button type="button" id="usr-bulk-btn" class="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-sm">' +
                '<span class="material-symbols-outlined text-[16px]">group_add</span>' +
                '<span>Створити доступи для всіх юристів із КІАС</span>' +
              '</button>' +
            '</div>' +
            '<form id="usr-add-form" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2 items-end">' +
              '<label class="flex flex-col gap-1 font-label text-label-sm">Логін (латиницею)' +
                '<input id="usr-new-login" required placeholder="puchkova.i" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm" />' +
              '</label>' +
              '<label class="flex flex-col gap-1 font-label text-label-sm lg:col-span-2">ПІБ (як у КІАС)' +
                '<input id="usr-new-name" required list="usr-kias-jurists-dl" placeholder="Пучкова Інна Василівна" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm" />' +
                '<datalist id="usr-kias-jurists-dl">' +
                  juristsCache.map(function (j) { return '<option value="' + esc(j) + '"></option>'; }).join('') +
                '</datalist>' +
              '</label>' +
              '<label class="flex flex-col gap-1 font-label text-label-sm">Роль' +
                '<select id="usr-new-role" class="px-2.5 py-1.5 rounded border border-light-outline dark:border-dark-outline bg-light-background dark:bg-dark-background font-body text-body-sm">' +
                  '<option value="jurist">Юрист</option>' +
                  '<option value="admin">Керівник</option>' +
                '</select>' +
              '</label>' +
              '<button type="submit" class="px-3 py-1.5 rounded border border-light-primary text-light-primary dark:text-dark-primary font-label text-label-sm hover:bg-light-primary-tint/50">Додати</button>' +
            '</form>' +
          '</div>' +
          '<div class="overflow-x-auto border border-light-outline dark:border-dark-outline rounded-md">' +
            '<table class="w-full text-left border-collapse font-body text-body-sm">' +
              '<thead><tr class="border-b border-light-outline dark:border-dark-outline bg-light-surface-variant/60 dark:bg-dark-surface-variant/60 font-label text-label-sm">' +
                '<th class="p-2">Логін</th><th class="p-2">ПІБ</th><th class="p-2">Роль</th><th class="p-2">Статус</th><th class="p-2">Останній вхід</th><th class="p-2 text-right">Дії</th>' +
              '</tr></thead>' +
              '<tbody>' +
                users.map(function (u) {
                  var isSelf = currentUser && u.id === currentUser.id;
                  return '<tr class="border-b border-light-outline/40 dark:border-dark-outline/40">' +
                    '<td class="p-2 font-mono text-mono-sm">' + esc(u.username) + '</td>' +
                    '<td class="p-2 font-label text-label-sm">' + esc(u.full_name) + '</td>' +
                    '<td class="p-2">' + (u.role === 'admin' ? '<span class="px-2 py-0.5 rounded bg-light-primary-tint dark:bg-dark-primary-tint text-light-on-primary-tint dark:text-dark-on-primary-tint text-xs font-label">Керівник</span>' : '<span class="text-xs">Юрист</span>') + '</td>' +
                    '<td class="p-2">' + (u.is_active ? '<span class="text-light-safe dark:text-dark-safe text-xs font-label">Активний</span>' : '<span class="text-light-critical dark:text-dark-critical text-xs font-label">Вимкнено</span>') + '</td>' +
                    '<td class="p-2 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant whitespace-nowrap">' + esc(u.last_login_at || '—') + '</td>' +
                    '<td class="p-2 text-right whitespace-nowrap">' +
                      '<div class="inline-flex gap-1">' +
                        '<button type="button" data-usr-act="reset" data-usr-id="' + esc(u.id) + '" class="usr-act-btn px-2 py-1 rounded border border-light-outline dark:border-dark-outline text-xs font-label">Скинути пароль</button>' +
                        (!isSelf
                          ? '<button type="button" data-usr-act="toggle" data-usr-id="' + esc(u.id) + '" data-usr-active="' + (u.is_active ? '1' : '0') + '" class="usr-act-btn px-2 py-1 rounded border border-light-outline dark:border-dark-outline text-xs font-label">' + (u.is_active ? 'Вимкнути' : 'Увімкнути') + '</button>' +
                            '<button type="button" data-usr-act="delete" data-usr-id="' + esc(u.id) + '" data-usr-name="' + esc(u.username) + '" class="usr-act-btn px-2 py-1 rounded border border-light-critical/40 text-light-critical text-xs font-label">Видалити</button>'
                          : '') +
                      '</div>' +
                    '</td>' +
                  '</tr>';
                }).join('') +
              '</tbody>' +
            '</table>' +
          '</div>' +
        '</div>';

      openModal('Керування користувачами (' + users.length + ')', html, { maxWidthClass: 'max-w-4xl' });

      var addForm = document.getElementById('usr-add-form');
      if (addForm) {
        addForm.addEventListener('submit', async function (ev) {
          ev.preventDefault();
          var loginVal = (document.getElementById('usr-new-login') || {}).value || '';
          var nameVal = (document.getElementById('usr-new-name') || {}).value || '';
          var roleVal = (document.getElementById('usr-new-role') || {}).value || 'jurist';
          try {
            var res = await apiFetch('POST', '/users', null, { username: loginVal, full_name: nameVal, role: roleVal });
            showToast('Користувача створено', 'success');
            showGeneratedPasswordsModal('Доступ створено', [{ full_name: res.user.full_name, username: res.user.username, password: res.initialPassword }]);
          } catch (err) {
            showToast(err && err.message ? err.message : String(err), 'error');
          }
        });
      }

      var bulkBtn = document.getElementById('usr-bulk-btn');
      if (bulkBtn) {
        bulkBtn.addEventListener('click', async function () {
          bulkBtn.disabled = true;
          try {
            var res = await apiFetch('POST', '/users/bulk-from-kias', null, {});
            var created = res.created || [];
            if (!created.length) {
              showToast('Для всіх юристів із бази вже створені акаунти (пропущено: ' + (res.skippedCount || 0) + ')', 'info');
              bulkBtn.disabled = false;
              return;
            }
            showToast('Створено доступів: ' + created.length, 'success');
            showGeneratedPasswordsModal('Нові доступи для юристів (' + created.length + ')', created);
          } catch (err) {
            showToast(err && err.message ? err.message : String(err), 'error');
            bulkBtn.disabled = false;
          }
        });
      }

      document.querySelectorAll('.usr-act-btn').forEach(function (btn) {
        btn.addEventListener('click', async function () {
          var act = btn.getAttribute('data-usr-act');
          var id = btn.getAttribute('data-usr-id');
          try {
            if (act === 'reset') {
              var rr = await apiFetch('PATCH', '/users/' + encodeURIComponent(id), null, { resetPassword: true });
              showGeneratedPasswordsModal('Пароль скинуто', [{ full_name: rr.user.full_name, username: rr.user.username, password: rr.newPassword }]);
            } else if (act === 'toggle') {
              var isAct = btn.getAttribute('data-usr-active') === '1';
              await apiFetch('PATCH', '/users/' + encodeURIComponent(id), null, { is_active: !isAct });
              showToast(!isAct ? 'Акаунт увімкнено' : 'Акаунт вимкнено', 'info');
              openUsersModal();
            } else if (act === 'delete') {
              await apiFetch('DELETE', '/users/' + encodeURIComponent(id));
              showToast('Користувача видалено', 'info');
              openUsersModal();
            }
          } catch (err) {
            showToast(err && err.message ? err.message : String(err), 'error');
          }
        });
      });
    } catch (err) {
      openModal('Керування користувачами', '<p class="text-light-critical">' + esc(err && err.message ? err.message : String(err)) + '</p>', { maxWidthClass: 'max-w-lg' });
    }
  }

  // ==================== Резервна копія та очищення БД ====================

  async function handleExportBackup() {
    try {
      showToast('Формування резервної копії з хмарної БД...', 'info');
      var allRecords = [];
      var imports = [];
      var offset = 0;
      var pageSize = 2000;
      while (true) {
        var res = await apiFetch('GET', '/kias/backup', { limit: pageSize, offset: offset });
        if (offset === 0 && Array.isArray(res.imports)) imports = res.imports;
        var page = res.records || [];
        allRecords = allRecords.concat(page);
        if (!res.hasMore || !page.length) break;
        offset += page.length;
      }
      var payload = {
        schemaVersion: 1,
        app: 'PerevirkaKIAS',
        exportedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
        recordsCount: allRecords.length,
        importsCount: imports.length,
        records: allRecords,
        imports: imports
      };
      var blob = new Blob([JSON.stringify(payload)], { type: 'application/json;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'kias-backup-' + new Date().toISOString().slice(0, 10) + '.json';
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
        '<p class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Оберіть файл резервної копії <code>kias-backup-*.json</code>, щоб завантажити дані та відмітки перевірки у спільну хмарну базу.</p>' +
        '<div class="flex flex-col gap-1.5">' +
          '<label class="inline-flex items-center gap-2 font-label text-label-sm cursor-pointer">' +
            '<input type="radio" name="bkp-mode" value="replace" checked />' +
            '<span>Повністю замінити поточні дані в базі</span>' +
          '</label>' +
          '<label class="inline-flex items-center gap-2 font-label text-label-sm cursor-pointer">' +
            '<input type="radio" name="bkp-mode" value="merge" />' +
            '<span>Об’єднати з поточними даними (оновити за номером справи)</span>' +
          '</label>' +
        '</div>' +
        '<div id="bkp-progress" class="hidden font-label text-label-sm text-light-primary dark:text-dark-primary"></div>' +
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
        var progEl = document.getElementById('bkp-progress');
        var reader = new FileReader();
        reader.onload = async function (ev) {
          try {
            var parsed = JSON.parse(String(ev.target.result || ''));
            if (!parsed || !Array.isArray(parsed.records)) throw new Error('Невірний формат файлу резервної копії JSON');
            if (progEl) { progEl.classList.remove('hidden'); progEl.textContent = 'Підготовка імпорту...'; }
            await apiFetch('POST', '/kias/backup/import-start', null, { mode: mode, imports: parsed.imports || [] });
            var total = parsed.records.length;
            var chunk = 150;
            for (var i = 0; i < total; i += chunk) {
              var slice = parsed.records.slice(i, i + chunk);
              if (progEl) progEl.textContent = 'Завантаження: ' + Math.min(total, i + slice.length) + ' / ' + total;
              await apiFetch('POST', '/kias/backup/import-batch', null, { records: slice });
            }
            if (progEl) progEl.textContent = 'Перерахунок дублів...';
            await apiFetch('POST', '/kias/backup/import-finalize', null, {});
            closeModal();
            global.KiasAnalytics.invalidateCache();
            await refreshJuristSelect();
            renderMain();
            showToast('Імпортовано з резервної копії: ' + total + ' записів', 'success');
          } catch (err) {
            showToast('Помилка імпорту копії JSON: ' + (err && err.message ? err.message : String(err)), 'error');
          }
        };
        reader.readAsText(f, 'utf-8');
      });
    }
  }

  function openClearDbModal() {
    var html =
      '<div class="flex flex-col gap-gutter-md">' +
        '<p class="font-body text-body-md">Ви дійсно хочете видалити <strong>усі записи КІАС та історію імпортів</strong> зі спільної хмарної бази? (Облікові записи користувачів залишаться.)</p>' +
        '<div class="flex items-center justify-end gap-2 pt-2 border-t border-light-outline dark:border-dark-outline">' +
          '<button type="button" id="clr-cancel" class="px-gutter-md py-2 rounded border border-light-outline dark:border-dark-outline font-label text-label-md">Скасувати</button>' +
          '<button type="button" id="clr-confirm" class="px-gutter-md py-2 rounded bg-light-critical dark:bg-dark-critical text-white font-label text-label-md">Так, очистити БД</button>' +
        '</div>' +
      '</div>';
    openModal('Очищення бази КІАС', html, { maxWidthClass: 'max-w-md' });

    var cancelBtn = document.getElementById('clr-cancel');
    if (cancelBtn) cancelBtn.addEventListener('click', closeModal);
    var confirmBtn = document.getElementById('clr-confirm');
    if (confirmBtn) {
      confirmBtn.addEventListener('click', async function () {
        try {
          await apiFetch('POST', '/kias/clear', null, {});
          focusJurist = '';
          juristsCache = [];
          try { localStorage.removeItem(FOCUS_KEY); } catch (ignore) {}
          closeModal();
          global.KiasAnalytics.invalidateCache();
          renderHeaderControls();
          renderMain();
          showToast('Базу КІАС очищено', 'info');
        } catch (err) {
          showToast('Помилка очищення БД: ' + (err && err.message ? err.message : String(err)), 'error');
        }
      });
    }
  }

  async function bootstrap() {
    updateThemeUi();
    var themeBtn = document.getElementById('btn-theme-toggle');
    if (themeBtn) themeBtn.addEventListener('click', toggleTheme);
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') closeModal(); });

    if (!authToken) {
      renderHeaderControls();
      renderLoginView('');
      return;
    }

    try {
      var meRes = await apiFetch('GET', '/auth/me', null, undefined, { skipAuthRedirect: true });
      currentUser = meRes.user;
      renderHeaderControls();
      await refreshJuristSelect();
      renderMain();
    } catch (err) {
      clearSessionAndShowLogin('');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
})(window);

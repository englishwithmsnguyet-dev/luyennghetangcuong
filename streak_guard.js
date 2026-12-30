/**
 * ============================================================================
 * STREAK GUARD & TEACHER UNLOCK ENGINE
 * Dự án: LUYỆN NGHE TĂNG CƯỜNG
 * Kết nối Google Sheets (Apps Script Web App) để:
 * - Tự động khóa đăng nhập nếu học viên bỏ chuỗi (không vào nghe mỗi ngày)
 * - Cho phép học viên gửi yêu cầu xin cô Nguyệt mở khóa ngay trên màn hình khóa
 * - Cung cấp Bảng Quản lý Chuỗi & Mở khóa ngay trong giao diện Giáo viên (PTMN)
 * ============================================================================
 */
(function(root) {
  'use strict';

  // Dán link Google Apps Script Web App sau khi deploy (dạng https://script.google.com/macros/s/.../exec)
  const DEFAULT_STREAK_API_URL = 'https://script.google.com/macros/s/AKfycbxaceuculd0u8GXgITmQraUN8VguLha7-iF6PhGtQJwmP1rSO4pjfsAL_un_d7W3NoK/exec';
  const TEACHER_ADMIN_KEY = 'PTMN_VSTEP_2026';
  const UNLOCK_PASSWORD = 'Iwillgiveyouanotherchance';
  const LS_URL_OVERRIDE_KEY = 'vstep_streak_api_url_override';
  const LS_STREAK_CACHE_PREFIX = 'vstep_streak_cache_';
  const REQUIRED_AUDIO_SECONDS = 8; // Nghe tối thiểu 8 giây hoặc nộp bài để giữ chuỗi ngày hôm nay

  function getApiUrl() {
    if (DEFAULT_STREAK_API_URL && DEFAULT_STREAK_API_URL.startsWith('https://')) {
      return DEFAULT_STREAK_API_URL.trim();
    }
    try {
      const override = localStorage.getItem(LS_URL_OVERRIDE_KEY) || '';
      if (override.startsWith('https://script.google.com/')) {
        return override.trim();
      }
    } catch (e) {}
    return '';
  }

  function getTodayVN() {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ho_Chi_Minh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(new Date());
    } catch (e) {
      const vnDate = new Date(Date.now() + 7 * 3600 * 1000);
      return vnDate.toISOString().slice(0, 10);
    }
  }

  function diffDaysYMD(ymdStart, ymdEnd) {
    if (!ymdStart || !ymdEnd) return 0;
    const p1 = String(ymdStart).split('-').map(Number);
    const p2 = String(ymdEnd).split('-').map(Number);
    if (p1.length !== 3 || p2.length !== 3) return 0;
    const t1 = Date.UTC(p1[0], p1[1] - 1, p1[2]);
    const t2 = Date.UTC(p2[0], p2[1] - 1, p2[2]);
    return Math.round((t2 - t1) / 86400000);
  }

  function slugifyName(str) {
    if (!str) return 'unknown';
    return String(str)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'd')
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'unknown';
  }

  function isChongDiecRow(student) {
    return /^CĐ\s*-/i.test(String((student && student.classCode) || ''));
  }

  function getCompletedDaysFromStorage() {
    try {
      const raw = localStorage.getItem('vstepListeningAnswers');
      if (!raw) return 1;
      const answersObj = JSON.parse(raw);
      if (!answersObj || typeof answersObj !== 'object' || Array.isArray(answersObj)) {
        return 1;
      }
      let completedCount = 0;
      Object.keys(answersObj).forEach((title) => {
        const entry = answersObj[title];
        if (entry && typeof entry === 'object' && !Array.isArray(entry) && Object.keys(entry).length > 0) {
          completedCount += 1;
        }
      });
      return Math.max(1, completedCount);
    } catch (e) {
      return 1;
    }
  }

  function makeStudentKey(name, classCode) {
    return slugifyName(name) + '|' + String(classCode || '').trim().toUpperCase().replace(/\s+/g, '');
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async function callApi(params, timeoutMs = 11000) {
    const baseUrl = getApiUrl();
    if (!baseUrl) {
      return { ok: false, unconfigured: true };
    }

    const qs = new URLSearchParams();
    Object.keys(params || {}).forEach((k) => {
      if (typeof params[k] !== 'undefined' && params[k] !== null) {
        qs.append(k, String(params[k]));
      }
    });

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const resp = await fetch(`${baseUrl}?${qs.toString()}`, {
        method: 'GET',
        cache: 'no-store',
        signal: controller ? controller.signal : undefined
      });
      if (timer) clearTimeout(timer);
      const data = await resp.json();
      return data;
    } catch (err) {
      if (timer) clearTimeout(timer);
      console.warn('[StreakGuard] API error:', err);
      return { ok: false, networkError: true, error: err && err.message ? err.message : 'Network error' };
    }
  }

  const StreakGuard = {
    currentStudent: null,
    currentStreakCount: 0,
    todayDone: false,
    isMissedWarning: false,
    isTeacherMode: false,
    accumulatedAudioSec: 0,
    lastAudioTimeMap: new WeakMap(),
    activityMarkedToday: false,
    currentFilter: 'all',
    currentCourseScope: 'tc',
    currentSearch: '',
    cachedStudents: [],
    cachedConfig: {
      SystemEnabled: true,
      StreakMode: 'STRICT_DAILY',
      RequireActivity: 'ACTIVITY'
    },

    isConfigured() {
      return Boolean(getApiUrl());
    },

    init() {
      this.ensureDomElements();
      this.bindLoginInputReset();
      this.bindAudioAndStudyTracking();
      this.bindAdminModalEvents();
    },

    ensureDomElements() {
      // 1. Khung thông báo khóa tài khoản bên trong Login Modal
      const loginForm = document.getElementById('loginForm');
      if (loginForm && !document.getElementById('streakLockBox')) {
        const lockBox = document.createElement('div');
        lockBox.id = 'streakLockBox';
        lockBox.className = 'streak-lock-box';
        lockBox.style.display = 'none';
        const loginBtn = document.getElementById('btnLogin');
        if (loginBtn && loginBtn.parentNode === loginForm) {
          loginForm.insertBefore(lockBox, loginBtn);
        } else {
          loginForm.appendChild(lockBox);
        }
      }

      // 2. Sidebar pill & Teacher manage button bên trong sidebar-user-card
      const sidebarCard = document.getElementById('sidebar-user-card');
      if (sidebarCard && !document.getElementById('streak-sidebar-pill')) {
        const pill = document.createElement('div');
        pill.id = 'streak-sidebar-pill';
        pill.className = 'streak-sidebar-pill';
        pill.style.display = 'none';
        sidebarCard.appendChild(pill);
      }

      if (sidebarCard && !document.getElementById('btn-teacher-streak-sidebar')) {
        const tBtn = document.createElement('button');
        tBtn.id = 'btn-teacher-streak-sidebar';
        tBtn.type = 'button';
        tBtn.className = 'btn-teacher-streak-sidebar';
        tBtn.style.display = 'none';
        tBtn.innerHTML = `<i class="fa-solid fa-shield-halved"></i><span>MỞ KHÓA CHUỖI</span><span class="teacher-lock-badge" id="teacher-lock-badge" style="display:none;">0</span>`;
        tBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.openAdminModal();
        });
        sidebarCard.appendChild(tBtn);
      }

      // 3. Header quick button cho Giáo viên (cạnh nút SAO LƯU TIẾN ĐỘ)
      const topNav = document.querySelector('.top-nav-bar');
      if (topNav && !document.getElementById('btn-teacher-streak-header')) {
        const hBtn = document.createElement('button');
        hBtn.id = 'btn-teacher-streak-header';
        hBtn.type = 'button';
        hBtn.className = 'btn-teacher-streak-header';
        hBtn.style.display = 'none';
        hBtn.innerHTML = `<i class="fa-solid fa-shield-halved"></i><span>QUẢN LÝ CHUỖI</span><span class="teacher-lock-badge" id="teacher-lock-badge-header" style="display:none;">0</span>`;
        hBtn.addEventListener('click', () => this.openAdminModal());
        const backupHeader = document.getElementById('btn-header-backup');
        if (backupHeader && backupHeader.parentNode === topNav) {
          topNav.insertBefore(hBtn, backupHeader);
        } else {
          topNav.appendChild(hBtn);
        }
      }

      // 4. Teacher Admin Modal Overlay
      if (!document.getElementById('streak-admin-overlay')) {
        const overlay = document.createElement('div');
        overlay.id = 'streak-admin-overlay';
        overlay.className = 'streak-admin-overlay';
        overlay.innerHTML = `
          <div class="streak-admin-card">
            <button type="button" class="backup-close-btn" id="btn-close-streak-admin" aria-label="Đóng">&times;</button>
            <div class="streak-admin-header">
              <div class="streak-admin-title">
                <div class="streak-admin-icon"><i class="fa-solid fa-shield-halved"></i></div>
                <div>
                  <h3>QUẢN LÝ CHUỖI NGHE & MỞ KHÓA HỌC VIÊN</h3>
                  <p>Theo dõi học viên giữ chuỗi hằng ngày, tự động khóa khi bỏ chuỗi và mở khóa chỉ với 1 chạm.</p>
                </div>
              </div>
            </div>

            <div id="streak-setup-banner" class="streak-setup-box" style="display:none;">
              <strong><i class="fa-solid fa-plug-circle-exclamation"></i> Chưa kết nối Google Sheet Quản lý Chuỗi</strong>
              <div style="margin-top:4px;">
                Để kích hoạt khóa tự động trên mọi máy của học viên, cô dán URL Web App từ Google Apps Script vào ô bên dưới (hoặc gửi lại link cho em gắn cố định vào code cho cả lớp):
              </div>
              <div class="streak-setup-url-row">
                <input type="url" id="streak-api-url-input" class="streak-url-input" placeholder="https://script.google.com/macros/s/.../exec">
                <button type="button" class="btn-s-action btn-s-unlock" id="btn-save-streak-url">
                  <i class="fa-solid fa-link"></i> Lưu & Kết nối
                </button>
              </div>
            </div>

            <div class="streak-admin-stats">
              <div class="streak-stat-box">
                <span class="streak-stat-val" id="sa-stat-total">0</span>
                <span class="streak-stat-lbl">Tổng học viên</span>
              </div>
              <div class="streak-stat-box">
                <span class="streak-stat-val" id="sa-stat-active" style="color:#10b981;">0</span>
                <span class="streak-stat-lbl">Đang mở / Học tốt</span>
              </div>
              <div class="streak-stat-box">
                <span class="streak-stat-val" id="sa-stat-warned" style="color:#f59e0b;">0</span>
                <span class="streak-stat-lbl">Bỏ 1 ngày (Cảnh báo)</span>
              </div>
              <div class="streak-stat-box">
                <span class="streak-stat-val" id="sa-stat-locked" style="color:#ef4444;">0</span>
                <span class="streak-stat-lbl">Đang bị khóa</span>
              </div>
              <div class="streak-stat-box">
                <span class="streak-stat-val" id="sa-stat-req" style="color:#8b5cf6;">0</span>
                <span class="streak-stat-lbl">Đang xin mở khóa</span>
              </div>
            </div>

            <div class="streak-config-bar">
              <div class="streak-config-group">
                <label style="font-size:0.78rem;font-weight:800;">
                  Trạng thái khóa bỏ chuỗi:
                  <select id="sa-cfg-enabled" class="streak-select" style="margin-left:6px;">
                    <option value="true">🟢 Đang BẬT (Khóa nếu nghỉ)</option>
                    <option value="false">⏸️ Tạm TẮT toàn hệ thống</option>
                  </select>
                </label>
                <label style="font-size:0.78rem;font-weight:800;">
                  Cách giữ chuỗi:
                  <select id="sa-cfg-activity" class="streak-select" style="margin-left:6px;">
                    <option value="ACTIVITY">🎧 Phải nghe Audio / Làm bài</option>
                    <option value="LOGIN">🔑 Chỉ cần Đăng nhập</option>
                  </select>
                </label>
                <label style="font-size:0.78rem;font-weight:800;">
                  Chủ Nhật:
                  <select id="sa-cfg-sunday" class="streak-select" style="margin-left:6px;">
                    <option value="STRICT_DAILY">Nghe cả Chủ Nhật</option>
                    <option value="ALLOW_SUNDAY_OFF">Miễn Chủ Nhật</option>
                  </select>
                </label>
                <label style="font-size:0.78rem;font-weight:800;">
                  Danh sách:
                  <select id="sa-cfg-scope" class="streak-select" style="margin-left:6px;">
                    <option value="tc">📚 Chỉ Tăng Cường</option>
                    <option value="all">📋 Cả 2 trang web</option>
                  </select>
                </label>
              </div>
              <div style="display:flex;gap:8px;align-items:center;">
                <button type="button" class="btn-s-action btn-s-unlock" id="btn-sa-sync-form" title="Tự động đọc lịch sử đăng nhập từ Google Form và gộp chuỗi">
                  <i class="fa-solid fa-arrows-spin"></i> Đồng bộ từ Google Form
                </button>
                <button type="button" class="btn-s-action btn-s-unlock-keep" id="btn-sa-refresh">
                  <i class="fa-solid fa-arrows-rotate"></i> Tải lại danh sách
                </button>
              </div>
            </div>

            <div class="streak-toolbar">
              <div class="streak-filter-tabs">
                <button type="button" class="streak-filter-btn active" data-filter="all">Tất cả</button>
                <button type="button" class="streak-filter-btn" data-filter="locked">🔒 Bị khóa / Xin mở</button>
                <button type="button" class="streak-filter-btn" data-filter="warned">⚠️ Bỏ 1 ngày (Nhắc nhở)</button>
                <button type="button" class="streak-filter-btn" data-filter="active">🟢 Đang hoạt động</button>
              </div>
              <input type="text" id="sa-search-input" class="streak-search-input" placeholder="Tìm tên học viên hoặc lớp...">
            </div>

            <div class="streak-student-list" id="sa-student-list">
              <div style="text-align:center;padding:28px;color:#94a3b8;font-weight:700;">
                Nhấn "Tải lại danh sách" để xem dữ liệu học viên...
              </div>
            </div>
          </div>
        `;
        document.body.appendChild(overlay);
      }
    },

    bindLoginInputReset() {
      const nameInput = document.getElementById('studentName');
      const classInput = document.getElementById('studentClass');
      const hideLock = () => {
        const box = document.getElementById('streakLockBox');
        if (box) box.style.display = 'none';
      };
      if (nameInput) nameInput.addEventListener('input', hideLock);
      if (classInput) classInput.addEventListener('input', hideLock);
    },

    bindAdminModalEvents() {
      const overlay = document.getElementById('streak-admin-overlay');
      const closeBtn = document.getElementById('btn-close-streak-admin');
      if (closeBtn) {
        closeBtn.addEventListener('click', () => {
          if (overlay) overlay.classList.remove('open');
        });
      }
      if (overlay) {
        overlay.addEventListener('click', (e) => {
          if (e.target === overlay) overlay.classList.remove('open');
        });
      }

      const refreshBtn = document.getElementById('btn-sa-refresh');
      if (refreshBtn) {
        refreshBtn.addEventListener('click', () => this.fetchAndRenderAdminList());
      }

      const syncFormBtn = document.getElementById('btn-sa-sync-form');
      if (syncFormBtn) {
        syncFormBtn.addEventListener('click', async () => {
          syncFormBtn.disabled = true;
          const origText = syncFormBtn.innerHTML;
          syncFormBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Đang gộp dữ liệu...';

          let res = await callApi({
            action: 'syncFromForm',
            adminKey: TEACHER_ADMIN_KEY
          });

          // Nếu chưa tìm thấy sheet trong cùng file, hỏi cô link sheet ngoài
          if (res && !res.ok && res.error && res.error.includes('Chưa tìm thấy sheet')) {
            const extUrl = prompt(
              'Chưa tìm thấy sheet "Câu trả lời biểu mẫu" trong file này.\n\n' +
              'Nếu Google Form của cô lưu kết quả ở một file Google Sheet khác, cô hãy dán đường link (URL) của file Google Sheet đó vào đây để hệ thống tự động gộp nhé:',
              ''
            );
            if (extUrl && extUrl.trim()) {
              syncFormBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Đang gộp từ link ngoài...';
              res = await callApi({
                action: 'syncFromForm',
                adminKey: TEACHER_ADMIN_KEY,
                formSheetUrl: extUrl.trim()
              });
            }
          }

          syncFormBtn.disabled = false;
          syncFormBtn.innerHTML = origText;

          if (res && res.ok) {
            alert(res.message || `Đã tự động gộp thành công ${res.totalSynced || 0} học viên từ Google Form!`);
            await this.fetchAndRenderAdminList();
          } else if (res && res.error) {
            alert('Thông báo: ' + res.error);
          }
        });
      }

      const scopeEl = document.getElementById('sa-cfg-scope');
      if (scopeEl) {
        scopeEl.addEventListener('change', () => {
          this.currentCourseScope = scopeEl.value || 'tc';
          this.renderAdminList();
        });
      }

      const saveUrlBtn = document.getElementById('btn-save-streak-url');
      if (saveUrlBtn) {
        saveUrlBtn.addEventListener('click', async () => {
          const inp = document.getElementById('streak-api-url-input');
          const url = inp ? inp.value.trim() : '';
          if (!url.startsWith('https://script.google.com/')) {
            alert('URL không hợp lệ! Link Apps Script Web App phải bắt đầu bằng https://script.google.com/...');
            return;
          }
          localStorage.setItem(LS_URL_OVERRIDE_KEY, url);
          saveUrlBtn.disabled = true;
          saveUrlBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Đang kiểm tra...';
          const ping = await callApi({ action: 'ping' });
          saveUrlBtn.disabled = false;
          saveUrlBtn.innerHTML = '<i class="fa-solid fa-link"></i> Lưu & Kết nối';
          if (ping && ping.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('✅ Đã kết nối Google Sheet Chuỗi thành công!');
            }
            this.fetchAndRenderAdminList();
          } else {
            alert('Không thể kết nối tới URL này. Cô kiểm tra lại bước Deploy Web App (Who has access: Anyone) nhé!');
          }
        });
      }

      // Config dropdowns
      const onConfigChange = async () => {
        const enabledEl = document.getElementById('sa-cfg-enabled');
        const activityEl = document.getElementById('sa-cfg-activity');
        const sundayEl = document.getElementById('sa-cfg-sunday');
        const res = await callApi({
          action: 'setConfig',
          adminKey: TEACHER_ADMIN_KEY,
          systemEnabled: enabledEl ? enabledEl.value : 'true',
          requireActivity: activityEl ? activityEl.value : 'ACTIVITY',
          streakMode: sundayEl ? sundayEl.value : 'STRICT_DAILY'
        });
        if (res && res.ok) {
          this.cachedConfig = res.config || this.cachedConfig;
          if (typeof window.showToast === 'function') {
            window.showToast('⚙️ Đã cập nhật quy tắc chuỗi trên Google Sheet!');
          }
          this.fetchAndRenderAdminList();
        }
      };

      ['sa-cfg-enabled', 'sa-cfg-activity', 'sa-cfg-sunday'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('change', onConfigChange);
      });

      // Filter buttons
      document.querySelectorAll('.streak-filter-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          document.querySelectorAll('.streak-filter-btn').forEach((b) => b.classList.remove('active'));
          btn.classList.add('active');
          this.currentFilter = btn.dataset.filter || 'all';
          this.renderAdminList();
        });
      });

      const searchInp = document.getElementById('sa-search-input');
      if (searchInp) {
        searchInp.addEventListener('input', () => {
          this.currentSearch = searchInp.value.trim().toLowerCase();
          this.renderAdminList();
        });
      }
    },

    // Kiểm tra khi học viên đăng nhập
    async checkStudentLogin(name, classCode) {
      this.isTeacherMode = false;
      this.isMissedWarning = false;
      this.currentStudent = { name, classCode, key: makeStudentKey(name, classCode) };
      this.toggleTeacherUI(false);

      // Nếu chưa gắn Google Apps Script URL -> cho vào học bình thường (không làm gián đoạn lớp)
      if (!this.isConfigured()) {
        return { allowed: true, unconfigured: true };
      }

      const initialStreak = getCompletedDaysFromStorage();

      const res = await callApi({
        action: 'checkLogin',
        name: name,
        classCode: classCode,
        initialStreak: initialStreak
      });

      const cacheKey = LS_STREAK_CACHE_PREFIX + this.currentStudent.key;

      if (res && res.ok) {
        try {
          localStorage.setItem(cacheKey, JSON.stringify({
            date: getTodayVN(),
            locked: Boolean(res.locked),
            streakCount: res.streakCount || 0,
            todayDone: Boolean(res.todayDone),
            lockReason: res.lockReason || '',
            lastActiveDate: res.lastActiveDate || ''
          }));
        } catch (e) {}

        if (res.locked) {
          this.renderLockedLoginBox(name, classCode, res);
          return { allowed: false, locked: true, data: res };
        }

        this.currentStreakCount = Number(res.streakCount || 1);
        this.todayDone = Boolean(res.todayDone);
        this.activityMarkedToday = this.todayDone;
        this.cachedConfig = res.config || this.cachedConfig;
        this.hideLockedLoginBox();
        this.isMissedWarning = Boolean(res.missedWarning || (res.daysMissed === 1 && !res.todayDone));
        this.renderSidebarStreakPill();

        if (this.isMissedWarning) {
          this.showMissedStreakWarningModal(name, res);
        }

        return { allowed: true, data: res };
      }

      // Trường hợp rớt mạng tạm thời -> kiểm tra cache cục bộ để vẫn giữ kỷ luật nếu đã bị khóa trước đó
      try {
        const cachedRaw = localStorage.getItem(cacheKey);
        if (cachedRaw) {
          const cached = JSON.parse(cachedRaw);
          const gap = diffDaysYMD(cached.lastActiveDate, getTodayVN());
          if (cached.locked || gap >= 3) {
            this.renderLockedLoginBox(name, classCode, Object.assign({}, cached, {
              lockReason: cached.lockReason || `Bỏ chuỗi ${gap - 1} ngày liên tiếp (chế độ ngoại tuyến).`
            }));
            return { allowed: false, locked: true, offlineCached: true };
          } else if (gap === 2) {
            this.hideLockedLoginBox();
            this.isMissedWarning = true;
            this.currentStreakCount = Number(cached.streakCount || 1);
            this.todayDone = false;
            this.renderSidebarStreakPill();
            this.showMissedStreakWarningModal(name, {
              daysMissed: 1,
              streakCount: cached.streakCount || 1,
              lastActiveDate: cached.lastActiveDate
            });
          }
        }
      } catch (e) {}

      // Nếu không kết nối được máy chủ nhưng không có cờ khóa cục bộ -> cho vào học tránh kẹt lớp vì mất mạng
      return { allowed: true, networkFallback: true };
    },

    onTeacherLoggedIn() {
      this.isTeacherMode = true;
      this.currentStudent = null;
      this.hideLockedLoginBox();
      this.toggleTeacherUI(true);
      this.refreshTeacherPendingCount();
    },

    toggleTeacherUI(isTeacher) {
      const sBtn = document.getElementById('btn-teacher-streak-sidebar');
      const hBtn = document.getElementById('btn-teacher-streak-header');
      const pill = document.getElementById('streak-sidebar-pill');

      if (sBtn) sBtn.style.display = isTeacher ? 'flex' : 'none';
      if (hBtn) hBtn.style.display = isTeacher ? 'inline-flex' : 'none';
      if (pill) pill.style.display = isTeacher ? 'none' : (this.isConfigured() ? 'flex' : 'none');
    },

    async refreshTeacherPendingCount() {
      if (!this.isTeacherMode || !this.isConfigured()) return;
      const res = await callApi({
        action: 'listStudents',
        adminKey: TEACHER_ADMIN_KEY
      });
      if (res && res.ok && Array.isArray(res.students)) {
        this.cachedStudents = res.students;
        this.cachedConfig = res.config || this.cachedConfig;
        const lockedCount = res.students.filter((s) => !isChongDiecRow(s)).filter(
          (s) => s.status === 'LOCKED' || s.willBeLockedOnNextLogin
        ).length;
        this.updateTeacherBadges(lockedCount);
      }
    },

    updateTeacherBadges(count) {
      ['teacher-lock-badge', 'teacher-lock-badge-header'].forEach((id) => {
        const el = document.getElementById(id);
        if (!el) return;
        if (count > 0) {
          el.textContent = String(count);
          el.style.display = 'inline-block';
        } else {
          el.style.display = 'none';
        }
      });
    },

    hideLockedLoginBox() {
      const box = document.getElementById('streakLockBox');
      if (box) box.style.display = 'none';
    },

    renderLockedLoginBox(name, classCode, data) {
      const box = document.getElementById('streakLockBox');
      if (!box) return;

      const loginErr = document.getElementById('loginError');
      if (loginErr) loginErr.style.display = 'none';

      const lastDate = data.lastActiveDate || 'Chưa có';
      const oldStreak = data.streakCount || 0;
      const reason = data.lockReason || 'Bạn đã bỏ lỡ chuỗi luyện nghe hằng ngày.';
      const alreadyRequested = Boolean(data.unlockRequested);

      box.innerHTML = `
        <div class="streak-lock-header">
          <div class="streak-lock-icon"><i class="fa-solid fa-lock"></i></div>
          <div>
            <div class="streak-lock-title">TÀI KHOẢN TẠM KHÓA DO BỎ CHUỖI</div>
            <div style="font-size:0.75rem;color:#991b1b;font-weight:700;">Liên hệ Miss Nguyệt để được mở khóa lại</div>
          </div>
        </div>
        <div class="streak-lock-desc">
          ${escapeHtml(reason)}
        </div>
        <div class="streak-lock-meta">
          <span class="streak-lock-chip"><i class="fa-solid fa-user"></i> ${escapeHtml(name)} (${escapeHtml(classCode)})</span>
          <span class="streak-lock-chip"><i class="fa-solid fa-fire"></i> Chuỗi cũ: ${oldStreak} ngày</span>
          <span class="streak-lock-chip"><i class="fa-regular fa-calendar-xmark"></i> Nghe gần nhất: ${escapeHtml(lastDate)}</span>
        </div>
        <div style="margin-top:8px;display:flex;gap:6px;align-items:center;">
          <input type="password" id="streak-unlock-password" class="streak-unlock-note-input" style="margin:0;flex:1;" autocomplete="off" spellcheck="false" placeholder="Nhập mật khẩu mở khóa từ Miss Nguyệt...">
          <button type="button" class="btn-streak-request" id="btn-streak-pw-unlock" style="width:auto;white-space:nowrap;padding:9px 14px;background:linear-gradient(135deg,#10b981,#059669);">
            <i class="fa-solid fa-key"></i> MỞ KHÓA
          </button>
        </div>
        <div id="streak-pw-error" style="display:none;color:#dc2626;font-size:0.78rem;font-weight:700;margin-top:4px;"></div>
        ${alreadyRequested
          ? `<div class="streak-request-sent-badge" id="streak-sent-badge">
               <i class="fa-solid fa-circle-check"></i>
               <span>Đã gửi yêu cầu mở khóa tới Miss Nguyệt! Hãy báo cô kiểm tra mục "Quản lý Chuỗi" rồi nhấn Kiểm tra lại bên dưới.</span>
             </div>`
          : `<input type="text" id="streak-unlock-note" class="streak-unlock-note-input" maxlength="200" placeholder="Hoặc nhập lý do xin mở khóa gửi cô Nguyệt...">`
        }
        <div class="streak-lock-actions" style="margin-top:8px;">
          ${!alreadyRequested ? `
            <button type="button" class="btn-streak-request" id="btn-streak-request-unlock">
              <i class="fa-solid fa-paper-plane"></i> GỬI YÊU CẦU CÔ NGUYỆT MỞ KHÓA
            </button>
          ` : ''}
          <button type="button" class="btn-streak-recheck" id="btn-streak-recheck-login">
            <i class="fa-solid fa-arrows-rotate"></i> KIỂM TRA LẠI (SAU KHI CÔ ĐÃ MỞ)
          </button>
        </div>
      `;

      box.style.display = 'block';

      const pwInput = document.getElementById('streak-unlock-password');
      const pwBtn = document.getElementById('btn-streak-pw-unlock');
      const pwErr = document.getElementById('streak-pw-error');
      const handlePasswordUnlock = async () => {
        const entered = pwInput ? pwInput.value.trim() : '';
        if (!entered) {
          if (pwErr) { pwErr.textContent = 'Vui lòng nhập mật khẩu mở khóa.'; pwErr.style.display = 'block'; }
          if (pwInput) pwInput.focus();
          return;
        }
        if (entered.toLowerCase() !== UNLOCK_PASSWORD.toLowerCase()) {
          if (pwErr) { pwErr.textContent = 'Mật khẩu mở khóa không đúng!'; pwErr.style.display = 'block'; }
          if (pwInput) { pwInput.focus(); pwInput.select(); }
          return;
        }
        if (pwErr) pwErr.style.display = 'none';
        if (pwBtn) {
          pwBtn.disabled = true;
          pwBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> ĐANG MỞ...';
        }
        const key = data.studentKey || makeStudentKey(name, classCode);
        const r = await callApi({
          action: 'unlockStudent',
          adminKey: TEACHER_ADMIN_KEY,
          studentKey: key,
          keepStreak: 'false'
        });
        if (r && r.ok) {
          try { localStorage.removeItem(LS_STREAK_CACHE_PREFIX + key); } catch (e) {}
          this.hideLockedLoginBox();
          notify('🔓 Đã mở khóa thành công! Hãy cố gắng giữ chuỗi lần này nhé!');
          const btnLogin = document.getElementById('btnLogin');
          if (btnLogin) btnLogin.click();
        } else {
          if (pwBtn) {
            pwBtn.disabled = false;
            pwBtn.innerHTML = '<i class="fa-solid fa-key"></i> MỞ KHÓA';
          }
          if (pwErr) {
            pwErr.textContent = 'Không mở khóa được lúc này. Vui lòng kiểm tra mạng hoặc báo Miss Nguyệt!';
            pwErr.style.display = 'block';
          }
        }
      };
      if (pwBtn) pwBtn.addEventListener('click', handlePasswordUnlock);
      if (pwInput) {
        pwInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            handlePasswordUnlock();
          }
        });
      }

      const reqBtn = document.getElementById('btn-streak-request-unlock');
      if (reqBtn) {
        reqBtn.addEventListener('click', async () => {
          const noteInput = document.getElementById('streak-unlock-note');
          const note = noteInput ? noteInput.value.trim() : '';
          reqBtn.disabled = true;
          reqBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> ĐANG GỬI YÊU CẦU...';
          const r = await callApi({
            action: 'requestUnlock',
            name: name,
            classCode: classCode,
            note: note
          });
          if (r && r.ok) {
            this.renderLockedLoginBox(name, classCode, Object.assign({}, data, { unlockRequested: true }));
          } else {
            reqBtn.disabled = false;
            reqBtn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> THỬ GỬI LẠI YÊU CẦU';
            alert('Không gửi được yêu cầu lúc này. Vui lòng kiểm tra kết nối mạng!');
          }
        });
      }

      const recheckBtn = document.getElementById('btn-streak-recheck-login');
      if (recheckBtn) {
        recheckBtn.addEventListener('click', () => {
          const btnLogin = document.getElementById('btnLogin');
          if (btnLogin) btnLogin.click();
        });
      }
    },

    showMissedStreakWarningModal(name, data) {
      this.ensureDomElements();
      let overlay = document.getElementById('streak-warning-overlay');
      if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'streak-warning-overlay';
        overlay.className = 'streak-warning-overlay';
        document.body.appendChild(overlay);
      }

      const streakCount = (data && data.streakCount) || this.currentStreakCount || 1;
      const lastActive = (data && data.lastActiveDate) || 'Hôm qua';

      overlay.innerHTML = `
        <div class="streak-warning-modal-card">
          <button type="button" class="streak-close-btn" id="btn-close-streak-warning" aria-label="Đóng">&times;</button>
          <div class="streak-warning-icon-wrapper">
            <i class="fa-solid fa-triangle-exclamation"></i>
          </div>
          <div class="streak-warning-badge">
            <i class="fa-solid fa-bell"></i> Cảnh báo duy trì chuỗi
          </div>
          <h3 class="streak-warning-title">BẠN ĐÃ BỎ LỠ 1 NGÀY LUYỆN NGHE!</h3>
          <div class="streak-warning-stats">
            <span class="streak-warning-stat-chip"><i class="fa-solid fa-user"></i> ${escapeHtml(name)}</span>
            <span class="streak-warning-stat-chip"><i class="fa-solid fa-fire"></i> Chuỗi: ${streakCount} ngày</span>
            <span class="streak-warning-stat-chip"><i class="fa-regular fa-calendar-xmark"></i> Nghe gần nhất: ${escapeHtml(lastActive)}</span>
          </div>
          <div class="streak-warning-message">
            <p style="margin:0 0 8px 0;">Chào <b>${escapeHtml(name)}</b>! Hôm qua bạn chưa hoàn thành bài nghe hằng ngày.</p>
            <p style="margin:0 0 8px 0;color:#b45309;font-weight:700;">
              ⚠️ <b>Quy định giữ chuỗi:</b> Hôm nay hệ thống vẫn mở để bạn vào học bình thường và tiếp tục duy trì chuỗi.
            </p>
            <p style="margin:0;color:#dc2626;font-weight:800;">
              🚨 <b>Cảnh báo:</b> Nếu hôm nay bạn tiếp tục không nghe <i>(bỏ 2 ngày liên tiếp)</i>, tài khoản sẽ <b>TỰ ĐỘNG BỊ KHÓA</b> vào ngày mai và cần cô Nguyệt duyệt mở khóa lại!
            </p>
          </div>
          <button type="button" class="btn-ack-streak-warning" id="btn-ack-streak-warning">
            <i class="fa-solid fa-headphones"></i> EM HIỂU RỒI, EM VÀO LUYỆN NGHE NGAY!
          </button>
        </div>
      `;

      overlay.classList.add('open');

      const closeAction = () => {
        overlay.classList.remove('open');
        notify('🎧 Hãy nghe tối thiểu 8 giây audio hoặc nộp bài để hoàn thành chuỗi hôm nay nhé!');
      };

      const closeBtn = document.getElementById('btn-close-streak-warning');
      if (closeBtn) closeBtn.addEventListener('click', closeAction);

      const ackBtn = document.getElementById('btn-ack-streak-warning');
      if (ackBtn) ackBtn.addEventListener('click', closeAction);

      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeAction();
      });
    },

    renderSidebarStreakPill() {
      const pill = document.getElementById('streak-sidebar-pill');
      if (!pill || this.isTeacherMode || !this.isConfigured()) return;

      pill.style.display = 'flex';
      if (this.todayDone) {
        pill.classList.add('done');
        pill.classList.remove('warning');
        pill.innerHTML = `<span>🔥 Chuỗi: <b>${this.currentStreakCount}</b> ngày</span><span>✅ Đã nghe hôm nay</span>`;
        pill.title = 'Tuyệt vời! Hôm nay bạn đã hoàn thành giữ chuỗi luyện nghe.';
      } else if (this.isMissedWarning) {
        pill.classList.remove('done');
        pill.classList.add('warning');
        pill.innerHTML = `<span>🔥 Chuỗi: <b>${this.currentStreakCount}</b> ngày</span><span style="color:#d97706;font-weight:900;">⚠️ Cần nghe hôm nay</span>`;
        pill.title = 'Bạn đã bỏ 1 ngày! Hãy nghe Audio hoặc nộp bài hôm nay để tránh bị khóa tài khoản!';
      } else {
        pill.classList.remove('done');
        pill.classList.remove('warning');
        pill.innerHTML = `<span>🔥 Chuỗi: <b>${this.currentStreakCount}</b> ngày</span><span>⏳ Chờ nghe hôm nay</span>`;
        pill.title = 'Hãy nghe Audio tối thiểu 8 giây hoặc nộp bài hôm nay để giữ chuỗi!';
      }
    },

    bindAudioAndStudyTracking() {
      // Theo dõi thời gian nghe audio thực tế (dùng capture phase để bắt mọi thẻ <audio>)
      document.addEventListener('timeupdate', (e) => {
        if (!e.target || e.target.tagName !== 'AUDIO') return;
        if (this.isTeacherMode || this.activityMarkedToday || !this.currentStudent) return;

        const audio = e.target;
        if (audio.paused) return;

        const nowT = audio.currentTime || 0;
        const prevT = this.lastAudioTimeMap.get(audio);
        if (typeof prevT === 'number') {
          const delta = nowT - prevT;
          // Chỉ cộng nếu phát tự nhiên (không tính tua nhanh)
          if (delta > 0 && delta < 2.5) {
            this.accumulatedAudioSec += delta;
          }
        }
        this.lastAudioTimeMap.set(audio, nowT);

        if (this.accumulatedAudioSec >= REQUIRED_AUDIO_SECONDS) {
          this.markTodayActivityDone('Nghe Audio luyện tập');
        }
      }, true);
    },

    async markTodayActivityDone(sourceLabel) {
      if (this.activityMarkedToday || this.isTeacherMode || !this.currentStudent) return;
      this.activityMarkedToday = true;

      if (!this.isConfigured()) return;

      const initialStreak = getCompletedDaysFromStorage();

      const res = await callApi({
        action: 'recordActivity',
        name: this.currentStudent.name,
        classCode: this.currentStudent.classCode,
        initialStreak: initialStreak
      });

      if (res && res.ok) {
        this.todayDone = true;
        this.isMissedWarning = false;
        this.currentStreakCount = Number(res.streakCount || this.currentStreakCount || 1);
        this.renderSidebarStreakPill();
        if (typeof window.showToast === 'function') {
          window.showToast(`🔥 Tuyệt vời! Đã điểm danh chuỗi hôm nay (${this.currentStreakCount} ngày liên tiếp)!`);
        }
      } else {
        this.activityMarkedToday = false;
      }
    },

    // =========================================================================
    // TEACHER ADMIN DASHBOARD
    // =========================================================================
    openAdminModal() {
      this.ensureDomElements();
      const overlay = document.getElementById('streak-admin-overlay');
      const setupBanner = document.getElementById('streak-setup-banner');
      const urlInp = document.getElementById('streak-api-url-input');

      if (overlay) overlay.classList.add('open');

      if (!this.isConfigured()) {
        if (setupBanner) setupBanner.style.display = 'block';
        if (urlInp) urlInp.value = localStorage.getItem(LS_URL_OVERRIDE_KEY) || '';
        this.renderDemoPlaceholderInAdmin();
      } else {
        if (setupBanner) setupBanner.style.display = 'none';
        this.fetchAndRenderAdminList();
      }
    },

    renderDemoPlaceholderInAdmin() {
      const listEl = document.getElementById('sa-student-list');
      if (!listEl) return;
      listEl.innerHTML = `
        <div style="text-align:center;padding:24px;color:#94a3b8;font-size:0.86rem;line-height:1.6;">
          <i class="fa-solid fa-cloud-arrow-up" style="font-size:2rem;color:#f59e0b;margin-bottom:8px;"></i><br/>
          <b>Hệ thống chưa gắn link Google Apps Script.</b><br/>
          Cô làm theo file hướng dẫn <code>google_apps_script_streak.gs</code> rồi dán link Web App vào khung vàng phía trên để xem và mở khóa danh sách học viên theo thời gian thực!
        </div>
      `;
    },

    async fetchAndRenderAdminList() {
      const listEl = document.getElementById('sa-student-list');
      if (listEl) {
        listEl.innerHTML = '<div style="text-align:center;padding:26px;color:#94a3b8;"><i class="fa-solid fa-spinner fa-spin"></i> Đang tải dữ liệu từ Google Sheet...</div>';
      }

      const res = await callApi({
        action: 'listStudents',
        adminKey: TEACHER_ADMIN_KEY
      });

      if (!res || !res.ok) {
        if (listEl) {
          listEl.innerHTML = `<div style="text-align:center;padding:24px;color:#ef4444;font-weight:700;">Không tải được dữ liệu (${escapeHtml(res && res.error ? res.error : 'Lỗi mạng')}). Cô kiểm tra lại link Google Apps Script nhé!</div>`;
        }
        return;
      }

      this.cachedStudents = Array.isArray(res.students) ? res.students : [];
      this.cachedConfig = res.config || this.cachedConfig;
      this.syncConfigDropdowns();
      this.renderAdminList();
    },

    syncConfigDropdowns() {
      const enabledEl = document.getElementById('sa-cfg-enabled');
      const activityEl = document.getElementById('sa-cfg-activity');
      const sundayEl = document.getElementById('sa-cfg-sunday');
      const scopeEl = document.getElementById('sa-cfg-scope');
      if (enabledEl) enabledEl.value = this.cachedConfig.SystemEnabled ? 'true' : 'false';
      if (activityEl) activityEl.value = this.cachedConfig.RequireActivity || 'ACTIVITY';
      if (sundayEl) sundayEl.value = this.cachedConfig.StreakMode || 'STRICT_DAILY';
      if (scopeEl) scopeEl.value = this.currentCourseScope || 'tc';
    },

    renderAdminList() {
      const listEl = document.getElementById('sa-student-list');
      if (!listEl) return;

      const rawAll = this.cachedStudents || [];
      const all = this.currentCourseScope === 'all' ? rawAll : rawAll.filter((s) => !isChongDiecRow(s));
      const lockedList = all.filter((s) => s.status === 'LOCKED' || s.willBeLockedOnNextLogin);
      const reqList = all.filter((s) => s.unlockRequested);
      const warnedList = all.filter((s) => !lockedList.includes(s) && (s.willBeWarnedOnNextLogin || s.daysMissed === 1));
      const activeList = all.filter((s) => !lockedList.includes(s) && !warnedList.includes(s));

      const setTxt = (id, v) => {
        const el = document.getElementById(id);
        if (el) el.textContent = String(v);
      };
      setTxt('sa-stat-total', all.length);
      setTxt('sa-stat-active', activeList.length);
      setTxt('sa-stat-warned', warnedList.length);
      setTxt('sa-stat-locked', lockedList.length);
      setTxt('sa-stat-req', reqList.length);
      const tcLockedCount = rawAll.filter((s) => !isChongDiecRow(s)).filter((s) => s.status === 'LOCKED' || s.willBeLockedOnNextLogin).length;
      this.updateTeacherBadges(tcLockedCount);

      let filtered = all;
      if (this.currentFilter === 'locked') {
        filtered = lockedList;
      } else if (this.currentFilter === 'warned') {
        filtered = warnedList;
      } else if (this.currentFilter === 'active') {
        filtered = activeList;
      }

      if (this.currentSearch) {
        const q = this.currentSearch;
        filtered = filtered.filter((s) =>
          (s.fullName || '').toLowerCase().includes(q) ||
          (s.classCode || '').toLowerCase().includes(q)
        );
      }

      if (filtered.length === 0) {
        listEl.innerHTML = '<div style="text-align:center;padding:28px;color:#94a3b8;font-weight:700;">Chưa có học viên nào khớp bộ lọc này.</div>';
        return;
      }

      listEl.innerHTML = filtered.map((s) => {
        const isLocked = s.status === 'LOCKED' || s.willBeLockedOnNextLogin;
        const isWarned = !isLocked && (s.willBeWarnedOnNextLogin || s.daysMissed === 1);
        const statusPill = s.status === 'LOCKED'
          ? `<span class="streak-status-pill locked">🔒 ĐÃ KHÓA</span>`
          : (s.willBeLockedOnNextLogin
              ? `<span class="streak-status-pill locked">🔒 BỎ CHUỖI (${s.daysMissed} ngày)</span>`
              : (isWarned
                  ? `<span class="streak-status-pill warning">⚠️ BỎ 1 NGÀY (NHẮC NHỞ)</span>`
                  : `<span class="streak-status-pill active">${s.todayDone ? '✅ ĐÃ NGHE HÔM NAY' : '🟢 ĐANG MỞ'}</span>`));

        const reqPill = s.unlockRequested
          ? `<span class="streak-status-pill req">📩 XIN MỞ KHÓA</span>`
          : '';

        const noteHtml = (s.unlockRequested || s.unlockRequestNote || s.lockReason)
          ? `<div class="streak-student-note">
               ${s.lockReason ? `<div><b>Lý do khóa:</b> ${escapeHtml(s.lockReason)}</div>` : ''}
               ${s.unlockRequestNote ? `<div><b>Học viên nhắn:</b> "${escapeHtml(s.unlockRequestNote)}"</div>` : ''}
             </div>`
          : '';

        const editBtn = `
          <button type="button" class="btn-s-action btn-s-edit" data-action="edit-streak" data-key="${escapeHtml(s.studentKey)}" data-name="${escapeHtml(s.fullName)}" data-streak="${s.streakCount}" title="Sửa trực tiếp số ngày chuỗi cho học viên">
            <i class="fa-solid fa-pen-to-square"></i> Sửa chuỗi
          </button>
        `;

        const actionBtns = isLocked
          ? `
              <button type="button" class="btn-s-action btn-s-unlock" data-action="unlock" data-key="${escapeHtml(s.studentKey)}" title="Mở khóa và đặt lại chuỗi về 1">
                <i class="fa-solid fa-lock-open"></i> Mở khóa
              </button>
              <button type="button" class="btn-s-action btn-s-unlock-keep" data-action="unlock-keep" data-key="${escapeHtml(s.studentKey)}" title="Mở khóa và giữ nguyên số ngày chuỗi cũ">
                <i class="fa-solid fa-heart"></i> Mở & Giữ chuỗi
              </button>
              ${editBtn}
            `
          : `
              <button type="button" class="btn-s-action btn-s-lock" data-action="lock" data-key="${escapeHtml(s.studentKey)}">
                <i class="fa-solid fa-lock"></i> Khóa thủ công
              </button>
              ${editBtn}
            `;

        return `
          <div class="streak-student-row ${isLocked ? 'is-locked' : ''} ${isWarned ? 'is-warned' : ''}">
            <div class="streak-student-main">
              <div class="streak-student-top">
                <span class="streak-student-name">${escapeHtml(s.fullName)}</span>
                <span class="streak-class-tag">${escapeHtml(s.classCode)}</span>
                ${statusPill}
                ${reqPill}
              </div>
              <div class="streak-student-sub">
                <span>🔥 Chuỗi: <b>${s.streakCount}</b> ngày (Kỷ lục: ${s.bestStreak})</span>
                <span>📅 Nghe gần nhất: <b>${escapeHtml(s.lastActiveDate || '--')}</b></span>
                <span>📚 Tổng ngày: ${s.totalDays}</span>
              </div>
              ${noteHtml}
            </div>
            <div class="streak-student-actions">
              ${actionBtns}
            </div>
          </div>
        `;
      }).join('');

      listEl.querySelectorAll('.btn-s-action').forEach((btn) => {
        btn.addEventListener('click', () => this.handleAdminRowAction(btn));
      });
    },

    async handleAdminRowAction(btn) {
      const actionType = btn.dataset.action;
      const key = btn.dataset.key;
      if (!key) return;

      btn.disabled = true;
      const origHtml = btn.innerHTML;
      btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Đang xử lý...';

      let res;
      if (actionType === 'unlock' || actionType === 'unlock-keep') {
        res = await callApi({
          action: 'unlockStudent',
          adminKey: TEACHER_ADMIN_KEY,
          studentKey: key,
          keepStreak: actionType === 'unlock-keep' ? 'true' : 'false'
        });
      } else if (actionType === 'lock') {
        const reason = prompt('Nhập lý do khóa tài khoản này (hoặc nhấn OK để dùng mặc định):', 'Khóa bởi Miss Nguyệt');
        if (reason === null) {
          btn.disabled = false;
          btn.innerHTML = origHtml;
          return;
        }
        res = await callApi({
          action: 'lockStudent',
          adminKey: TEACHER_ADMIN_KEY,
          studentKey: key,
          reason: reason
        });
      } else if (actionType === 'edit-streak') {
        const studentName = btn.dataset.name || 'học viên';
        const currentStreak = btn.dataset.streak || '1';
        const inputVal = prompt(`Nhập số ngày chuỗi mới cho "${studentName}" (VD: 9):`, currentStreak);
        if (inputVal === null) {
          btn.disabled = false;
          btn.innerHTML = origHtml;
          return;
        }
        const newStreak = parseInt(inputVal.trim(), 10);
        if (isNaN(newStreak) || newStreak < 0 || newStreak > 999) {
          alert('Vui lòng nhập một số ngày chuỗi hợp lệ (từ 0 đến 999)!');
          btn.disabled = false;
          btn.innerHTML = origHtml;
          return;
        }
        res = await callApi({
          action: 'updateStudentStreak',
          adminKey: TEACHER_ADMIN_KEY,
          studentKey: key,
          newStreak: String(newStreak)
        });
        if (res && res.ok && typeof window.showToast === 'function') {
          window.showToast(`✏️ Đã cập nhật chuỗi cho ${studentName} thành ${newStreak} ngày!`);
        }
      }

      if (res && res.ok) {
        if (typeof window.showToast === 'function') {
          window.showToast(actionType === 'lock' ? '🔒 Đã khóa học viên thành công!' : '🔓 Đã mở khóa cho học viên! Em ấy có thể đăng nhập lại ngay.');
        }
        await this.fetchAndRenderAdminList();
      } else {
        btn.disabled = false;
        btn.innerHTML = origHtml;
        alert('Có lỗi xảy ra khi cập nhật Google Sheet. Vui lòng thử lại!');
      }
    }
  };

  root.StreakGuard = StreakGuard;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => StreakGuard.init());
  } else {
    StreakGuard.init();
  }

})(typeof window !== 'undefined' ? window : global);

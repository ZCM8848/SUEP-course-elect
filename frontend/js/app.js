(function () {
  // State
  let elections = {}; // name -> id
  let electionNames = {}; // id -> name
  let activeElectionId = null;
  let electionState = {}; // id -> { courses, selectedIds, lastCheckedId, query, onlyAvailable, sortKey, sortDir, loading, loaded, error, requestSeq }
  let configLoaded = false;
  let saveTimer = null;
  let preferredElectionId = null;
  let startMode = "immediate"; // "immediate" | "scheduled"
  let isTaskLocked = false;
  let wasActive = false;
  let manualStop = false;
  let lastScheduledTarget = null;
  let clearConfirmTimer = null;
  let clearConfirmArmed = false;
  let authCollapsed = false;
  let statusTimer = null;
  let statusEpoch = 0;
  let isDemoMode = false;
  let hoveredCourse = null;
  let lastScheduleAnalysis = null;
  let timetableCollapsed = false;
  let timetableWeekFilter = "all";
  let timetableShowElected = true;
  let timetableShowChecked = true;
  let timetableShowWeekend = false;
  const MAX_LOG_LINES = 800;

  // DOM helpers
  const $ = (sel) => document.querySelector(sel);

  function getElectionState(electionId) {
    if (!electionState[electionId]) {
      electionState[electionId] = {
        courses: [],
        electedCourses: [],
        selectedIds: new Set(),
        lastCheckedId: null,
        query: "",
        onlyAvailable: false,
        hideConflicts: false,
        sortKey: null,
        sortDir: "asc",
        loading: false,
        loaded: false,
        error: null,
        requestSeq: 0,
      };
    }
    return electionState[electionId];
  }

  function getActiveElectedCourses() {
    const merged = [];
    const seen = new Set();
    const pushList = (list) => {
      for (const c of list || []) {
        if (!c || c.id === undefined || c.id === null) continue;
        const cid = String(c.id);
        if (seen.has(cid)) continue;
        seen.add(cid);
        merged.push(c);
      }
    };
    if (activeElectionId && electionState[activeElectionId]) {
      pushList(electionState[activeElectionId].electedCourses);
    }
    Object.values(electionState).forEach((st) => pushList(st.electedCourses));
    return merged;
  }

  function courseKey(electionId, courseId) {
    return `${electionId || ""}::${courseId || ""}`;
  }

  function addLog(level, message, time) {
    const terminal = $("#terminal");
    if (!terminal) return;
    const distanceFromBottom =
      terminal.scrollHeight - terminal.scrollTop - terminal.clientHeight;
    const shouldAutoScroll = distanceFromBottom <= 36;

    const now = time ? new Date(time) : new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const timeStr = `[${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(
      now.getSeconds()
    )}]`;
    const line = document.createElement("div");
    line.className = "terminal-line";
    const spanTime = document.createElement("span");
    spanTime.className = "terminal-time";
    spanTime.textContent = timeStr;
    const spanMsg = document.createElement("span");
    spanMsg.className = `terminal-${level}`;
    spanMsg.textContent = message;
    line.append(spanTime, spanMsg);
    terminal.appendChild(line);
    while (terminal.children.length > MAX_LOG_LINES) {
      terminal.removeChild(terminal.firstElementChild);
    }

    if (shouldAutoScroll) {
      terminal.scrollTop = terminal.scrollHeight;
      $("#btn-jump-log-bottom")?.classList.add("hidden");
    } else {
      $("#btn-jump-log-bottom")?.classList.remove("hidden");
    }
  }

  function updateWsStatus(status) {
    const el = $("#ws-status");
    if (!el) return;
    const text = el.querySelector(".ws-text");
    el.classList.remove("connected", "disconnected", "error");
    if (status === "connected") {
      el.classList.add("connected");
      if (text) text.textContent = "已连接";
    } else if (status === "error") {
      el.classList.add("error");
      if (text) text.textContent = "连接异常";
    } else {
      el.classList.add("disconnected");
      if (text) text.textContent = "重连中";
    }
  }

  function handleAuthError(e) {
    if (e && e.status === 401) {
      updateLoginStatus({ logged_in: false });
    }
  }

  function setAuthCollapsed(collapsed) {
    authCollapsed = Boolean(collapsed);
    const body = $("#auth-body");
    const btn = $("#btn-toggle-auth");
    if (body) body.classList.toggle("hidden", authCollapsed);
    if (btn) btn.textContent = authCollapsed ? "展开" : "收起";
  }

  function updateLoginStatus(me) {
    const dot = $("#status-dot");
    const text = $("#status-text");
    const badge = $("#login-badge");
    if (me && me.logged_in) {
      dot.classList.remove("offline");
      text.textContent = me.username || "已登录";
      badge.className = "badge badge-green";
      badge.textContent = "已登录";
    } else {
      dot.classList.add("offline");
      text.textContent = "未登录";
      badge.className = "badge badge-red";
      badge.textContent = "未登录";
      setAuthCollapsed(false);
    }
  }

  function showToast(level, message, durationMs = 3500) {
    const container = $("#toast-container");
    if (!container || !message) return;
    const toast = document.createElement("div");
    toast.className = `toast toast-${level || "info"}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, durationMs);
  }

  function updateDemoUI(enabled) {
    isDemoMode = Boolean(enabled);
    const badge = $("#demo-badge");
    const btn = $("#btn-demo-toggle");
    if (isDemoMode) {
      badge.classList.remove("hidden");
      btn.textContent = "关闭 Demo 模式";
      btn.classList.add("btn-orange");
      btn.classList.remove("btn-ghost");
    } else {
      badge.classList.add("hidden");
      btn.textContent = "开启 Demo 模式";
      btn.classList.remove("btn-orange");
      btn.classList.add("btn-ghost");
    }
  }

  async function toggleDemo() {
    const next = $("#demo-badge").classList.contains("hidden");
    try {
      if (!next) {
        // Exiting Demo mode: stop active Demo task, wipe Demo courses & caches
        if (wasActive || Countdown.active) {
          manualStop = true;
          statusEpoch += 1;
          await API.stop().catch(() => {});
        }
        await API.setDemo(false);
        updateDemoUI(false);

        const removed = TreeController.removeDemoTasks();
        elections = {};
        electionNames = {};
        electionState = {};
        activeElectionId = null;
        if (
          preferredElectionId &&
          String(preferredElectionId).startsWith("demo-")
        ) {
          preferredElectionId = null;
        }
        hoveredCourse = null;
        lastScheduledTarget = null;
        Countdown.stop();
        Countdown.setOffset(0, false);
        if (startMode === "scheduled") {
          const t = Countdown.getInputTarget();
          if (t && t.getTime() > Date.now()) {
            Countdown.setTarget(t);
            Countdown.setStatePill("preview", "待启动");
          } else {
            Countdown.setTarget(null);
            Countdown.setStatePill("preview", "待启动");
          }
        } else {
          Countdown.setStatePill("idle", "立即模式");
        }
        wasActive = false;
        manualStop = false;
        updateTaskStatusUI({ running: false, scheduled: false });
        renderElectionTabs();
        recomputeSchedulesAndConflicts();
        await saveConfig();

        const me = await API.me().catch(() => null);
        const removedMsg =
          removed.removedCourses > 0 || removed.removedGroups > 0
            ? `（已清理 ${removed.removedCourses} 门 Demo 课程、${removed.removedGroups} 个空组）`
            : "（已清空 Demo 选课）";
        addLog("info", `Demo 模式已关闭${removedMsg}`);
        showToast("info", `已退出 Demo 模式${removedMsg}`);

        if (me && me.logged_in) {
          await loadElections();
        }
        return;
      }

      await API.setDemo(true);
      updateDemoUI(true);
      addLog("info", "Demo 模式已开启");
      showToast("info", "Demo 模式已开启");
      electionState = {};
      activeElectionId = null;
      hoveredCourse = null;
      renderElectionTabs();
      recomputeSchedulesAndConflicts();
      await loadElections();
    } catch (e) {
      addLog("error", "设置 Demo 模式失败: " + e.message);
      showToast("error", "设置 Demo 模式失败: " + e.message);
    }
  }

  async function loadMe() {
    try {
      const me = await API.me();
      updateLoginStatus(me);
      if (me.username && !($("#username").value || "").trim()) {
        $("#username").value = me.username;
      }
      return me;
    } catch (e) {
      addLog("error", "获取登录状态失败: " + e.message);
      return null;
    }
  }

  function setStartMode(mode, shouldSave = true, options = {}) {
    const { autoFill = true } = options;
    startMode = mode === "scheduled" ? "scheduled" : "immediate";
    $("#mode-immediate").classList.toggle("active", startMode === "immediate");
    $("#mode-scheduled").classList.toggle("active", startMode === "scheduled");
    $("#target-time-controls").classList.toggle(
      "hidden",
      startMode !== "scheduled"
    );
    $("#immediate-hint").classList.toggle("hidden", startMode === "scheduled");
    Countdown.setStandbyText(startMode === "immediate");
    if (startMode === "scheduled") {
      const target = Countdown.getInputTarget();
      if (!target && autoFill) {
        Countdown.setPresetOffsetMinutes(5);
      } else if (target) {
        Countdown.setTarget(target);
      }
      if (!Countdown.active) {
        Countdown.setStatePill("preview", "待启动");
      }
    } else if (!Countdown.active) {
      Countdown.setTarget(null);
      Countdown.resetDisplay();
      Countdown.setStatePill("idle", "立即模式");
    }
    if (shouldSave) scheduleSaveConfig();
  }

  function applyLoadedConfig(cfg) {
    if (!cfg) {
      configLoaded = true;
      return;
    }
    if (cfg.interval !== undefined && cfg.interval !== null) {
      $("#interval").value = cfg.interval;
    }
    if (cfg.threads_interval !== undefined && cfg.threads_interval !== null) {
      $("#threads-interval").value = cfg.threads_interval;
    }
    if (cfg.max_retries !== undefined && cfg.max_retries !== null) {
      $("#max-retries").value = cfg.max_retries;
    }
    if (cfg.tasks && Array.isArray(cfg.tasks) && cfg.tasks.length > 0) {
      TreeController.importTasks(cfg.tasks, { silent: true });
    }
    if (cfg.election_id) {
      preferredElectionId = cfg.election_id;
    }
    let hasFutureTarget = false;
    if (cfg.target_server_time) {
      const d = new Date(cfg.target_server_time);
      if (!isNaN(d.getTime()) && d.getTime() > Date.now()) {
        Countdown.els.input.value = Countdown.formatLocalInput(d);
        Countdown.setTarget(d);
        hasFutureTarget = true;
      }
    }
    if (cfg.start_mode === "scheduled" && hasFutureTarget) {
      setStartMode("scheduled", false);
    } else {
      setStartMode("immediate", false);
    }
    configLoaded = true;
    syncTreeUiMeta();
    recomputeSchedulesAndConflicts();
  }

  async function loadElections() {
    try {
      elections = await API.elections();
      electionNames = Object.fromEntries(
        Object.entries(elections).map(([name, id]) => [id, name])
      );
      if (activeElectionId && !electionNames[activeElectionId]) {
        activeElectionId = null;
      }
      if (
        !activeElectionId &&
        preferredElectionId &&
        electionNames[preferredElectionId]
      ) {
        activeElectionId = preferredElectionId;
      }
      if (!activeElectionId && Object.keys(elections).length > 0) {
        activeElectionId = Object.values(elections)[0];
      }
      renderElectionTabs();
      if (activeElectionId) {
        await switchElection(activeElectionId, false);
      } else {
        renderCourses();
      }
      addLog("success", `已加载 ${Object.keys(elections).length} 个选课批次`);
    } catch (e) {
      handleAuthError(e);
      addLog("error", "获取选课批次失败: " + e.message);
      renderElectionTabs();
      renderCourses();
    }
  }

  function renderElectionTabs() {
    const tabs = $("#election-tabs");
    tabs.textContent = "";
    const names = Object.keys(elections);
    if (names.length === 0) {
      const empty = document.createElement("div");
      empty.className = "text-muted";
      empty.textContent = "暂无批次，请先刷新";
      tabs.appendChild(empty);
      return;
    }
    names.forEach((name) => {
      const id = elections[name];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className =
        "election-tab" + (id === activeElectionId ? " active" : "");
      btn.textContent = name;
      btn.onclick = () => switchElection(id, false);
      tabs.appendChild(btn);
    });
  }

  async function switchElection(electionId, forceRefresh) {
    activeElectionId = electionId;
    renderElectionTabs();
    const state = getElectionState(electionId);
    $("#course-search").value = state.query || "";
    $("#btn-clear-search").classList.toggle("hidden", !state.query);
    $("#filter-only-available").checked = Boolean(state.onlyAvailable);
    $("#filter-hide-conflicts").checked = Boolean(state.hideConflicts);
    hoveredCourse = null;
    if ((!state.loaded && !state.loading) || forceRefresh) {
      await loadCourses(electionId);
    } else {
      renderCourses();
      renderTimetable();
    }
  }

  async function loadCourses(electionId) {
    if (!electionId) return;
    const state = getElectionState(electionId);
    const seq = ++state.requestSeq;
    state.loading = true;
    state.error = null;
    if (activeElectionId === electionId) {
      renderCourses();
    }
    try {
      const check = $("#check-availability").checked;
      const courses = await API.courses(electionId, check);
      if (state.requestSeq !== seq) return;
      state.courses = Array.isArray(courses) ? courses : [];
      const elected = await API.electedCourses(electionId).catch(() => []);
      if (state.requestSeq !== seq) return;
      state.electedCourses = Array.isArray(elected) ? elected : [];
      const validIds = new Set(state.courses.map((c) => String(c.id)));
      state.selectedIds = new Set(
        Array.from(state.selectedIds).filter((id) => validIds.has(id))
      );
      if (state.lastCheckedId && !validIds.has(state.lastCheckedId)) {
        state.lastCheckedId = null;
      }
      state.loaded = true;
      state.loading = false;
      state.error = null;
      const enriched = TreeController.enrichCourseSchedules(
        electionId,
        state.courses
      );
      if (enriched) {
        scheduleSaveConfig();
      }
      if (activeElectionId === electionId) {
        recomputeSchedulesAndConflicts();
        const elText =
          state.electedCourses.length > 0
            ? `，已选 ${state.electedCourses.length} 门`
            : "";
        addLog(
          "success",
          `[${electionNames[electionId] || electionId}] 已加载 ${
            state.courses.length
          } 门课程${elText}`
        );
      }
    } catch (e) {
      if (state.requestSeq !== seq) return;
      state.loading = false;
      state.loaded = false;
      state.error = e.message || "未知错误";
      handleAuthError(e);
      addLog("error", "加载课程失败: " + state.error);
      if (activeElectionId === electionId) {
        renderCourses();
      }
    }
  }

  function getFilteredCourses(state) {
    const search = (state.query || "").trim().toLowerCase();
    const electedCourses = getActiveElectedCourses();
    const analysis =
      lastScheduleAnalysis ||
      ScheduleEngine.analyzeTaskTree(TreeController.tasks, electedCourses);
    const list = state.courses.filter((c) => {
      if (state.onlyAvailable && c.available !== true) {
        return false;
      }
      if (state.hideConflicts && activeElectionId) {
        const cand = ScheduleEngine.analyzeCourseCandidate(
          c,
          activeElectionId,
          analysis,
          TreeController.tasks,
          TreeController.targetGroupId,
          electedCourses
        );
        if (!cand.inTree && cand.level === "hard") {
          return false;
        }
      }
      if (!search) return true;
      const text = `${c.id || ""} ${c.no || ""} ${c.name || ""} ${
        c.teachers || ""
      } ${c.schedule_text || ""} ${c.courseTypeName || ""}`.toLowerCase();
      return text.includes(search);
    });

    if (state.sortKey) {
      const dir = state.sortDir === "desc" ? -1 : 1;
      const key = state.sortKey;
      list.sort((a, b) => {
        if (key === "id") {
          const na = Number(a.id);
          const nb = Number(b.id);
          if (Number.isFinite(na) && Number.isFinite(nb)) {
            return (na - nb) * dir;
          }
          return String(a.id || "").localeCompare(String(b.id || "")) * dir;
        }
        if (key === "available") {
          const score = (c) => {
            if (c.sc !== undefined && c.lc !== undefined) {
              return Number(c.lc) - Number(c.sc);
            }
            if (c.available === true) return 1;
            if (c.available === false) return 0;
            return -1;
          };
          return (score(a) - score(b)) * dir;
        }
        return (
          String(a[key] || "").localeCompare(String(b[key] || ""), "zh-CN") * dir
        );
      });
    }
    return list;
  }

  function updateSortHeaders(state) {
    document.querySelectorAll("#course-table th.sortable").forEach((th) => {
      th.classList.remove("sort-asc", "sort-desc");
      if (state && th.dataset.sort === state.sortKey) {
        th.classList.add(
          state.sortDir === "desc" ? "sort-desc" : "sort-asc"
        );
      }
    });
  }

  function renderCourses(flashCourseId = null) {
    const tbody = $("#course-tbody");
    const selectAll = $("#course-select-all");
    const summary = $("#course-selection-summary");
    tbody.textContent = "";

    if (!activeElectionId) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 7;
      td.className = "text-muted";
      td.style.textAlign = "center";
      td.textContent = "请先选择选课批次";
      tr.appendChild(td);
      tbody.appendChild(tr);
      selectAll.checked = false;
      selectAll.indeterminate = false;
      selectAll.disabled = true;
      summary.textContent = "0 / 0 门";
      updateSortHeaders(null);
      syncBatchBar();
      return;
    }

    const state = getElectionState(activeElectionId);
    updateSortHeaders(state);

    if (state.loading) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 7;
      td.className = "text-muted";
      td.style.textAlign = "center";
      td.textContent = "加载中...";
      tr.appendChild(td);
      tbody.appendChild(tr);
      selectAll.checked = false;
      selectAll.indeterminate = false;
      selectAll.disabled = true;
      summary.textContent = "加载中...";
      syncBatchBar();
      return;
    }

    if (state.error) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 7;
      td.style.textAlign = "center";
      const wrap = document.createElement("div");
      wrap.className = "error-row-wrap";
      const msg = document.createElement("div");
      msg.className = "text-red";
      msg.textContent = `加载失败：${state.error}`;
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn btn-cyan btn-xs";
      retryBtn.textContent = "重试";
      retryBtn.onclick = () => loadCourses(activeElectionId);
      wrap.append(msg, retryBtn);
      td.appendChild(wrap);
      tr.appendChild(td);
      tbody.appendChild(tr);
      selectAll.checked = false;
      selectAll.indeterminate = false;
      selectAll.disabled = true;
      summary.textContent = "加载失败";
      syncBatchBar();
      return;
    }

    const filtered = getFilteredCourses(state);
    const inTaskKeys = TreeController.getCourseKeys();
    const electedCourses = getActiveElectedCourses();
    const analysis =
      lastScheduleAnalysis ||
      ScheduleEngine.analyzeTaskTree(TreeController.tasks, electedCourses);
    summary.textContent = `显示 ${filtered.length} / ${state.courses.length} 门`;

    if (filtered.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 7;
      td.className = "text-muted";
      td.style.textAlign = "center";
      td.textContent =
        state.courses.length === 0
          ? "当前批次暂无可选课程（可能尚未开放选课）"
          : "无匹配课程";
      tr.appendChild(td);
      tbody.appendChild(tr);
      selectAll.checked = false;
      selectAll.indeterminate = false;
      selectAll.disabled = true;
      syncBatchBar();
      return;
    }

    let visibleCheckedCount = 0;
    filtered.forEach((c) => {
      const cid = String(c.id);
      const checked = state.selectedIds.has(cid);
      if (checked) visibleCheckedCount += 1;
      const cand = ScheduleEngine.analyzeCourseCandidate(
        c,
        activeElectionId,
        analysis,
        TreeController.tasks,
        TreeController.targetGroupId,
        electedCourses
      );

      const tr = document.createElement("tr");
      tr.dataset.courseId = cid;
      if (checked) tr.classList.add("course-row-checked");
      if (cand.level === "hard") {
        tr.classList.add("course-row-conflict");
        tr.title = cand.tooltip || "时间冲突";
      } else if (cand.level === "alternative") {
        tr.title = cand.tooltip || "";
      }
      if (flashCourseId && cid === String(flashCourseId)) {
        tr.classList.add("course-row-flash");
      }

      const checkTd = document.createElement("td");
      checkTd.className = "col-check";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = checked;
      cb.onclick = (e) => {
        e.stopPropagation();
        toggleCourseSelection(state, filtered, cid, e.shiftKey, cb.checked);
      };
      checkTd.appendChild(cb);

      const makeCell = (value) => {
        const td = document.createElement("td");
        td.textContent =
          value === undefined || value === null || value === ""
            ? "-"
            : String(value);
        return td;
      };

      const nameTd = document.createElement("td");
      const nameWrap = document.createElement("div");
      nameWrap.className = "course-name-cell";
      const nameSpan = document.createElement("span");
      nameSpan.textContent = c.name || "-";
      nameWrap.appendChild(nameSpan);
      if (c.elected === true) {
        const elTag = document.createElement("span");
        elTag.className = "course-elected-badge";
        elTag.textContent = "已选";
        nameWrap.appendChild(elTag);
      }
      if (inTaskKeys.has(courseKey(activeElectionId, cid))) {
        const tag = document.createElement("span");
        tag.className = "course-in-task-badge";
        tag.textContent = "已在任务";
        nameWrap.appendChild(tag);
      }
      if (cand.level === "hard") {
        const cTag = document.createElement("span");
        cTag.className = "course-conflict-badge";
        cTag.textContent = cand.conflictWithElected ? "与已选冲突" : "时间冲突";
        cTag.title = cand.tooltip || "";
        nameWrap.appendChild(cTag);
      } else if (cand.level === "alternative") {
        const aTag = document.createElement("span");
        aTag.className = "course-alt-badge";
        aTag.textContent = "备选重叠";
        aTag.title = cand.tooltip || "";
        nameWrap.appendChild(aTag);
      }
      nameTd.appendChild(nameWrap);
      const subParts = [];
      if (c.credits !== undefined && c.credits !== null && c.credits !== "") {
        subParts.push(`${c.credits}学分`);
      }
      if (c.courseTypeName) {
        subParts.push(c.courseTypeName);
      }
      if (subParts.length > 0) {
        const sub = document.createElement("div");
        sub.className = "course-submeta";
        sub.textContent = subParts.join(" · ");
        nameTd.appendChild(sub);
      }

      const schedTd = document.createElement("td");
      schedTd.className = "course-schedule-cell";
      const isUnscheduled =
        !c.schedule_text &&
        (c.scheduled === false ||
          (Array.isArray(c.schedules) && c.schedules.length === 0));
      if (c.schedule_text) {
        schedTd.textContent = c.schedule_text;
        schedTd.title = c.schedule_text;
      } else if (isUnscheduled) {
        schedTd.textContent = "尚未排课";
        schedTd.classList.add("course-unscheduled");
      } else {
        schedTd.textContent = "-";
      }

      const statusTd = document.createElement("td");
      const capWrap = document.createElement("div");
      capWrap.className = "cap-cell";
      if (c.sc !== undefined && c.lc !== undefined) {
        const capText = document.createElement("span");
        capText.className = "cap-text";
        capText.textContent = `${c.sc}/${c.lc}`;
        capWrap.appendChild(capText);
      }
      const statusSpan = document.createElement("span");
      if (c.available === true) {
        statusSpan.className = "text-green";
        statusSpan.textContent = "有容量";
      } else if (c.available === false) {
        statusSpan.className = "text-red";
        statusSpan.textContent = "已满";
      } else {
        statusSpan.className = "text-muted";
        statusSpan.textContent = "-";
      }
      capWrap.appendChild(statusSpan);
      statusTd.appendChild(capWrap);

      tr.append(
        checkTd,
        makeCell(c.id),
        makeCell(c.no),
        nameTd,
        makeCell(c.teachers),
        schedTd,
        statusTd
      );

      tr.onclick = (e) => {
        if (e.target === cb) return;
        const nextChecked = !state.selectedIds.has(cid);
        toggleCourseSelection(state, filtered, cid, e.shiftKey, nextChecked);
      };

      tr.onmouseenter = () => {
        hoveredCourse = { course: c, electionId: activeElectionId };
        renderTimetable();
      };

      tbody.appendChild(tr);
    });

    selectAll.disabled = false;
    selectAll.checked = visibleCheckedCount === filtered.length;
    selectAll.indeterminate =
      visibleCheckedCount > 0 && visibleCheckedCount < filtered.length;
    syncBatchBar();
  }

  function toggleCourseSelection(state, filtered, courseId, shiftKey, desired) {
    if (shiftKey && state.lastCheckedId) {
      const ids = filtered.map((c) => String(c.id));
      const start = ids.indexOf(state.lastCheckedId);
      const end = ids.indexOf(courseId);
      if (start >= 0 && end >= 0) {
        const [lo, hi] = start < end ? [start, end] : [end, start];
        for (let i = lo; i <= hi; i++) {
          if (desired) state.selectedIds.add(ids[i]);
          else state.selectedIds.delete(ids[i]);
        }
        state.lastCheckedId = courseId;
        renderCourses();
        renderTimetable();
        return;
      }
    }
    if (desired) {
      state.selectedIds.add(courseId);
    } else {
      state.selectedIds.delete(courseId);
    }
    state.lastCheckedId = courseId;
    renderCourses();
    renderTimetable();
  }

  function getCheckedPreviewCourses() {
    if (!timetableShowChecked || !activeElectionId) return [];
    const state = getElectionState(activeElectionId);
    const ids = state.selectedIds;
    if (!ids || ids.size === 0) return [];
    return state.courses
      .filter((c) => ids.has(String(c.id)))
      .map((c) => ({ course: c, electionId: activeElectionId }));
  }

  function updateWeekFilterOptions(maxWeek) {
    const sel = $("#timetable-week-filter");
    if (!sel) return;
    const desiredCount = 3 + maxWeek;
    if (sel.options.length === desiredCount) {
      return;
    }
    const prev = timetableWeekFilter;
    sel.textContent = "";
    const addOpt = (value, text) => {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = text;
      sel.appendChild(opt);
    };
    addOpt("all", "全部周");
    addOpt("odd", "单周");
    addOpt("even", "双周");
    for (let w = 1; w <= maxWeek; w++) {
      addOpt(String(w), `第 ${w} 周`);
    }
    if (
      prev === "all" ||
      prev === "odd" ||
      prev === "even" ||
      (Number(prev) >= 1 && Number(prev) <= maxWeek)
    ) {
      sel.value = prev;
    } else {
      timetableWeekFilter = "all";
      sel.value = "all";
    }
  }

  function renderTimetable() {
    const container = $("#timetable-container");
    const summaryEl = $("#timetable-conflict-summary");
    if (!container) return;

    const electedCourses = getActiveElectedCourses();
    const analysis =
      lastScheduleAnalysis ||
      ScheduleEngine.analyzeTaskTree(TreeController.tasks, electedCourses);
    const previewCourses = getCheckedPreviewCourses();
    const maxWeek = ScheduleEngine.getMaxWeekFromData(
      analysis,
      previewCourses,
      hoveredCourse,
      electedCourses
    );
    updateWeekFilterOptions(maxWeek);

    TimetableView.renderConflictSummary(summaryEl, analysis, electedCourses);
    if (timetableCollapsed) return;

    TimetableView.render(container, {
      analysis,
      electedCourses,
      showElected: timetableShowElected,
      previewCourses,
      hoveredCourse,
      weekFilter: timetableWeekFilter,
      showWeekend: timetableShowWeekend,
      tasks: TreeController.tasks,
      targetGroupId: TreeController.targetGroupId,
      onTaskClick: (task) => {
        TreeController.highlightTask(task.task_id);
      },
      onCourseClick: (course, electionId) => {
        locateCourseInList({ id: course.id, election_id: electionId });
      },
    });
  }

  function recomputeSchedulesAndConflicts() {
    const electedCourses = getActiveElectedCourses();
    lastScheduleAnalysis = ScheduleEngine.analyzeTaskTree(
      TreeController.tasks,
      electedCourses
    );
    TreeController.setConflicts(lastScheduleAnalysis.conflictByTaskId);
    renderCourses();
    renderTimetable();
  }

  function syncBatchBar() {
    const state = activeElectionId ? getElectionState(activeElectionId) : null;
    const count = state ? state.selectedIds.size : 0;
    const countEl = $("#batch-selected-count");
    countEl.textContent = "";
    const prefix = document.createTextNode("已勾选 ");
    const strong = document.createElement("strong");
    strong.textContent = String(count);
    const suffix = document.createTextNode(" 门");
    countEl.append(prefix, strong, suffix);

    const disableActions = count === 0 || isTaskLocked;
    const targetGroup = TreeController.getTargetGroup();

    const btnTarget = $("#btn-add-to-target");
    if (targetGroup && !isTaskLocked) {
      btnTarget.classList.remove("hidden");
      const label = targetGroup.label || targetGroup.op.toUpperCase();
      btnTarget.textContent = `加入目标组 [${label}] (${count})`;
      btnTarget.disabled = count === 0;
    } else {
      btnTarget.classList.add("hidden");
      btnTarget.disabled = true;
    }

    const btnConcurrent = $("#btn-add-concurrent");
    btnConcurrent.textContent = `+ 并发添加 (${count})`;
    btnConcurrent.disabled = disableActions;

    const btnAny = $("#btn-pack-any");
    btnAny.textContent = `打包 ANY 备选 (${count})`;
    btnAny.disabled = disableActions;

    $("#btn-pack-all").disabled = disableActions;
    $("#btn-pack-seq").disabled = disableActions;
    $("#btn-clear-selection").disabled = count === 0;
  }

  function getSelectedCourseObjects() {
    if (!activeElectionId) return [];
    const state = getElectionState(activeElectionId);
    const ids = state.selectedIds;
    return state.courses.filter((c) => ids.has(String(c.id)));
  }

  function addSelectedCourses(mode) {
    if (isTaskLocked) {
      addLog("warn", "任务执行或定时期间已锁定，请先停止任务");
      return;
    }
    if (!activeElectionId) {
      addLog("error", "请先选择选课批次");
      return;
    }
    const selected = getSelectedCourseObjects();
    if (selected.length === 0) {
      addLog("warn", "请先勾选至少一门课程");
      return;
    }
    const batchName = electionNames[activeElectionId] || activeElectionId;
    const res = TreeController.addCourses(
      selected,
      activeElectionId,
      batchName,
      { mode }
    );
    if (res.added === 0) {
      addLog(
        "warn",
        `所选 ${res.skipped} 门课程均已在任务层级中，已跳过重复添加`
      );
      return;
    }
    const modeLabel =
      mode === "target"
        ? "目标组"
        : mode === "any"
        ? "ANY 备选组"
        : mode === "all"
        ? "ALL 全选组"
        : mode === "sequence"
        ? "SEQ 顺序组"
        : "并发任务";
    const skipText = res.skipped > 0 ? `（跳过 ${res.skipped} 门重复）` : "";
    addLog("info", `已添加 ${res.added} 门课程至${modeLabel}${skipText}`);
  }

  async function locateCourseInList(task) {
    if (!task || !task.election_id) return;
    if (!electionNames[task.election_id]) {
      addLog("warn", `当前批次列表中找不到课程所属批次: ${task.election_id}`);
      return;
    }
    if (activeElectionId !== task.election_id) {
      await switchElection(task.election_id, false);
    }
    const state = getElectionState(task.election_id);
    if (state.query || state.onlyAvailable || state.hideConflicts) {
      state.query = "";
      state.onlyAvailable = false;
      state.hideConflicts = false;
      $("#course-search").value = "";
      $("#btn-clear-search").classList.add("hidden");
      $("#filter-only-available").checked = false;
      $("#filter-hide-conflicts").checked = false;
    }
    renderCourses(task.id);
    const rows = document.querySelectorAll("#course-tbody tr[data-course-id]");
    for (const row of rows) {
      if (row.dataset.courseId === String(task.id)) {
        row.scrollIntoView({ block: "center", behavior: "smooth" });
        return;
      }
    }
    addLog("warn", `未在当前课程列表中找到课程 ID ${task.id}`);
  }

  function addGroup(op) {
    if (isTaskLocked) {
      addLog("warn", "任务执行或定时期间已锁定，请先停止任务");
      return;
    }
    TreeController.addGroup(op);
    addLog("info", `已添加组合节点: ${op.toUpperCase()}（已自动设为插入目标）`);
  }

  function resetClearConfirm() {
    clearConfirmArmed = false;
    if (clearConfirmTimer) {
      clearTimeout(clearConfirmTimer);
      clearConfirmTimer = null;
    }
    const btn = $("#btn-clear-tasks");
    if (btn) {
      btn.textContent = "清空";
      btn.classList.remove("btn-confirm-danger");
    }
  }

  function onClearTasksClick() {
    if (isTaskLocked) return;
    if (TreeController.tasks.length === 0) return;
    if (!clearConfirmArmed) {
      clearConfirmArmed = true;
      const btn = $("#btn-clear-tasks");
      btn.textContent = "确认清空?";
      btn.classList.add("btn-confirm-danger");
      clearConfirmTimer = setTimeout(resetClearConfirm, 3000);
      return;
    }
    resetClearConfirm();
    TreeController.clear();
    addLog("warn", "已清空任务层级（可点击「撤销」或 Ctrl+Z 恢复）");
  }

  function undoTasks() {
    if (TreeController.undo()) {
      addLog("info", "已撤销上一步任务层级修改");
    }
  }

  function syncTreeUiMeta() {
    const stats = TreeController.getSummaryStats();
    const statsEl = $("#tree-stats");
    if (statsEl) {
      statsEl.textContent = "";
      if (stats.totalCourses > 0 || stats.emptyGroups > 0) {
        const makePill = (text, cls) => {
          const sp = document.createElement("span");
          sp.className = "tree-stat-pill" + (cls ? " " + cls : "");
          sp.textContent = text;
          return sp;
        };
        statsEl.appendChild(makePill(`共 ${stats.totalCourses} 课`, ""));
        if (stats.running > 0) {
          statsEl.appendChild(
            makePill(`执行 ${stats.running}`, "tree-stat-run")
          );
        }
        if (stats.retry > 0) {
          statsEl.appendChild(
            makePill(`重试 ${stats.retry}`, "tree-stat-retry")
          );
        }
        if (stats.success > 0) {
          statsEl.appendChild(
            makePill(`成功 ${stats.success}`, "tree-stat-ok")
          );
        }
        if (stats.failed > 0) {
          statsEl.appendChild(
            makePill(`失败 ${stats.failed}`, "tree-stat-fail")
          );
        }
        if (stats.emptyGroups > 0) {
          statsEl.appendChild(
            makePill(`空组 ${stats.emptyGroups}`, "tree-stat-fail")
          );
        }
      }
    }

    const exprs = TreeController.toThreadExpressions();
    const exprEl = $("#tree-expression-preview");
    if (exprEl) {
      exprEl.textContent = "";
      if (exprs.length === 0) {
        exprEl.classList.add("hidden");
      } else {
        exprEl.classList.remove("hidden");
        exprs.forEach((entry) => {
          const line = document.createElement("div");
          line.className = "tree-expr-line";
          const tag = document.createElement("span");
          tag.className = "tree-expr-tag";
          tag.textContent = `T${entry.index}:`;
          const code = document.createElement("span");
          code.textContent = entry.text;
          line.append(tag, code);
          line.title = `T${entry.index}: ${entry.text}`;
          exprEl.appendChild(line);
        });
      }
    }

    const undoBtn = $("#btn-undo-tasks");
    if (undoBtn) {
      undoBtn.disabled = !TreeController.canUndo();
    }
    const clearBtn = $("#btn-clear-tasks");
    if (clearBtn) {
      clearBtn.disabled = isTaskLocked || TreeController.tasks.length === 0;
      if (clearBtn.disabled) resetClearConfirm();
    }
    const exportBtn = $("#btn-export-menu");
    if (exportBtn) {
      exportBtn.disabled = TreeController.tasks.length === 0;
    }

    syncBatchBar();
  }

  function formatTimestampForFilename(d = new Date()) {
    const pad = (n) => String(n).padStart(2, "0");
    return (
      `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
      `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
    );
  }

  function closeExportMenu() {
    const menu = $("#export-menu");
    const btn = $("#btn-export-menu");
    if (menu) menu.classList.add("hidden");
    if (btn) btn.setAttribute("aria-expanded", "false");
  }

  function buildPlanPayload() {
    const tasks = TreeController.exportTasks();
    const electedCourses = getActiveElectedCourses();
    const analysis = ScheduleEngine.analyzeTaskTree(tasks, electedCourses);
    const interval = Number.parseFloat($("#interval").value);
    const threadsInterval = Number.parseFloat($("#threads-interval").value);
    const maxRetries = Number.parseInt($("#max-retries").value, 10);
    return {
      schema_version: 1,
      exported_at: new Date().toISOString(),
      demo_mode: isDemoMode,
      election_id: activeElectionId || null,
      election_name: activeElectionId
        ? electionNames[activeElectionId] || activeElectionId
        : "",
      params: {
        interval: Number.isFinite(interval) ? interval : 5,
        threads_interval: Number.isFinite(threadsInterval)
          ? threadsInterval
          : 0.5,
        max_retries: Number.isFinite(maxRetries) ? maxRetries : 0,
      },
      tasks,
      expressions: TreeController.toThreadExpressions(),
      summary: {
        stats: TreeController.getSummaryStats(),
        hard_conflicts: (analysis.hardPairs || []).map((p) => p.label),
        elected_count: electedCourses.length,
      },
    };
  }

  function buildPlanMarkdown(plan) {
    const lines = [
      "# SUEP 选课方案导出",
      "",
      `- 导出时间: \`${plan.exported_at}\``,
      `- 模式: ${plan.demo_mode ? "Demo 演示" : "正式教务"}`,
      `- 默认批次: ${plan.election_name || plan.election_id || "未指定"}`,
      `- 参数: 请求间隔 \`${plan.params.interval}s\` | 线程间隔 \`${plan.params.threads_interval}s\` | 最大重试 \`${plan.params.max_retries === 0 ? "无限" : plan.params.max_retries}\``,
      `- 课程总数: ${plan.summary.stats.totalCourses} 门（硬冲突 ${plan.summary.hard_conflicts.length} 处）`,
      "",
    ];

    if (plan.summary.hard_conflicts.length > 0) {
      lines.push("## 时间冲突提示", "");
      plan.summary.hard_conflicts.forEach((c) => lines.push(`- ⚠ ${c}`));
      lines.push("");
    }

    lines.push("## 线程表达式", "");
    plan.expressions.forEach((e) => {
      lines.push(`- **T${e.index}**: \`${e.text}\``);
    });
    lines.push("");

    lines.push("## 任务层级明细", "");
    const walk = (nodes, depth) => {
      const indent = "  ".repeat(depth);
      nodes.forEach((node) => {
        if (node.type === "group") {
          const opName =
            node.op === "any"
              ? "ANY 备选"
              : node.op === "all"
              ? "ALL 全选"
              : "SEQ 顺序";
          const title = node.label ? ` ${node.label}` : "";
          lines.push(`${indent}- **[${opName}]${title}**`);
          walk(node.children || [], depth + 1);
        } else {
          const meta = [
            `#${node.id}`,
            node.no,
            node.teachers,
            node.election_name || node.election_id,
            node.schedule_text || "尚未排课",
          ]
            .filter(Boolean)
            .join(" · ");
          lines.push(`${indent}- ${node.name || node.id} (${meta})`);
        }
      });
    };
    walk(plan.tasks, 0);
    lines.push("");

    lines.push("## 周课表概览", "");
    const entries = ScheduleEngine.flattenTaskCourses(plan.tasks);
    const byDay = { 1: [], 2: [], 3: [], 4: [], 5: [], 6: [], 7: [] };
    entries.forEach((e) => {
      (e.task.schedules || []).forEach((s) => {
        if (byDay[s.weekday]) {
          byDay[s.weekday].push({
            start: s.start_unit,
            end: s.end_unit,
            text: `${s.start_unit === s.end_unit ? `第${s.start_unit}节` : `${s.start_unit}-${s.end_unit}节`} ${e.task.name || e.task.id}${s.week_text ? ` (${s.week_text})` : ""}${s.room ? ` @${s.room}` : ""} [T${e.threadIndex}]`,
          });
        }
      });
    });
    for (let d = 1; d <= 7; d++) {
      const list = byDay[d].sort((a, b) => a.start - b.start || a.end - b.end);
      if (list.length === 0) continue;
      lines.push(`### ${ScheduleEngine.WEEKDAY_NAMES[d]}`);
      list.forEach((item) => lines.push(`- ${item.text}`));
      lines.push("");
    }
    return lines.join("\n");
  }

  async function downloadTextFile(filename, content, mimeType, fileTypes) {
    if (
      window.pywebview &&
      window.pywebview.api &&
      typeof window.pywebview.api.save_file === "function"
    ) {
      const res = await window.pywebview.api.save_file(
        filename,
        content,
        fileTypes
      );
      if (res && res.cancelled) return { cancelled: true };
      if (!res || !res.ok) {
        throw new Error(res?.error || "保存文件失败");
      }
      return { ok: true, path: res.path };
    }
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { ok: true, path: filename };
  }

  async function exportPlanJson() {
    closeExportMenu();
    if (TreeController.tasks.length === 0) {
      showToast("warn", "当前没有可导出的任务");
      return;
    }
    try {
      const plan = buildPlanPayload();
      const filename = `suep-plan-${formatTimestampForFilename()}.json`;
      const content = JSON.stringify(plan, null, 2);
      const res = await downloadTextFile(
        filename,
        content,
        "application/json;charset=utf-8",
        ["JSON 文件 (*.json)", "所有文件 (*.*)"]
      );
      if (res.cancelled) return;
      addLog("success", `已导出选课方案 JSON: ${res.path}`);
      showToast("success", `已导出方案: ${res.path}`);
    } catch (e) {
      addLog("error", "导出方案失败: " + e.message);
      showToast("error", "导出方案失败: " + e.message);
    }
  }

  async function exportPlanMarkdown() {
    closeExportMenu();
    if (TreeController.tasks.length === 0) {
      showToast("warn", "当前没有可导出的任务");
      return;
    }
    try {
      const plan = buildPlanPayload();
      const filename = `suep-plan-${formatTimestampForFilename()}.md`;
      const content = buildPlanMarkdown(plan);
      const res = await downloadTextFile(
        filename,
        content,
        "text/markdown;charset=utf-8",
        ["Markdown 文件 (*.md)", "所有文件 (*.*)"]
      );
      if (res.cancelled) return;
      addLog("success", `已导出选课清单 Markdown: ${res.path}`);
      showToast("success", `已导出清单: ${res.path}`);
    } catch (e) {
      addLog("error", "导出清单失败: " + e.message);
      showToast("error", "导出清单失败: " + e.message);
    }
  }

  function validateTaskNode(node) {
    if (!node || typeof node !== "object") return false;
    if (node.type === "course") {
      return node.id !== undefined && node.id !== null && String(node.id).trim() !== "";
    }
    if (node.type === "group") {
      if (!["all", "any", "sequence"].includes(node.op)) return false;
      if (!Array.isArray(node.children)) return false;
      return node.children.every(validateTaskNode);
    }
    return false;
  }

  async function importPlanFile(file) {
    if (!file) return;
    if (isTaskLocked) {
      showToast("warn", "任务执行或定时期间无法导入方案");
      return;
    }
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!data || !Array.isArray(data.tasks) || !data.tasks.every(validateTaskNode)) {
        throw new Error("方案文件格式不正确（缺少合法的 tasks 列表）");
      }
      TreeController.replaceTasks(data.tasks);
      if (data.params && typeof data.params === "object") {
        const iv = Number(data.params.interval);
        const tiv = Number(data.params.threads_interval);
        const mr = Number(data.params.max_retries);
        if (Number.isFinite(iv) && iv >= 0.5) $("#interval").value = iv;
        if (Number.isFinite(tiv) && tiv >= 0.1) $("#threads-interval").value = tiv;
        if (Number.isFinite(mr) && mr >= 0) $("#max-retries").value = Math.trunc(mr);
      }
      scheduleSaveConfig();
      addLog("success", `已导入选课方案（${data.tasks.length} 个顶层节点，可按 Ctrl+Z 撤销）`);
      showToast("success", `已导入方案：${data.tasks.length} 个顶层节点`);
    } catch (e) {
      addLog("error", "导入方案失败: " + e.message);
      showToast("error", "导入方案失败: " + e.message);
    }
  }

  async function syncTime() {
    try {
      $("#btn-sync").disabled = true;
      const result = await API.syncTime();
      Countdown.setOffset(result.offset_ms, true, result.precision_ms);
      const sign = result.offset_ms >= 0 ? "+" : "";
      const modeLabel = result.boundary_detected
        ? "边界探测"
        : "单点中值兜底";
      const precText = Number.isFinite(result.precision_ms)
        ? `误差 ±${Math.round(result.precision_ms)}ms`
        : "";
      const rttText = Number.isFinite(result.rtt_ms)
        ? `RTT ${Math.round(result.rtt_ms)}ms`
        : "";
      const probesText = Number.isFinite(result.probes)
        ? `探测 ${result.probes} 次`
        : "";
      const details = [modeLabel, precText, rttText, probesText]
        .filter(Boolean)
        .join("，");
      addLog(
        result.boundary_detected === false ? "warn" : "success",
        `时间同步完成，偏移 ${sign}${(result.offset_ms / 1000).toFixed(
          2
        )}s（${details}）`
      );
    } catch (e) {
      handleAuthError(e);
      addLog("error", "时间同步失败: " + e.message);
    } finally {
      $("#btn-sync").disabled = false;
    }
  }

  function parseNumericParams() {
    const interval = Number.parseFloat($("#interval").value);
    const threadsInterval = Number.parseFloat($("#threads-interval").value);
    const maxRetries = Number.parseInt($("#max-retries").value, 10);
    if (!Number.isFinite(interval) || interval < 0.5) {
      throw new Error("请求间隔必须是 ≥ 0.5 秒的数字");
    }
    if (!Number.isFinite(threadsInterval) || threadsInterval < 0.1) {
      throw new Error("线程间隔必须是 ≥ 0.1 秒的数字");
    }
    if (!Number.isFinite(maxRetries) || maxRetries < 0) {
      throw new Error("最大重试次数必须是 ≥ 0 的整数（0 表示无限重试）");
    }
    return { interval, threadsInterval, maxRetries };
  }

  async function startTask() {
    const tasks = TreeController.exportTasks();
    if (tasks.length === 0) {
      const msg = "任务层级中没有任务，请先添加课程";
      addLog("error", msg);
      showToast("error", msg);
      return;
    }
    const stats = TreeController.getSummaryStats();
    if (stats.emptyGroups > 0) {
      const msg = `存在 ${stats.emptyGroups} 个空的组合节点，请先向空组添加课程或删除空组`;
      addLog("error", msg);
      showToast("error", msg);
      return;
    }

    let params;
    try {
      params = parseNumericParams();
    } catch (e) {
      addLog("error", e.message);
      showToast("error", e.message);
      return;
    }

    let targetStr = null;
    let target = null;
    if (startMode === "scheduled") {
      target = Countdown.getInputTarget();
      if (!target) {
        const msg = "请先设置有效的定时目标时间";
        addLog("error", msg);
        showToast("error", msg);
        return;
      }
      if (target.getTime() - Countdown.offsetMs <= Date.now()) {
        const msg = "目标时间已过，请重新设置目标时间";
        addLog("error", msg);
        showToast("error", msg);
        return;
      }
      if (!Countdown.synced) {
        addLog("warn", "提示：尚未同步服务器时间，将按本地时钟定时");
      }
      targetStr = target.toISOString();
    }

    try {
      const payload = {
        election_id: activeElectionId || null,
        target_server_time: targetStr,
        tasks,
        interval: params.interval,
        threads_interval: params.threadsInterval,
        max_retries: params.maxRetries,
      };
      TreeController.clearStatuses();
      manualStop = false;
      statusEpoch += 1;
      const result = await API.start(payload);
      if (result.scheduled && target) {
        lastScheduledTarget = targetStr;
        Countdown.start(target);
        updateTaskStatusUI({
          running: false,
          scheduled: true,
          scheduled_info: {
            target_server_time: targetStr,
            local_trigger: result.local_trigger,
          },
        });
        const msg = `定时倒计时已开始，预计触发: ${Countdown.els.localTrigger.textContent}`;
        addLog("info", msg);
        showToast("success", msg);
      } else {
        lastScheduledTarget = null;
        Countdown.stop();
        Countdown.resetDisplay();
        updateTaskStatusUI({ running: true, scheduled: false });
        addLog("success", "任务已开始");
        showToast("success", "任务已开始执行");
      }
    } catch (e) {
      handleAuthError(e);
      addLog("error", "启动任务失败: " + e.message);
      showToast("error", "启动任务失败: " + e.message);
      pollStatus();
    }
  }

  async function stopTask() {
    try {
      manualStop = true;
      statusEpoch += 1;
      lastScheduledTarget = null;
      await API.stop();
      Countdown.stop();
      addLog("warn", "任务已停止");
      pollStatus();
    } catch (e) {
      manualStop = false;
      addLog("error", "停止任务失败: " + e.message);
    }
  }

  function applyLockedState(locked) {
    isTaskLocked = Boolean(locked);
    TreeController.setLocked(isTaskLocked);
    $("#tree-lock-badge").classList.toggle("hidden", !isTaskLocked);
    $("#btn-add-any").disabled = isTaskLocked;
    $("#btn-add-all").disabled = isTaskLocked;
    $("#btn-add-seq").disabled = isTaskLocked;
    const importBtn = $("#btn-import-plan");
    if (importBtn) importBtn.disabled = isTaskLocked;
    $("#interval").disabled = isTaskLocked;
    $("#threads-interval").disabled = isTaskLocked;
    $("#max-retries").disabled = isTaskLocked;
    $("#mode-immediate").disabled = isTaskLocked;
    $("#mode-scheduled").disabled = isTaskLocked;
    $("#input-target").disabled = isTaskLocked;
    $("#btn-preset-1m").disabled = isTaskLocked;
    $("#btn-preset-5m").disabled = isTaskLocked;
    $("#btn-preset-hour").disabled = isTaskLocked;
    $("#btn-clear-target").disabled = isTaskLocked;
    syncTreeUiMeta();
  }

  function updateTaskStatusUI(status) {
    const running = Boolean(status && status.running);
    const scheduled = Boolean(status && status.scheduled);
    const isActive = running || scheduled;

    $("#btn-start").disabled = isActive;
    $("#btn-stop").disabled = !isActive;
    applyLockedState(isActive);

    if (scheduled) {
      Countdown.setStatePill("active", "定时等待中");
    } else if (running) {
      Countdown.setStatePill("running", "执行中");
    } else if (startMode === "scheduled") {
      Countdown.setStatePill("preview", "待启动");
    } else {
      Countdown.setStatePill("idle", "立即模式");
    }

    if (
      scheduled &&
      status.scheduled_info &&
      status.scheduled_info.target_server_time
    ) {
      const targetIso = status.scheduled_info.target_server_time;
      const offsetVal = Number(status.scheduled_info.offset_ms);
      if (Number.isFinite(offsetVal) && offsetVal !== 0) {
        Countdown.setOffset(offsetVal, true);
      }
      if (startMode !== "scheduled") {
        setStartMode("scheduled", false, { autoFill: false });
      }
      const d = new Date(targetIso);
      if (
        !isNaN(d.getTime()) &&
        (!Countdown.active || lastScheduledTarget !== targetIso)
      ) {
        lastScheduledTarget = targetIso;
        Countdown.els.input.value = Countdown.formatLocalInput(d);
        Countdown.start(d);
      }
    } else if (!scheduled) {
      lastScheduledTarget = null;
      if (Countdown.active) {
        Countdown.stop();
      }
    }

    if (wasActive && !isActive && !manualStop) {
      const s = TreeController.getSummaryStats();
      addLog(
        "info",
        `任务已结束：成功 ${s.success}，失败 ${s.failed}${
          s.idle > 0 ? `，未执行 ${s.idle}` : ""
        }`
      );
    }
    wasActive = isActive;
    if (!isActive) {
      manualStop = false;
    }
  }

  async function pollStatus() {
    const epoch = statusEpoch;
    try {
      const s = await API.status();
      if (epoch !== statusEpoch) return;
      if (s.statuses) {
        Object.entries(s.statuses).forEach(([taskId, st]) => {
          TreeController.setStatus(taskId, st);
        });
      }
      updateTaskStatusUI(s);
    } catch (e) {
      console.error("status poll failed", e);
    }
  }

  function startStatusPolling() {
    if (statusTimer) return;
    statusTimer = setInterval(pollStatus, 1000);
  }

  async function doLogin() {
    const username = $("#username").value.trim();
    const password = $("#password").value;
    const remember = $("#remember-username").checked;
    if (!username || !password) {
      addLog("error", "请输入学号和密码");
      return;
    }
    $("#btn-login").disabled = true;
    try {
      const result = await API.login(username, password, remember);
      updateLoginStatus({ logged_in: true, username: result.username });
      $("#password").value = "";
      addLog("success", "登录成功");
      electionState = {};
      activeElectionId = null;
      await loadElections();
    } catch (e) {
      addLog("error", "登录失败: " + e.message);
    } finally {
      $("#btn-login").disabled = false;
    }
  }

  async function doLogout() {
    try {
      await API.logout();
      updateLoginStatus({ logged_in: false });
      elections = {};
      electionNames = {};
      electionState = {};
      activeElectionId = null;
      preferredElectionId = null;
      hoveredCourse = null;
      renderElectionTabs();
      recomputeSchedulesAndConflicts();
      addLog("warn", "已退出登录");
    } catch (e) {
      addLog("error", "退出失败: " + e.message);
    }
  }

  async function saveConfig() {
    if (!configLoaded) return;
    try {
      const interval = Number.parseFloat($("#interval").value);
      const threadsInterval = Number.parseFloat($("#threads-interval").value);
      const maxRetries = Number.parseInt($("#max-retries").value, 10);
      const payload = {
        election_id: activeElectionId,
        tasks: TreeController.exportTasks(),
        interval: Number.isFinite(interval) ? interval : 5,
        threads_interval: Number.isFinite(threadsInterval)
          ? threadsInterval
          : 0.5,
        max_retries: Number.isFinite(maxRetries) ? maxRetries : 0,
        start_mode: startMode,
        target_server_time: null,
      };
      if (startMode === "scheduled") {
        const target = Countdown.getInputTarget();
        if (target && !isNaN(target.getTime())) {
          payload.target_server_time = target.toISOString();
        }
      }
      await API.post("/config", payload);
    } catch (e) {
      console.error("save config failed", e);
    }
  }

  function scheduleSaveConfig() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveConfig, 500);
  }

  function init() {
    Countdown.init();
    Countdown.setOffset(0, false);

    TreeController.init(
      $("#tree-panel"),
      [],
      () => {
        scheduleSaveConfig();
      },
      {
        onUiChange: () => {
          syncTreeUiMeta();
          recomputeSchedulesAndConflicts();
        },
        onCourseLocate: (task) => locateCourseInList(task),
      }
    );

    // WebSocket logs + status updates
    API.connectWebSocket(
      (data) => {
        if (data.event === "session_expired") {
          updateLoginStatus({ logged_in: false });
        }
        addLog(data.level || "info", data.message, data.time);
        if (data.task_id && data.status) {
          TreeController.setStatus(data.task_id, data.status);
          syncTreeUiMeta();
        }
      },
      (wsStatus) => updateWsStatus(wsStatus)
    );

    // Fetch config BEFORE elections so we only load the remembered batch once
    Promise.all([
      API.getVerifySsl().catch(() => null),
      API.getDemo().catch(() => null),
      loadMe(),
      API.config().catch(() => null),
    ]).then(async ([ssl, demo, me, cfg]) => {
      if (ssl) $("#verify-ssl").checked = ssl.enabled;
      if (demo) updateDemoUI(demo.enabled);
      applyLoadedConfig(cfg);
      if (!demo || !demo.enabled) {
        const cleaned = TreeController.removeDemoTasks();
        if (cleaned.removedCourses > 0) {
          if (
            preferredElectionId &&
            String(preferredElectionId).startsWith("demo-")
          ) {
            preferredElectionId = null;
          }
          await saveConfig();
          addLog(
            "info",
            `已自动清理 ${cleaned.removedCourses} 门残留的 Demo 选课任务`
          );
        }
      }
      const canLoadElections =
        (me && me.logged_in) || (demo && demo.enabled);
      if (canLoadElections) {
        await loadElections();
      } else {
        renderElectionTabs();
        renderCourses();
      }
    });

    // Event listeners
    $("#btn-demo-toggle").onclick = toggleDemo;
    $("#btn-toggle-auth").onclick = () => setAuthCollapsed(!authCollapsed);
    $("#login-form").onsubmit = (e) => {
      e.preventDefault();
      doLogin();
    };
    $("#btn-logout").onclick = doLogout;
    $("#verify-ssl").onchange = async () => {
      try {
        await API.setVerifySsl($("#verify-ssl").checked);
        addLog(
          "info",
          `SSL 验证已${$("#verify-ssl").checked ? "开启" : "关闭"}`
        );
      } catch (e) {
        addLog("error", "设置 SSL 验证失败: " + e.message);
      }
    };

    $("#btn-refresh-elections").onclick = loadElections;
    $("#check-availability").onchange = () => {
      if (activeElectionId) loadCourses(activeElectionId);
    };

    $("#course-search").oninput = (e) => {
      const val = e.target.value;
      $("#btn-clear-search").classList.toggle("hidden", !val);
      if (!activeElectionId) return;
      const state = getElectionState(activeElectionId);
      state.query = val;
      renderCourses();
    };

    $("#btn-clear-search").onclick = () => {
      $("#course-search").value = "";
      $("#btn-clear-search").classList.add("hidden");
      if (!activeElectionId) return;
      const state = getElectionState(activeElectionId);
      state.query = "";
      renderCourses();
      $("#course-search").focus();
    };

    $("#filter-only-available").onchange = (e) => {
      if (!activeElectionId) return;
      const state = getElectionState(activeElectionId);
      state.onlyAvailable = e.target.checked;
      renderCourses();
    };

    $("#filter-hide-conflicts").onchange = (e) => {
      if (!activeElectionId) return;
      const state = getElectionState(activeElectionId);
      state.hideConflicts = e.target.checked;
      renderCourses();
    };

    $("#course-tbody").addEventListener("mouseleave", () => {
      if (hoveredCourse !== null) {
        hoveredCourse = null;
        renderTimetable();
      }
    });

    $("#timetable-week-filter").onchange = (e) => {
      timetableWeekFilter = e.target.value || "all";
      renderTimetable();
    };
    $("#timetable-show-elected").onchange = (e) => {
      timetableShowElected = e.target.checked;
      renderTimetable();
    };
    $("#timetable-show-checked").onchange = (e) => {
      timetableShowChecked = e.target.checked;
      renderTimetable();
    };
    $("#timetable-show-weekend").onchange = (e) => {
      timetableShowWeekend = e.target.checked;
      renderTimetable();
    };
    $("#btn-toggle-timetable").onclick = () => {
      timetableCollapsed = !timetableCollapsed;
      $("#timetable-body").classList.toggle("hidden", timetableCollapsed);
      $("#btn-toggle-timetable").textContent = timetableCollapsed
        ? "展开"
        : "收起";
      if (!timetableCollapsed) renderTimetable();
    };

    $("#course-select-all").onclick = (e) => {
      if (!activeElectionId) return;
      const state = getElectionState(activeElectionId);
      const filtered = getFilteredCourses(state);
      const allVisibleChecked =
        filtered.length > 0 &&
        filtered.every((c) => state.selectedIds.has(String(c.id)));
      if (allVisibleChecked) {
        filtered.forEach((c) => state.selectedIds.delete(String(c.id)));
      } else {
        filtered.forEach((c) => state.selectedIds.add(String(c.id)));
      }
      e.currentTarget.checked = !allVisibleChecked;
      e.currentTarget.indeterminate = false;
      renderCourses();
      renderTimetable();
    };

    document.querySelectorAll("#course-table th.sortable").forEach((th) => {
      th.onclick = () => {
        if (!activeElectionId) return;
        const state = getElectionState(activeElectionId);
        const key = th.dataset.sort;
        if (state.sortKey === key) {
          if (state.sortDir === "asc") {
            state.sortDir = "desc";
          } else {
            state.sortKey = null;
            state.sortDir = "asc";
          }
        } else {
          state.sortKey = key;
          state.sortDir = key === "available" ? "desc" : "asc";
        }
        renderCourses();
      };
    });

    $("#btn-add-to-target").onclick = () => addSelectedCourses("target");
    $("#btn-add-concurrent").onclick = () => addSelectedCourses("concurrent");
    $("#btn-pack-any").onclick = () => addSelectedCourses("any");
    $("#btn-pack-all").onclick = () => addSelectedCourses("all");
    $("#btn-pack-seq").onclick = () => addSelectedCourses("sequence");
    $("#btn-clear-selection").onclick = () => {
      if (!activeElectionId) return;
      const state = getElectionState(activeElectionId);
      state.selectedIds.clear();
      state.lastCheckedId = null;
      renderCourses();
      renderTimetable();
    };

    // Execution control & countdown
    $("#mode-immediate").onclick = () => setStartMode("immediate");
    $("#mode-scheduled").onclick = () => setStartMode("scheduled");
    $("#btn-sync").onclick = syncTime;
    $("#btn-start").onclick = startTask;
    $("#btn-stop").onclick = stopTask;

    $("#btn-preset-1m").onclick = () => {
      setStartMode("scheduled", false, { autoFill: false });
      Countdown.addMinutes(1);
      scheduleSaveConfig();
    };
    $("#btn-preset-5m").onclick = () => {
      setStartMode("scheduled", false, { autoFill: false });
      Countdown.addMinutes(5);
      scheduleSaveConfig();
    };
    $("#btn-preset-hour").onclick = () => {
      setStartMode("scheduled", false, { autoFill: false });
      Countdown.setNextHour();
      scheduleSaveConfig();
    };
    $("#btn-clear-target").onclick = () => {
      Countdown.clearTarget();
      scheduleSaveConfig();
    };

    const onTargetChange = () => {
      const target = Countdown.getInputTarget();
      if (target) {
        if (startMode !== "scheduled") {
          setStartMode("scheduled", false, { autoFill: false });
        }
        Countdown.setTarget(target);
      } else {
        Countdown.setTarget(null);
      }
      scheduleSaveConfig();
    };
    Countdown.els.input.oninput = onTargetChange;
    Countdown.els.input.onchange = onTargetChange;

    // Tree toolbar
    $("#btn-add-any").onclick = () => addGroup("any");
    $("#btn-add-all").onclick = () => addGroup("all");
    $("#btn-add-seq").onclick = () => addGroup("sequence");
    $("#btn-undo-tasks").onclick = undoTasks;
    $("#btn-clear-tasks").onclick = onClearTasksClick;

    // Export / Import plan
    $("#btn-export-menu").onclick = (e) => {
      e.stopPropagation();
      const menu = $("#export-menu");
      const open = menu.classList.contains("hidden");
      menu.classList.toggle("hidden", !open);
      e.currentTarget.setAttribute("aria-expanded", String(open));
    };
    $("#btn-export-json").onclick = exportPlanJson;
    $("#btn-export-md").onclick = exportPlanMarkdown;
    $("#btn-import-plan").onclick = () => {
      if (isTaskLocked) {
        showToast("warn", "任务执行或定时期间无法导入方案");
        return;
      }
      const input = $("#import-plan-input");
      input.value = "";
      input.click();
    };
    $("#import-plan-input").onchange = async (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) await importPlanFile(file);
    };
    document.addEventListener("click", (e) => {
      const wrap = $("#btn-export-menu")?.parentElement;
      if (wrap && !wrap.contains(e.target)) {
        closeExportMenu();
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeExportMenu();
    });

    // Log controls
    $("#btn-clear-log").onclick = () => {
      $("#terminal").textContent = "";
      $("#btn-jump-log-bottom")?.classList.add("hidden");
    };
    $("#btn-jump-log-bottom").onclick = () => {
      const terminal = $("#terminal");
      terminal.scrollTop = terminal.scrollHeight;
      $("#btn-jump-log-bottom").classList.add("hidden");
    };
    $("#terminal").addEventListener("scroll", () => {
      const terminal = $("#terminal");
      const dist =
        terminal.scrollHeight - terminal.scrollTop - terminal.clientHeight;
      if (dist <= 36) {
        $("#btn-jump-log-bottom")?.classList.add("hidden");
      }
    });

    // Param saves
    $("#interval").onchange = scheduleSaveConfig;
    $("#threads-interval").onchange = scheduleSaveConfig;
    $("#max-retries").onchange = scheduleSaveConfig;

    // Global undo shortcut (Ctrl/Cmd + Z)
    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
        const tag = (document.activeElement?.tagName || "").toUpperCase();
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        if (TreeController.canUndo()) {
          e.preventDefault();
          undoTasks();
        }
      }
    });

    startStatusPolling();
    pollStatus();

    addLog("info", "系统初始化完成");
  }

  document.addEventListener("DOMContentLoaded", init);
})();

(function (global) {
  const STATUS_META = {
    idle: { label: "—", class: "status-idle" },
    running: { label: "执行中", class: "status-running" },
    retry: { label: "重试", class: "status-retry" },
    success: { label: "成功", class: "status-success" },
    failed: { label: "失败", class: "status-failed" },
  };

  const OP_META = {
    all: {
      badge: "ALL 全选",
      short: "ALL 全选",
      defaultTitle: "全选组（任一失败即停）",
      cls: "tree-item-group-all",
      badgeCls: "tree-op-all",
      sym: "&",
    },
    any: {
      badge: "ANY 备选",
      short: "ANY 备选",
      defaultTitle: "备选组（选到一门即停）",
      cls: "tree-item-group-any",
      badgeCls: "tree-op-any",
      sym: "|",
    },
    sequence: {
      badge: "SEQ 顺序",
      short: "SEQ 顺序",
      defaultTitle: "顺序组（按序逐个尝试）",
      cls: "tree-item-group-seq",
      badgeCls: "tree-op-seq",
      sym: ";",
    },
  };

  const MAX_UNDO = 20;

  function generateId() {
    return (
      "task_" +
      Date.now().toString(36) +
      "_" +
      Math.random().toString(36).slice(2, 8)
    );
  }

  function cloneTasks(tasks) {
    return JSON.parse(JSON.stringify(tasks || []));
  }

  function courseKey(electionId, courseId) {
    return `${electionId || ""}::${courseId || ""}`;
  }

  const TreeController = {
    container: null,
    tasks: [],
    statusMap: {},
    conflictMap: {},
    dragId: null,
    collapsedIds: new Set(),
    targetGroupId: null,
    editingLabelId: null,
    locked: false,
    undoStack: [],
    onChange: null,
    onUiChange: null,
    onCourseLocate: null,

    init(container, tasks = [], onChange = null, options = {}) {
      this.container = container;
      this.tasks = (tasks || []).map((t) => this.normalizeTask(t));
      this.onChange = onChange;
      this.onUiChange = options.onUiChange || null;
      this.onCourseLocate = options.onCourseLocate || null;
      this.collapsedIds = new Set();
      this.targetGroupId = null;
      this.editingLabelId = null;
      this.locked = false;
      this.undoStack = [];
      this.render();
      this._notifyUiChange();
    },

    // ---------- queries ----------
    findEntry(tasks, taskId, parent = null) {
      for (let i = 0; i < tasks.length; i++) {
        const task = tasks[i];
        if (task.task_id === taskId) {
          return {
            task,
            parent,
            index: i,
            siblings: tasks,
            prev: i > 0 ? tasks[i - 1] : null,
            next: i < tasks.length - 1 ? tasks[i + 1] : null,
          };
        }
        if (task.type === "group" && task.children) {
          const found = this.findEntry(task.children, taskId, task);
          if (found) return found;
        }
      }
      return null;
    },

    _contains(task, targetId) {
      if (task.task_id === targetId) return true;
      if (task.type === "group" && task.children) {
        for (const child of task.children) {
          if (this._contains(child, targetId)) return true;
        }
      }
      return false;
    },

    isDescendant(ancestorId, taskId, tasks = this.tasks) {
      const entry = this.findEntry(tasks, ancestorId);
      return !!entry && this._contains(entry.task, taskId);
    },

    getTargetGroup() {
      if (!this.targetGroupId) return null;
      const entry = this.findEntry(this.tasks, this.targetGroupId);
      if (!entry || entry.task.type !== "group") {
        this.targetGroupId = null;
        return null;
      }
      return entry.task;
    },

    getCourseKeys() {
      const keys = new Set();
      const walk = (nodes) => {
        for (const node of nodes || []) {
          if (node.type === "course") {
            keys.add(courseKey(node.election_id, node.id));
          } else if (node.type === "group") {
            walk(node.children);
          }
        }
      };
      walk(this.tasks);
      return keys;
    },

    getSummaryStats() {
      const stats = {
        totalCourses: 0,
        running: 0,
        retry: 0,
        success: 0,
        failed: 0,
        idle: 0,
        emptyGroups: 0,
      };
      const walk = (nodes) => {
        for (const node of nodes || []) {
          if (node.type === "course") {
            stats.totalCourses += 1;
            const st = this.statusMap[node.task_id] || "idle";
            if (st === "running") stats.running += 1;
            else if (st === "retry") stats.retry += 1;
            else if (st === "success") stats.success += 1;
            else if (st === "failed") stats.failed += 1;
            else stats.idle += 1;
          } else if (node.type === "group") {
            const children = node.children || [];
            if (children.length === 0) {
              stats.emptyGroups += 1;
            }
            walk(children);
          }
        }
      };
      walk(this.tasks);
      return stats;
    },

    _exprForNode(node, parentPrec = 0) {
      if (node.type === "course") {
        const label = node.name ? `${node.name}(${node.id})` : String(node.id);
        return label;
      }
      const children = node.children || [];
      if (children.length === 0) {
        return `[空${node.op.toUpperCase()}]`;
      }
      const prec = node.op === "all" ? 3 : node.op === "any" ? 2 : 1;
      const opSym = node.op === "all" ? " & " : node.op === "any" ? " | " : " ; ";
      const inner = children
        .map((ch) => this._exprForNode(ch, prec))
        .join(opSym);
      if (children.length > 1 && prec < parentPrec) {
        return `(${inner})`;
      }
      return inner;
    },

    toThreadExpressions() {
      return this.tasks.map((task, idx) => ({
        index: idx + 1,
        text: this._exprForNode(task, 0),
      }));
    },

    // ---------- undo ----------
    _pushUndo() {
      this.undoStack.push(cloneTasks(this.tasks));
      if (this.undoStack.length > MAX_UNDO) {
        this.undoStack.shift();
      }
    },

    canUndo() {
      return !this.locked && this.undoStack.length > 0;
    },

    undo() {
      if (!this.canUndo()) return false;
      this.tasks = this.undoStack.pop();
      this.editingLabelId = null;
      this._validateTargetGroup();
      this.render();
      this._notifyChange();
      return true;
    },

    _validateTargetGroup() {
      if (this.targetGroupId) {
        const entry = this.findEntry(this.tasks, this.targetGroupId);
        if (!entry || entry.task.type !== "group") {
          this.targetGroupId = null;
        }
      }
    },

    // ---------- raw tree mutations ----------
    removeFromParent(tasks, taskId) {
      for (let i = 0; i < tasks.length; i++) {
        if (tasks[i].task_id === taskId) {
          return tasks.splice(i, 1)[0];
        }
        if (tasks[i].type === "group" && tasks[i].children) {
          const removed = this.removeFromParent(tasks[i].children, taskId);
          if (removed) return removed;
        }
      }
      return null;
    },

    attachAsChild(tasks, childId, parentId) {
      if (childId === parentId) return false;
      const parentEntry = this.findEntry(tasks, parentId);
      if (!parentEntry || parentEntry.task.type !== "group") return false;
      const parent = parentEntry.task;
      if (this.isDescendant(childId, parentId, tasks)) return false;
      const child = this.removeFromParent(tasks, childId);
      if (!child) return false;
      parent.children = parent.children || [];
      if (!parent.children.find((c) => c.task_id === childId)) {
        parent.children.push(child);
      }
      this.collapsedIds.delete(parentId);
      return true;
    },

    insertRelative(tasks, draggedId, targetId, relation) {
      if (draggedId === targetId) return false;
      const targetEntry = this.findEntry(tasks, targetId);
      const draggedEntry = this.findEntry(tasks, draggedId);
      if (!targetEntry || !draggedEntry) return false;
      if (this.isDescendant(draggedId, targetId, tasks)) return false;
      const draggedNode = draggedEntry.task;
      const target = targetEntry.task;

      if (relation === "child") {
        if (target.type !== "group") return false;
        return this.attachAsChild(tasks, draggedId, targetId);
      }

      this.removeFromParent(tasks, draggedId);
      const siblings = targetEntry.siblings;
      const targetIdx = siblings.findIndex((t) => t.task_id === targetId);
      if (targetIdx < 0) return false;
      const insertIdx = relation === "before" ? targetIdx : targetIdx + 1;
      siblings.splice(insertIdx, 0, draggedNode);
      return true;
    },

    // ---------- public API ----------
    exportTasks() {
      return cloneTasks(this.tasks);
    },

    normalizeTask(task) {
      const normalized = Object.assign({}, task);
      if (!normalized.task_id) {
        normalized.task_id = generateId();
      }
      if (normalized.type === "group") {
        normalized.label =
          typeof normalized.label === "string" ? normalized.label : "";
        normalized.children = (normalized.children || []).map((child) =>
          this.normalizeTask(child)
        );
      } else if (normalized.type === "course") {
        normalized.id = String(normalized.id || "");
        normalized.name = normalized.name || "";
        normalized.no = normalized.no || "";
        normalized.teachers = normalized.teachers || "";
        normalized.election_id = normalized.election_id || "";
        normalized.election_name = normalized.election_name || "";
        normalized.schedules = Array.isArray(normalized.schedules)
          ? JSON.parse(JSON.stringify(normalized.schedules))
          : [];
        normalized.schedule_text = normalized.schedule_text || "";
      }
      return normalized;
    },

    importTasks(tasks, options = {}) {
      const { silent = false } = options;
      this.tasks = (tasks || []).map((t) => this.normalizeTask(t));
      this.statusMap = {};
      this.targetGroupId = null;
      this.editingLabelId = null;
      this.undoStack = [];
      this.render();
      if (!silent) {
        this._notifyChange();
      } else {
        this._notifyUiChange();
      }
    },

    replaceTasks(tasks) {
      if (this.locked) return false;
      this._pushUndo();
      this.tasks = (tasks || []).map((t) => this.normalizeTask(t));
      this.statusMap = {};
      this.targetGroupId = null;
      this.editingLabelId = null;
      this.render();
      this._notifyChange();
      return true;
    },

    removeDemoTasks() {
      let removedCourses = 0;
      let removedGroups = 0;

      const isDemoCourse = (node) =>
        node &&
        node.type === "course" &&
        String(node.election_id || "").startsWith("demo-");

      const strip = (nodes) => {
        const next = [];
        for (const node of nodes || []) {
          if (isDemoCourse(node)) {
            removedCourses += 1;
            continue;
          }
          if (node.type === "group") {
            const origChildren = Array.isArray(node.children)
              ? node.children
              : [];
            const filteredChildren = strip(origChildren);
            if (filteredChildren.length === 0) {
              removedGroups += 1;
              continue;
            }
            next.push(Object.assign({}, node, { children: filteredChildren }));
          } else {
            next.push(node);
          }
        }
        return next;
      };

      const prevCount = this.tasks.length;
      const cleaned = strip(this.tasks);

      // If no real courses remain anywhere, clear leftover empty groups too.
      let hasAnyRealCourse = false;
      const checkReal = (nodes) => {
        for (const n of nodes || []) {
          if (n.type === "course") {
            hasAnyRealCourse = true;
            return;
          }
          if (n.type === "group") checkReal(n.children);
        }
      };
      checkReal(cleaned);

      if (!hasAnyRealCourse && cleaned.length > 0) {
        removedGroups += cleaned.length;
        this.tasks = [];
      } else {
        this.tasks = cleaned;
      }

      if (removedCourses > 0 || removedGroups > 0 || this.tasks.length !== prevCount) {
        this.undoStack = [];
        this.statusMap = {};
        this.editingLabelId = null;
        this._validateTargetGroup();
        this.render();
        this._notifyChange();
      }
      return { removedCourses, removedGroups };
    },

    setLocked(locked) {
      const next = Boolean(locked);
      if (this.locked === next) return;
      this.locked = next;
      if (next) {
        this.editingLabelId = null;
        this.dragId = null;
      }
      this.render();
      this._notifyUiChange();
    },

    _makeCourseNode(course, electionId, electionName) {
      return {
        type: "course",
        id: String(course.id || ""),
        name: course.name || "",
        no: course.no || "",
        teachers: course.teachers || "",
        election_id: electionId || "",
        election_name: electionName || electionId || "",
        schedules: Array.isArray(course.schedules)
          ? JSON.parse(JSON.stringify(course.schedules))
          : [],
        schedule_text: course.schedule_text || "",
        task_id: generateId(),
      };
    },

    enrichCourseSchedules(electionId, courses) {
      if (!electionId || !Array.isArray(courses) || courses.length === 0) {
        return false;
      }
      const byId = new Map();
      for (const c of courses) {
        if (c && c.id !== undefined && c.id !== null) {
          byId.set(String(c.id), c);
        }
      }
      let changed = false;
      const walk = (nodes) => {
        for (const node of nodes || []) {
          if (node.type === "course") {
            const matchId = String(node.id || "");
            const matchElection = node.election_id || electionId;
            if (
              matchElection === electionId &&
              (!Array.isArray(node.schedules) || node.schedules.length === 0)
            ) {
              const found = byId.get(matchId);
              if (
                found &&
                Array.isArray(found.schedules) &&
                found.schedules.length > 0
              ) {
                node.schedules = JSON.parse(JSON.stringify(found.schedules));
                node.schedule_text = found.schedule_text || "";
                changed = true;
              }
            }
          } else if (node.type === "group") {
            walk(node.children);
          }
        }
      };
      walk(this.tasks);
      if (changed) {
        this.render();
        this._notifyUiChange();
      }
      return changed;
    },

    setConflicts(conflictMap) {
      this.conflictMap = conflictMap || {};
      if (!this.container) return;
      const items = this.container.querySelectorAll(".tree-item[data-task-id]");
      for (const item of items) {
        if (!item.classList.contains("tree-item-course")) continue;
        const tid = item.dataset.taskId;
        const info = this.conflictMap[tid];
        const isHard = Boolean(info && info.level === "hard");
        item.classList.toggle("tree-item-conflict", isHard);
        const titleRow = item.querySelector(".tree-item-title-row");
        if (!titleRow) continue;
        let badge = titleRow.querySelector(".tree-conflict-badge");
        if (isHard) {
          if (!badge) {
            badge = document.createElement("span");
            badge.className = "tree-conflict-badge";
            badge.textContent = "时间冲突";
            titleRow.appendChild(badge);
          }
          badge.title = info.tooltip || "";
        } else if (badge) {
          badge.remove();
        }
      }
    },

    highlightTask(taskId) {
      if (!taskId || !this.container) return;
      let expandedAny = false;
      const findPath = (nodes, path) => {
        for (const node of nodes || []) {
          if (node.task_id === taskId) return path;
          if (node.type === "group") {
            const found = findPath(node.children, path.concat(node.task_id));
            if (found) return found;
          }
        }
        return null;
      };
      const ancestorIds = findPath(this.tasks, []);
      if (ancestorIds) {
        for (const aid of ancestorIds) {
          if (this.collapsedIds.has(aid)) {
            this.collapsedIds.delete(aid);
            expandedAny = true;
          }
        }
      }
      if (expandedAny) {
        this.render();
      }
      const nodes = this.container.querySelectorAll(".tree-item[data-task-id]");
      for (const el of nodes) {
        if (el.dataset.taskId === taskId) {
          el.scrollIntoView({ block: "center", behavior: "smooth" });
          el.classList.remove("tree-item-flash");
          // Force reflow to restart animation
          void el.offsetWidth;
          el.classList.add("tree-item-flash");
          setTimeout(() => el.classList.remove("tree-item-flash"), 1500);
          break;
        }
      }
    },

    addCourse(course, electionId, electionName) {
      const res = this.addCourses([course], electionId, electionName, {
        mode: "concurrent",
      });
      return res;
    },

    addCourses(courses, electionId, electionName, options = {}) {
      if (this.locked) return { added: 0, skipped: 0, groupId: null };
      const {
        mode = "concurrent",
        targetGroupId = this.targetGroupId,
        label = "",
      } = options;
      const existingKeys = this.getCourseKeys();
      const incomingSeen = new Set();
      const uniqueNodes = [];
      let skipped = 0;

      for (const course of courses || []) {
        if (!course || course.id === undefined || course.id === null) continue;
        const key = courseKey(electionId, String(course.id));
        if (existingKeys.has(key) || incomingSeen.has(key)) {
          skipped += 1;
          continue;
        }
        incomingSeen.add(key);
        uniqueNodes.push(
          this._makeCourseNode(course, electionId, electionName)
        );
      }

      if (uniqueNodes.length === 0) {
        return { added: 0, skipped, groupId: null };
      }

      this._pushUndo();
      let createdOrUsedGroupId = null;

      if (mode === "target" && targetGroupId) {
        const entry = this.findEntry(this.tasks, targetGroupId);
        if (entry && entry.task.type === "group") {
          entry.task.children = entry.task.children || [];
          entry.task.children.push(...uniqueNodes);
          this.collapsedIds.delete(targetGroupId);
          createdOrUsedGroupId = targetGroupId;
        } else {
          this.tasks.push(...uniqueNodes);
        }
      } else if (mode === "any" || mode === "all" || mode === "sequence") {
        const group = {
          type: "group",
          op: mode,
          label: String(label || "").trim(),
          children: uniqueNodes,
          task_id: generateId(),
        };
        this.tasks.push(group);
        createdOrUsedGroupId = group.task_id;
      } else {
        this.tasks.push(...uniqueNodes);
      }

      this.render();
      this._notifyChange();
      return {
        added: uniqueNodes.length,
        skipped,
        groupId: createdOrUsedGroupId,
      };
    },

    addGroup(op = "all", label = "") {
      if (this.locked) return null;
      this._pushUndo();
      const task = {
        type: "group",
        op,
        label: String(label || "").trim(),
        children: [],
        task_id: generateId(),
      };
      this.tasks.push(task);
      this.targetGroupId = task.task_id;
      this.render();
      this._notifyChange();
      return task;
    },

    clear() {
      if (this.locked || this.tasks.length === 0) return;
      this._pushUndo();
      this.tasks = [];
      this.statusMap = {};
      this.targetGroupId = null;
      this.editingLabelId = null;
      this.render();
      this._notifyChange();
    },

    deleteTask(taskId) {
      if (this.locked) return;
      const entry = this.findEntry(this.tasks, taskId);
      if (!entry) return;
      this._pushUndo();
      this.removeFromParent(this.tasks, taskId);
      delete this.statusMap[taskId];
      this.collapsedIds.delete(taskId);
      if (this.editingLabelId === taskId) {
        this.editingLabelId = null;
      }
      this._validateTargetGroup();
      this.render();
      this._notifyChange();
    },

    selectTargetGroup(taskId) {
      if (this.locked) return;
      if (!taskId || this.targetGroupId === taskId) {
        this.targetGroupId = null;
      } else {
        const entry = this.findEntry(this.tasks, taskId);
        this.targetGroupId =
          entry && entry.task.type === "group" ? taskId : null;
      }
      this.render();
      this._notifyUiChange();
    },

    toggleCollapse(taskId) {
      if (this.collapsedIds.has(taskId)) {
        this.collapsedIds.delete(taskId);
      } else {
        this.collapsedIds.add(taskId);
      }
      this.render();
    },

    renameGroup(taskId, newLabel) {
      if (this.locked) return;
      const entry = this.findEntry(this.tasks, taskId);
      if (!entry || entry.task.type !== "group") return;
      const trimmed = String(newLabel || "").trim();
      const prev = String(entry.task.label || "").trim();
      this.editingLabelId = null;
      if (trimmed !== prev) {
        this._pushUndo();
        entry.task.label = trimmed;
        this.render();
        this._notifyChange();
      } else {
        this.render();
      }
    },

    setStatus(taskId, status) {
      if (!taskId) return;
      this.statusMap[taskId] = status;
      if (!this.container) return;
      const nodes = this.container.querySelectorAll("[data-task-id]");
      for (const node of nodes) {
        if (node.dataset.taskId === taskId) {
          const badge = node.querySelector(".tree-status");
          if (badge) {
            const meta = STATUS_META[status] || STATUS_META.idle;
            badge.className = "tree-status " + meta.class;
            badge.textContent = meta.label;
          }
          break;
        }
      }
    },

    clearStatuses() {
      this.statusMap = {};
      this.render();
    },

    _notifyChange() {
      if (typeof this.onChange === "function") {
        this.onChange(this.exportTasks());
      }
      this._notifyUiChange();
    },

    _notifyUiChange() {
      if (typeof this.onUiChange === "function") {
        this.onUiChange();
      }
    },

    // ---------- rendering ----------
    render() {
      if (!this.container) return;
      this.container.classList.toggle("locked", this.locked);
      this.container.textContent = "";

      if (this.tasks.length === 0) {
        const empty = document.createElement("div");
        empty.className = "tree-empty-state";
        empty.textContent =
          "暂无任务：请从左侧勾选课程批量添加，或点击上方按钮创建组合节点。";
        this.container.appendChild(empty);
        return;
      }

      const ul = document.createElement("ul");
      ul.className = "tree-list";
      this.tasks.forEach((task, idx) =>
        ul.appendChild(this.renderNode(task, null, idx, this.tasks))
      );
      this.container.appendChild(ul);
    },

    renderNode(task, parent, index, siblings) {
      const li = document.createElement("li");
      li.className = "tree-li";

      const item = document.createElement("div");
      item.className = "tree-item";
      item.draggable = !this.locked && this.editingLabelId !== task.task_id;
      item.dataset.taskId = task.task_id;

      const isRoot = parent === null;
      const isGroup = task.type === "group";
      const isCollapsed = isGroup && this.collapsedIds.has(task.task_id);
      const isTarget = isGroup && this.targetGroupId === task.task_id;

      if (isRoot) {
        const threadPill = document.createElement("span");
        threadPill.className = "tree-thread-badge";
        threadPill.textContent = `T${index + 1}`;
        threadPill.title = `独立线程 ${index + 1}（与其它顶层节点并行执行）`;
        item.appendChild(threadPill);
      }

      if (task.type === "course") {
        item.classList.add("tree-item-course");

        const iconSpan = document.createElement("span");
        iconSpan.className = "tree-item-icon";
        iconSpan.textContent = "●";

        const contentWrap = document.createElement("div");
        contentWrap.className = "tree-item-content";

        const titleRow = document.createElement("div");
        titleRow.className = "tree-item-title-row";

        const nameSpan = document.createElement("span");
        nameSpan.className = "tree-item-name";
        nameSpan.textContent = task.name || task.id;
        titleRow.appendChild(nameSpan);

        if (task.election_name) {
          const batchPill = document.createElement("span");
          batchPill.className = "tree-batch-pill";
          batchPill.textContent = task.election_name;
          batchPill.title = task.election_name;
          titleRow.appendChild(batchPill);
        }

        const conflictInfo = this.conflictMap[task.task_id];
        if (conflictInfo && conflictInfo.level === "hard") {
          item.classList.add("tree-item-conflict");
          const cBadge = document.createElement("span");
          cBadge.className = "tree-conflict-badge";
          cBadge.textContent = "时间冲突";
          cBadge.title = conflictInfo.tooltip || "";
          titleRow.appendChild(cBadge);
        }

        const metaRow = document.createElement("div");
        metaRow.className = "tree-item-meta";
        const metaParts = [`#${task.id}`];
        if (task.no) metaParts.push(task.no);
        if (task.teachers) metaParts.push(task.teachers);
        if (task.schedule_text) metaParts.push(task.schedule_text);
        metaRow.textContent = metaParts.join(" · ");

        contentWrap.append(titleRow, metaRow);
        item.append(iconSpan, contentWrap);

        item.ondblclick = () => {
          if (typeof this.onCourseLocate === "function") {
            this.onCourseLocate(task);
          }
        };
        item.title = "双击在左侧课程列表中定位";
      } else {
        const meta = OP_META[task.op] || OP_META.all;
        item.classList.add("tree-item-group", meta.cls);
        if (isTarget) {
          item.classList.add("tree-target-active");
        }

        const collapseBtn = document.createElement("button");
        collapseBtn.type = "button";
        collapseBtn.className = "tree-collapse-btn";
        collapseBtn.textContent = isCollapsed ? "▸" : "▾";
        collapseBtn.title = isCollapsed ? "展开分组" : "折叠分组";
        collapseBtn.onclick = (e) => {
          e.stopPropagation();
          this.toggleCollapse(task.task_id);
        };
        item.appendChild(collapseBtn);

        const opBadge = document.createElement("span");
        opBadge.className = `tree-op-badge ${meta.badgeCls}`;
        opBadge.textContent = meta.badge;
        item.appendChild(opBadge);

        const contentWrap = document.createElement("div");
        contentWrap.className = "tree-item-content";

        if (this.editingLabelId === task.task_id && !this.locked) {
          const input = document.createElement("input");
          input.type = "text";
          input.className = "tree-label-input";
          input.value = task.label || "";
          input.placeholder = meta.defaultTitle;
          let finished = false;
          const finish = (commit) => {
            if (finished) return;
            finished = true;
            if (commit) {
              this.renameGroup(task.task_id, input.value);
            } else {
              this.editingLabelId = null;
              this.render();
            }
          };
          input.onclick = (e) => e.stopPropagation();
          input.onkeydown = (e) => {
            e.stopPropagation();
            if (e.key === "Enter") finish(true);
            else if (e.key === "Escape") finish(false);
          };
          input.onblur = () => finish(true);
          contentWrap.appendChild(input);
          requestAnimationFrame(() => {
            input.focus();
            input.select();
          });
        } else {
          const titleRow = document.createElement("div");
          titleRow.className = "tree-item-title-row";

          const titleSpan = document.createElement("span");
          titleSpan.className = "tree-item-name";
          titleSpan.textContent = task.label || meta.defaultTitle;
          titleRow.appendChild(titleSpan);

          const childCount = (task.children || []).length;
          const countPill = document.createElement("span");
          countPill.className = "tree-count-pill";
          countPill.textContent = `${childCount} 项`;
          titleRow.appendChild(countPill);

          if (childCount === 0) {
            const warnPill = document.createElement("span");
            warnPill.className = "tree-empty-warn";
            warnPill.textContent = "空组将失败";
            titleRow.appendChild(warnPill);
          }

          if (isTarget) {
            const pinPill = document.createElement("span");
            pinPill.className = "tree-target-pill";
            pinPill.textContent = "插入目标";
            titleRow.appendChild(pinPill);
          }

          contentWrap.appendChild(titleRow);
        }

        item.appendChild(contentWrap);

        const renameBtn = this.makeBtn(
          "✎",
          (e) => {
            e.stopPropagation();
            if (this.locked) return;
            this.editingLabelId = task.task_id;
            this.render();
          },
          "重命名/添加备注",
          this.locked
        );
        item.appendChild(renameBtn);

        const opSelect = document.createElement("select");
        opSelect.className = "tree-op-select";
        opSelect.disabled = this.locked;
        opSelect.title = "切换组合执行规则";
        [
          ["all", "ALL 全选"],
          ["any", "ANY 备选"],
          ["sequence", "SEQ 顺序"],
        ].forEach(([op, label]) => {
          const opt = document.createElement("option");
          opt.value = op;
          opt.textContent = label;
          if (op === task.op) opt.selected = true;
          opSelect.appendChild(opt);
        });
        opSelect.onclick = (e) => e.stopPropagation();
        opSelect.onchange = (e) => {
          e.stopPropagation();
          this.changeOp(task.task_id, e.target.value);
        };
        item.appendChild(opSelect);

        item.onclick = () => {
          if (this.locked || this.editingLabelId === task.task_id) return;
          this.selectTargetGroup(task.task_id);
        };
        item.title = isTarget
          ? "已选为插入目标（再次点击取消）"
          : "点击将此组设为左侧课程批量添加的插入目标";
      }

      const statusMeta =
        STATUS_META[this.statusMap[task.task_id]] || STATUS_META.idle;
      const statusSpan = document.createElement("span");
      statusSpan.className = "tree-status " + statusMeta.class;
      statusSpan.textContent = statusMeta.label;
      item.appendChild(statusSpan);

      const prevNode = index > 0 ? siblings[index - 1] : null;
      const nextNode = index < siblings.length - 1 ? siblings[index + 1] : null;
      const canIndent = Boolean(prevNode && prevNode.type === "group");
      const canOutdent = Boolean(parent);

      const actions = document.createElement("div");
      actions.className = "tree-item-actions";
      actions.appendChild(
        this.makeBtn(
          "↑",
          (e) => {
            e.stopPropagation();
            this.moveUp(task.task_id);
          },
          "上移",
          this.locked || !prevNode
        )
      );
      actions.appendChild(
        this.makeBtn(
          "↓",
          (e) => {
            e.stopPropagation();
            this.moveDown(task.task_id);
          },
          "下移",
          this.locked || !nextNode
        )
      );
      actions.appendChild(
        this.makeBtn(
          "→",
          (e) => {
            e.stopPropagation();
            this.indent(task.task_id);
          },
          canIndent
            ? "缩进为上方组合的子节点"
            : "仅当上方节点为组合时可缩进",
          this.locked || !canIndent
        )
      );
      actions.appendChild(
        this.makeBtn(
          "←",
          (e) => {
            e.stopPropagation();
            this.outdent(task.task_id);
          },
          canOutdent ? "提升一级" : "已处于顶层",
          this.locked || !canOutdent
        )
      );
      actions.appendChild(
        this.makeBtn(
          "×",
          (e) => {
            e.stopPropagation();
            this.deleteTask(task.task_id);
          },
          "删除",
          this.locked
        )
      );
      item.appendChild(actions);
      li.appendChild(item);

      // drag events
      item.ondragstart = (e) => this.onDragStart(e, task.task_id);
      item.ondragover = (e) => this.onDragOver(e, task.task_id);
      item.ondragleave = (e) => this.onDragLeave(e);
      item.ondrop = (e) => this.onDrop(e, task.task_id);
      item.ondragend = () => {
        this.dragId = null;
        this.clearAllDropClasses();
      };

      if (isGroup && !isCollapsed) {
        const children = task.children || [];
        const childrenUl = document.createElement("ul");
        childrenUl.className = "tree-children";

        if (children.length === 0) {
          const dropzone = document.createElement("div");
          dropzone.className = "tree-dropzone";
          dropzone.textContent =
            "拖拽节点到此组，或点击上方选中此组后从左侧批量添加";
          dropzone.ondragover = (e) => {
            if (this.locked || this.dragId == null) return;
            if (this.dragId === task.task_id) return;
            if (this.isDescendant(this.dragId, task.task_id, this.tasks)) {
              return;
            }
            e.preventDefault();
            e.stopPropagation();
            dropzone.classList.add("drop-child");
            e.dataTransfer.dropEffect = "move";
          };
          dropzone.ondragleave = () => {
            dropzone.classList.remove("drop-child");
          };
          dropzone.ondrop = (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropzone.classList.remove("drop-child");
            if (this.locked || this.dragId == null) return;
            if (this.dragId === task.task_id) return;
            if (this.isDescendant(this.dragId, task.task_id, this.tasks)) {
              return;
            }
            this._pushUndo();
            const changed = this.attachAsChild(
              this.tasks,
              this.dragId,
              task.task_id
            );
            this.dragId = null;
            if (changed) {
              this.render();
              this._notifyChange();
            } else {
              this.undoStack.pop();
            }
          };
          dropzone.onclick = (e) => {
            e.stopPropagation();
            if (!this.locked) {
              this.selectTargetGroup(task.task_id);
            }
          };
          const dzLi = document.createElement("li");
          dzLi.appendChild(dropzone);
          childrenUl.appendChild(dzLi);
        } else {
          children.forEach((child, childIdx) =>
            childrenUl.appendChild(
              this.renderNode(child, task, childIdx, children)
            )
          );
        }
        li.appendChild(childrenUl);
      }
      return li;
    },

    makeBtn(text, onClick, title, disabled = false) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tree-btn";
      btn.textContent = text;
      btn.title = title || "";
      btn.disabled = Boolean(disabled);
      btn.draggable = false;
      btn.onclick = onClick;
      return btn;
    },

    // ---------- drag & drop ----------
    onDragStart(e, taskId) {
      if (this.locked) {
        e.preventDefault();
        return;
      }
      this.dragId = taskId;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", String(taskId));
      e.currentTarget.classList.add("dragging");
    },

    onDragOver(e, taskId) {
      if (this.locked || this.dragId == null || this.dragId === taskId) return;
      if (this.isDescendant(this.dragId, taskId, this.tasks)) return;

      e.preventDefault();
      const item = e.currentTarget;
      const rect = item.getBoundingClientRect();
      const ratio = (e.clientY - rect.top) / rect.height;
      const target = this.findEntry(this.tasks, taskId)?.task;
      let relation;
      if (ratio < 0.25) {
        relation = "before";
      } else if (ratio > 0.75) {
        relation = "after";
      } else if (target && target.type === "group") {
        relation = "child";
      } else {
        relation = ratio < 0.5 ? "before" : "after";
      }

      this.clearDropClasses(item);
      item.classList.add("drop-" + relation);
      e.dataTransfer.dropEffect = "move";
    },

    onDragLeave(e) {
      this.clearDropClasses(e.currentTarget);
    },

    onDrop(e, taskId) {
      e.preventDefault();
      const item = e.currentTarget;
      const relation = ["before", "after", "child"].find((cls) =>
        item.classList.contains("drop-" + cls)
      );
      this.clearDropClasses(item);
      if (this.locked || this.dragId == null || !relation) return;
      if (this.dragId === taskId) return;
      if (this.isDescendant(this.dragId, taskId, this.tasks)) return;

      this._pushUndo();
      const changed = this.insertRelative(
        this.tasks,
        this.dragId,
        taskId,
        relation
      );
      this.dragId = null;
      if (changed) {
        this.render();
        this._notifyChange();
      } else {
        this.undoStack.pop();
      }
    },

    clearDropClasses(item) {
      if (!item) return;
      item.classList.remove(
        "drop-before",
        "drop-after",
        "drop-child",
        "dragging"
      );
    },

    clearAllDropClasses() {
      if (!this.container) return;
      this.container
        .querySelectorAll(".drop-before, .drop-after, .drop-child, .dragging")
        .forEach((el) => this.clearDropClasses(el));
    },

    // ---------- button actions ----------
    changeOp(taskId, op) {
      if (this.locked) return;
      const entry = this.findEntry(this.tasks, taskId);
      if (!entry || entry.task.type !== "group") return;
      if (entry.task.op === op) return;
      this._pushUndo();
      entry.task.op = op;
      this.render();
      this._notifyChange();
    },

    moveUp(taskId) {
      if (this.locked) return;
      const entry = this.findEntry(this.tasks, taskId);
      if (!entry || !entry.prev) return;
      this._pushUndo();
      const changed = this.insertRelative(
        this.tasks,
        taskId,
        entry.prev.task_id,
        "before"
      );
      if (changed) {
        this.render();
        this._notifyChange();
      } else {
        this.undoStack.pop();
      }
    },

    moveDown(taskId) {
      if (this.locked) return;
      const entry = this.findEntry(this.tasks, taskId);
      if (!entry || !entry.next) return;
      this._pushUndo();
      const changed = this.insertRelative(
        this.tasks,
        taskId,
        entry.next.task_id,
        "after"
      );
      if (changed) {
        this.render();
        this._notifyChange();
      } else {
        this.undoStack.pop();
      }
    },

    indent(taskId) {
      if (this.locked) return;
      const entry = this.findEntry(this.tasks, taskId);
      if (!entry || !entry.prev || entry.prev.type !== "group") return;
      this._pushUndo();
      const changed = this.attachAsChild(
        this.tasks,
        taskId,
        entry.prev.task_id
      );
      if (changed) {
        this.render();
        this._notifyChange();
      } else {
        this.undoStack.pop();
      }
    },

    outdent(taskId) {
      if (this.locked) return;
      const entry = this.findEntry(this.tasks, taskId);
      if (!entry || !entry.parent) return;
      this._pushUndo();
      const changed = this.insertRelative(
        this.tasks,
        taskId,
        entry.parent.task_id,
        "after"
      );
      if (changed) {
        this.render();
        this._notifyChange();
      } else {
        this.undoStack.pop();
      }
    },
  };

  global.TreeController = TreeController;
})(window);

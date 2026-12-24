(function (global) {
  const WEEKDAY_NAMES = ["", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];
  const ROW_HEIGHT = 32;

  function formatWeeks(weeks) {
    if (!Array.isArray(weeks) || weeks.length === 0) return "";
    const unique = Array.from(
      new Set(
        weeks
          .map((w) => Number(w))
          .filter((w) => Number.isInteger(w) && w > 0)
      )
    ).sort((a, b) => a - b);
    if (unique.length === 0) return "";
    if (unique.length === 1) return `第${unique[0]}周`;

    let uniformStep2 = unique.length >= 2;
    for (let i = 0; i < unique.length - 1; i++) {
      if (unique[i + 1] - unique[i] !== 2) {
        uniformStep2 = false;
        break;
      }
    }
    if (uniformStep2) {
      const parity = unique[0] % 2 === 1 ? "单" : "双";
      return `${unique[0]}-${unique[unique.length - 1]}周(${parity})`;
    }

    const parts = [];
    let start = unique[0];
    let prev = unique[0];
    for (let i = 1; i < unique.length; i++) {
      if (unique[i] === prev + 1) {
        prev = unique[i];
        continue;
      }
      parts.push(start === prev ? String(start) : `${start}-${prev}`);
      start = prev = unique[i];
    }
    parts.push(start === prev ? String(start) : `${start}-${prev}`);
    return `${parts.join(",")}周`;
  }

  function formatUnitRange(startUnit, endUnit) {
    return startUnit === endUnit
      ? `第${startUnit}节`
      : `${startUnit}-${endUnit}节`;
  }

  function formatSlotText(slot) {
    if (!slot) return "";
    const day = WEEKDAY_NAMES[slot.weekday] || `周${slot.weekday}`;
    const unit = formatUnitRange(slot.start_unit, slot.end_unit);
    const weekText = slot.week_text || formatWeeks(slot.weeks);
    return weekText ? `${day} ${unit}(${weekText})` : `${day} ${unit}`;
  }

  function formatScheduleSummary(schedules) {
    if (!Array.isArray(schedules) || schedules.length === 0) return "";
    return schedules.map(formatSlotText).filter(Boolean).join(" · ");
  }

  function slotMatchesWeekFilter(slot, filter) {
    if (!filter || filter === "all") return true;
    const weeks = Array.isArray(slot.weeks) ? slot.weeks : [];
    if (weeks.length === 0) return true;
    if (filter === "odd") return weeks.some((w) => w % 2 === 1);
    if (filter === "even") return weeks.some((w) => w % 2 === 0);
    const num = Number(filter);
    if (Number.isInteger(num) && num > 0) {
      return weeks.includes(num);
    }
    return true;
  }

  function slotsOverlap(a, b) {
    if (!a || !b) return null;
    if (Number(a.weekday) !== Number(b.weekday)) return null;
    const aStart = Number(a.start_unit);
    const aEnd = Number(a.end_unit);
    const bStart = Number(b.start_unit);
    const bEnd = Number(b.end_unit);
    if (!(aStart <= bEnd && bStart <= aEnd)) return null;

    const overlapStart = Math.max(aStart, bStart);
    const overlapEnd = Math.min(aEnd, bEnd);
    const aWeeks = Array.isArray(a.weeks) ? a.weeks : [];
    const bWeeks = Array.isArray(b.weeks) ? b.weeks : [];

    if (aWeeks.length === 0 || bWeeks.length === 0) {
      return {
        weekday: Number(a.weekday),
        start_unit: overlapStart,
        end_unit: overlapEnd,
        overlap_weeks: [],
        week_text: "周次未知",
        unknownWeeks: true,
      };
    }

    const setB = new Set(bWeeks);
    const overlapWeeks = Array.from(new Set(aWeeks.filter((w) => setB.has(w)))).sort(
      (x, y) => x - y
    );
    if (overlapWeeks.length === 0) return null;

    return {
      weekday: Number(a.weekday),
      start_unit: overlapStart,
      end_unit: overlapEnd,
      overlap_weeks: overlapWeeks,
      week_text: formatWeeks(overlapWeeks),
      unknownWeeks: false,
    };
  }

  function findGroupAncestorPath(tasks, groupId) {
    if (!groupId) return null;
    function dfs(nodes, path) {
      for (const node of nodes || []) {
        if (node.type === "group") {
          const nextPath = path.concat(node);
          if (node.task_id === groupId) return nextPath;
          const found = dfs(node.children, nextPath);
          if (found) return found;
        }
      }
      return null;
    }
    return dfs(tasks, []);
  }

  function getLca(pathA, pathB) {
    let lca = null;
    const len = Math.min(pathA.length, pathB.length);
    for (let i = 0; i < len; i++) {
      if (pathA[i].task_id === pathB[i].task_id) {
        lca = pathA[i];
      } else {
        break;
      }
    }
    return lca;
  }

  function arePathsMutuallyExclusive(pathA, pathB) {
    const lca = getLca(pathA || [], pathB || []);
    return Boolean(lca && lca.op === "any");
  }

  function flattenTaskCourses(tasks) {
    const entries = [];
    function walk(nodes, path, threadIndex) {
      (nodes || []).forEach((node, idx) => {
        const rootIdx = path.length === 0 ? idx + 1 : threadIndex;
        if (node.type === "course") {
          let anyGroupId = null;
          for (let i = path.length - 1; i >= 0; i--) {
            if (path[i].op === "any") {
              anyGroupId = path[i].task_id;
              break;
            }
          }
          entries.push({
            task: node,
            taskId: node.task_id,
            courseKey: `${node.election_id || ""}::${node.id || ""}`,
            threadIndex: rootIdx,
            ancestorPath: path.slice(),
            inAnyGroup: anyGroupId !== null,
            anyGroupId,
            schedules: Array.isArray(node.schedules) ? node.schedules : [],
          });
        } else if (node.type === "group") {
          walk(node.children, path.concat(node), rootIdx);
        }
      });
    }
    walk(tasks, [], 0);
    return entries;
  }

  function describeOverlap(otherName, ov) {
    const day = WEEKDAY_NAMES[ov.weekday] || `周${ov.weekday}`;
    const unit = formatUnitRange(ov.start_unit, ov.end_unit);
    const week = ov.week_text ? ` (${ov.week_text})` : "";
    return `《${otherName}》 ${day} ${unit}${week}`;
  }

  function analyzeTaskTree(tasks, electedCourses = []) {
    const entries = flattenTaskCourses(tasks);
    const conflictByTaskId = {};
    const hardPairs = [];
    const electedList = Array.isArray(electedCourses) ? electedCourses : [];

    for (const entry of entries) {
      conflictByTaskId[entry.taskId] = {
        level: "none",
        tooltip: "",
        hardItems: [],
        altItems: [],
      };
    }

    // 1. Task vs Task (respects ANY-group mutual exclusion)
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const a = entries[i];
        const b = entries[j];
        if (!a.schedules.length || !b.schedules.length) continue;

        const overlaps = [];
        for (const sa of a.schedules) {
          for (const sb of b.schedules) {
            const ov = slotsOverlap(sa, sb);
            if (ov) overlaps.push(ov);
          }
        }
        if (overlaps.length === 0) continue;

        const exclusive = arePathsMutuallyExclusive(
          a.ancestorPath,
          b.ancestorPath
        );
        const nameA = a.task.name || a.task.id;
        const nameB = b.task.name || b.task.id;

        const recA = conflictByTaskId[a.taskId];
        const recB = conflictByTaskId[b.taskId];

        if (exclusive) {
          overlaps.forEach((ov) => {
            recA.altItems.push(describeOverlap(nameB, ov));
            recB.altItems.push(describeOverlap(nameA, ov));
          });
        } else {
          hardPairs.push({
            kind: "task",
            a,
            b,
            overlaps,
            label: `${nameA} ⇄ ${nameB} (${formatSlotText({
              weekday: overlaps[0].weekday,
              start_unit: overlaps[0].start_unit,
              end_unit: overlaps[0].end_unit,
              week_text: overlaps[0].week_text,
            })})`,
          });
          overlaps.forEach((ov) => {
            recA.hardItems.push(describeOverlap(nameB, ov));
            recB.hardItems.push(describeOverlap(nameA, ov));
          });
        }
      }
    }

    // 2. Task vs Already-Elected Courses (ALWAYS hard conflict, even in ANY group)
    for (const entry of entries) {
      if (!entry.schedules.length) continue;
      const rec = conflictByTaskId[entry.taskId];
      for (const el of electedList) {
        if (!el || String(entry.task.id) === String(el.id)) continue;
        const elSchedules = Array.isArray(el.schedules) ? el.schedules : [];
        if (!elSchedules.length) continue;

        const overlaps = [];
        for (const sa of entry.schedules) {
          for (const se of elSchedules) {
            const ov = slotsOverlap(sa, se);
            if (ov) overlaps.push(ov);
          }
        }
        if (overlaps.length === 0) continue;

        const nameA = entry.task.name || entry.task.id;
        const elName = el.name || el.id;
        hardPairs.push({
          kind: "elected",
          a: entry,
          elected: el,
          overlaps,
          label: `${nameA} ⇄ [已选] ${elName} (${formatSlotText({
            weekday: overlaps[0].weekday,
            start_unit: overlaps[0].start_unit,
            end_unit: overlaps[0].end_unit,
            week_text: overlaps[0].week_text,
          })})`,
        });
        overlaps.forEach((ov) => {
          rec.hardItems.push(`[已选] ${describeOverlap(elName, ov)}`);
        });
      }
    }

    for (const entry of entries) {
      const rec = conflictByTaskId[entry.taskId];
      if (rec.hardItems.length > 0) {
        rec.level = "hard";
        rec.tooltip = `时间冲突：与 ${rec.hardItems.join("、")}`;
      } else if (rec.altItems.length > 0) {
        rec.level = "alternative";
        rec.tooltip = `ANY 互斥备选重叠：与 ${rec.altItems.join("、")}`;
      }
    }

    return { entries, conflictByTaskId, hardPairs };
  }

  function analyzeCourseCandidate(
    course,
    electionId,
    analysis,
    tasks,
    targetGroupId,
    electedCourses = []
  ) {
    const key = `${electionId || ""}::${course?.id || ""}`;
    const safeAnalysis = analysis || { entries: [], conflictByTaskId: {} };
    const isElected = Boolean(course && course.elected);
    const schedules = Array.isArray(course?.schedules) ? course.schedules : [];

    // Already in task tree
    const existing = safeAnalysis.entries.find((e) => e.courseKey === key);
    if (existing) {
      const rec = safeAnalysis.conflictByTaskId[existing.taskId];
      return {
        level: rec ? rec.level : "none",
        tooltip: rec ? rec.tooltip : "",
        inTree: true,
        elected: isElected,
        conflictWithElected: Boolean(
          rec && rec.hardItems.some((item) => item.startsWith("[已选]"))
        ),
      };
    }

    if (schedules.length === 0) {
      return {
        level: "none",
        tooltip: "",
        inTree: false,
        elected: isElected,
        conflictWithElected: false,
      };
    }

    const electedList = Array.isArray(electedCourses) ? electedCourses : [];
    const hardItems = [];
    const altItems = [];
    let conflictWithElected = false;

    // 1. Candidate vs Already-Elected Courses (ALWAYS hard conflict)
    for (const el of electedList) {
      if (!el || String(course.id) === String(el.id)) continue;
      const elSchedules = Array.isArray(el.schedules) ? el.schedules : [];
      if (!elSchedules.length) continue;
      const overlaps = [];
      for (const sc of schedules) {
        for (const se of elSchedules) {
          const ov = slotsOverlap(sc, se);
          if (ov) overlaps.push(ov);
        }
      }
      if (overlaps.length === 0) continue;
      conflictWithElected = true;
      const elName = el.name || el.id;
      overlaps.forEach((ov) => {
        hardItems.push(`[已选] ${describeOverlap(elName, ov)}`);
      });
    }

    // 2. Candidate vs Task Tree Entries
    const targetPath = targetGroupId
      ? findGroupAncestorPath(tasks, targetGroupId)
      : null;

    for (const entry of safeAnalysis.entries) {
      if (!entry.schedules.length) continue;
      const overlaps = [];
      for (const sc of schedules) {
        for (const se of entry.schedules) {
          const ov = slotsOverlap(sc, se);
          if (ov) overlaps.push(ov);
        }
      }
      if (overlaps.length === 0) continue;

      const otherName = entry.task.name || entry.task.id;
      let isAlt = false;
      if (targetPath) {
        isAlt = arePathsMutuallyExclusive(targetPath, entry.ancestorPath);
      } else if (entry.inAnyGroup) {
        isAlt = true;
      }

      overlaps.forEach((ov) => {
        const desc = describeOverlap(otherName, ov);
        if (isAlt) altItems.push(desc);
        else hardItems.push(desc);
      });
    }

    if (hardItems.length > 0) {
      return {
        level: "hard",
        tooltip: `时间冲突：与 ${hardItems.join("、")}`,
        inTree: false,
        elected: isElected,
        conflictWithElected,
      };
    }
    if (altItems.length > 0) {
      return {
        level: "alternative",
        tooltip: targetPath
          ? `与目标 ANY 组内 ${altItems.join("、")} 互斥备选`
          : `与 ANY 备选组中 ${altItems.join("、")} 重叠，可加入该组作为备选`,
        inTree: false,
        elected: isElected,
        conflictWithElected: false,
      };
    }
    return {
      level: "none",
      tooltip: "",
      inTree: false,
      elected: isElected,
      conflictWithElected: false,
    };
  }

  function getMaxWeekFromData(
    analysis,
    previewCourses,
    hoveredCourse,
    electedCourses = []
  ) {
    let maxW = 16;
    const scan = (schedules) => {
      for (const slot of schedules || []) {
        for (const w of slot.weeks || []) {
          if (Number.isInteger(w) && w > maxW) maxW = w;
        }
      }
    };
    for (const entry of analysis?.entries || []) scan(entry.schedules);
    for (const el of electedCourses || []) scan(el.schedules);
    for (const item of previewCourses || []) scan(item.course?.schedules);
    if (hoveredCourse?.course) scan(hoveredCourse.course.schedules);
    return Math.min(maxW, 30);
  }

  // ---------- TimetableView ----------
  function layoutDayBlocks(blocks) {
    if (blocks.length === 0) return [];
    const sorted = blocks.slice().sort((a, b) => {
      if (a.start_unit !== b.start_unit) return a.start_unit - b.start_unit;
      return b.end_unit - a.end_unit;
    });

    // Connected overlap clusters
    const clusters = [];
    let currentCluster = [];
    let clusterEnd = -1;
    for (const block of sorted) {
      if (currentCluster.length === 0 || block.start_unit <= clusterEnd) {
        currentCluster.push(block);
        clusterEnd = Math.max(clusterEnd, block.end_unit);
      } else {
        clusters.push(currentCluster);
        currentCluster = [block];
        clusterEnd = block.end_unit;
      }
    }
    if (currentCluster.length > 0) clusters.push(currentCluster);

    const laidOut = [];
    for (const cluster of clusters) {
      const colEnds = [];
      const placed = [];
      for (const block of cluster) {
        let col = -1;
        for (let c = 0; c < colEnds.length; c++) {
          if (colEnds[c] < block.start_unit) {
            col = c;
            break;
          }
        }
        if (col === -1) {
          col = colEnds.length;
          colEnds.push(block.end_unit);
        } else {
          colEnds[col] = block.end_unit;
        }
        placed.push({ block, col });
      }
      const totalCols = colEnds.length;
      for (const p of placed) {
        laidOut.push({
          ...p.block,
          col: p.col,
          totalCols,
        });
      }
    }
    return laidOut;
  }

  const TimetableView = {
    render(container, options = {}) {
      if (!container) return;
      const {
        analysis = { entries: [], conflictByTaskId: {} },
        electedCourses = [],
        showElected = true,
        previewCourses = [],
        hoveredCourse = null,
        weekFilter = "all",
        showWeekend = false,
        tasks = [],
        targetGroupId = null,
        onTaskClick = null,
        onCourseClick = null,
      } = options;

      container.textContent = "";

      const blocksByDay = { 1: [], 2: [], 3: [], 4: [], 5: [], 6: [], 7: [] };
      const inTreeKeys = new Set();
      let maxUnit = 13;
      let hasWeekend = false;
      let totalVisibleBlocks = 0;

      const pushBlock = (block) => {
        if (!slotMatchesWeekFilter(block, weekFilter)) return;
        const day = Number(block.weekday);
        if (day < 1 || day > 7) return;
        if (day >= 6) hasWeekend = true;
        if (block.end_unit > maxUnit) maxUnit = block.end_unit;
        blocksByDay[day].push(block);
        totalVisibleBlocks += 1;
      };

      // 0. Already-elected courses
      if (showElected && Array.isArray(electedCourses)) {
        for (const el of electedCourses) {
          if (!el) continue;
          for (const slot of el.schedules || []) {
            pushBlock({
              kind: "elected",
              variant: "elected",
              weekday: slot.weekday,
              start_unit: slot.start_unit,
              end_unit: slot.end_unit,
              week_text: slot.week_text || formatWeeks(slot.weeks),
              weeks: slot.weeks || [],
              room: slot.room || "",
              title: el.name || el.id,
              badge: "已选",
              tooltip: [
                `[已选课程] ${el.name || el.id} (#${el.id})`,
                formatSlotText(slot),
                slot.room ? `地点: ${slot.room}` : "",
                el.teachers ? `教师: ${el.teachers}` : "",
              ]
                .filter(Boolean)
                .join("\n"),
              course: el,
            });
          }
        }
      }

      // 1. Committed task courses
      for (const entry of analysis.entries || []) {
        inTreeKeys.add(entry.courseKey);
        const conflict = analysis.conflictByTaskId[entry.taskId] || {
          level: "none",
          tooltip: "",
        };
        let variant = "task";
        if (conflict.level === "hard") variant = "conflict";
        else if (entry.inAnyGroup) variant = "any";

        for (const slot of entry.schedules || []) {
          pushBlock({
            kind: "task",
            variant,
            weekday: slot.weekday,
            start_unit: slot.start_unit,
            end_unit: slot.end_unit,
            week_text: slot.week_text || formatWeeks(slot.weeks),
            weeks: slot.weeks || [],
            room: slot.room || "",
            title: entry.task.name || entry.task.id,
            badge:
              conflict.level === "hard"
                ? `T${entry.threadIndex} 冲突`
                : entry.inAnyGroup
                ? `T${entry.threadIndex} 备选`
                : `T${entry.threadIndex}`,
            tooltip: [
              `${entry.task.name || entry.task.id} (#${entry.task.id})`,
              formatSlotText(slot),
              slot.room ? `地点: ${slot.room}` : "",
              entry.task.teachers ? `教师: ${entry.task.teachers}` : "",
              conflict.tooltip || "",
            ]
              .filter(Boolean)
              .join("\n"),
            task: entry.task,
          });
        }
      }

      // 2. Checked preview courses (upgrade hovered match to hover style)
      const hoveredKey = hoveredCourse?.course
        ? `${hoveredCourse.electionId || ""}::${hoveredCourse.course.id}`
        : null;
      const checkedKeys = new Set();

      for (const item of previewCourses || []) {
        const key = `${item.electionId || ""}::${item.course.id}`;
        if (inTreeKeys.has(key)) continue;
        checkedKeys.add(key);
        const isHovered = hoveredKey === key;
        const cand = analyzeCourseCandidate(
          item.course,
          item.electionId,
          analysis,
          tasks,
          targetGroupId,
          electedCourses
        );
        const variant = isHovered
          ? cand.level === "hard"
            ? "hover-conflict"
            : "hover"
          : cand.level === "hard"
          ? "checked-conflict"
          : "checked";
        for (const slot of item.course.schedules || []) {
          pushBlock({
            kind: "preview",
            variant,
            weekday: slot.weekday,
            start_unit: slot.start_unit,
            end_unit: slot.end_unit,
            week_text: slot.week_text || formatWeeks(slot.weeks),
            weeks: slot.weeks || [],
            room: slot.room || "",
            title: item.course.name || item.course.id,
            badge:
              cand.level === "hard"
                ? isHovered
                  ? "悬停·冲突"
                  : "已选·冲突"
                : isHovered
                ? "悬停"
                : "预览",
            tooltip: [
              `[预览] ${item.course.name || item.course.id} (#${
                item.course.id
              })`,
              formatSlotText(slot),
              slot.room ? `地点: ${slot.room}` : "",
              item.course.teachers ? `教师: ${item.course.teachers}` : "",
              cand.tooltip || "",
            ]
              .filter(Boolean)
              .join("\n"),
            course: item.course,
            electionId: item.electionId,
          });
        }
      }

      // 3. Hovered course (if not already in tree or checked)
      if (
        hoveredCourse?.course &&
        hoveredKey &&
        !inTreeKeys.has(hoveredKey) &&
        !checkedKeys.has(hoveredKey)
      ) {
        const cand = analyzeCourseCandidate(
          hoveredCourse.course,
          hoveredCourse.electionId,
          analysis,
          tasks,
          targetGroupId,
          electedCourses
        );
        const variant =
          cand.level === "hard" ? "hover-conflict" : "hover";
        for (const slot of hoveredCourse.course.schedules || []) {
          pushBlock({
            kind: "preview",
            variant,
            weekday: slot.weekday,
            start_unit: slot.start_unit,
            end_unit: slot.end_unit,
            week_text: slot.week_text || formatWeeks(slot.weeks),
            weeks: slot.weeks || [],
            room: slot.room || "",
            title: hoveredCourse.course.name || hoveredCourse.course.id,
            badge: cand.level === "hard" ? "悬停·冲突" : "悬停",
            tooltip: [
              `[悬停预览] ${
                hoveredCourse.course.name || hoveredCourse.course.id
              } (#${hoveredCourse.course.id})`,
              formatSlotText(slot),
              slot.room ? `地点: ${slot.room}` : "",
              hoveredCourse.course.teachers
                ? `教师: ${hoveredCourse.course.teachers}`
                : "",
              cand.tooltip || "",
            ]
              .filter(Boolean)
              .join("\n"),
            course: hoveredCourse.course,
            electionId: hoveredCourse.electionId,
          });
        }
      }

      const dayCount = showWeekend || hasWeekend ? 7 : 5;
      const colTemplate = `42px repeat(${dayCount}, minmax(0, 1fr))`;
      const gridHeight = maxUnit * ROW_HEIGHT;

      const grid = document.createElement("div");
      grid.className = "timetable-grid";

      const head = document.createElement("div");
      head.className = "timetable-head";
      head.style.gridTemplateColumns = colTemplate;

      const axisHead = document.createElement("div");
      axisHead.className = "timetable-head-cell timetable-axis-head";
      axisHead.textContent = "节次";
      head.appendChild(axisHead);

      for (let d = 1; d <= dayCount; d++) {
        const cell = document.createElement("div");
        cell.className = "timetable-head-cell";
        cell.textContent = WEEKDAY_NAMES[d];
        head.appendChild(cell);
      }

      const body = document.createElement("div");
      body.className = "timetable-body-grid";
      body.style.gridTemplateColumns = colTemplate;
      body.style.height = `${gridHeight}px`;

      // Period axis (SUEP bell blocks: 上午 1-5 / 下午 6-9 / 晚上 10-13)
      const axis = document.createElement("div");
      axis.className = "timetable-axis";
      for (let u = 1; u <= maxUnit; u++) {
        const cell = document.createElement("div");
        cell.className = "timetable-axis-cell";
        cell.style.height = `${ROW_HEIGHT}px`;
        if (u === 5) cell.classList.add("timetable-divider-afternoon");
        if (u === 9) cell.classList.add("timetable-divider-evening");
        cell.textContent = String(u);
        cell.title =
          u <= 5
            ? `第 ${u} 节（上午 1-5）`
            : u <= 9
            ? `第 ${u} 节（下午 6-9）`
            : `第 ${u} 节（晚上 10-13）`;
        axis.appendChild(cell);
      }
      body.appendChild(axis);

      // Day columns
      for (let d = 1; d <= dayCount; d++) {
        const col = document.createElement("div");
        col.className = "timetable-day-col";
        col.style.height = `${gridHeight}px`;

        for (let u = 1; u <= maxUnit; u++) {
          const line = document.createElement("div");
          line.className = "timetable-slot-line";
          line.style.height = `${ROW_HEIGHT}px`;
          if (u === 5) line.classList.add("timetable-divider-afternoon");
          if (u === 9) line.classList.add("timetable-divider-evening");
          col.appendChild(line);
        }

        const laidOut = layoutDayBlocks(blocksByDay[d]);
        for (const blk of laidOut) {
          const el = document.createElement("div");
          el.className = "tt-block";
          if (blk.variant === "elected") el.classList.add("tt-block-elected");
          else if (blk.variant === "task") el.classList.add("tt-block-task");
          else if (blk.variant === "any") el.classList.add("tt-block-any");
          else if (blk.variant === "conflict")
            el.classList.add("tt-block-conflict");
          else if (blk.variant === "checked")
            el.classList.add("tt-block-checked");
          else if (blk.variant === "checked-conflict")
            el.classList.add("tt-block-checked", "tt-block-preview-conflict");
          else if (blk.variant === "hover") el.classList.add("tt-block-hover");
          else if (blk.variant === "hover-conflict")
            el.classList.add("tt-block-hover", "tt-block-preview-conflict");

          const top = (blk.start_unit - 1) * ROW_HEIGHT + 2;
          const height =
            (blk.end_unit - blk.start_unit + 1) * ROW_HEIGHT - 4;
          const widthPct = 100 / blk.totalCols;
          const leftPct = blk.col * widthPct;

          el.style.top = `${top}px`;
          el.style.height = `${Math.max(height, 22)}px`;
          el.style.left = `calc(${leftPct}% + 2px)`;
          el.style.width = `calc(${widthPct}% - 4px)`;
          el.title = blk.tooltip;

          const topRow = document.createElement("div");
          topRow.className = "tt-block-header";
          const titleSpan = document.createElement("span");
          titleSpan.className = "tt-block-title";
          titleSpan.textContent = blk.title;
          const badgeSpan = document.createElement("span");
          badgeSpan.className = "tt-block-badge";
          badgeSpan.textContent = blk.badge;
          topRow.append(titleSpan, badgeSpan);
          el.appendChild(topRow);

          const metaParts = [];
          if (blk.room) metaParts.push(blk.room);
          if (blk.week_text) metaParts.push(blk.week_text);
          if (metaParts.length > 0 && height >= 36) {
            const metaDiv = document.createElement("div");
            metaDiv.className = "tt-block-meta";
            metaDiv.textContent = metaParts.join(" · ");
            el.appendChild(metaDiv);
          }

          el.onclick = () => {
            if (blk.kind === "task" && typeof onTaskClick === "function") {
              onTaskClick(blk.task);
            } else if (
              blk.kind === "preview" &&
              typeof onCourseClick === "function"
            ) {
              onCourseClick(blk.course, blk.electionId);
            }
          };

          col.appendChild(el);
        }

        body.appendChild(col);
      }

      grid.append(head, body);
      container.appendChild(grid);

      if (totalVisibleBlocks === 0) {
        const hint = document.createElement("div");
        hint.className = "timetable-empty-overlay";
        hint.textContent =
          "暂无课程时间数据：在左侧悬停/勾选课程，或将课程加入任务层级后即可实时预览";
        container.appendChild(hint);
      }
    },

    renderConflictSummary(summaryEl, analysis, electedCourses = []) {
      if (!summaryEl) return;
      summaryEl.textContent = "";
      summaryEl.className = "timetable-conflict-summary";
      const entries = analysis?.entries || [];
      const hardPairs = analysis?.hardPairs || [];
      const electedCount = Array.isArray(electedCourses)
        ? electedCourses.length
        : 0;
      const electedSuffix = electedCount > 0 ? `（含 ${electedCount} 门已选）` : "";

      if (entries.length === 0) {
        summaryEl.classList.add("summary-muted");
        summaryEl.textContent =
          electedCount > 0
            ? `已载入 ${electedCount} 门已选课 · 尚未添加任务`
            : "未添加课程任务";
        return;
      }
      const hasAnySchedule =
        entries.some((e) => e.schedules.length > 0) || electedCount > 0;
      if (!hasAnySchedule) {
        summaryEl.classList.add("summary-muted");
        summaryEl.textContent = "当前任务暂无上课时间字段";
        return;
      }
      if (hardPairs.length > 0) {
        summaryEl.classList.add("summary-danger");
        summaryEl.textContent = `⚠ ${hardPairs.length} 处硬冲突：${hardPairs[0].label}${
          hardPairs.length > 1 ? " 等" : ""
        }`;
        summaryEl.title = hardPairs.map((p) => p.label).join("\n");
      } else {
        summaryEl.classList.add("summary-ok");
        summaryEl.textContent = `✓ 任务课表无硬冲突${electedSuffix}`;
        summaryEl.title = "";
      }
    },
  };

  global.ScheduleEngine = {
    WEEKDAY_NAMES,
    formatWeeks,
    formatSlotText,
    formatScheduleSummary,
    slotMatchesWeekFilter,
    slotsOverlap,
    findGroupAncestorPath,
    arePathsMutuallyExclusive,
    flattenTaskCourses,
    analyzeTaskTree,
    analyzeCourseCandidate,
    getMaxWeekFromData,
  };
  global.TimetableView = TimetableView;
})(window);

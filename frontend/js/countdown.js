(function (global) {
  const Countdown = {
    els: {},
    timer: null,
    targetDate: null,
    offsetMs: 0,
    synced: false,
    active: false,

    init() {
      this.els = {
        grid: document.getElementById("countdown-grid"),
        statePill: document.getElementById("countdown-state-pill"),
        h: document.getElementById("countdown-h"),
        m: document.getElementById("countdown-m"),
        s: document.getElementById("countdown-s"),
        ms: document.getElementById("countdown-ms"),
        target: document.getElementById("target-time"),
        offset: document.getElementById("time-offset"),
        localTrigger: document.getElementById("local-trigger"),
        input: document.getElementById("input-target"),
      };
      this.resetDisplay();
    },

    setStatePill(state, text) {
      const el = this.els.statePill;
      if (!el) return;
      el.className = "badge";
      if (state === "active") {
        el.classList.add("badge-orange");
      } else if (state === "running") {
        el.classList.add("badge-green");
      } else {
        el.classList.add("badge-cyan");
      }
      el.textContent = text || "立即模式";
    },

    setOffset(ms, isSynced = true, precisionMs = null) {
      this.offsetMs = Number(ms) || 0;
      this.synced = Boolean(isSynced);
      if (this.els.offset) {
        if (!this.synced) {
          this.els.offset.textContent = "未同步 (按本地时间)";
        } else {
          const sign = this.offsetMs >= 0 ? "+" : "";
          const base = `${sign}${(this.offsetMs / 1000).toFixed(2)}s`;
          if (Number.isFinite(precisionMs) && precisionMs > 0) {
            this.els.offset.textContent = `${base} (±${Math.round(
              precisionMs
            )}ms)`;
          } else {
            this.els.offset.textContent = base;
          }
        }
      }
      if (this.targetDate) {
        this.updateLocalTrigger();
      }
      if (this.active) {
        this.update();
      } else {
        this.resetDisplay();
      }
    },

    setTarget(d) {
      this.targetDate = d && !isNaN(d.getTime()) ? d : null;
      if (this.targetDate) {
        this.els.target.textContent = this.formatDateTime(this.targetDate);
        this.updateLocalTrigger();
      } else {
        this.els.target.textContent = "--";
        this.els.localTrigger.textContent = "--";
      }
      if (!this.active) {
        this.resetDisplay();
      }
    },

    addMinutes(mins) {
      const existing = this.getInputTarget();
      const serverNowMs = Date.now() + this.offsetMs;
      let baseMs;
      if (existing && existing.getTime() > serverNowMs) {
        baseMs = existing.getTime();
      } else {
        baseMs = Math.ceil(serverNowMs / 1000) * 1000;
      }
      const d = new Date(baseMs + Number(mins) * 60 * 1000);
      if (this.els.input) {
        this.els.input.value = this.formatLocalInput(d);
      }
      this.setTarget(d);
      return d;
    },

    setPresetOffsetMinutes(mins) {
      const serverNow = Date.now() + this.offsetMs;
      const targetMs = Math.ceil((serverNow + mins * 60 * 1000) / 1000) * 1000;
      const d = new Date(targetMs);
      if (this.els.input) {
        this.els.input.value = this.formatLocalInput(d);
      }
      this.setTarget(d);
      return d;
    },

    setNextHour() {
      const next = new Date(Date.now() + this.offsetMs);
      next.setMinutes(0, 0, 0);
      next.setHours(next.getHours() + 1);

      const existing = this.getInputTarget();
      if (
        existing &&
        existing.getMinutes() === 0 &&
        existing.getSeconds() === 0 &&
        existing.getTime() >= next.getTime()
      ) {
        next.setTime(existing.getTime() + 60 * 60 * 1000);
      }

      if (this.els.input) {
        this.els.input.value = this.formatLocalInput(next);
      }
      this.setTarget(next);
      return next;
    },

    clearTarget() {
      this.stop();
      if (this.els.input) {
        this.els.input.value = "";
      }
      this.setTarget(null);
      this.resetDisplay();
    },

    setStandbyText(isImmediate) {
      if (!this.els.grid) return;
      this.els.grid.classList.toggle("countdown-standby", Boolean(isImmediate));
    },

    updateLocalTrigger() {
      if (!this.targetDate) return;
      const localTrigger = new Date(this.targetDate.getTime() - this.offsetMs);
      this.els.localTrigger.textContent = this.formatDateTime(localTrigger);
    },

    getInputTarget() {
      const val = this.els.input ? (this.els.input.value || "").trim() : "";
      if (!val) return null;
      const m = val.match(
        /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/
      );
      if (m) {
        const y = Number(m[1]);
        const mo = Number(m[2]) - 1;
        const da = Number(m[3]);
        const h = Number(m[4]);
        const mi = Number(m[5]);
        const s = m[6] ? Number(m[6]) : 0;
        const d = new Date(y, mo, da, h, mi, s, 0);
        return isNaN(d.getTime()) ? null : d;
      }
      const d = new Date(val);
      return isNaN(d.getTime()) ? null : d;
    },

    start(d) {
      if (d) {
        this.targetDate = d && !isNaN(d.getTime()) ? d : null;
        if (this.targetDate) {
          this.els.target.textContent = this.formatDateTime(this.targetDate);
          this.updateLocalTrigger();
        }
      }
      if (!this.targetDate) return;
      this.stop();
      this.active = true;
      if (this.els.grid) {
        this.els.grid.classList.remove("countdown-standby");
        this.els.grid.classList.add("countdown-active");
      }
      this.update();
      this.timer = setInterval(() => this.update(), 50);
    },

    stop() {
      this.active = false;
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
      if (this.els.grid) {
        this.els.grid.classList.remove("countdown-active");
      }
      this.resetDisplay();
    },

    resetDisplay() {
      if (!this.els.h || !this.els.m || !this.els.s || !this.els.ms) return;
      this.els.h.textContent = "00";
      this.els.m.textContent = "00";
      this.els.s.textContent = "00";
      this.els.ms.textContent = ".000";
    },

    renderRemaining(target) {
      if (!target) {
        this.resetDisplay();
        return 0;
      }
      const triggerLocal = target.getTime() - this.offsetMs;
      const diff = triggerLocal - Date.now();
      if (diff <= 0) {
        this.resetDisplay();
        return diff;
      }
      const totalSeconds = Math.floor(diff / 1000);
      const hours = Math.floor(totalSeconds / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      const seconds = totalSeconds % 60;
      const ms = Math.floor(diff % 1000);

      this.els.h.textContent = this.pad(hours);
      this.els.m.textContent = this.pad(minutes);
      this.els.s.textContent = this.pad(seconds);
      this.els.ms.textContent = `.${this.pad(ms, 3)}`;
      return diff;
    },

    update() {
      if (!this.targetDate || !this.active) return;
      const diff = this.renderRemaining(this.targetDate);
      if (diff <= 0) {
        this.stop();
      }
    },

    pad(n, len = 2) {
      return String(n).padStart(len, "0");
    },

    formatDateTime(d) {
      const y = d.getFullYear();
      const mo = this.pad(d.getMonth() + 1);
      const da = this.pad(d.getDate());
      const h = this.pad(d.getHours());
      const mi = this.pad(d.getMinutes());
      const s = this.pad(d.getSeconds());
      return `${y}-${mo}-${da} ${h}:${mi}:${s}`;
    },

    formatLocalInput(d) {
      const y = d.getFullYear();
      const mo = this.pad(d.getMonth() + 1);
      const da = this.pad(d.getDate());
      const h = this.pad(d.getHours());
      const mi = this.pad(d.getMinutes());
      const s = this.pad(d.getSeconds());
      return `${y}-${mo}-${da}T${h}:${mi}:${s}`;
    },
  };

  global.Countdown = Countdown;
})(window);

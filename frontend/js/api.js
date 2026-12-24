(function (global) {
  const API = {
    base: "",
    ws: null,
    reconnectTimer: null,

    async request(method, path, body) {
      const opts = {
        method,
        headers: { "Content-Type": "application/json" },
      };
      if (body) opts.body = JSON.stringify(body);
      const resp = await fetch(`${this.base}${path}`, opts);
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        let detail = data?.detail;
        if (Array.isArray(detail)) {
          detail = detail
            .map((item) => item?.msg || JSON.stringify(item))
            .join("; ");
        }
        const err = new Error(detail || `HTTP ${resp.status}`);
        err.status = resp.status;
        throw err;
      }
      return data;
    },

    get(path) {
      return this.request("GET", path);
    },
    post(path, body) {
      return this.request("POST", path, body);
    },

    me() {
      return this.get("/me");
    },
    config() {
      return this.get("/config");
    },
    login(username, password, rememberUsername) {
      return this.post("/login", {
        username,
        password,
        remember_username: rememberUsername,
      });
    },
    logout() {
      return this.post("/logout");
    },
    elections() {
      return this.get("/elections");
    },
    courses(electionId, checkAvailability = true) {
      return this.get(
        `/courses?election_id=${encodeURIComponent(electionId)}&check_availability=${checkAvailability}`
      );
    },
    electedCourses(electionId) {
      return this.get(
        `/elected-courses?election_id=${encodeURIComponent(electionId)}`
      );
    },
    syncTime() {
      return this.post("/sync-time");
    },
    start(payload) {
      return this.post("/start", payload);
    },
    stop() {
      return this.post("/stop");
    },
    status() {
      return this.get("/status");
    },
    getVerifySsl() {
      return this.get("/verify-ssl");
    },
    setVerifySsl(enabled) {
      return this.post("/verify-ssl", { enabled });
    },
    getDemo() {
      return this.get("/demo");
    },
    setDemo(enabled) {
      return this.post("/demo", { enabled });
    },

    connectWebSocket(onMessage, onStatusChange) {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.ws) {
        const oldWs = this.ws;
        this.ws = null;
        oldWs.onopen = null;
        oldWs.onmessage = null;
        oldWs.onerror = null;
        oldWs.onclose = null;
        try {
          oldWs.close();
        } catch (e) {}
      }
      const notifyStatus = (status) => {
        if (typeof onStatusChange === "function") {
          onStatusChange(status);
        }
      };
      const protocol = window.location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${protocol}://${window.location.host}/ws`);
      ws.onopen = () => {
        if (this.ws !== ws) return;
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        notifyStatus("connected");
      };
      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        try {
          const data = JSON.parse(ev.data);
          if (onMessage) onMessage(data);
        } catch (e) {
          console.error("WS parse error", e);
        }
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        notifyStatus("disconnected");
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.connectWebSocket(onMessage, onStatusChange);
        }, 2000);
      };
      ws.onerror = (err) => {
        if (this.ws !== ws) return;
        console.error("WS error", err);
        notifyStatus("error");
      };
      this.ws = ws;
    },
  };

  global.API = API;
})(window);

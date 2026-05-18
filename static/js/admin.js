/* admin.js
 * Wires the admin control panel:
 *   - tabs
 *   - live slider values
 *   - connection test (+ populate model datalist)
 *   - chat-template preset preview
 *   - gather form -> POST /api/admin/config
 *   - users table with role toggle
 *   - sign out
 *
 * The page renders with window.__ADMIN__ = { config, template_presets }.
 * "Apply Settings" gathers a complete config object and POSTs it; the server
 * merges + writes + updates the live cache, so changes propagate to all users.
 */
(function () {
    "use strict";

    const A = window.__ADMIN__ || { config: {}, template_presets: [] };
    let CONFIG = JSON.parse(JSON.stringify(A.config || {}));   // working copy
    let TEMPLATE_BODIES = {};                                  // filled by /api/admin/templates

    // ----- tiny helpers ------------------------------------------------------

    const $  = (sel, root) => (root || document).querySelector(sel);
    const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

    function showToast(msg, kind) {
        const t = $("#toast");
        if (!t) return;
        t.textContent = msg;
        t.className = "toast show " + (kind || "");
        setTimeout(() => t.classList.remove("show"), 2400);
    }

    async function getJSON(url) {
        const r = await fetch(url, { credentials: "same-origin" });
        let d = null;
        try { d = await r.json(); } catch (_) {}
        return { ok: r.ok, status: r.status, data: d || {} };
    }

    async function postJSON(url, body) {
        const r = await fetch(url, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body || {}),
        });
        let d = null;
        try { d = await r.json(); } catch (_) {}
        return { ok: r.ok, status: r.status, data: d || {} };
    }

    // ----- tab switching -----------------------------------------------------

    function activateTab(name) {
        $$(".admin-tab").forEach(t => t.classList.toggle("active", t.dataset.section === name));
        $$(".admin-section").forEach(s => s.classList.toggle("active", s.dataset.section === name));
    }

    $$(".admin-tab").forEach(t => {
        t.addEventListener("click", () => activateTab(t.dataset.section));
    });

    // ----- live slider value labels -----------------------------------------

    const SLIDER_FMT = {
        temperature:        v => Number(v).toFixed(2),
        top_p:              v => Number(v).toFixed(2),
        top_k:              v => String(parseInt(v, 10)),
        min_p:              v => Number(v).toFixed(2),
        repeat_penalty:     v => Number(v).toFixed(2),
        frequency_penalty:  v => Number(v).toFixed(2),
        presence_penalty:   v => Number(v).toFixed(2),
        compaction_threshold: v => Math.round(Number(v) * 100) + "%",
        fade_in_ms:         v => parseInt(v, 10) + "ms",
        stream_speed_ms:    v => parseInt(v, 10) + "ms/char",
        max_message_length: v => parseInt(v, 10) + " ch",
    };

    Object.keys(SLIDER_FMT).forEach(key => {
        const input = document.getElementById(key);
        const out = document.getElementById(key + "_val");
        if (!input || !out) return;
        const update = () => { out.textContent = SLIDER_FMT[key](input.value); };
        input.addEventListener("input", update);
        update();
    });

    // ----- connection test ---------------------------------------------------

    function setConnStatus(state, label, detail) {
        const pill = $("#conn-status");
        if (!pill) return;
        pill.classList.remove("ok", "bad");
        if (state === "ok")  pill.classList.add("ok");
        if (state === "bad") pill.classList.add("bad");
        const labelEl = pill.querySelector("span:last-child");
        if (labelEl) labelEl.textContent = label || "unknown";
        const detailEl = $("#conn-detail");
        if (detailEl) detailEl.textContent = detail || "";
    }

    $("#btn-test")?.addEventListener("click", async () => {
        const endpoint = $("#endpoint").value.trim();
        const api_key  = $("#api_key").value;
        setConnStatus("", "testing…", "");
        const { ok, data } = await postJSON("/api/admin/test", { endpoint, api_key });
        if (ok && data.ok) {
            setConnStatus("ok", "connected", data.message || "");
            // Populate the model datalist
            const dl = $("#model-options");
            if (dl) {
                dl.innerHTML = "";
                (data.models || []).forEach(name => {
                    const opt = document.createElement("option");
                    opt.value = name;
                    dl.appendChild(opt);
                });
            }
            showToast("Endpoint reachable.", "good");
        } else {
            setConnStatus("bad", "unreachable", (data && data.message) || "no response");
            showToast("Couldn't reach endpoint.", "bad");
        }
    });

    // ----- chat template preset preview --------------------------------------

    async function loadTemplateBodies() {
        const { ok, data } = await getJSON("/api/admin/templates");
        if (ok && data.ok) {
            TEMPLATE_BODIES = data.presets || {};
            refreshTemplatePreview();
        }
    }

    function refreshTemplatePreview() {
        const sel = $("#chat_template_preset");
        const ta  = $("#template_preview");
        if (!sel || !ta) return;
        const body = TEMPLATE_BODIES[sel.value] || "";
        ta.value = body;
    }

    $("#chat_template_preset")?.addEventListener("change", refreshTemplatePreview);

    // ----- gather: form -> CONFIG -------------------------------------------
    //
    // We rebuild the entire config object from current form values, preserving
    // anything the form doesn't expose (so we don't drop fields the backend
    // added but the UI doesn't know about).

    function readNumber(id, fallback) {
        const el = document.getElementById(id);
        if (!el) return fallback;
        const v = parseFloat(el.value);
        return Number.isFinite(v) ? v : fallback;
    }
    function readInt(id, fallback) {
        const el = document.getElementById(id);
        if (!el) return fallback;
        const v = parseInt(el.value, 10);
        return Number.isFinite(v) ? v : fallback;
    }
    function readText(id, fallback) {
        const el = document.getElementById(id);
        return el ? el.value : (fallback || "");
    }
    function readBool(id) {
        const el = document.getElementById(id);
        return !!(el && el.checked);
    }

    function gatherConfig() {
        const cfg = JSON.parse(JSON.stringify(CONFIG));   // start from working copy
        cfg.server  = cfg.server  || {};
        cfg.llm     = cfg.llm     || {};
        cfg.sampling = cfg.sampling || {};
        cfg.personas = cfg.personas || {};

        // Connection / Model
        cfg.llm.endpoint   = readText("endpoint", cfg.llm.endpoint);
        cfg.llm.api_key    = readText("api_key", cfg.llm.api_key);
        cfg.llm.model_name = readText("model_name", cfg.llm.model_name);
        cfg.llm.context_size = readInt("context_size", cfg.llm.context_size || 8196);
        cfg.llm.compaction_threshold = readNumber("compaction_threshold", cfg.llm.compaction_threshold || 0.8);

        // Sampling
        cfg.sampling.temperature = readNumber("temperature", cfg.sampling.temperature);
        cfg.sampling.top_p       = readNumber("top_p", cfg.sampling.top_p);
        cfg.sampling.top_k       = readInt("top_k", cfg.sampling.top_k);
        cfg.sampling.min_p       = readNumber("min_p", cfg.sampling.min_p);
        cfg.sampling.repeat_penalty    = readNumber("repeat_penalty", cfg.sampling.repeat_penalty);
        cfg.sampling.frequency_penalty = readNumber("frequency_penalty", cfg.sampling.frequency_penalty);
        cfg.sampling.presence_penalty  = readNumber("presence_penalty", cfg.sampling.presence_penalty);
        cfg.sampling.max_tokens  = readInt("max_tokens", cfg.sampling.max_tokens);

        // System message
        cfg.llm.system_message = readText("system_message", cfg.llm.system_message);

        // Chat template
        cfg.llm.chat_template_preset   = readText("chat_template_preset", cfg.llm.chat_template_preset);
        cfg.llm.chat_template_override = readText("chat_template_override", cfg.llm.chat_template_override);
        cfg.llm.use_template_override  = readBool("use_template_override");

        // Personas (A, B, C, D)
        ["A", "B", "C", "D"].forEach(k => {
            cfg.personas[k] = cfg.personas[k] || {};
            const root = document.querySelector(`.persona-card-admin[data-key="${k}"]`);
            if (!root) return;
            const nameEl = root.querySelector(`[data-field="persona_${k}_name"]`);
            const sumEl  = root.querySelector(`[data-field="persona_${k}_summary"]`);
            const descEl = root.querySelector(`[data-field="persona_${k}_description"]`);
            if (nameEl) cfg.personas[k].name = nameEl.value;
            if (sumEl)  cfg.personas[k].summary = sumEl.value;
            if (descEl) cfg.personas[k].description = descEl.value;
        });

        // UI & Thinking
        cfg.llm.fade_in_ms      = readInt("fade_in_ms", cfg.llm.fade_in_ms);
        cfg.llm.stream_speed_ms = readInt("stream_speed_ms", cfg.llm.stream_speed_ms);
        cfg.llm.thinking_enabled         = readBool("thinking_enabled");
        cfg.llm.thinking_compact_default = readBool("thinking_compact_default");
        cfg.llm.thinking_hidden          = readBool("thinking_hidden");
        cfg.llm.thinking_indicator_fancy = readBool("thinking_indicator_fancy");
        cfg.llm.hide_chat_meta           = readBool("hide_chat_meta");
        cfg.llm.sync_autoupdate          = readBool("sync_autoupdate");
        cfg.llm.max_message_length       = readInt("max_message_length", cfg.llm.max_message_length || 256);

        // Network
        cfg.server.lan_visible = readBool("lan_visible");
        cfg.server.port        = readInt("port", cfg.server.port || 5005);

        return cfg;
    }

    // ----- Apply / Reload ----------------------------------------------------

    $("#btn-apply")?.addEventListener("click", async () => {
        const cfg = gatherConfig();
        const { ok, data } = await postJSON("/api/admin/config", { config: cfg });
        if (ok && data.ok) {
            CONFIG = data.config || cfg;
            showToast("Settings applied to all sessions.", "good");
        } else {
            showToast((data && data.message) || "Could not save settings.", "bad");
        }
    });

    $("#btn-reload")?.addEventListener("click", async () => {
        const { ok, data } = await getJSON("/api/admin/config");
        if (ok && data.ok) {
            CONFIG = data.config || CONFIG;
            applyConfigToForm(CONFIG);
            await loadTemplateBodies();
            showToast("Reloaded from disk.", "good");
        } else {
            showToast("Could not reload.", "bad");
        }
    });

    function setVal(id, value) {
        const el = document.getElementById(id);
        if (!el) return;
        if (el.type === "checkbox") el.checked = !!value;
        else el.value = (value === undefined || value === null) ? "" : value;
        // Refresh any companion label
        if (SLIDER_FMT[id]) {
            const out = document.getElementById(id + "_val");
            if (out) out.textContent = SLIDER_FMT[id](el.value);
        }
    }

    function applyConfigToForm(cfg) {
        cfg = cfg || {};
        const llm = cfg.llm || {}, s = cfg.sampling || {}, srv = cfg.server || {}, p = cfg.personas || {};

        setVal("endpoint", llm.endpoint);
        setVal("api_key", llm.api_key);
        setVal("model_name", llm.model_name);
        setVal("context_size", llm.context_size);
        setVal("compaction_threshold", llm.compaction_threshold);

        setVal("temperature", s.temperature);
        setVal("top_p", s.top_p);
        setVal("top_k", s.top_k);
        setVal("min_p", s.min_p);
        setVal("repeat_penalty", s.repeat_penalty);
        setVal("frequency_penalty", s.frequency_penalty);
        setVal("presence_penalty", s.presence_penalty);
        setVal("max_tokens", s.max_tokens);

        setVal("system_message", llm.system_message);
        setVal("chat_template_preset", llm.chat_template_preset);
        setVal("chat_template_override", llm.chat_template_override);
        setVal("use_template_override", llm.use_template_override);

        ["A", "B", "C", "D"].forEach(k => {
            const data = p[k] || {};
            const root = document.querySelector(`.persona-card-admin[data-key="${k}"]`);
            if (!root) return;
            const n = root.querySelector(`[data-field="persona_${k}_name"]`);
            const su = root.querySelector(`[data-field="persona_${k}_summary"]`);
            const d = root.querySelector(`[data-field="persona_${k}_description"]`);
            if (n)  n.value  = data.name || "";
            if (su) su.value = data.summary || "";
            if (d)  d.value  = data.description || "";
        });

        setVal("fade_in_ms", llm.fade_in_ms);
        setVal("stream_speed_ms", llm.stream_speed_ms);
        setVal("thinking_enabled", llm.thinking_enabled);
        setVal("thinking_compact_default", llm.thinking_compact_default);
        setVal("thinking_hidden", llm.thinking_hidden);
        setVal("thinking_indicator_fancy", llm.thinking_indicator_fancy);
        setVal("hide_chat_meta", llm.hide_chat_meta);
        setVal("sync_autoupdate", llm.sync_autoupdate);
        setVal("max_message_length", llm.max_message_length);

        setVal("lan_visible", srv.lan_visible);
        setVal("port", srv.port);

        refreshTemplatePreview();
    }

    // ----- Users tab ---------------------------------------------------------

    async function loadUsers() {
        const tbody = $("#user-table tbody");
        if (!tbody) return;
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--ink-faint);">loading…</td></tr>`;
        const { ok, data } = await getJSON("/api/admin/users");
        if (!ok || !data.ok) {
            tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:#871818;">could not load</td></tr>`;
            return;
        }
        const users = data.users || [];
        if (!users.length) {
            tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--ink-faint);">no users yet</td></tr>`;
            return;
        }
        tbody.innerHTML = "";
        users.forEach(u => {
            const tr = document.createElement("tr");
            tr.innerHTML = `
                <td><strong>${escapeHTML(u.username || "")}</strong></td>
                <td>${escapeHTML(u.name || "")}</td>
                <td>${escapeHTML(u.email || "")}</td>
                <td><span class="role-pill ${u.role === "admin" ? "admin" : "base"}">${u.role || "base"}</span></td>
                <td>${u.messages || 0}</td>
            `;
            const actionTd = document.createElement("td");
            actionTd.style.textAlign = "right";
            const btn = document.createElement("button");
            btn.className = "btn ghost";
            btn.textContent = u.role === "admin" ? "Demote to base" : "Promote to admin";
            btn.addEventListener("click", async () => {
                btn.disabled = true;
                const newRole = u.role === "admin" ? "base" : "admin";
                const { ok, data } = await postJSON("/api/admin/user_role",
                                                   { username: u.username, role: newRole });
                if (ok && data.ok) {
                    showToast(`${u.username} → ${newRole}`, "good");
                    loadUsers();
                } else {
                    btn.disabled = false;
                    showToast((data && data.message) || "Couldn't change role.", "bad");
                }
            });
            actionTd.appendChild(btn);
            tr.appendChild(actionTd);
            tbody.appendChild(tr);
        });
    }

    function escapeHTML(s) {
        return String(s)
            .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    }

    // Reload users when the Users tab is opened.
    $$(".admin-tab").forEach(t => {
        if (t.dataset.section === "users") {
            t.addEventListener("click", loadUsers);
        }
        if (t.dataset.section === "dashboard") {
            t.addEventListener("click", () => { refreshDashboard(true); startClock(); });
        }
    });

    // ----- Dashboard --------------------------------------------------------

    const REFRESH_MS = 60 * 1000;
    let dashTimer = null;
    let dashCountdownTimer = null;
    let dashCountdown = REFRESH_MS / 1000;

    function fmtNum(n) {
        if (n === null || n === undefined) return "—";
        return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
    }

    function fmtTime(ts) {
        if (!ts) return "—";
        const d = new Date(ts * 1000);
        const hh = String(d.getHours()).padStart(2, "0");
        const mm = String(d.getMinutes()).padStart(2, "0");
        const ss = String(d.getSeconds()).padStart(2, "0");
        return `${hh}:${mm}:${ss}`;
    }

    function renderBars(host, items, maxVal) {
        host.innerHTML = "";
        if (!items || items.length === 0) {
            host.classList.add("empty");
            return;
        }
        host.classList.remove("empty");
        const max = Math.max(1, maxVal || items.reduce((a, b) => Math.max(a, b.value || 0), 0));
        items.forEach((it, i) => {
            const bar = document.createElement("div");
            bar.className = "dash-bar";
            const w = Math.max(2, Math.round(((it.value || 0) / max) * 100));
            bar.style.setProperty("--target", w + "%");
            bar.style.animationDelay = (i * 60) + "ms";
            const lbl = document.createElement("span");
            lbl.className = "dash-bar-lbl";
            lbl.textContent = it.label || "";
            const val = document.createElement("span");
            val.className = "dash-bar-val";
            val.textContent = fmtNum(it.value || 0);
            const track = document.createElement("span");
            track.className = "dash-bar-track";
            const fill = document.createElement("span");
            fill.className = "dash-bar-fill";
            track.appendChild(fill);
            bar.appendChild(lbl);
            bar.appendChild(track);
            bar.appendChild(val);
            host.appendChild(bar);
            // Trigger anim
            requestAnimationFrame(() => { fill.style.width = w + "%"; });
        });
    }

    function animateCount(el, target) {
        if (!el) return;
        const start = parseInt((el.textContent || "0").replace(/\D/g, ""), 10) || 0;
        const t = Number(target) || 0;
        if (start === t) { el.textContent = fmtNum(t); return; }
        const duration = 600;
        const t0 = performance.now();
        function frame(now) {
            const p = Math.min(1, (now - t0) / duration);
            const ease = 1 - Math.pow(1 - p, 3);
            const v = Math.round(start + (t - start) * ease);
            el.textContent = fmtNum(v);
            if (p < 1) requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
    }

    function renderSignal(host, level, maxLevel) {
        if (!host) return;
        const N = 8;
        const lit = Math.max(0, Math.min(N, Math.round((level / Math.max(1, maxLevel)) * N)));
        host.innerHTML = "";
        for (let i = 0; i < N; i++) {
            const d = document.createElement("span");
            d.className = "dash-signal-dot";
            if (i < lit) d.classList.add("on");
            if (i === lit - 1 && lit > 0) d.classList.add("peak");
            host.appendChild(d);
        }
    }

    function renderSegments(host, level, maxLevel) {
        if (!host) return;
        const N = 14;
        const lit = Math.max(0, Math.min(N, Math.round((level / Math.max(1, maxLevel)) * N)));
        host.innerHTML = "";
        for (let i = 0; i < N; i++) {
            const c = document.createElement("span");
            c.className = "dash-segments-cell";
            if (i < lit) c.classList.add("on");
            if (i === lit - 1 && lit >= N * 0.7) c.classList.add("hot");
            host.appendChild(c);
        }
    }

    function renderHisto(host, histo) {
        if (!host) return;
        host.innerHTML = "";
        const arr = (histo && histo.length) ? histo : new Array(24).fill(0);
        const max = Math.max(1, ...arr);
        arr.forEach((v, i) => {
            const t = document.createElement("span");
            t.className = "dash-histo-tick";
            const h = Math.max(3, Math.round((v / max) * 100));
            t.style.height = h + "%";
            t.style.animationDelay = (i * 30) + "ms";
            if (v >= max * 0.85 && v > 0) t.classList.add("peak");
            host.appendChild(t);
        });
        const peakEl = $("#dash-histo-peak");
        if (peakEl) peakEl.textContent = fmtNum(max > 1 ? max : 0);
    }

    function renderDonut(host, legend, personas) {
        if (!host) return;
        const a = personas?.A || 0, b = personas?.B || 0,
              c = personas?.C || 0, d = personas?.D || 0;
        const total = a + b + c + d;
        const deg = (v) => total > 0 ? (v / total) * 360 : 0;
        host.style.setProperty("--a", deg(a) + "deg");
        host.style.setProperty("--b", deg(b) + "deg");
        host.style.setProperty("--c", deg(c) + "deg");
        host.style.setProperty("--d", deg(d) + "deg");
        host.setAttribute("data-total", total > 0 ? String(total) : "—");
        if (legend) {
            ["A", "B", "C", "D"].forEach(k => {
                const el = legend.querySelector(`.val[data-key="${k}"]`);
                if (el) el.textContent = fmtNum(personas?.[k] || 0);
            });
        }
    }

    function renderRanklist(host, items) {
        if (!host) return;
        host.innerHTML = "";
        if (!items || items.length === 0) {
            const empty = document.createElement("div");
            empty.className = "dash-rank-row";
            empty.innerHTML = `<span class="idx">──</span>
                               <span class="name">no signal — empty registry</span>
                               <span class="val">—</span>`;
            host.appendChild(empty);
            return;
        }
        items.slice(0, 6).forEach((u, i) => {
            const row = document.createElement("div");
            row.className = "dash-rank-row";
            const idx = String(i + 1).padStart(2, "0");
            row.innerHTML = `
                <span class="idx">[${idx}]</span>
                <span class="name">${escapeHTML(u.name || u.username || "—")}</span>
                <span class="val">${fmtNum(u.messages || 0)}</span>`;
            host.appendChild(row);
        });
    }

    function fmtUptime(sec) {
        sec = Math.max(0, Math.floor(sec || 0));
        const d = Math.floor(sec / 86400);
        const h = Math.floor((sec % 86400) / 3600);
        const m = Math.floor((sec % 3600) / 60);
        if (d > 0) return `${d}d ${h}h ${m}m`;
        if (h > 0) return `${h}h ${m}m`;
        return `${m}m`;
    }

    let clockTimer = null;
    function startClock() {
        if (clockTimer) clearInterval(clockTimer);
        const tick = () => {
            const c = $("#dash-clock");
            const sub = $("#dash-clock-date");
            const now = new Date();
            const hh = String(now.getHours()).padStart(2, "0");
            const mm = String(now.getMinutes()).padStart(2, "0");
            const ss = String(now.getSeconds()).padStart(2, "0");
            if (c) c.textContent = `${hh}:${mm}:${ss}`;
            if (sub) {
                const dateStr = now.toISOString().slice(0, 10);
                sub.textContent = `── ${dateStr} ── HARDLINE`;
            }
        };
        tick();
        clockTimer = setInterval(tick, 1000);
    }

    async function refreshDashboard(resetCountdown) {
        const dash = $(".admin-section[data-section='dashboard']");
        if (!dash) return;
        const { ok, data } = await getJSON("/api/admin/stats");
        if (!ok || !data.ok) {
            const st = $("#dash-status");
            if (st) st.setAttribute("data-state", "offline");
            const v = $("#dash-status-val");
            if (v) v.textContent = "UNREACHABLE";
            const nv = $("#dash-net-status");
            if (nv) nv.textContent = "OFFLINE";
            return;
        }
        const s = data.stats || {};
        const st = $("#dash-status");
        if (st) st.setAttribute("data-state", s.status === "online" ? "online" : "offline");
        const vEl = $("#dash-status-val");
        if (vEl) vEl.textContent = (s.status || "unknown").toUpperCase();
        const tsEl = $("#dash-status-ts");
        if (tsEl) tsEl.textContent = "ts · " + fmtTime(s.ts);
        const nvEl = $("#dash-net-status");
        if (nvEl) nvEl.textContent = (s.status || "unknown").toUpperCase();

        animateCount($("#dash-total-users"), s.total_users);
        animateCount($("#dash-current-chats"), s.current_chats);
        animateCount($("#dash-total-messages"), s.total_messages);
        animateCount($("#dash-current-messages"), s.current_messages);
        animateCount($("#dash-connected"), s.active_users);
        const adminEl = $("#dash-admin-count");
        if (adminEl) adminEl.textContent = fmtNum(s.admin_count);
        const archEl = $("#dash-archived");
        if (archEl) archEl.textContent = fmtNum(s.archived_chats);
        const cwEl = $("#dash-conn-window");
        if (cwEl) cwEl.textContent = fmtNum(s.active_window_sec || 120);

        const activeVal = $("#dash-active-val");
        if (activeVal) activeVal.textContent = fmtNum(s.active_users || 0);
        const activeTot = $("#dash-active-total");
        if (activeTot) activeTot.textContent = fmtNum(s.total_users || 0);
        const aw = $("#dash-active-window");
        if (aw) aw.textContent = fmtNum(s.active_window_sec || 120);
        const activeList = $("#dash-active-list");
        if (activeList) {
            if (s.active_usernames && s.active_usernames.length > 0) {
                activeList.textContent = "── " + s.active_usernames.join(" · ");
            } else {
                activeList.textContent = "── awaiting handshake";
            }
        }

        // Signal strength: 0..8 dots, scaled by active vs total users.
        const sigLevel = Math.min(8, s.active_users || 0);
        renderSignal($("#dash-signal"), sigLevel, Math.max(8, s.total_users || 8));

        // Sound level: scale by current message volume (capped).
        const soundLevel = Math.min(s.current_messages || 0, 200);
        renderSegments($("#dash-sound"), soundLevel, 200);

        // Activity histogram over 24h.
        renderHisto($("#dash-histo"), s.histo);

        // Persona distribution donut.
        renderDonut($("#dash-donut"), $("#dash-donut-legend"), s.personas);

        // Uptime readout in the clock card.
        const upEl = $("#dash-uptime");
        if (upEl) upEl.textContent = fmtUptime(s.uptime_sec);

        // Longest chat highlight.
        const longest = s.longest_chat || {};
        const lname = $(".dash-longest-name");
        const lcnt = $(".dash-longest-count");
        if (lname) lname.textContent = (longest && longest.count > 0 && longest.name) ? longest.name : "—";
        if (lcnt) lcnt.textContent = fmtNum(longest ? longest.count : 0);

        // Top-users bar chart + ranklist.
        const top = (s.top_users || []).slice(0, 6);
        renderBars($("#dash-top-bars"),
            top.filter(u => u.messages > 0)
                .map(u => ({ label: u.name || u.username, value: u.messages })));
        renderRanklist($("#dash-ranklist"), top);

        renderSpark($("#dash-current-spark"), s.current_chats || 0, s.total_users || 1);

        if (resetCountdown) {
            dashCountdown = REFRESH_MS / 1000;
        }
    }

    function renderSpark(host, value, max) {
        if (!host) return;
        host.innerHTML = "";
        const n = 16;
        const ratio = Math.max(0, Math.min(1, value / Math.max(1, max)));
        for (let i = 0; i < n; i++) {
            const t = i / (n - 1);
            const h = Math.round((0.30 + 0.55 * ratio * (1 - Math.abs(0.5 - t) * 1.4) +
                                  Math.sin(i * 0.9 + value) * 0.10) * 100);
            const tick = document.createElement("span");
            tick.className = "dash-spark-tick";
            tick.style.height = Math.max(8, Math.min(100, h)) + "%";
            tick.style.animationDelay = (i * 50) + "ms";
            host.appendChild(tick);
        }
    }

    function startDashboardTimers() {
        stopDashboardTimers();
        dashTimer = setInterval(() => refreshDashboard(true), REFRESH_MS);
        dashCountdown = REFRESH_MS / 1000;
        const tag = $("#dash-refresh-tag");
        dashCountdownTimer = setInterval(() => {
            dashCountdown = Math.max(0, dashCountdown - 1);
            if (tag) tag.textContent = `refresh in ${dashCountdown}s`;
        }, 1000);
    }

    function stopDashboardTimers() {
        if (dashTimer) { clearInterval(dashTimer); dashTimer = null; }
        if (dashCountdownTimer) { clearInterval(dashCountdownTimer); dashCountdownTimer = null; }
    }

    // ----- sign out ----------------------------------------------------------

    $("#logout-btn")?.addEventListener("click", async (e) => {
        e.preventDefault();
        await postJSON("/api/logout", {});
        window.location.href = "/login";
    });

    // ----- boot --------------------------------------------------------------

    loadTemplateBodies();
    // If users tab is the initial active tab, pre-load it. Otherwise it loads on click.
    if ($(".admin-tab.active")?.dataset.section === "users") loadUsers();
    if ($(".admin-tab.active")?.dataset.section === "dashboard") {
        refreshDashboard(true);
        startDashboardTimers();
        startClock();
    }
})();

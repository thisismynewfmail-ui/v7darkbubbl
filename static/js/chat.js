// chat.js — chat client. Streams assistant replies via SSE, renders
// thinking blocks, manages the settings drawer.
(function () {
    "use strict";

    const APP = window.__APP__ || {};
    const body = document.body;
    const chatBody = document.getElementById("chat-body");
    const composer = document.getElementById("composer");
    const input = document.getElementById("msg-input");
    const sendBtn = document.getElementById("send-btn");
    const ctxFill = document.getElementById("ctx-fill");
    const ctxText = document.getElementById("ctx-text");
    const compactPill = document.getElementById("compact-pill");
    const connPill = document.getElementById("conn-pill");
    const connText = document.getElementById("conn-text");
    const toast = document.getElementById("toast");

    // Set fade-in CSS var
    document.documentElement.style.setProperty("--fade-in-ms", APP.fade_in_ms + "ms");

    // Stream throttle target (ms per character). When > 0, deltas are drained
    // one character at a time on a timer rather than appended whole.
    let streamSpeedMs = Math.max(0, parseInt(APP.stream_speed_ms || 0, 10) || 0);

    function showToast(msg, kind) {
        toast.textContent = msg;
        toast.className = "toast show " + (kind || "");
        setTimeout(() => toast.classList.remove("show"), 2400);
    }

    function escapeHTML(s) {
        return (s || "").replace(/[&<>"']/g, (c) => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;",
            "\"": "&quot;", "'": "&#39;",
        })[c]);
    }

    function formatTime(ts) {
        if (!ts) return "";
        const d = new Date(ts * 1000);
        const hh = d.getHours();
        const mm = String(d.getMinutes()).padStart(2, "0");
        const ampm = hh >= 12 ? "PM" : "AM";
        const h12 = ((hh + 11) % 12) + 1;
        return `${h12}:${mm} ${ampm}`;
    }

    // ---- Message rendering -------------------------------------------------

    function makeMsg(role, content, ts) {
        const wrap = document.createElement("div");
        wrap.className = "msg " + role;
        const who = role === "user" ? APP.user.name :
            (APP.user.bot_name || "Companion");
        wrap.innerHTML = `
            <div class="avatar"></div>
            <div class="bubble">
                <div class="who">${escapeHTML(who)}</div>
                <div class="content"></div>
                <div class="time">${ts ? formatTime(ts) : ""}</div>
            </div>`;
        const contentEl = wrap.querySelector(".content");
        renderContent(contentEl, content || "");
        return wrap;
    }

    /**
     * Render text into the content element, handling <think>…</think> blocks.
     * Stored history may contain think tags; live streaming arrives as raw text
     * which is parsed incrementally by the streaming code below.
     */
    function renderContent(el, text) {
        el.innerHTML = "";
        const parts = splitThinking(text);
        for (const part of parts) {
            if (part.kind === "think") {
                // When the fancy indicator is on, suppress the raw historical
                // reasoning blocks too — the chat reads as a clean dialogue.
                if (APP.thinking_indicator_fancy) continue;
                const thinkBlock = makeThinkBlock(part.text,
                    APP.thinking_compact_default ? false : true);
                el.appendChild(thinkBlock);
            } else {
                el.appendChild(document.createTextNode(part.text));
            }
        }
    }

    function splitThinking(text) {
        // Split into alternating think / non-think segments.
        const out = [];
        const re = /<think>([\s\S]*?)<\/think>/g;
        let last = 0;
        let m;
        while ((m = re.exec(text)) !== null) {
            if (m.index > last) out.push({ kind: "text", text: text.slice(last, m.index) });
            out.push({ kind: "think", text: m[1] });
            last = m.index + m[0].length;
        }
        if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
        return out;
    }

    function makeThinkBlock(text, openByDefault) {
        const wrap = document.createElement("div");
        wrap.className = "think" + (openByDefault ? " open" : "");
        const header = document.createElement("div");
        header.className = "think-header";
        header.textContent = "Thinking";
        const body = document.createElement("div");
        body.className = "think-body";
        body.textContent = text;
        wrap.appendChild(header);
        wrap.appendChild(body);
        header.addEventListener("click", () => wrap.classList.toggle("open"));
        return wrap;
    }

    function scrollToBottom(force) {
        const nearBottom = chatBody.scrollHeight - chatBody.scrollTop -
            chatBody.clientHeight < 80;
        if (force || nearBottom) {
            chatBody.scrollTop = chatBody.scrollHeight;
        }
    }

    function fadeAppend(target, text) {
        // Append text as one fade-in span per chunk (preserves whitespace).
        if (!text) return;
        const span = document.createElement("span");
        span.className = "fade-chunk";
        span.textContent = text;
        target.appendChild(span);
    }

    // ---- Context bar -------------------------------------------------------

    let contextSize = 8196;

    function updateContext(used, total, threshold) {
        contextSize = total || contextSize;
        const pct = Math.min(100, Math.round((used / total) * 100));
        ctxFill.style.width = pct + "%";
        ctxText.textContent = `${used} / ${total} tk · ${pct}%`;
        ctxFill.style.filter = pct > (threshold * 100) ? "saturate(1.3)" : "";
    }

    // ---- History load ------------------------------------------------------

    async function loadHistory() {
        try {
            const r = await fetch("/api/user/history", { credentials: "same-origin" });
            const d = await r.json();
            if (d.ok) {
                chatBody.innerHTML = "";
                for (const m of d.messages) {
                    chatBody.appendChild(makeMsg(m.role, m.content, m.ts));
                }
                if (d.messages.length === 0) {
                    welcomeMessage();
                }
                scrollToBottom(true);
            }
        } catch (e) { /* noop */ }
    }

    function welcomeMessage() {
        const greeting = `Hello, ${APP.user.name}. I'm ${APP.user.bot_name || "your companion"}. ` +
            `Settle in — when you're ready, tell me how you're doing.`;
        const m = makeMsg("assistant", greeting, Math.floor(Date.now() / 1000));
        chatBody.appendChild(m);
    }

    // ---- Sending / streaming -----------------------------------------------

    let sending = false;
    let currentAssistantEl = null;
    let currentContentEl = null;
    let liveBuffer = "";   // raw text including <think> tags

    // Incremental streaming parser state:
    //   mode: "text" | "think" | "tag"
    //   tagBuf: partial tag like "<thi"
    //   contentEl: the .content node receiving normal text chunks
    //   thinkBody: the .think-body node receiving raw thinking text (legacy)
    //   thinkIndicator: ThinkingIndicator handle for fancy indicator mode
    //   renderQueue: [{target, text}] of visible chunks awaiting throttled append.
    //                Hidden (suppressed) think text never enters this queue, so
    //                throttle ticks are spent only on characters the user sees.
    //   renderTimer: setTimeout handle for the next throttled char flush
    //   streamDone: set true when the server-side stream finished
    //   onDrained: optional callback fired once renderQueue empties after streamDone
    let streamState = null;

    async function send(text) {
        if (sending || !text.trim()) return;
        sending = true;
        sendBtn.disabled = true;

        // Append user message immediately.
        const userMsg = makeMsg("user", text, Math.floor(Date.now() / 1000));
        chatBody.appendChild(userMsg);
        scrollToBottom(true);

        // Prepare assistant placeholder.
        currentAssistantEl = makeMsg("assistant", "", null);
        const bubble = currentAssistantEl.querySelector(".content");
        bubble.classList.add("streaming");
        currentContentEl = bubble;
        liveBuffer = "";
        streamState = {
            mode: "text",
            tagBuf: "",
            contentEl: bubble,
            thinkWrap: null,
            thinkBody: null,
            thinkIndicator: null,
            renderQueue: [],
            renderTimer: null,
            streamDone: false,
            onDrained: null,
        };
        chatBody.appendChild(currentAssistantEl);
        scrollToBottom(true);

        try {
            const r = await fetch("/api/chat/stream", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Accept": "text/event-stream" },
                body: JSON.stringify({ message: text }),
                credentials: "same-origin",
            });
            if (!r.ok) {
                showToast("Server rejected the request (HTTP " + r.status + ")", "bad");
                bubble.classList.remove("streaming");
                bubble.textContent = "(failed to start)";
                sending = false; sendBtn.disabled = false;
                return;
            }
            await consumeSSE(r);
        } catch (e) {
            showToast("Connection error: " + e.message, "bad");
            bubble.classList.remove("streaming");
        } finally {
            // Mark the network stream finished; the throttled drainer will
            // finalize visuals once it flushes the last queued character.
            if (streamState) {
                streamState.streamDone = true;
                streamState.onDrained = finalizeAssistant;
                if (streamState.renderQueue.length === 0 && !streamState.renderTimer) {
                    finalizeAssistant();
                }
            } else {
                finalizeAssistant();
            }
        }
    }

    function finalizeAssistant() {
        sending = false;
        sendBtn.disabled = false;
        if (currentContentEl) {
            currentContentEl.classList.remove("streaming");
            const timeEl = currentAssistantEl.querySelector(".time");
            if (timeEl) timeEl.textContent = formatTime(Math.floor(Date.now() / 1000));
        }
        // Tear down any live thinking indicator that's still hanging around.
        if (streamState && streamState.thinkIndicator) {
            streamState.thinkIndicator.dispose();
            streamState.thinkIndicator = null;
        }
        currentAssistantEl = null;
        currentContentEl = null;
        streamState = null;
        // If sync-autoupdate was deferred while we were streaming, this is
        // the right moment to re-check it.
        maybeApplyPendingSync();
    }

    async function consumeSSE(response) {
        const reader = response.body.getReader();
        const dec = new TextDecoder("utf-8");
        let buf = "";

        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });

            // SSE: events separated by \n\n
            let idx;
            while ((idx = buf.indexOf("\n\n")) !== -1) {
                const ev = buf.slice(0, idx);
                buf = buf.slice(idx + 2);
                handleSSEEvent(ev);
            }
        }
        // flush
        if (buf.trim()) handleSSEEvent(buf);
    }

    function handleSSEEvent(raw) {
        const line = raw.split("\n").find((l) => l.startsWith("data:"));
        if (!line) return;
        let obj;
        try { obj = JSON.parse(line.slice(5).trim()); }
        catch (e) { return; }

        if (obj.type === "meta") {
            updateContext(obj.tokens_used, obj.context_size, obj.threshold || 0.8);
            if (obj.compacted) {
                compactPill.style.display = "";
                showToast("Memory tidied (older turns trimmed)", "good");
                setTimeout(() => { compactPill.style.display = "none"; }, 4000);
            }
        } else if (obj.type === "delta") {
            appendStreamingText(obj.text || "");
            scrollToBottom();
        } else if (obj.type === "done" || obj.type === "end") {
            // The HTTP reader will close right after; finalize will run in
            // the send() finally block once the drain queue empties.
        } else if (obj.type === "error") {
            showToast("LLM error: " + obj.message, "bad");
            if (currentContentEl) {
                const err = document.createElement("div");
                err.style.color = "#871818";
                err.style.fontStyle = "italic";
                err.style.fontSize = "13px";
                err.textContent = "[error] " + obj.message;
                currentContentEl.appendChild(err);
            }
        } else if (obj.type === "user_saved") {
            // server confirmed our user message was persisted; nothing to do
        }
    }

    function appendStreamingText(chunk) {
        liveBuffer += chunk;
        if (!streamState) return;
        // Parse at network speed so the <think> state machine reacts
        // immediately. Visible characters are pushed onto renderQueue and
        // throttled separately; hidden (think-suppressed) text never enters
        // the queue, so it doesn't steal throttle ticks from the response.
        parseChunk(streamState, chunk);
        kickRenderDrain(streamState);
    }

    function ensureThinkIndicator(state) {
        if (state.thinkIndicator) return state.thinkIndicator;
        const handle = window.ThinkingIndicator.create({ host: state.contentEl });
        handle.start();
        state.thinkIndicator = handle;
        return handle;
    }

    function disposeThinkIndicator(state) {
        if (state.thinkIndicator) {
            state.thinkIndicator.dispose();
            state.thinkIndicator = null;
        }
    }

    /**
     * Synchronous parser. Consumes whatever just arrived from the network,
     * walks the <think>…</think> state machine, and pushes visible chunks
     * onto state.renderQueue. Hidden think text is dropped, NOT queued.
     */
    function parseChunk(state, chunk) {
        const fancyThinking = !!APP.thinking_indicator_fancy;
        let i = 0;
        let pending = "";

        const emitPending = () => {
            if (!pending) return;
            if (state.mode === "text") {
                state.renderQueue.push({ target: state.contentEl, text: pending });
            } else if (state.mode === "think") {
                if (fancyThinking) {
                    ensureThinkIndicator(state);
                    // raw reasoning suppressed; don't queue it
                } else if (APP.thinking_enabled) {
                    if (!state.thinkBody) {
                        const wrap = makeThinkBlock("", !APP.thinking_compact_default);
                        state.thinkWrap = wrap;
                        state.thinkBody = wrap.querySelector(".think-body");
                        state.contentEl.appendChild(wrap);
                    }
                    state.renderQueue.push({ target: state.thinkBody, text: pending });
                }
                // else thinking_hidden: drop
            }
            pending = "";
        };

        while (i < chunk.length) {
            const ch = chunk[i];

            if (state.mode === "tag") {
                state.tagBuf += ch;
                if (state.tagBuf === "<think>") {
                    state.mode = "think";
                    state.tagBuf = "";
                    if (fancyThinking) ensureThinkIndicator(state);
                } else if (state.tagBuf === "</think>") {
                    state.mode = "text";
                    state.tagBuf = "";
                    state.thinkWrap = null;
                    state.thinkBody = null;
                    if (fancyThinking) disposeThinkIndicator(state);
                } else if (!"<think>".startsWith(state.tagBuf) &&
                           !"</think>".startsWith(state.tagBuf)) {
                    // Not a think tag — fold the accumulated chars back into pending text.
                    pending += state.tagBuf;
                    state.tagBuf = "";
                    state.mode = (state.thinkBody || state.thinkIndicator) ? "think" : "text";
                }
                i++;
                continue;
            }

            if (ch === "<") {
                emitPending();
                state.mode = "tag";
                state.tagBuf = "<";
                i++;
                continue;
            }

            pending += ch;
            i++;
        }
        emitPending();
    }

    function kickRenderDrain(state) {
        if (state.renderTimer) return;

        const finishIfReady = () => {
            if (state.streamDone &&
                state.renderQueue.length === 0 &&
                !state.renderTimer &&
                state.onDrained) {
                const fn = state.onDrained;
                state.onDrained = null;
                fn();
            }
        };

        if (streamSpeedMs <= 0) {
            // Greedy: flush everything queued in one go.
            while (state.renderQueue.length > 0) {
                const item = state.renderQueue.shift();
                appendFadedText(item.target, item.text);
            }
            scrollToBottom();
            finishIfReady();
            return;
        }

        const step = () => {
            state.renderTimer = null;
            if (state.renderQueue.length === 0) {
                finishIfReady();
                return;
            }
            const item = state.renderQueue[0];
            const ch = item.text.charAt(0);
            item.text = item.text.slice(1);
            if (item.text.length === 0) state.renderQueue.shift();
            appendFadedText(item.target, ch);
            scrollToBottom();
            if (state.renderQueue.length > 0) {
                state.renderTimer = setTimeout(step, streamSpeedMs);
            } else {
                finishIfReady();
            }
        };
        state.renderTimer = setTimeout(step, streamSpeedMs);
    }

    function appendFadedText(target, text) {
        if (!text) return;
        const span = document.createElement("span");
        span.className = "fade-chunk";
        // Inline the configured fade duration so admin changes take effect
        // without reloading the page.
        span.style.animationDuration = (APP.fade_in_ms || 220) + "ms";
        span.textContent = text;
        target.appendChild(span);
    }

    // Composer submission
    composer.addEventListener("submit", (e) => {
        e.preventDefault();
        let text = input.value;
        if (!text.trim()) return;
        if (text.length > MAX_LEN) text = text.slice(0, MAX_LEN);
        input.value = "";
        autoGrow();
        updateCharMeter();
        send(text);
    });

    // Enter to send, Shift+Enter for newline
    input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            composer.dispatchEvent(new Event("submit", { cancelable: true }));
        }
    });

    function autoGrow() {
        input.style.height = "auto";
        input.style.height = Math.min(200, input.scrollHeight) + "px";
    }
    input.addEventListener("input", autoGrow);

    // Character counter — the ring empties as the user approaches the cap.
    const MAX_LEN = Math.max(1, parseInt(APP.max_message_length || 256, 10) || 256);
    input.setAttribute("maxlength", String(MAX_LEN));
    const charMeter = document.getElementById("char-meter");
    const charMeterFill = document.getElementById("char-meter-fill");
    const charMeterCount = document.getElementById("char-meter-count");

    function updateCharMeter() {
        const used = (input.value || "").length;
        const remaining = Math.max(0, MAX_LEN - used);
        const pctUsed = Math.min(1, used / MAX_LEN);
        // The fill stroke is a 100-unit dasharray; shrink as we go.
        if (charMeterFill) {
            const visible = Math.max(0, 100 - Math.round(pctUsed * 100));
            charMeterFill.style.strokeDasharray = visible + " 100";
        }
        if (charMeterCount) charMeterCount.textContent = remaining;
        if (charMeter) {
            let state = "ok";
            if (pctUsed >= 1) state = "full";
            else if (pctUsed >= 0.9) state = "danger";
            else if (pctUsed >= 0.75) state = "warn";
            charMeter.setAttribute("data-state", state);
        }
    }
    input.addEventListener("input", updateCharMeter);
    updateCharMeter();

    // ---- Settings drawer ---------------------------------------------------

    const drawer = document.getElementById("drawer");
    const scrim = document.getElementById("drawer-scrim");

    function openDrawer() {
        drawer.classList.add("open");
        scrim.classList.add("open");
        drawer.setAttribute("aria-hidden", "false");
    }
    function closeDrawer() {
        drawer.classList.remove("open");
        scrim.classList.remove("open");
        drawer.setAttribute("aria-hidden", "true");
    }
    document.getElementById("open-settings").addEventListener("click", openDrawer);
    document.getElementById("close-drawer").addEventListener("click", closeDrawer);
    scrim.addEventListener("click", closeDrawer);

    // Theme pick
    document.querySelectorAll(".theme-chip").forEach((chip) => {
        chip.addEventListener("click", async () => {
            document.querySelectorAll(".theme-chip").forEach((c) => c.classList.remove("selected"));
            chip.classList.add("selected");
            const theme = chip.dataset.theme;
            // Swap body class
            body.className = body.className.replace(/theme-\S+/g, "").trim();
            body.classList.add("theme-" + theme);
            await saveSettings({ ui: { theme } });
        });
    });

    // Bubble shape
    document.getElementById("set-bubble-shape").addEventListener("change", async (e) => {
        const shape = e.target.value;
        body.className = body.className.replace(/bubble-shape-\S+/g, "").trim();
        body.classList.add("bubble-shape-" + shape);
        await saveSettings({ ui: { bubble_shape: shape } });
    });

    // Font size
    const fsRange = document.getElementById("set-font-size");
    const fsVal = document.getElementById("font-size-val");
    fsRange.addEventListener("input", (e) => {
        const v = e.target.value;
        fsVal.textContent = v + "px";
        body.className = body.className.replace(/fs-\d+/g, "").trim();
        body.classList.add("fs-" + v);
    });
    fsRange.addEventListener("change", async (e) => {
        await saveSettings({ ui: { font_size: parseInt(e.target.value, 10) } });
    });

    // Bot name (live update)
    const botInput = document.getElementById("set-bot-name");
    let botSaveTimer = null;
    botInput.addEventListener("input", () => {
        clearTimeout(botSaveTimer);
        botSaveTimer = setTimeout(async () => {
            const v = botInput.value.trim() || "Companion";
            APP.user.bot_name = v;
            await saveSettings({ bot_name: v });
        }, 600);
    });

    // Zip
    const zipInput = document.getElementById("set-zip");
    let zipSaveTimer = null;
    zipInput.addEventListener("input", () => {
        clearTimeout(zipSaveTimer);
        zipSaveTimer = setTimeout(async () => {
            const v = zipInput.value.trim();
            await saveSettings({ zip_code: v });
        }, 700);
    });

    // ---- Destroy Mind flow -------------------------------------------------
    //
    // 1. Click Destroy Mind          → opens a warning dialog (modal).
    // 2. Confirm                     → POST /api/user/reset (archive log).
    // 3. Bot-name rename overlay     → user (re)names their companion.
    // 4. Persona reselect overlay    → user picks one of A/B/C/D moods.
    // 5. Pick                        → POST /api/user/settings (persona=X),
    //                                  close overlay, reload empty chat.
    //
    // Per-user only: every step here targets the logged-in user's record.
    const warnScrim = document.getElementById("reset-warn-scrim");
    const renameOverlay = document.getElementById("rename-overlay");
    const reselectOverlay = document.getElementById("reselect-overlay");
    const renameInput = document.getElementById("rename-bot-input");

    function openWarn() {
        warnScrim.classList.add("open");
        warnScrim.setAttribute("aria-hidden", "false");
    }
    function closeWarn() {
        warnScrim.classList.remove("open");
        warnScrim.setAttribute("aria-hidden", "true");
    }
    function openRename() {
        if (renameInput) renameInput.value = APP.user.bot_name || "";
        renameOverlay.classList.add("open");
        renameOverlay.setAttribute("aria-hidden", "false");
        if (renameInput) {
            setTimeout(() => { renameInput.focus(); renameInput.select(); }, 50);
        }
    }
    function closeRename() {
        renameOverlay.classList.remove("open");
        renameOverlay.setAttribute("aria-hidden", "true");
    }
    function openReselect() {
        reselectOverlay.classList.add("open");
        reselectOverlay.setAttribute("aria-hidden", "false");
    }
    function closeReselect() {
        reselectOverlay.classList.remove("open");
        reselectOverlay.setAttribute("aria-hidden", "true");
    }

    document.getElementById("reset-mind").addEventListener("click", () => {
        closeDrawer();
        openWarn();
    });
    document.getElementById("reset-cancel").addEventListener("click", closeWarn);
    warnScrim.addEventListener("click", (e) => {
        if (e.target === warnScrim) closeWarn();
    });

    document.getElementById("reset-confirm").addEventListener("click", async () => {
        const r = await fetch("/api/user/reset", { method: "POST", credentials: "same-origin" });
        const d = await r.json();
        if (!d.ok) {
            showToast("Could not reset.", "bad");
            closeWarn();
            return;
        }
        chatBody.innerHTML = "";
        updateContext(0, contextSize, 0.8);
        closeWarn();
        openRename();
    });

    document.getElementById("rename-continue").addEventListener("click", async () => {
        const v = (renameInput && renameInput.value.trim()) || "Companion";
        // Reflect in settings drawer and persist.
        APP.user.bot_name = v;
        const drawerBotInput = document.getElementById("set-bot-name");
        if (drawerBotInput) drawerBotInput.value = v;
        await saveSettings({ bot_name: v });
        closeRename();
        openReselect();
    });

    if (renameInput) {
        renameInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                document.getElementById("rename-continue").click();
            }
        });
    }

    document.querySelectorAll(".reselect-card").forEach((card) => {
        card.addEventListener("click", async () => {
            const key = card.dataset.key;
            // Visual ack while the save round-trips.
            document.querySelectorAll(".reselect-card").forEach((c) => c.classList.remove("picked"));
            card.classList.add("picked");
            await saveSettings({ persona: key });
            const personaInfo = (APP.personas || {})[key] || {};
            const currentNameEl = document.getElementById("current-persona-name");
            if (currentNameEl && personaInfo.name) {
                currentNameEl.textContent = personaInfo.name;
            }
            closeReselect();
            welcomeMessage();
            showToast("Meet your new companion.", "good");
        });
    });

    // Sign out — only available from the settings drawer now that the
    // fake-window controls are gone.
    async function signOut() {
        await fetch("/api/logout", { method: "POST", credentials: "same-origin" });
        window.location.href = "/login";
    }
    document.getElementById("signout-link").addEventListener("click", signOut);

    async function saveSettings(patch) {
        try {
            const r = await fetch("/api/user/settings", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(patch),
                credentials: "same-origin",
            });
            const d = await r.json();
            if (d.ok) {
                Object.assign(APP.user, d.user);
            } else {
                showToast("Settings not saved.", "bad");
            }
        } catch (e) {
            showToast("Settings save failed.", "bad");
        }
    }

    // ---- Connection probe (light) -----------------------------------------
    // We don't have a public test endpoint for non-admins, so we just
    // mark "ready" once history loads.
    function setConnected(ok, label) {
        connPill.querySelector(".dot").style.background = ok ? "var(--moss)" : "#c23b3b";
        connText.textContent = label;
    }

    // ---- Sync Autoupdate ---------------------------------------------------
    //
    // Polls /api/config_version every few seconds. When the server's
    // last_saved timestamp moves past the version this page booted with AND
    // the admin has Sync Autoupdate enabled, schedule a reload — but only
    // fire it once the user isn't streaming and the composer is empty.
    let knownVersion = parseInt(APP.config_version || 0, 10) || 0;
    let syncEnabled  = !!APP.sync_autoupdate;
    let syncPending  = false;
    const syncPill = document.getElementById("sync-pill");

    function isIdle() {
        // Idle = no live stream AND composer empty.
        if (sending) return false;
        const t = (input.value || "").trim();
        if (t.length > 0) return false;
        return true;
    }

    function maybeApplyPendingSync() {
        if (!syncPending || !syncEnabled) return;
        if (!isIdle()) return;
        // Idle and update queued — refresh now.
        window.location.reload();
    }

    async function pollConfigVersion() {
        try {
            const r = await fetch("/api/config_version", { credentials: "same-origin" });
            const d = await r.json();
            if (!d || !d.ok) return;
            syncEnabled = !!d.sync_autoupdate;
            const v = parseInt(d.version || 0, 10) || 0;
            if (v > knownVersion) {
                syncPending = true;
                if (syncPill) syncPill.style.display = "";
                if (syncEnabled) maybeApplyPendingSync();
            }
        } catch (e) { /* network blip, try later */ }
    }
    setInterval(pollConfigVersion, 4000);

    // Watch for the user finishing typing / sending so we can apply a queued
    // reload as soon as both conditions clear.
    input.addEventListener("input", () => {
        if (syncPending && syncEnabled) maybeApplyPendingSync();
    });

    // ---- Boot --------------------------------------------------------------
    loadHistory().then(() => setConnected(true, "ready"));

    // Periodically refresh context bar based on current history length.
    async function pollContext() {
        try {
            const r = await fetch("/api/user/history", { credentials: "same-origin" });
            const d = await r.json();
            if (d.ok) {
                // Estimate tokens client-side as the server would.
                let total = 0;
                for (const m of d.messages) {
                    const t = (m.content || "");
                    total += Math.max(Math.ceil(t.length / 4), Math.ceil(t.split(/\s+/).length / 0.75)) + 4;
                }
                updateContext(total, contextSize, 0.8);
            }
        } catch (e) { /* noop */ }
    }
    setTimeout(pollContext, 1000);
})();

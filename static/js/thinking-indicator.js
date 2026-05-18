/* thinking-indicator.js
 *
 * A small self-contained library that builds a "thinking" indicator for the
 * chat window: a register-mark animation (matching the surrounding
 * vermilion-on-paper aesthetic) paired with a short status phrase that
 * rotates through a curated list every couple of seconds.
 *
 * Usage:
 *   const handle = ThinkingIndicator.create({ host: someElement });
 *   handle.start();   // begin cycling phrases + animation
 *   handle.stop();    // pause animation (keeps element)
 *   handle.dispose(); // remove from DOM, clear timers
 *   handle.note(msg); // optional: insert a one-off phrase out of cycle
 */
(function (global) {
    "use strict";

    // Phrases tuned to the paper / instrument tone of the rest of the UI.
    // Short, low-key, non-anthropomorphic where possible.
    const PHRASES = [
        "thinking",
        "considering",
        "weighing the words",
        "consulting the margins",
        "settling on a phrase",
        "drawing a thread",
        "pondering",
        "arranging the page",
        "tuning the instrument",
        "marking the register",
        "letting the ink dry",
        "tracing the outline",
        "listening for the right note",
        "smoothing the seam",
        "lining the rule",
        "checking the calipers",
        "reading between lines",
    ];

    function pickFirst() {
        return PHRASES[Math.floor(Math.random() * PHRASES.length)];
    }

    function nextDifferent(current) {
        // Avoid showing the same phrase twice in a row.
        if (PHRASES.length < 2) return PHRASES[0];
        let next = current;
        while (next === current) {
            next = PHRASES[Math.floor(Math.random() * PHRASES.length)];
        }
        return next;
    }

    function makeIndicatorElement() {
        // <div class="think-indicator" role="status" aria-live="polite">
        //   <span class="think-indicator-mark" aria-hidden="true">…SVG…</span>
        //   <span class="think-indicator-phrase">…</span>
        //   <span class="think-indicator-dots" aria-hidden="true"><i></i><i></i><i></i></span>
        // </div>
        const wrap = document.createElement("div");
        wrap.className = "think-indicator";
        wrap.setAttribute("role", "status");
        wrap.setAttribute("aria-live", "polite");

        // The animated register mark — three concentric pulses around a
        // crosshair. Sized in em so it scales with the bubble's font-size.
        const mark = document.createElement("span");
        mark.className = "think-indicator-mark";
        mark.setAttribute("aria-hidden", "true");
        mark.innerHTML = [
            '<svg viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg" focusable="false">',
            '  <g class="ti-ring ti-ring-3"><circle cx="16" cy="16" r="14" fill="none" stroke="currentColor" stroke-width="1" /></g>',
            '  <g class="ti-ring ti-ring-2"><circle cx="16" cy="16" r="10" fill="none" stroke="currentColor" stroke-width="1" /></g>',
            '  <g class="ti-ring ti-ring-1"><circle cx="16" cy="16" r="5"  fill="none" stroke="currentColor" stroke-width="1" /></g>',
            '  <line class="ti-cross" x1="2"  y1="16" x2="30" y2="16" stroke="currentColor" stroke-width="0.8" />',
            '  <line class="ti-cross" x1="16" y1="2"  x2="16" y2="30" stroke="currentColor" stroke-width="0.8" />',
            '  <circle class="ti-dot" cx="16" cy="16" r="1.6" fill="currentColor" />',
            '</svg>',
        ].join("");

        const phrase = document.createElement("span");
        phrase.className = "think-indicator-phrase";
        phrase.textContent = pickFirst();

        const dots = document.createElement("span");
        dots.className = "think-indicator-dots";
        dots.setAttribute("aria-hidden", "true");
        dots.innerHTML = "<i></i><i></i><i></i>";

        wrap.appendChild(mark);
        wrap.appendChild(phrase);
        wrap.appendChild(dots);
        return { wrap, phrase };
    }

    function create(opts) {
        opts = opts || {};
        const host = opts.host || document.body;
        const intervalMs = Math.max(800, opts.intervalMs || 2200);

        const { wrap, phrase } = makeIndicatorElement();
        host.appendChild(wrap);

        let timer = null;
        let stopped = false;
        let current = phrase.textContent;

        function swapPhrase(next) {
            // Cross-fade: snap opacity to 0, swap text, fade back in via CSS.
            phrase.classList.remove("ti-show");
            phrase.classList.add("ti-hide");
            // After the short fade-out, swap text and fade back.
            setTimeout(() => {
                if (stopped) return;
                current = next;
                phrase.textContent = next;
                phrase.classList.remove("ti-hide");
                phrase.classList.add("ti-show");
            }, 220);
        }

        function tick() {
            if (stopped) return;
            swapPhrase(nextDifferent(current));
        }

        function start() {
            stopped = false;
            // First fade-in pulse so the very first phrase animates in too.
            phrase.classList.add("ti-show");
            if (timer) clearInterval(timer);
            timer = setInterval(tick, intervalMs);
        }

        function stop() {
            stopped = true;
            if (timer) clearInterval(timer);
            timer = null;
        }

        function dispose() {
            stop();
            if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
        }

        function note(msg) {
            if (typeof msg !== "string" || !msg) return;
            swapPhrase(msg);
        }

        return { el: wrap, start, stop, dispose, note };
    }

    global.ThinkingIndicator = { create, PHRASES };
})(window);

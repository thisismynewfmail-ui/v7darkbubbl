/* thinking-indicator.js
 *
 * The "fancy" thinking indicator. Renders a small in-bubble status line:
 *   [unicode spinner]  [rotating phrase]
 *
 * The spinner frames come from the vendored `unicode-animations` library
 * (static/js/vendor/unicode-animations.global.js, which exposes the IIFE
 * global `UnicodeAnimations`). Each time we open the indicator we pick a
 * random spinner from a curated in-theme subset — semi-abstract braille
 * shapes that feel like an instrument working, not a UI loader.
 *
 * Usage:
 *   const handle = ThinkingIndicator.create({ host: someElement });
 *   handle.start();   // begin cycling animation + phrases
 *   handle.stop();    // pause (keeps element)
 *   handle.dispose(); // remove from DOM, clear timers
 *   handle.note(msg); // insert a one-off phrase out of cycle
 */
(function (global) {
    "use strict";

    // Short, low-key phrases that match the paper / instrument tone of the
    // rest of the UI. Cycled every couple of seconds.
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

    // Curated subset of `unicode-animations` spinners. We pick visuals that
    // read as "an instrument working" rather than a generic loader: pulses,
    // orbits, waves, scans, breathing patterns. (`braille` and `dna` are
    // the small classic ones; the rest are 4-row braille grids.)
    const SPINNER_NAMES = [
        "braille",
        "braillewave",
        "dna",
        "pulse",
        "orbit",
        "breathe",
        "helix",
        "scan",
        "scanline",
        "waverows",
        "cascade",
        "sparkle",
        "snake",
        "fillsweep",
        "diagswipe",
    ];

    function getSpinners() {
        // The vendored IIFE bundle assigns to window.UnicodeAnimations.
        // The exports object has both a `default` map and named utilities.
        const UA = global.UnicodeAnimations;
        if (!UA) return null;
        return UA.default || UA.spinners || UA;
    }

    function pickPhrase(current) {
        if (PHRASES.length < 2) return PHRASES[0];
        let next = current;
        while (next === current) {
            next = PHRASES[Math.floor(Math.random() * PHRASES.length)];
        }
        return next;
    }

    function pickSpinner(current) {
        const spinners = getSpinners();
        if (!spinners) return null;
        const available = SPINNER_NAMES.filter((n) => spinners[n] && spinners[n].frames);
        if (available.length === 0) {
            // Fall back to whatever the library happens to expose.
            const keys = Object.keys(spinners).filter((k) => spinners[k] && spinners[k].frames);
            if (keys.length === 0) return null;
            const name = keys[Math.floor(Math.random() * keys.length)];
            return { name, ...spinners[name] };
        }
        let name = current;
        if (available.length === 1 || !name) {
            name = available[Math.floor(Math.random() * available.length)];
        } else {
            while (name === current) {
                name = available[Math.floor(Math.random() * available.length)];
            }
        }
        return { name, frames: spinners[name].frames, interval: spinners[name].interval };
    }

    function makeIndicatorElement() {
        const wrap = document.createElement("div");
        wrap.className = "think-indicator no-phrase";
        wrap.setAttribute("role", "status");
        wrap.setAttribute("aria-live", "polite");

        const spinner = document.createElement("span");
        spinner.className = "think-indicator-spinner";
        spinner.setAttribute("aria-hidden", "true");
        spinner.textContent = "";

        // Hidden phrase node retained for accessibility, but not displayed —
        // the indicator now shows the animation only.
        const phrase = document.createElement("span");
        phrase.className = "think-indicator-phrase visually-hidden";
        phrase.textContent = "";

        wrap.appendChild(spinner);
        wrap.appendChild(phrase);
        return { wrap, spinner, phrase };
    }

    function create(opts) {
        opts = opts || {};
        const host = opts.host || document.body;
        const phraseIntervalMs = Math.max(800, opts.phraseIntervalMs || 2400);
        // We also rotate the spinner itself every few phrases for variety.
        const spinnerRotateEvery = Math.max(1, opts.spinnerRotateEvery || 3);

        const { wrap, spinner, phrase } = makeIndicatorElement();
        host.appendChild(wrap);

        let stopped = false;
        let spinnerTimer = null;
        let phraseTimer = null;
        let frameIdx = 0;
        let phraseCount = 0;
        let activeSpinnerName = null;
        let activeSpinner = null;
        let activePhrase = "";

        function startSpinner() {
            stopSpinner();
            activeSpinner = pickSpinner(activeSpinnerName);
            if (!activeSpinner) {
                // Library not present — degrade to a static glyph.
                spinner.textContent = "·";
                return;
            }
            activeSpinnerName = activeSpinner.name;
            frameIdx = 0;
            wrap.setAttribute("data-spinner", activeSpinnerName);
            spinner.textContent = activeSpinner.frames[0];
            const interval = Math.max(40, activeSpinner.interval || 100);
            spinnerTimer = setInterval(() => {
                if (stopped) return;
                frameIdx = (frameIdx + 1) % activeSpinner.frames.length;
                spinner.textContent = activeSpinner.frames[frameIdx];
            }, interval);
        }

        function stopSpinner() {
            if (spinnerTimer) {
                clearInterval(spinnerTimer);
                spinnerTimer = null;
            }
        }

        function swapPhrase(next) {
            phrase.classList.remove("ti-show");
            phrase.classList.add("ti-hide");
            setTimeout(() => {
                if (stopped) return;
                activePhrase = next;
                phrase.textContent = next;
                phrase.classList.remove("ti-hide");
                phrase.classList.add("ti-show");
            }, 200);
        }

        function tickPhrase() {
            if (stopped) return;
            phraseCount++;
            swapPhrase(pickPhrase(activePhrase));
            if (phraseCount % spinnerRotateEvery === 0) {
                // Rotate to a fresh animation occasionally — different
                // visual mood for each "thought".
                startSpinner();
            }
        }

        function start() {
            stopped = false;
            if (!activePhrase) {
                activePhrase = pickPhrase("");
                phrase.textContent = activePhrase;
                phrase.classList.add("ti-show");
            }
            startSpinner();
            if (phraseTimer) clearInterval(phraseTimer);
            phraseTimer = setInterval(tickPhrase, phraseIntervalMs);
        }

        function stop() {
            stopped = true;
            stopSpinner();
            if (phraseTimer) {
                clearInterval(phraseTimer);
                phraseTimer = null;
            }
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

    global.ThinkingIndicator = { create, PHRASES, SPINNER_NAMES };
})(window);

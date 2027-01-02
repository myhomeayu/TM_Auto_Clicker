// ==UserScript==
// @name         TM Auto Clicker (gcp.giftee.biz + x.com)
// @namespace    https://example.local/
// @version      1.0.18
// @description  Auto click with debug + safety for GCP, X OAuth2, legacy OAuth, ShuttleRock, and Rakusta.
// @match        https://gcp.giftee.biz/*
// @match        https://x.com/*
// @match        https://api.x.com/oauth/authorize*
// @match        https://bbf.shuttlerock.com/*
// @match        https://x.rakusta.net/*
// @run-at       document-idle
// @grant        none
// @updateURL    https://github.com/myhomeayu/TM_Auto_Clicker/raw/main/TM_Auto_Clicker.user.js
// @downloadURL  https://github.com/myhomeayu/TM_Auto_Clicker/raw/main/TM_Auto_Clicker.user.js
// ==/UserScript==

(() => {
  'use strict';

  // ==============================
  // Config
  // ==============================
  const DEBUG = true; // true: verbose, false: minimal logs

  const LOG_PREFIX = '[TM-AUTO]';

  // GCP
  const GCP_DELAY_MIN_MS = 9500;
  const GCP_DELAY_MAX_MS = 12000;
  const GCP_GUARD_PREFIX = 'tm_autoclick_gcp:';
  const GCP_RESULT_GUARD_PREFIX = 'tm_autoclick_gcp_result:';
  const GCP_RESULT_DELAY_MS = 1000;
  // GCP join retry/cooldown
  const GCP_JOIN_KEY_PREFIX = 'tm_autoclick_gcp_join:';
  const GCP_JOIN_DELAY_MS = 1000; // fixed 1s
  const GCP_JOIN_RETRY_COOLDOWN_MS = 7000; // 7s cooldown
  const GCP_JOIN_MAX_CLICKS_PER_PAGE = 5;
  // X fixed delay
  const X_FIXED_DELAY_MS = 1000;

  // X OAuth
  const X_DELAY_MIN_MS = 1800;
  const X_DELAY_MAX_MS = 2600;
  const X_GUARD_PREFIX = 'tm_autoclick_xoauth:';
  const X_API_ALLOW_GUARD_PREFIX = 'tm_autoclick_xapi_allow:';
  // Social Camp redirect
  const SC_REDIRECT_GUARD_PREFIX = 'tm_autoclick_scjump:';
  const SC_REDIRECT_USE_REPLACE = true;
  const SC_REDIRECT_KEEP_QUERY_HASH = true;
  const SC_BASE_PATH_RE = /^\/[^/]+\/[^/]+\/?$/;
  // BBF
  const BBF_AUTOSCROLL_GUARD_PREFIX = 'tm_bbf_autoscroll_done:';
  const BBF_DRAW_GUARD_PREFIX = 'tm_bbf_draw_clicked:';
  const BBF_DRAW_DELAY_MS = 1000;
  const BBF_DRAW_POLL_MS = 250;
  // Rakusta
  const RAKUSTA_GUARD_PREFIX = 'tm_autoclick_rakusta:';
  const RAKUSTA_LOADING_GUARD_PREFIX = 'tm_rakusta_loading_clicked:';
  const RAKUSTA_LINK_GUARD_PREFIX = 'tm_rakusta_link_clicked:';
  const RAKUSTA_PATH_PREFIX = '/campaign/';
  const RAKUSTA_DELAY_MS = 1000;
  const RAKUSTA_LINK_OPEN_DELAY_MS = 0;
  const RAKUSTA_LINK_CLIPBOARD_RETRY_MS = 100;
  const RAKUSTA_LINK_CLIPBOARD_MAX_RETRIES = 30;
  const RAKUSTA_ROUTE_POLL_MS = 250;

  const OBSERVER_TIMEOUT_MS = 60000;
  const MAX_ATTEMPTS_PER_PAGE = 3;
  const MAX_DUMP_CANDIDATES = 10;

  const X_TEXT_MATCHERS = [
    'アプリを承認',
    'アプリを認証',
    '連携アプリを認証',
    'アプリにアクセスを許可',
    'Authorize app',
    'Authorize App',
    'Allow',
    '許可',
    'Authorize'
  ];

  // ==============================
  // State
  // ==============================
  const state = {
    phase: 'init',
    attempts: 0,
    guardKey: null,
    lastCandidateCount: 0,
    lastFoundLabel: null,
    observerActive: false,
    lastError: null
  };

  // In-memory retry timers for GCP join per-URL to avoid duplicate scheduling
  const gcpJoinRetryTimers = new Map();

  // ==============================
  // Logging
  // ==============================
  function log(...args) {
    if (DEBUG) console.log(LOG_PREFIX, ...args);
  }
  function info(...args) {
    if (DEBUG) console.log(LOG_PREFIX, ...args);
  }
  function warn(...args) {
    console.warn(LOG_PREFIX, ...args);
  }
  function err(...args) {
    console.error(LOG_PREFIX, ...args);
  }

  // ==============================
  // Utilities
  // ==============================
  function delayRand(min, max) {
    const ms = Math.floor(Math.random() * (max - min + 1)) + min;
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getGuardKey(prefix) {
    return `${prefix}${location.pathname}${location.search}`;
  }

  function truncateText(str, max = 50) {
    if (!str) return '';
    const s = str.replace(/\s+/g, ' ').trim();
    if (s.length <= max) return s;
    return s.slice(0, max) + '...';
  }

  function normalizeText(str) {
    return (str || '').replace(/\s+/g, ' ').trim();
  }

  function normalizePathname(pathname) {
    const cleaned = (pathname || '/').replace(/\/+$/, '');
    return cleaned || '/';
  }

  // Detect presence of GCP join wait/error messages that require longer wait
  function detectGcpJoinWaitMessage() {
    try {
      const body = document.body && (document.body.innerText || '');
      if (!body) return false;
      const s = normalizeText(body);
      return s.includes('参加条件の達成が確認できませんでした') || s.includes('10秒ほどお待ちいただいてから参加ボタンを押してください');
    } catch (e) {
      return false;
    }
  }

  // Return array of issues. Empty => ok
  function getElementIssues(el, options = {}) {
    const issues = [];
    if (!el) {
      issues.push('no_element');
      return issues;
    }

    const {
      textMatchers,
      requireHrefIncludes
    } = options;

    // Visibility checks
    const style = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      issues.push('not_visible');
    }
    if (rect.width === 0 || rect.height === 0) {
      issues.push('not_visible');
    }

    // Disabled
    if (el.disabled) issues.push('disabled');
    const ariaDisabled = el.getAttribute('aria-disabled');
    if (ariaDisabled === 'true') issues.push('aria_disabled');

    // Text match
    if (textMatchers && textMatchers.length > 0) {
      const text = normalizeText(el.innerText || el.textContent || '');
      const matched = textMatchers.some((t) => text.includes(t));
      if (!matched) issues.push('text_mismatch');
    }

    // Href requirement
    if (requireHrefIncludes) {
      const href = el.getAttribute('href') || '';
      if (!href || !href.includes(requireHrefIncludes)) {
        issues.push('no_href');
      }
    }

    return issues;
  }

  function findBestCandidate({ candidates, textMatchers, hrefIncludes }) {
    if (!candidates || candidates.length === 0) return null;

    // Prefer earlier matcher order
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      const issues = getElementIssues(el, {
        textMatchers,
        requireHrefIncludes: hrefIncludes
      });
      if (issues.length === 0) return el;
    }
    return null;
  }

  function dumpCandidates(label, elements, maxN, inspectorFn) {
    const list = Array.from(elements || []);
    const slice = list.slice(0, maxN);

    info(`${label}: no target found. Dumping candidates (max ${maxN})...`);
    slice.forEach((el, idx) => {
      const infoObj = inspectorFn(el);
      info(`[${label}] #${idx}`, infoObj);
    });

    if (list.length > maxN) {
      info(`${label}: ${list.length - maxN} more candidates omitted`);
    }
  }

  function elementInfo(el, issues) {
    const role = el.getAttribute('role') || '';
    const className = (el.className || '').toString();
    const trimmedClass = className.length > 80 ? className.slice(0, 80) + '...' : className;
    const href = el.getAttribute('href') || '';
    const text = truncateText(el.innerText || el.textContent || '', 50);
    return {
      tagName: el.tagName,
      role,
      className: trimmedClass,
      href,
      innerText: text,
      issues
    };
  }

  async function clickWithFallback(el) {
    if (!el) return false;

    try {
      el.click();
      log('clickWithFallback: primary el.click()');
      return true;
    } catch (e1) {
      log('clickWithFallback: primary failed', e1);
    }

    try {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      log('clickWithFallback: dispatchEvent click');
      return true;
    } catch (e2) {
      log('clickWithFallback: dispatchEvent failed', e2);
    }

    try {
      const opts = { bubbles: true, cancelable: true, view: window };
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('click', opts));
      log('clickWithFallback: pointerdown/up/click');
      return true;
    } catch (e3) {
      log('clickWithFallback: pointer sequence failed', e3);
    }

    return false;
  }

  function scheduleAutoClick({ label, findFn, delayMin, delayMax, guardKey }) {
    if (state.attempts >= MAX_ATTEMPTS_PER_PAGE) {
      warn(`${label}: max attempts reached (${MAX_ATTEMPTS_PER_PAGE}). Abort.`);
      return;
    }

    state.attempts += 1;
    state.phase = `${label}:scheduled`;
    state.guardKey = guardKey;

    if (sessionStorage.getItem(guardKey)) {
      info(`${label}: already guarded. skip.`);
      return;
    }

    log(`${label}: scheduling click attempt #${state.attempts}`);
    delayRand(delayMin, delayMax).then(() => {
      state.phase = `${label}:recheck`;
      const el = findFn();

      if (!el) {
        info(`${label}: target not found after delay.`);
        return;
      }

      sessionStorage.setItem(guardKey, Date.now().toString());
      state.phase = `${label}:click`;
      clickWithFallback(el).then((ok) => {
        info(`${label}: click attempted. success=${ok}`);
        state.phase = `${label}:done`;
      });
    });
  }

  // Fixed-delay scheduler (no randomness)
  function scheduleAutoClickFixed({ label, findFn, delayMs, guardKey }) {
    if (state.attempts >= MAX_ATTEMPTS_PER_PAGE) {
      warn(`${label}: max attempts reached (${MAX_ATTEMPTS_PER_PAGE}). Abort.`);
      return;
    }

    state.attempts += 1;
    state.phase = `${label}:scheduled`;
    state.guardKey = guardKey;

    if (sessionStorage.getItem(guardKey)) {
      info(`${label}: already guarded. skip.`);
      return;
    }

    log(`${label}: scheduling fixed click after ${delayMs}ms`);
    setTimeout(() => {
      state.phase = `${label}:recheck`;
      const el = findFn();

      if (!el) {
        info(`${label}: target not found after delay.`);
        return;
      }

      sessionStorage.setItem(guardKey, Date.now().toString());
      state.phase = `${label}:click`;
      clickWithFallback(el).then((ok) => {
        info(`${label}: click attempted. success=${ok}`);
        state.phase = `${label}:done`;
      });
    }, delayMs);
  }

  // GCP join scheduler with cooldown and per-URL click count
  function scheduleGcpJoinWithCooldown({ label, findFn, delayMs, keyPrefix }) {
    const metaKey = `${keyPrefix}${location.pathname}${location.search}`;

    const loadMeta = () => {
      try {
        const raw = sessionStorage.getItem(metaKey);
        return raw ? JSON.parse(raw) : { lastClickTs: 0, clickCount: 0 };
      } catch (e) {
        return { lastClickTs: 0, clickCount: 0 };
      }
    };

    const saveMeta = (m) => {
      try {
        sessionStorage.setItem(metaKey, JSON.stringify(m));
      } catch (e) {
        // ignore
      }
    };

    const meta = loadMeta();
    if (meta.clickCount >= GCP_JOIN_MAX_CLICKS_PER_PAGE) {
      info(`${label}: max clicks reached for this URL (${meta.clickCount}). skip.`);
      return;
    }

    const since = Date.now() - (meta.lastClickTs || 0);
    // extend cooldown when specific wait/error messages are present
    const hasWaitMsg = detectGcpJoinWaitMessage();
    const effectiveCooldown = hasWaitMsg ? Math.max(GCP_JOIN_RETRY_COOLDOWN_MS, 10000) : GCP_JOIN_RETRY_COOLDOWN_MS;
    if (since < effectiveCooldown) {
      const remain = effectiveCooldown - since;
      // avoid scheduling duplicate retry timers for same URL
      if (gcpJoinRetryTimers.has(metaKey)) {
        info(`${label}: in cooldown, remain=${remain}ms (retry already scheduled)`);
        return;
      }
      info(`${label}: in cooldown, remain=${remain}ms; scheduling retry`);
      const to = setTimeout(() => {
        try { gcpJoinRetryTimers.delete(metaKey); } catch (e) {}
        scheduleGcpJoinWithCooldown({ label, findFn, delayMs, keyPrefix });
      }, remain + 50);
      gcpJoinRetryTimers.set(metaKey, to);
      return;
    }

    const foundNow = findFn();
    if (!foundNow) {
      info(`${label}: not found at scheduling time`);
      return;
    }

    log(`${label}: found. fixed delay=${delayMs}ms`);
    setTimeout(() => {
      state.phase = `${label}:recheck`;
      const el = findFn();
      if (!el) {
        info(`${label}: target disappeared before click.`);
        return;
      }

      // reload meta just before clicking to avoid race
      const meta2 = loadMeta();
      if (meta2.clickCount >= GCP_JOIN_MAX_CLICKS_PER_PAGE) {
        info(`${label}: max clicks reached before click (${meta2.clickCount}). skip.`);
        return;
      }
      const since2 = Date.now() - (meta2.lastClickTs || 0);
      if (since2 < GCP_JOIN_RETRY_COOLDOWN_MS) {
        info(`${label}: still in cooldown before click. skip.`);
        return;
      }

      // clear any pending retry timer for this URL
      if (gcpJoinRetryTimers.has(metaKey)) {
        try { clearTimeout(gcpJoinRetryTimers.get(metaKey)); } catch (e) {}
        try { gcpJoinRetryTimers.delete(metaKey); } catch (e) {}
      }

      // set metadata BEFORE clicking
      meta2.lastClickTs = Date.now();
      meta2.clickCount = (meta2.clickCount || 0) + 1;
      saveMeta(meta2);

      state.phase = `${label}:click`;
      clickWithFallback(el).then((ok) => {
        info(`${label}: clicked. success=${ok}, clickCount=${meta2.clickCount}`);
        state.phase = `${label}:done`;
      });
    }, delayMs);
  }

  function startObserver({ label, findFn, onFound, timeoutMs }) {
    let active = true;
    const obs = new MutationObserver(() => {
      const el = findFn();
      if (el) {
        obs.disconnect();
        active = false;
        log(`${label}: observer found target. disconnected.`);
        onFound(el);
      }
    });

    obs.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true
    });

    setTimeout(() => {
      if (active) {
        obs.disconnect();
        active = false;
        info(`${label}: observer timeout. disconnected.`);
      }
    }, timeoutMs);
  }

  // ==============================
  // Phase: GCP Result (「結果をみる」)
  // ==============================
  function runGcpResultPhase() {
    const label = 'GCP_RESULT';
    state.phase = `${label}:init`;

    const guardKey = getGuardKey(GCP_RESULT_GUARD_PREFIX);

    const findFn = () => {
      const elements = document.querySelectorAll('a');
      state.lastCandidateCount = elements.length;
      const list = Array.from(elements || []);

      const textMatch = (el) => normalizeText(el.innerText || el.textContent || '').includes('結果をみる');
      const hrefMatch = (el) => (el.getAttribute('href') || '').includes('/entry/lottery/result');

      // Priority: both text + href, then href, then text
      let candidates = list.filter((el) => textMatch(el) && hrefMatch(el));
      if (candidates.length === 0) candidates = list.filter((el) => hrefMatch(el));
      if (candidates.length === 0) candidates = list.filter((el) => textMatch(el));

      if (candidates.length === 0) {
        if (DEBUG) {
          dumpCandidates(label, list, MAX_DUMP_CANDIDATES, (el) => {
            const issues = getElementIssues(el, { textMatchers: ['結果をみる'] });
            return elementInfo(el, issues);
          });
        } else {
          info(`${label}: no target found.`);
        }
        return null;
      }

      // If multiple, prefer hrefs containing 'result' or 'lottery'
      candidates.sort((a, b) => {
        const aHref = (a.getAttribute('href') || '').toLowerCase();
        const bHref = (b.getAttribute('href') || '').toLowerCase();
        const aScore = (aHref.includes('result') || aHref.includes('lottery')) ? 0 : 1;
        const bScore = (bHref.includes('result') || bHref.includes('lottery')) ? 0 : 1;
        return aScore - bScore;
      });

      for (const el of candidates) {
        const isText = textMatch(el);
        const isHref = hrefMatch(el);
        const checkOpts = {};
        if (isText) checkOpts.textMatchers = ['結果をみる'];
        if (isHref) checkOpts.requireHrefIncludes = '/entry/lottery/result';

        const issues = getElementIssues(el, checkOpts);
        if (issues.length === 0) return el;
        if (DEBUG) {
          log(`${label}: candidate skipped`, elementInfo(el, issues));
        }
      }

      return null;
    };

    const scheduleFixed = () => {
      if (sessionStorage.getItem(guardKey)) {
        log(`${label}: guard skip`);
        return;
      }

      const found = findFn();
      if (!found) {
        info(`${label}: not found at scheduling time`);
        return;
      }

      log(`${label}: found. delay=${GCP_RESULT_DELAY_MS}ms`);

      setTimeout(() => {
        state.phase = `${label}:recheck`;
        const el = findFn();
        if (!el) {
          info(`${label}: target disappeared before click.`);
          return;
        }

        // set guard before clicking to avoid races
        sessionStorage.setItem(guardKey, Date.now().toString());
        state.phase = `${label}:click`;
        clickWithFallback(el).then((ok) => {
          info(`${label}: clicked. success=${ok}`);
          state.phase = `${label}:done`;
        });
      }, GCP_RESULT_DELAY_MS);
    };

    const initial = findFn();
    if (initial) {
      scheduleFixed();
      return;
    }

    startObserver({
      label,
      findFn,
      timeoutMs: OBSERVER_TIMEOUT_MS,
      onFound: () => {
        scheduleFixed();
      }
    });
  }

  // ==============================
  // Phase: GCP
  // ==============================
  function runGcpPhase() {
    const label = 'GCP';
    state.phase = `${label}:init`;

    const guardKey = getGuardKey(GCP_GUARD_PREFIX);
    const gcpJoinHrefIncludes = '/authentications/auth/';
    const gcpJoinTextMatchers = ['参加する', '抽選する'];

    const findFn = () => {
      const selectorList = [
        `a[href*="${gcpJoinHrefIncludes}"]`,
        `a[data-method="post"][href*="${gcpJoinHrefIncludes}"]`
      ];
      const candidates = Array.from(new Set(
        selectorList.flatMap((selector) => Array.from(document.querySelectorAll(selector)))
      ));
      state.lastCandidateCount = candidates.length;
      const target = findBestCandidate({
        candidates,
        textMatchers: gcpJoinTextMatchers,
        hrefIncludes: gcpJoinHrefIncludes
      });

      if (!target) {
        if (DEBUG) {
          dumpCandidates(label, candidates, MAX_DUMP_CANDIDATES, (el) => {
            const issues = getElementIssues(el, {
              textMatchers: gcpJoinTextMatchers,
              requireHrefIncludes: gcpJoinHrefIncludes
            });
            return elementInfo(el, issues);
          });
        } else {
          info(`${label}: no target found.`);
        }
      }

      return target;
    };

    const found = findFn();
    if (found) {
      // Use cooldown-aware scheduler for GCP "参加する"
      scheduleGcpJoinWithCooldown({
        label,
        findFn,
        delayMs: GCP_JOIN_DELAY_MS,
        keyPrefix: GCP_JOIN_KEY_PREFIX
      });
      return;
    }

    startObserver({
      label,
      findFn,
      timeoutMs: OBSERVER_TIMEOUT_MS,
      onFound: () => {
        scheduleGcpJoinWithCooldown({
          label,
          findFn,
          delayMs: GCP_JOIN_DELAY_MS,
          keyPrefix: GCP_JOIN_KEY_PREFIX
        });
      }
    });
  }

  // ==============================
  // Phase: X OAuth2
  // ==============================
  // X OAuth2 watches the actual authorization button, not unrelated page activity.
  let xOAuthController = null;
  function runXOAuthPhase() {
    if (xOAuthController) xOAuthController.stop();
    const label = 'XOAuth';
    const startUrl = location.href;
    const guardKey = getGuardKey(X_GUARD_PREFIX) + ':v2';
    const startedAt = Date.now();
    const STABLE_MS = 1000;
    const RETRY_MS = 5000;
    const MAX_CLICKS = 5;
    const TIMEOUT_MS = 90000;
    let stopped = false;
    let attempts = 0;
    let clickedAt = 0;
    let candidate = null;
    let candidateSince = Date.now();
    let timer;
    state.guardKey = guardKey;
    state.phase = `${label}:waiting`;

    const onPageHide = () => {
      // Unloading alone is not proof of authorization (refresh/close also unload).
      stop();
    };
    function stop() {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener('pagehide', onPageHide);
      state.observerActive = false;
    }
    function markTransition() {
      // Only a same-document departure from this OAuth route is observable here.
      // Full navigation destroys this script; do not create a speculative guard.
      if (location.pathname !== '/i/oauth2/authorize') {
        try { sessionStorage.setItem(guardKey, Date.now().toString()); } catch (_) {}
        state.phase = `${label}:left_authorize_page`;
      } else {
        state.phase = `${label}:request_changed`;
      }
      stop();
    }
    function findButton() {
      const els = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]'));
      state.lastCandidateCount = els.length;
      // Exact labels only: do not click Cancel or similarly worded help controls.
      for (const text of X_TEXT_MATCHERS) {
        const matches = els.filter((item) => {
          const name = normalizeText(item.innerText || item.value ||
            item.getAttribute('aria-label') || item.textContent || '');
          return name === text &&
            item.isConnected && getElementIssues(item).length === 0 &&
            !item.closest('[inert], [aria-disabled="true"], [disabled]') &&
            window.getComputedStyle(item).pointerEvents !== 'none';
        });
        if (matches.length === 1) return matches[0];
        if (matches.length > 1) return null;
      }
      return null;
    }
    function tick() {
      if (stopped) return;
      try {
        if (location.href !== startUrl) {
          if (attempts > 0) markTransition();
          else stop();
          return;
        }
        const now = Date.now();
        if (now - startedAt >= TIMEOUT_MS) {
          state.phase = `${label}:timeout`;
          warn(`${label}: readiness/navigation timeout; stopped.`);
          stop();
          return;
        }
        if (clickedAt && now - clickedAt < RETRY_MS) return;
        if (attempts >= MAX_CLICKS) {
          state.phase = `${label}:max_attempts`;
          warn(`${label}: no confirmed transition after ${attempts} clicks.`);
          stop();
          return;
        }
        const el = findButton();
        if (el !== candidate) {
          candidate = el;
          candidateSince = now;
        }
        if (!el || document.readyState === 'loading') {
          state.phase = `${label}:waiting_button`;
          return;
        }
        // Background X requests and unrelated DOM updates must not block approval.
        // The same enabled and visible target must persist for one second.
        state.phase = `${label}:button_found`;
        if (now - candidateSince < STABLE_MS) return;
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const rect = el.getBoundingClientRect();
        const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (!top || !(top === el || el.contains(top))) return;
        if (!el.isConnected || getElementIssues(el).length) return;
        attempts += 1;
        state.attempts = attempts;
        clickedAt = now;
        state.phase = `${label}:awaiting_transition`;
        // No success guard before clicking. A dispatched event isn't acceptance.
        el.click();
        info(`${label}: click #${attempts}; waiting for navigation.`);
      } catch (e) {
        state.lastError = e.message || String(e);
        warn(`${label}:`, state.lastError);
      }
    }
    state.observerActive = true;
    xOAuthController = { stop };
    window.addEventListener('pagehide', onPageHide);
    timer = setInterval(tick, 250);
    tick();
  }

  // ==============================
  // Phase: api.x.com OAuth (legacy)
  // ==============================
  function runXApiOAuthPhase() {
    const label = 'X_API_OAUTH';
    state.phase = `${label}:init`;

    const guardKey = `${X_API_ALLOW_GUARD_PREFIX}${location.href}`;
    state.guardKey = guardKey;

    const isAllowedValue = (value) => {
      const s = normalizeText(value || '');
      return s.includes('連携アプリを認証') || s.includes('Authorize app');
    };

    const isAllowedText = (text) => {
      const s = normalizeText(text || '');
      return s.includes('Authorize app') || s.includes('連携アプリを認証');
    };

    const findFn = () => {
      const byId = document.querySelector('#allow');
      if (byId) {
        state.lastCandidateCount = 1;
        const issues = getElementIssues(byId);
        if (issues.length === 0) return byId;
        if (DEBUG) log(`${label}: #allow skipped`, elementInfo(byId, issues));
      }

      const inputCandidates = Array.from(document.querySelectorAll('input[type="submit"]'));
      const matchedInput = inputCandidates.find((el) => {
        const issues = getElementIssues(el);
        if (issues.length > 0) return false;
        return isAllowedValue(el.value);
      });
      if (matchedInput) {
        state.lastCandidateCount = inputCandidates.length;
        return matchedInput;
      }

      const buttonLike = Array.from(document.querySelectorAll('button, a, div[role="button"], a[role="button"]'));
      const matchedButtonLike = buttonLike.find((el) => {
        const issues = getElementIssues(el);
        if (issues.length > 0) return false;
        return isAllowedText(el.innerText || el.textContent || '');
      });

      state.lastCandidateCount = 1 + inputCandidates.length + buttonLike.length;
      if (matchedButtonLike) return matchedButtonLike;

      if (DEBUG) {
        const dumpList = byId
          ? [byId].concat(inputCandidates).concat(buttonLike)
          : inputCandidates.concat(buttonLike);
        dumpCandidates(label, dumpList, MAX_DUMP_CANDIDATES, (el) => {
          const issues = getElementIssues(el);
          const infoObj = elementInfo(el, issues);
          if (el.tagName === 'INPUT') {
            infoObj.value = truncateText(el.value || '', 50);
          }
          return infoObj;
        });
      } else {
        info(`${label}: no target found.`);
      }

      return null;
    };

    const found = findFn();
    if (found) {
      scheduleAutoClickFixed({
        label,
        findFn,
        delayMs: X_FIXED_DELAY_MS,
        guardKey
      });
      return;
    }

    startObserver({
      label,
      findFn,
      timeoutMs: OBSERVER_TIMEOUT_MS,
      onFound: () => {
        scheduleAutoClickFixed({
          label,
          findFn,
          delayMs: X_FIXED_DELAY_MS,
          guardKey
        });
      }
    });
  }

  // ==============================
  // Phase: Social Camp Lottery Redirect
  // ==============================
  function runSocialCampLotteryRedirectPhase() {
    const label = 'SOCIAL_CAMP_LOTTERY_REDIRECT';
    state.phase = `${label}:init`;

    const currentUrl = location.href;
    const normalizedPath = normalizePathname(location.pathname);
    const guardKey = `${SC_REDIRECT_GUARD_PREFIX}${location.pathname}${location.search}`;
    state.guardKey = guardKey;

    // Avoid derived paths like /lose/lottery as well
    if (normalizedPath.includes('/lottery')) {
      log(`${label}: skip (already /lottery)`, { currentUrl, normalizedPath });
      return;
    }

    const segments = normalizedPath.split('/').filter(Boolean);
    if (segments[0] === 'user') {
      log(`${label}: skip (/user/* excluded)`, { currentUrl, normalizedPath, segments });
      return;
    }

    if (!SC_BASE_PATH_RE.test(location.pathname)) {
      log(`${label}: skip (not exact /{seg1}/{seg2})`, { currentUrl, normalizedPath, segments });
      return;
    }

    if (sessionStorage.getItem(guardKey)) {
      log(`${label}: skip (guard hit)`, { currentUrl, guardKey });
      return;
    }

    const newPath = `${normalizedPath}/lottery`;
    const suffix = SC_REDIRECT_KEEP_QUERY_HASH ? `${location.search}${location.hash}` : '';
    const newUrl = `${location.origin}${newPath}${suffix}`;

    log(`${label}: redirect`, {
      currentUrl,
      normalizedPath,
      newUrl
    });

    sessionStorage.setItem(guardKey, Date.now().toString());
    state.phase = `${label}:redirect`;
    if (SC_REDIRECT_USE_REPLACE) {
      location.replace(newUrl);
    } else {
      location.assign(newUrl);
    }
  }

  // ==============================
  // Phase: Rakusta
  // ==============================
  function findRakustaLoadingTarget() {
    const clickableSelector = 'a, button, [role="button"]';
    const clickable = Array.from(document.querySelectorAll(clickableSelector));

    const collectByPhrases = (phrases) => {
      const fromSpan = Array.from(document.querySelectorAll('span'))
        .map((span) => {
          const text = normalizeText(span.innerText || span.textContent || '');
          if (!phrases.some((p) => text.includes(p))) return null;
          return span.closest(clickableSelector);
        })
        .filter(Boolean);

      const fromClickable = clickable.filter((el) => {
        const text = normalizeText(el.innerText || el.textContent || '');
        return phrases.some((p) => text.includes(p));
      });

      const merged = Array.from(new Set(fromSpan.concat(fromClickable)));
      const filtered = merged
        .filter((el) => !el.closest('footer'))
        .filter((el) => getElementIssues(el).length === 0);

      const mainFiltered = filtered.filter((el) => !!el.closest('main'));
      return mainFiltered.length > 0 ? mainFiltered : filtered;
    };

    const primaryCandidates = collectByPhrases(['抽選結果を見る']);
    if (primaryCandidates.length === 1) {
      return { target: primaryCandidates[0], mode: 'primary', candidates: primaryCandidates };
    }
    if (primaryCandidates.length > 1) {
      return { target: null, mode: 'ambiguous', candidates: primaryCandidates };
    }

    const fallbackCandidates = collectByPhrases(['結果を見る', '結果を確認する']);
    if (fallbackCandidates.length === 1) {
      return { target: fallbackCandidates[0], mode: 'fallback', candidates: fallbackCandidates };
    }
    if (fallbackCandidates.length > 1) {
      return { target: null, mode: 'ambiguous', candidates: fallbackCandidates };
    }

    return { target: null, mode: 'none', candidates: [] };
  }

  function runRakustaLoadingPhase() {
    const label = 'RAKUSTA_LOADING';
    state.phase = `${label}:init`;

    const phaseUrl = `${location.pathname}${location.search}`;
    const guardKey = `${RAKUSTA_LOADING_GUARD_PREFIX}${location.pathname}${location.search}`;
    state.guardKey = guardKey;
    if (sessionStorage.getItem(guardKey)) {
      log(`${label}: guard skip`);
      return;
    }

    let ambiguousLogged = false;

    const findFn = () => {
      if (`${location.pathname}${location.search}` !== phaseUrl) return null;

      const result = findRakustaLoadingTarget();
      state.lastCandidateCount = (result.candidates || []).length;

      if (result.mode === 'ambiguous') {
        if (!ambiguousLogged) {
          const snippets = (result.candidates || []).slice(0, 5).map((el) =>
            truncateText(normalizeText(el.innerText || el.textContent || ''), 20)
          );
          log(`${label}: multiple candidates found. suppress auto click for safety`, {
            count: result.candidates.length,
            snippets
          });
          ambiguousLogged = true;
        }
        return null;
      }
      ambiguousLogged = false;
      return result.target;
    };

    const scheduleClick = () => {
      if (sessionStorage.getItem(guardKey)) {
        log(`${label}: guard skip`);
        return;
      }

      const found = findFn();
      if (!found) {
        info(`${label}: target not found at scheduling time`);
        return;
      }

      const waitMs = Math.floor(Math.random() * 1001) + 500; // 500-1500ms
      log(`${label}: target found. scheduling click`, { waitMs });
      setTimeout(() => {
        const el = findFn();
        if (!el) {
          info(`${label}: target disappeared before click.`);
          return;
        }

        sessionStorage.setItem(guardKey, Date.now().toString());
        state.phase = `${label}:click`;
        clickWithFallback(el).then((ok) => {
          const text = truncateText(normalizeText(el.innerText || el.textContent || ''), 20);
          log(`${label}: click attempted`, { success: ok, tagName: el.tagName, text });
          state.phase = `${label}:done`;
        });
      }, waitMs);
    };

    const initial = findFn();
    if (initial) {
      scheduleClick();
      return;
    }

    startObserver({
      label,
      findFn,
      timeoutMs: OBSERVER_TIMEOUT_MS,
      onFound: () => {
        scheduleClick();
      }
    });
  }

  function findRakustaLinkTarget() {
    const clickableSelector = 'a, button, [role="button"]';
    const clickable = Array.from(document.querySelectorAll(clickableSelector));

    const fromSpan = Array.from(document.querySelectorAll('span'))
      .map((span) => {
        const text = normalizeText(span.innerText || span.textContent || '');
        if (!text.includes('リンクを開く')) return null;
        return span.closest(clickableSelector);
      })
      .filter(Boolean);

    const fromClickable = clickable.filter((el) => {
      const text = normalizeText(el.innerText || el.textContent || '');
      return text.includes('リンクを開く');
    });

    const merged = Array.from(new Set(fromSpan.concat(fromClickable)));
    const filtered = merged
      .filter((el) => !el.closest('footer'))
      .filter((el) => getElementIssues(el).length === 0);

    const mainFiltered = filtered.filter((el) => !!el.closest('main'));
    const candidates = mainFiltered.length > 0 ? mainFiltered : filtered;

    if (candidates.length === 1) return { target: candidates[0], mode: 'single', candidates };
    if (candidates.length > 1) return { target: null, mode: 'ambiguous', candidates };
    return { target: null, mode: 'none', candidates: [] };
  }

  function runRakustaPhase() {
    const label = 'RAKUSTA';
    state.phase = `${label}:init`;

    const phaseUrl = `${location.pathname}${location.search}`;
    const guardKey = getGuardKey(RAKUSTA_GUARD_PREFIX);
    const linkGuardKey = `${RAKUSTA_LINK_GUARD_PREFIX}${location.pathname}${location.search}`;
    state.guardKey = guardKey;

    // The link guard lives in localStorage (not sessionStorage) so a
    // campaign whose link was already opened does not repeat the link
    // step in every new tab; new tabs go straight to the lottery entry.
    const getLinkGuard = () => {
      try {
        return localStorage.getItem(linkGuardKey) || sessionStorage.getItem(linkGuardKey);
      } catch (e) {
        return sessionStorage.getItem(linkGuardKey);
      }
    };
    const setLinkGuard = () => {
      try { localStorage.setItem(linkGuardKey, Date.now().toString()); } catch (e) {}
      try { sessionStorage.setItem(linkGuardKey, Date.now().toString()); } catch (e) {}
    };
    // NOTE: no early return on the entry guard here. The "リンクを開く"
    // step must still run on pages where the lottery entry was already
    // clicked (e.g. by an older script version). The entry guard is
    // enforced inside findAction/scheduleClick for entry clicks only.

    let ambiguousLogged = false;
    let linkAmbiguousLogged = false;

    const classifyRakustaEntryText = (text) => {
      if (!text) return null;
      if (text.includes('抽選結果を見る')) return null;
      if (text.includes('抽選に参加する')) return 'participate_text';
      if (text.includes('結果を確認する')) return 'confirm_result';
      if (/で参加する$/.test(text)) return 'username_join';
      return null;
    };

    const findEntryResult = () => {
      const clickableSelector = 'a, button, [role="button"]';
      const clickable = Array.from(document.querySelectorAll(clickableSelector));

      const fromSpan = Array.from(document.querySelectorAll('span'))
        .map((span) => {
          const text = normalizeText(span.innerText || span.textContent || '');
          const matchType = classifyRakustaEntryText(text);
          if (!matchType) return null;
          const target = span.closest(clickableSelector);
          if (!target) return null;
          return { target, matchType };
        })
        .filter(Boolean);

      const fromClickable = clickable
        .map((el) => {
          const text = normalizeText(el.innerText || el.textContent || '');
          const matchType = classifyRakustaEntryText(text);
          if (!matchType) return null;
          return { target: el, matchType };
        })
        .filter(Boolean);

      const merged = Array.from(new Map(fromSpan.concat(fromClickable).map((x) => [x.target, x])).values());
      const filtered = merged.filter(({ target }) => {
        if (target.closest('footer')) return false;
        const issues = getElementIssues(target);
        return issues.length === 0;
      });

      state.lastCandidateCount = filtered.length;
      if (filtered.length === 1) return { target: filtered[0].target, matchType: filtered[0].matchType, mode: 'single' };
      if (filtered.length > 1) return { target: null, matchType: null, mode: 'ambiguous', candidates: filtered };
      return { target: null, matchType: null, mode: 'none', candidates: filtered };
    };

    // User rule (2027-01-02): when the page has a "リンクを開く" step,
    // click it BEFORE the lottery entry. Clicking it copies the target
    // URL to the clipboard; the script then opens that copied URL as-is.
    const findAction = () => {
      if (!getLinkGuard()) {
        const linkResult = findRakustaLinkTarget();
        if (linkResult.mode === 'ambiguous') {
          if (!linkAmbiguousLogged) {
            const snippets = (linkResult.candidates || []).slice(0, 5).map((el) =>
              truncateText(normalizeText(el.innerText || el.textContent || ''), 20)
            );
            log(`${label}: multiple "リンクを開く" candidates found. suppress auto click for safety`, {
              count: linkResult.candidates.length,
              snippets
            });
            linkAmbiguousLogged = true;
          }
          return { target: null, kind: null, mode: 'ambiguous_link', candidates: [] };
        }
        linkAmbiguousLogged = false;
        if (linkResult.target) {
          state.lastCandidateCount = 1;
          return { target: linkResult.target, kind: 'link', mode: 'single', candidates: linkResult.candidates };
        }
      }

      if (sessionStorage.getItem(guardKey)) {
        log(`${label}: guard skip (entry already clicked)`);
        return { target: null, kind: null, mode: 'guarded', candidates: [] };
      }

      const entry = findEntryResult();
      if (!entry.target) return entry;
      return { target: entry.target, kind: 'entry', matchType: entry.matchType, mode: entry.mode, candidates: entry.candidates };
    };

    const findFn = () => {
      // This observer can survive a client-side transition to /loading.
      // Leave result-button handling to runRakustaLoadingPhase in that case.
      if (`${location.pathname}${location.search}` !== phaseUrl) return null;

      const result = findAction();
      if (result.mode === 'ambiguous_link') return null;
      if (result.mode === 'guarded') return null;
      if (result.mode === 'ambiguous') {
        if (!ambiguousLogged) {
          const snippets = (result.candidates || []).slice(0, 5).map(({ target }) =>
            truncateText(normalizeText(target.innerText || target.textContent || ''), 20)
          );
          log(`${label}: multiple candidates found. suppress auto click for safety`, {
            count: result.candidates.length,
            snippets
          });
          ambiguousLogged = true;
        }
        return null;
      }
      ambiguousLogged = false;

      if (!result.target) {
        if (DEBUG) {
          const candidates = Array.from(document.querySelectorAll('a, button, [role="button"]'));
          dumpCandidates(label, candidates, MAX_DUMP_CANDIDATES, (el) => {
            const text = normalizeText(el.innerText || el.textContent || '');
            const issues = getElementIssues(el);
            if (el.closest('footer')) issues.push('in_footer');
            if (!classifyRakustaEntryText(text)) issues.push('text_mismatch');
            return elementInfo(el, issues);
          });
        } else {
          info(`${label}: no target found.`);
        }
      }

      return result.target;
    };

    const readClipboardText = async () => {
      try {
        return await navigator.clipboard.readText();
      } catch (e) {
        return null;
      }
    };

    // Returns true when navigation to the copied URL was started.
    const openCopiedUrlAfterLink = async (baseline) => {
      await new Promise((resolve) => setTimeout(resolve, RAKUSTA_LINK_OPEN_DELAY_MS));

      // Start reading immediately (0s fixed wait). The site's copy can
      // land a moment after the click, and a failed copy would leave a
      // stale URL in the clipboard. Poll until the clipboard holds a
      // URL whose text differs from the pre-click content.
      for (let i = 0; i < RAKUSTA_LINK_CLIPBOARD_MAX_RETRIES; i++) {
        if (`${location.pathname}${location.search}` !== phaseUrl) {
          info(`${label}: route changed after link click. skip opening copied URL.`);
          return true;
        }

        const text = await readClipboardText();
        if (text) {
          const match = text.match(/https?:\/\/[^\s]+/);
          if (match && text !== baseline) {
            info(`${label}: opening copied URL`, { url: match[0] });
            state.phase = `${label}:link_open_url`;
            location.assign(match[0]);
            return true;
          }
        }

        await new Promise((resolve) => setTimeout(resolve, RAKUSTA_LINK_CLIPBOARD_RETRY_MS));
      }

      warn(`${label}: clipboard did not change to a new URL after link click. skip opening.`);
      state.phase = `${label}:link_no_url`;
      return false;
    };

    const scheduleClick = () => {
      const found = findFn();
      if (!found) {
        info(`${label}: target not found at scheduling time`);
        return;
      }

      log(`${label}: scheduling fixed click after ${RAKUSTA_DELAY_MS}ms`);
      setTimeout(() => {
        if (`${location.pathname}${location.search}` !== phaseUrl) {
          info(`${label}: route changed before click.`);
          return;
        }

        const result = findAction();
        if (!result.target) {
          info(`${label}: target disappeared before click.`);
          return;
        }

        if (result.kind === 'link') {
          setLinkGuard();
          state.phase = `${label}:link_click`;
          readClipboardText().then((baseline) => {
            clickWithFallback(result.target).then(async (ok) => {
              info(`${label}: "リンクを開く" clicked first. success=${ok}`);
              state.phase = `${label}:link_done`;
              const navigated = ok ? await openCopiedUrlAfterLink(baseline) : false;
              if (!navigated) {
                // Still on the campaign page (the copied URL could not
                // be opened): continue with the lottery entry instead
                // of stalling here.
                info(`${label}: continuing to lottery entry on the same page.`);
                scheduleClick();
              }
            });
          });
          return;
        }

        sessionStorage.setItem(guardKey, Date.now().toString());
        state.phase = `${label}:click`;
        clickWithFallback(result.target).then((ok) => {
          if (result.matchType === 'participate_text') {
            log(`${label}: matched by "抽選に参加する"`);
          } else if (result.matchType === 'username_join') {
            log(`${label}: matched by "/で参加する$/"`);
          } else if (result.matchType === 'confirm_result') {
            log(`${label}: matched by "結果を確認する"`);
          }
          info(`${label}: click attempted. success=${ok}`);
          state.phase = `${label}:done`;
        });
      }, RAKUSTA_DELAY_MS);
    };

    const found = findFn();
    if (found) {
      scheduleClick();
      return;
    }

    startObserver({
      label,
      findFn,
      timeoutMs: OBSERVER_TIMEOUT_MS,
      onFound: () => {
        scheduleClick();
      }
    });
  }

  function installRakustaRouteWatcher() {
    if (location.host !== 'x.rakusta.net') return;

    let lastUrl = location.href;
    setInterval(() => {
      const currentUrl = location.href;
      if (currentUrl === lastUrl) return;

      const previousUrl = lastUrl;
      lastUrl = currentUrl;
      log('RAKUSTA: client-side URL change detected', { previousUrl, currentUrl });

      // Rakusta changes campaign phases without reloading the document.
      // Re-run routing so /loading gets its dedicated result-button observer.
      main(false);
    }, RAKUSTA_ROUTE_POLL_MS);
  }

  // ==============================
  // Phase: BBF Auto Scroll + Draw
  // ==============================
  function runBbfAutoScroll() {
    const label = 'BBF_AUTOSCROLL';
    const guardKey = getGuardKey(BBF_AUTOSCROLL_GUARD_PREFIX);
    const startUrl = location.href;

    if (sessionStorage.getItem(guardKey)) {
      log(`${label}: skip (guard hit)`);
      return;
    }

    const doScroll = () => {
      if (location.href !== startUrl || !document.body) return;
      log(`${label}: start`);
      window.scrollTo(0, document.body.scrollHeight);
      setTimeout(() => {
        if (location.href !== startUrl || !document.body) return;
        window.scrollTo(0, document.body.scrollHeight);
        sessionStorage.setItem(guardKey, '1');
        log(`${label}: done`);
      }, 500);
    };

    if (document.readyState === 'complete') {
      doScroll();
      return;
    }

    window.addEventListener('load', doScroll, { once: true });
  }

  let bbfDrawController = null;
  function runBbfDrawPhase() {
    if (bbfDrawController) bbfDrawController.stop();
    const label = 'BBF_DRAW';
    const startUrl = location.href;
    const guardKey = getGuardKey(BBF_DRAW_GUARD_PREFIX);
    const startedAt = Date.now();
    let candidate = null;
    let candidateSince = startedAt;
    let timer;
    let stopped = false;
    let lastLogPhase = '';

    state.phase = `${label}:waiting_button`;
    state.guardKey = guardKey;

    function stop() {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener('pagehide', stop);
      state.observerActive = false;
    }

    function reportPhase(phase, message) {
      state.phase = `${label}:${phase}`;
      if (lastLogPhase === phase) return;
      lastLogPhase = phase;
      log(`${label}: ${message}`);
    }

    function findButton() {
      const named = Array.from(document.querySelectorAll('div.button-block__button'))
        .filter((el) => {
          const name = normalizeText(el.innerText || el.textContent || '').replace(/\s+/g, '');
          return name === '抽選はこちら！' || name === '抽選はこちら!';
        });
      const matches = named.filter((el) =>
        el.isConnected && getElementIssues(el).length === 0 &&
        // ShuttleRock renders enabled DIV wrappers as disabled="false".
        // Ignore that custom false marker, while still honoring actual native
        // disabled controls, inert ancestors, ARIA disabled and other markers.
        !el.closest('[inert], [aria-disabled="true"], :disabled, [disabled]:not(div[disabled="false" i])') &&
        window.getComputedStyle(el).pointerEvents !== 'none');
      state.lastCandidateCount = matches.length;
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) reportPhase('ambiguous', '複数の抽選ボタンが見つかったため待機');
      else if (named.length) reportPhase('unavailable', '抽選ボタンを検出したが、非表示または操作不可');
      else reportPhase('waiting_button', '抽選ボタンの表示を待機');
      return null;
    }

    function hasBlockingModal(el) {
      return Array.from(document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"]'))
        .some((modal) => !modal.contains(el) && getElementIssues(modal).length === 0);
    }

    function tick() {
      if (stopped) return;
      try {
        if (location.href !== startUrl) {
          state.phase = `${label}:route_changed`;
          stop();
          return;
        }
        if (sessionStorage.getItem(guardKey)) {
          reportPhase('guarded', 'このURLでは抽選クリック済み。重複防止のため停止');
          stop();
          return;
        }
        const now = Date.now();
        if (now - startedAt >= OBSERVER_TIMEOUT_MS) {
          state.phase = `${label}:timeout`;
          info(`${label}: no unique enabled draw button found.`);
          stop();
          return;
        }
        const el = findButton();
        if (el !== candidate) {
          candidate = el;
          candidateSince = now;
        }
        if (!el) return;
        // Keep ordinary scrolling independent from activation. The actual DIV
        // accepts HTMLElement.click() even when its center is not hit-testable.
        // Never perform a click behind a visible modal or on a disabled target.
        if (hasBlockingModal(el)) {
          reportPhase('modal_open', 'モーダルが閉じるまで待機');
          candidateSince = now;
          return;
        }
        reportPhase('button_found', '抽選ボタンを検出。1秒後に直接click()');
        if (now - candidateSince < BBF_DRAW_DELAY_MS) return;
        if (findButton() !== el || hasBlockingModal(el)) return;
        // Set the dedicated draw guard first; do not enter the same draw repeatedly.
        sessionStorage.setItem(guardKey, Date.now().toString());
        state.phase = `${label}:click`;
        state.attempts = 1;
        state.lastFoundLabel = normalizeText(el.innerText || el.textContent || '');
        try {
          el.click();
          state.phase = `${label}:done`;
          info(`${label}: click dispatched (抽選はこちら！).`);
        } catch (e) {
          sessionStorage.removeItem(guardKey);
          throw e;
        } finally {
          stop();
        }
      } catch (e) {
        state.phase = `${label}:error`;
        state.lastError = e.message || String(e);
        warn(`${label}:`, state.lastError);
        stop();
      }
    }

    bbfDrawController = { stop };
    state.observerActive = true;
    window.addEventListener('pagehide', stop);
    timer = setInterval(tick, BBF_DRAW_POLL_MS);
    tick();
  }

  function installBbfRouteWatcher() {
    if (location.host !== 'bbf.shuttlerock.com') return;
    let previousUrl = location.href;
    setInterval(() => {
      if (location.href === previousUrl) return;
      previousUrl = location.href;
      main(false);
    }, BBF_DRAW_POLL_MS);
  }

  // ==============================
  // Manual debug helpers
  // ==============================
  window.tmAutoClickStatus = function tmAutoClickStatus() {
    return {
      phase: state.phase,
      attempts: state.attempts,
      guardKey: state.guardKey,
      guardHit: state.guardKey ? !!sessionStorage.getItem(state.guardKey) : false,
      lastCandidateCount: state.lastCandidateCount,
      observerActive: state.observerActive,
      lastError: state.lastError
    };
  };

  window.tmAutoClickRun = function tmAutoClickRun(options = {}) {
    const { force = false } = options;
    if (state.guardKey && sessionStorage.getItem(state.guardKey) && !force) {
      info('tmAutoClickRun: guarded. use {force:true} to bypass when DEBUG=true');
      return;
    }
    if (force && !DEBUG) {
      info('tmAutoClickRun: force ignored because DEBUG=false');
      return;
    }

    info('tmAutoClickRun: manual trigger');
    main(true);
  };

  window.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.key.toLowerCase() === 'j') {
      window.tmAutoClickRun({ force: DEBUG });
    }
  });

  // ==============================
  // Main
  // ==============================
  function main(isManual = false) {
    try {
      state.phase = 'main';
      state.attempts = 0;
      state.lastError = null;
      state.lastCandidateCount = 0;

      const host = location.host;

      if (host === 'gcp.giftee.biz') {
        runGcpPhase();
        runGcpResultPhase();
        return;
      }

      if (host === 'x.com') {
        const okPath = location.pathname === '/i/oauth2/authorize';
        const hasClientId = new URLSearchParams(location.search).has('client_id');
        if (okPath && hasClientId) {
          runXOAuthPhase();
        } else {
          log('X: path or client_id not matched, skip.');
        }
        return;
      }

      if (host === 'api.x.com') {
        const okPath = location.pathname === '/oauth/authorize';
        const hasOauthToken = new URLSearchParams(location.search).has('oauth_token');
        if (okPath && hasOauthToken) {
          runXApiOAuthPhase();
        } else {
          log('X API: path or oauth_token not matched, skip.');
        }
        return;
      }

      if (host === 'present.social-camp.com') {
        runSocialCampLotteryRedirectPhase();
        return;
      }

      if (host === 'bbf.shuttlerock.com') {
        runBbfAutoScroll();
        runBbfDrawPhase();
        return;
      }

      if (host === 'x.rakusta.net') {
        const normalizedPath = normalizePathname(location.pathname);
        const isCampaignPath = normalizedPath.startsWith(RAKUSTA_PATH_PREFIX);
        const isLoadingPath = normalizedPath.endsWith('/loading');
        if (isCampaignPath && isLoadingPath) {
          runRakustaLoadingPhase();
        } else if (isCampaignPath) {
          runRakustaPhase();
        } else {
          log('RAKUSTA: not /campaign/* path, skip.');
        }
        return;
      }

      log('No matching host. skip.');
    } catch (e) {
      state.lastError = e;
      if (DEBUG) {
        err('Unhandled error:', e, e.stack);
      } else {
        err('Unhandled error:', e.message || e);
      }
    } finally {
      if (isManual) {
        log('Manual run completed.');
      }
    }
  }

  installRakustaRouteWatcher();
  installBbfRouteWatcher();
  if (location.host === 'x.com') {
    let previousXUrl = location.href;
    setInterval(() => {
      if (location.href === previousXUrl) return;
      previousXUrl = location.href;
      if (xOAuthController) xOAuthController.stop();
      if (location.pathname === '/i/oauth2/authorize' &&
          new URLSearchParams(location.search).has('client_id')) runXOAuthPhase();
    }, 250);
  }
  main(false);
})();

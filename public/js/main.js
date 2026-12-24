'use strict';
/**
 * Global UI helpers for the public site:
 *  - page load progress bar (blueprint ruler style)
 *  - scroll progress bar (top of the page)
 *  - back-to-top button
 *  - one-shot typewriter effect for the homepage tagline
 * All features are progressive enhancements: they no-op when their elements
 * are missing, and animation is skipped under prefers-reduced-motion.
 */
(function () {
  var reducedMotion = window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  var docEl = document.documentElement;

  /* ── Theme switching (blueprint ↔ paper) ──
     The head script already applied the saved theme before first paint;
     this keeps the button label, <meta theme-color> and the highlight.js
     stylesheet (dark for blueprint, light for paper) in sync. */
  (function initTheme() {
    var btn = document.getElementById('themeToggle');
    if (!btn) return;
    var label = btn.querySelector('.theme-toggle-text');

    function current() {
      return docEl.getAttribute('data-theme') === 'paper' ? 'paper' : 'blueprint';
    }

    function sync(theme) {
      var isPaper = theme === 'paper';
      docEl.setAttribute('data-theme', theme);

      var meta = document.getElementById('themeColor');
      if (meta) meta.setAttribute('content', isPaper ? '#f5f4f1' : '#0a1929');

      var light = document.getElementById('hljsLight');
      var dark = document.getElementById('hljsDark');
      if (light) light.disabled = !isPaper;
      if (dark) dark.disabled = isPaper;

      /* Mermaid diagrams and any other theme-aware widget listen for this. */
      window.dispatchEvent(new CustomEvent('fts:themechange', { detail: { theme: theme } }));

      if (label) label.textContent = isPaper ? '蓝图' : '纸墨';
      btn.setAttribute(
        'aria-label',
        '切换主题，当前' + (isPaper ? '纸墨' : '蓝图') + '主题'
      );
      btn.setAttribute('title', '切换到' + (isPaper ? '蓝图' : '纸墨') + '主题');
    }

    btn.addEventListener('click', function () {
      var next = current() === 'paper' ? 'blueprint' : 'paper';
      try {
        localStorage.setItem('fts-theme', next);
      } catch (e) {}
      sync(next);
    });

    // Keep multiple tabs in step.
    window.addEventListener('storage', function (e) {
      if (e.key !== 'fts-theme') return;
      sync(e.newValue === 'paper' ? 'paper' : 'blueprint');
    });

    sync(current());
  })();

  /* Arm the [data-reveal] system before the entrance starts: elements opt in
     via the attribute, and html.js-anim is what actually hides them, so
     no-JS / reduced-motion visitors never see a hidden page. Counters are
     primed to 0 here too — the splash or a page loader still covers them. */
  if (!reducedMotion) {
    docEl.classList.add('js-anim');
    var primedCounters = document.querySelectorAll('[data-countup]');
    for (var pi = 0; pi < primedCounters.length; pi++) primedCounters[pi].textContent = '0';
  }

  var _timers = [];

  function scrollTop() {
    return window.scrollY || docEl.scrollTop || 0;
  }

  /* ── Drum list (archive page) ── */
  var drumViewport = document.getElementById('drumViewport');
  if (drumViewport) {
    var drumTrack = document.getElementById('drumTrack');
    var drumItems = drumTrack ? drumTrack.querySelectorAll('.drum-item') : [];
    if (drumItems.length) {
      var drumItemHeight = 110;
      var drumIndex = 0;

      function getDrumVisibleCount() {
        return Math.max(1, Math.floor(drumViewport.clientHeight / drumItemHeight));
      }

      function updateDrum() {
        var visible = getDrumVisibleCount();
        var offset = drumIndex * drumItemHeight;
        var center = (drumViewport.clientHeight - drumItemHeight) / 2;
        drumTrack.style.transform = 'translateY(' + (center - offset) + 'px)';
        drumItems.forEach(function (item, i) {
          item.classList.toggle('active', i === drumIndex);
          item.setAttribute('aria-selected', i === drumIndex ? 'true' : 'false');
        });
      }

      function setDrumIndex(next) {
        next = Math.max(0, Math.min(drumItems.length - 1, next));
        if (next !== drumIndex) {
          drumIndex = next;
          updateDrum();
        }
      }

      drumViewport.addEventListener('wheel', function (e) {
        e.preventDefault();
        if (e.deltaY > 0) setDrumIndex(drumIndex + 1);
        if (e.deltaY < 0) setDrumIndex(drumIndex - 1);
      }, { passive: false });

      document.addEventListener('keydown', function (e) {
        if (document.activeElement !== drumViewport) return;
        if (e.key === 'ArrowDown') { e.preventDefault(); setDrumIndex(drumIndex + 1); }
        if (e.key === 'ArrowUp') { e.preventDefault(); setDrumIndex(drumIndex - 1); }
      });

      var touchStartY = 0;
      var touchOffset = 0;
      var isTouching = false;
      var suppressClick = false;
      var justSwiped = false;

      drumViewport.addEventListener('touchstart', function (e) {
        if (e.touches.length !== 1) return;
        touchStartY = e.touches[0].clientY;
        touchOffset = 0;
        isTouching = true;
        suppressClick = false;
        justSwiped = false;
      }, { passive: true });

      drumViewport.addEventListener('touchmove', function (e) {
        if (!isTouching || e.touches.length !== 1) return;
        e.preventDefault();
        var y = e.touches[0].clientY;
        var raw = y - touchStartY;

        if (!suppressClick && Math.abs(raw) > 8) {
          suppressClick = true;
        }

        var center = (drumViewport.clientHeight - drumItemHeight) / 2;
        var base = drumIndex * drumItemHeight;
        var pixelOffset = base + raw;
        var maxPixelOffset = Math.max(0, (drumItems.length - 1) * drumItemHeight);

        if (pixelOffset < 0) {
          var overTop = -pixelOffset;
          raw = raw * (1 - Math.min(0.75, overTop * 0.35 / drumItemHeight));
        } else if (pixelOffset > maxPixelOffset) {
          var overBottom = pixelOffset - maxPixelOffset;
          raw = raw * (1 - Math.min(0.75, overBottom * 0.35 / drumItemHeight));
        }

        touchOffset = raw;
        drumTrack.style.transform = 'translateY(' + (center - base + raw) + 'px)';
      }, { passive: false });

      drumViewport.addEventListener('touchend', function (e) {
        if (!isTouching) return;
        isTouching = false;

        if (suppressClick && Math.abs(touchOffset) > 8) {
          var rawStep = -touchOffset / drumItemHeight;
          var step = Math.round(rawStep);
          step = Math.max(-2, Math.min(2, step));
          setDrumIndex(drumIndex + step);
          justSwiped = true;
          setTimeout(function () { justSwiped = false; }, 400);
        }

        touchOffset = 0;
        suppressClick = false;
      }, { passive: true });

      drumViewport.addEventListener('click', function (e) {
        if (justSwiped) {
          justSwiped = false;
          return;
        }
        var item = e.target.closest('.drum-item');
        if (!item) return;
        var idx = parseInt(item.getAttribute('data-index'), 10);
        if (!isNaN(idx)) {
          drumIndex = idx;
          updateDrum();
        }
      });

      drumViewport.addEventListener('dblclick', function (e) {
        var item = e.target.closest('.drum-item');
        if (item) {
          e.preventDefault();
          window.location.href = item.getAttribute('href');
        }
      });

      updateDrum();
    }
  }

  /* ── Drawing loader (article transition) ── */
  var drawingLoader = document.getElementById('drawingLoader');
  var drawingBar = document.getElementById('drawingBar');
  var drawingPercent = document.getElementById('drawingPercent');
  var isArticlePage = !!drawingLoader;

  // Safety net: never let a loader cover the page longer than this,
  // even if window.load never fires (stalled subresource, throttled tab).
  var LOADER_FORCE_TIMEOUT = 8000;

  function runDrawingLoader(callback) {
    if (!drawingLoader) {
      if (callback) callback();
      return;
    }
    if (reducedMotion) {
      // Loader div ships with .active server-side; clean it up at once.
      drawingLoader.classList.remove('active');
      document.documentElement.classList.remove('drawer-ready');
      if (drawingLoader.parentNode) drawingLoader.parentNode.removeChild(drawingLoader);
      if (callback) callback();
      return;
    }
    drawingLoader.classList.add('active');
    var duration = 1000;
    var pauseRatio = 0.25 + Math.random() * 0.4;
    var pauseDuration = 160;
    var start = null;
    var pageLoaded = false;
    var finished = false;
    var loaderCompleted = false;
    var forceTimer = setTimeout(completeLoader, LOADER_FORCE_TIMEOUT);

    function completeLoader() {
      if (loaderCompleted) return;
      loaderCompleted = true;
      clearTimeout(forceTimer);

      if (drawingBar) drawingBar.style.width = '100%';
      if (drawingPercent) drawingPercent.textContent = '100%';
      setTimeout(function () {
        // The overlay fades out on its own (see .drawing-loader in the CSS).
        // 120ms into that fade the article starts to surface block by block,
        // so the two overlap instead of leaving an empty frame between them.
        drawingLoader.classList.remove('active');
        setTimeout(function () {
          document.documentElement.classList.remove('drawer-ready');
          startEntrance();
        }, 120);
        // Outlast the 0.45s fade before dropping the node.
        setTimeout(function () {
          if (drawingLoader.parentNode) drawingLoader.parentNode.removeChild(drawingLoader);
        }, 650);
        if (callback) callback();
      }, 200);
    }

    // 尽早监听页面加载，避免竞态条件
    function onPageLoad() {
      pageLoaded = true;
      window.removeEventListener('load', onPageLoad);
      if (finished) {
        completeLoader();
      }
    }
    
    // 如果页面已经加载完成，直接标记
    if (document.readyState === 'complete') {
      pageLoaded = true;
    } else {
      window.addEventListener('load', onPageLoad);
    }

    function finish() {
      if (finished) return;
      finished = true;

      if (pageLoaded) {
        completeLoader();
      } else {
        // 再次检查，防止 load 事件已在 finish 前触发但未处理
        if (document.readyState === 'complete') {
          completeLoader();
          return;
        }
        
        if (drawingBar) drawingBar.style.width = '99%';
        if (drawingPercent) drawingPercent.textContent = '99%';
      }
    }

    function tick(now) {
      if (!start) start = now;
      var elapsed = now - start;
      var ratio = Math.min(1, elapsed / duration);

      if (ratio < pauseRatio) {
        var eased = 1 - Math.pow(1 - ratio / pauseRatio, 3);
        var pct = Math.round(eased * pauseRatio * 100);
        if (drawingBar) drawingBar.style.width = pct + '%';
        if (drawingPercent) drawingPercent.textContent = pct + '%';
        requestAnimationFrame(tick);
      } else if (ratio < pauseRatio + pauseDuration / duration) {
        var pct = Math.round(pauseRatio * 100);
        if (drawingBar) drawingBar.style.width = pct + '%';
        if (drawingPercent) drawingPercent.textContent = pct + '%';
        requestAnimationFrame(tick);
      } else {
        var finishRatio = Math.min(1, (elapsed - pauseRatio * duration - pauseDuration) / (duration - pauseRatio * duration - pauseDuration));
        finishRatio = isNaN(finishRatio) ? 1 : finishRatio;
        var easedFinish = 1 - Math.pow(1 - finishRatio, 3);
        var finalPct = Math.round((pauseRatio + easedFinish * (1 - pauseRatio)) * 100);
        if (drawingBar) drawingBar.style.width = finalPct + '%';
        if (drawingPercent) drawingPercent.textContent = finalPct + '%';

        if (finishRatio < 1) {
          requestAnimationFrame(tick);
        } else {
          finish();
        }
      }
    }

    requestAnimationFrame(tick);
  }

  if (isArticlePage) {
    runDrawingLoader();
  }

  document.addEventListener('click', function (e) {
    var link = e.target.closest('a[href]');
    if (!link) return;
    var href = link.getAttribute('href');
    if (!href) return;
    if (href.indexOf('/post/') !== 0) return;
    if (link.target && link.target !== '_self') return;
    e.preventDefault();
    window.location.href = href;
  });

  /* ── Hover prefetch for article links ── */
  var prefetchTimer = null;
  function prefetchPost(href) {
    if (!href || href.indexOf('/post/') !== 0) return;
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(function () {
      fetch(href, { mode: 'no-cors' });
    }, 100);
  }
  document.addEventListener('mouseover', function (e) {
    var link = e.target.closest('a[href]');
    if (!link) return;
    var href = link.getAttribute('href');
    if (link.target && link.target !== '_self') return;
    prefetchPost(href);
  });
  document.addEventListener('mouseout', function (e) {
    var link = e.target.closest('a[href]');
    if (!link) return;
    if (prefetchTimer) {
      clearTimeout(prefetchTimer);
      prefetchTimer = null;
    }
  });

  /* ── Card double-click navigation (goes through prefetch, same as links) ── */
  document.addEventListener('dblclick', function (e) {
    var card = e.target.closest('[data-post-href]');
    if (!card) return;
    var href = card.getAttribute('data-post-href');
    if (!href || href.indexOf('/post/') !== 0) return;
    // Skip if the double-click landed on an interactive element (link/button).
    if (e.target.closest('a[href], button')) return;
    prefetchPost(href);
    window.location.href = href;
  });

  /* ── Search form loading state ── */
  var searchForms = document.querySelectorAll('.search-form, .hero-search');
  searchForms.forEach(function (form) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      form.classList.add('loading');
      setTimeout(function () {
        form.submit();
      }, 200);
    });
  });
  /* A page-level loader still covering the viewport. Its own code calls
     startEntrance() when it clears. */
  var PAGE_LOADER_SELECTOR =
    '.error-loader.active, .tags-loader.active, .admin-loader.active,' +
    ' .api-loader.active, .search-page-loader.active, .drawing-loader.active';

  var splash = document.getElementById('pageSplash');
  if (!splash) {
    // No splash on this page. Pages with a page-level loader (tags / search /
    // 404 / admin / api) keep the viewport covered for ~800ms — their loader
    // calls startEntrance() when it clears, so the entrance is not hidden.
    if (!document.querySelector(PAGE_LOADER_SELECTOR)) startEntrance();
  } else if (reducedMotion) {
    splash.classList.add('done');
    startEntrance();
  } else {
    var bar = document.getElementById('splashBar');
    var percentEl = document.getElementById('splashPercent');
    var stamp = splash.querySelector('.page-splash-stamp');

    document.body.classList.add('page-splash-active');
    splash.classList.add('stamp-visible');

    var duration = 1000;
    var pauseRatio = 0.3 + Math.random() * 0.4;
    var pauseDuration = 180;
    var start = null;

    function tick(now) {
      if (!start) start = now;
      var elapsed = now - start;
      var ratio = Math.min(1, elapsed / duration);

      if (ratio < pauseRatio) {
        var eased = 1 - Math.pow(1 - ratio / pauseRatio, 3);
        var pct = Math.round(eased * pauseRatio * 100);
        if (bar) bar.style.transform = 'scaleX(' + (pct / 100) + ')';
        if (percentEl) percentEl.textContent = pct + '%';
        requestAnimationFrame(tick);
      } else if (ratio < pauseRatio + pauseDuration / duration) {
        var pct = Math.round(pauseRatio * 100);
        if (bar) bar.style.transform = 'scaleX(' + (pct / 100) + ')';
        if (percentEl) percentEl.textContent = pct + '%';
        requestAnimationFrame(tick);
      } else {
        var finish = Math.min(1, (elapsed - pauseRatio * duration - pauseDuration) / (duration - pauseRatio * duration - pauseDuration));
        finish = isNaN(finish) ? 1 : finish;
        var easedFinish = 1 - Math.pow(1 - finish, 3);
        var finalPct = Math.round((pauseRatio + easedFinish * (1 - pauseRatio)) * 100);
        if (bar) bar.style.transform = 'scaleX(' + (finalPct / 100) + ')';
        if (percentEl) percentEl.textContent = finalPct + '%';

        if (finish < 1) {
          requestAnimationFrame(tick);
        } else {
          window.scrollTo(0, 0);
          var revealSplash = function () {
            splash.classList.add('done');
            document.body.classList.remove('page-splash-active');
            document.body.classList.add('loaded');
            startEntrance();
            setTimeout(function () {
              if (splash.parentNode) splash.parentNode.removeChild(splash);
            }, 650);
          };
          // 字体分片已 preload。等它就绪再揭开 splash，避免正文先以系统
          // 字体出现、几百毫秒后再跳成自定义字体；最多等 600ms，绝不
          // 让字体拖住首屏。
          if (document.fonts && document.fonts.ready && window.Promise) {
            var revealed = false;
            var revealOnce = function () {
              if (revealed) return;
              revealed = true;
              setTimeout(revealSplash, 80);
            };
            setTimeout(revealOnce, 600);
            document.fonts.ready.then(revealOnce, revealOnce);
          } else {
            setTimeout(revealSplash, 80);
          }
        }
      }
    }

    if (document.readyState === 'complete' || document.readyState === 'interactive') {
      setTimeout(function () { requestAnimationFrame(tick); }, 30);
    } else {
      window.addEventListener('DOMContentLoaded', function () {
        setTimeout(function () { requestAnimationFrame(tick); }, 30);
      });
    }
  }

  /* ── Scroll progress bar ── */
  var progress = document.getElementById('scrollProgress');
  if (progress) {
    var ticking = false;
    var updateProgress = function () {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function () {
        var scrollable = docEl.scrollHeight - docEl.clientHeight;
        var ratio = scrollable > 0 ? scrollTop() / scrollable : 0;
        progress.style.transform = 'scaleX(' + Math.min(1, Math.max(0, ratio)).toFixed(4) + ')';
        ticking = false;
      });
    };
    window.addEventListener('scroll', updateProgress, { passive: true });
    window.addEventListener('resize', updateProgress);
    updateProgress();
  }

  /* ── Back to top ── */
  var backToTop = document.getElementById('backToTop');
  if (backToTop) {
    var toggleButton = function () {
      backToTop.classList.toggle('visible', scrollTop() > 400);
    };
    window.addEventListener('scroll', toggleButton, { passive: true });
    backToTop.addEventListener('click', function () {
      window.scrollTo({ top: 0, behavior: reducedMotion ? 'auto' : 'smooth' });
    });
    toggleButton();
  }

  /* ── Typewriter effect (homepage tagline) ── */
  var typewriter = document.getElementById('typewriterLine');
  if (typewriter && !reducedMotion) {
    var text = typewriter.getAttribute('data-text') || typewriter.textContent || '';
    if (text) {
      var chars = Array.from(text);
      var index = 0;
      typewriter.textContent = '';
      var typeNext = function () {
        index += 1;
        typewriter.textContent = chars.slice(0, index).join('');
        if (index < chars.length) {
          var typeTimer = setTimeout(typeNext, 55 + Math.random() * 55);
          _timers.push(typeTimer);
        }
      };
      var typeTimer = setTimeout(typeNext, 350);
      _timers.push(typeTimer);
    }
  }

  /* ── Timer cleanup on unload ── */
  window.addEventListener('beforeunload', function () {
    _timers.forEach(function (id) { clearTimeout(id); });
  });
  window.addEventListener('pagehide', function () {
    _timers.forEach(function (id) { clearTimeout(id); });
  });

  /* ── Page-specific loaders (404 / tags / admin / api / search) ── */
  var loaderMap = [
    { id: 'errorLoader', cls: 'error-loader' },
    { id: 'tagsLoader', cls: 'tags-loader' },
    { id: 'adminLoginLoader', cls: 'admin-loader' },
    { id: 'adminDashboardLoader', cls: 'admin-loader' },
    { id: 'adminEditorLoader', cls: 'admin-loader' },
    { id: 'adminImportLoader', cls: 'admin-loader' },
    { id: 'adminPreviewLoader', cls: 'admin-loader' },
    { id: 'apiInfoLoader', cls: 'api-loader' },
    { id: 'searchPageLoader', cls: 'search-page-loader' }
  ];

  loaderMap.forEach(function (item) {
    var el = document.getElementById(item.id);
    if (!el) return;
    el.classList.add('active');

    var removed = false;
    function removeLoader() {
      if (removed) return;
      removed = true;
      el.classList.remove('active');
      startEntrance();
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 400);
    }

    // Reveal no earlier than 800ms, then hide on load — or force-hide
    // after the safety timeout if load never fires.
    setTimeout(function () {
      if (document.readyState === 'complete') {
        removeLoader();
      } else {
        window.addEventListener('load', function onLoad() {
          window.removeEventListener('load', onLoad);
          removeLoader();
        });
        setTimeout(removeLoader, LOADER_FORCE_TIMEOUT);
      }
    }, 800);
  });

  /* ═══ Motion & interaction enhancements ═══
     The entrance sequence (reveal + counters + cursor glow) starts once the
     page-level overlay has cleared — see the calls to startEntrance() above.
     The helpers below are also safe to call directly. */

  var entranceStarted = false;
  function startEntrance() {
    if (entranceStarted) return;
    entranceStarted = true;
    initReveal();
    initCounters();
    initCursorGlow();
  }

  /* Safety net: if some edge case never calls startEntrance() explicitly
     (unexpected overlay, script order change), start anyway. Idempotent.
     A loader still covering the viewport holds it back, so the entrance is
     not played out unseen behind the overlay; the wait is bounded. */
  var safetyWaits = 0;
  function startEntranceWhenClear() {
    if (document.querySelector(PAGE_LOADER_SELECTOR)) {
      if (safetyWaits++ < 20) setTimeout(startEntranceWhenClear, 400);
      return;
    }
    startEntrance();
  }
  setTimeout(startEntranceWhenClear, 1800);

  /* [data-reveal] elements fade in once they intersect the viewport.
     data-reveal="seq" asks for more: blocks that enter in the same observer
     batch are revealed one after another in document order, so a screen full
     of article paragraphs cascades instead of popping in at once. */
  var REVEAL_SEQ_STEP = 60;   // ms between two blocks of one batch
  var REVEAL_SEQ_MAX = 8;     // beyond this index they share the last delay

  function initReveal() {
    var els = document.querySelectorAll('[data-reveal]');
    if (!els.length) return;
    if (!('IntersectionObserver' in window)) {
      els.forEach(function (el) { el.classList.add('is-in'); });
      return;
    }

    var seq = [];
    var plain = [];
    els.forEach(function (el) {
      if (el.getAttribute('data-reveal') === 'seq') seq.push(el);
      else plain.push(el);
    });

    if (plain.length) {
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-in');
            io.unobserve(entry.target);
          }
        });
      }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
      plain.forEach(function (el) { io.observe(el); });
    }

    if (seq.length) {
      // threshold 0: a block taller than the viewport (a long code listing
      // or table) may never reach a ratio and must still be revealed.
      var seqIo = new IntersectionObserver(function (entries) {
        var batch = entries.filter(function (entry) { return entry.isIntersecting; });
        batch.sort(function (a, b) {
          var pos = a.target.compareDocumentPosition(b.target);
          if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
          return pos & Node.DOCUMENT_POSITION_PRECEDING ? 1 : 0;
        });
        batch.forEach(function (entry, index) {
          var el = entry.target;
          el.style.setProperty('--reveal-delay', Math.min(index, REVEAL_SEQ_MAX) * REVEAL_SEQ_STEP + 'ms');
          el.classList.add('is-in');
          seqIo.unobserve(el);
        });
      }, { rootMargin: '0px 0px -8% 0px', threshold: 0 });
      seq.forEach(function (el) { seqIo.observe(el); });
    }
  }

  /* [data-countup] numbers roll from 0 to their server-rendered value. */
  function initCounters() {
    var els = document.querySelectorAll('[data-countup]');
    if (!els.length) return;
    var fmt = new Intl.NumberFormat('en-US');

    function run(el) {
      var target = parseInt(el.getAttribute('data-countup'), 10);
      if (isNaN(target)) return;
      if (reducedMotion) { el.textContent = fmt.format(target); return; }
      var duration = 900;
      var start = null;
      function tick(now) {
        if (!start) start = now;
        var t = Math.min(1, (now - start) / duration);
        var eased = 1 - Math.pow(1 - t, 3);
        el.textContent = fmt.format(Math.round(target * eased));
        if (t < 1) requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    }

    if (!('IntersectionObserver' in window)) { els.forEach(run); return; }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) { run(entry.target); io.unobserve(entry.target); }
      });
    }, { threshold: 0.4 });
    els.forEach(function (el) { io.observe(el); });
  }

  /* A faint blueprint spotlight that trails the pointer (fine pointers only). */
  function initCursorGlow() {
    var glow = document.getElementById('cursorGlow');
    if (!glow || reducedMotion) return;
    if (!window.matchMedia || !window.matchMedia('(pointer: fine)').matches) return;

    var gx = -999, gy = -999, tx = -999, ty = -999;
    var raf = 0, seen = false;

    function update() {
      raf = 0;
      gx += (tx - gx) * 0.18;
      gy += (ty - gy) * 0.18;
      glow.style.transform =
        'translate3d(' + (gx - 260).toFixed(1) + 'px,' + (gy - 260).toFixed(1) + 'px,0)';
      if (Math.abs(tx - gx) > 0.5 || Math.abs(ty - gy) > 0.5) {
        raf = requestAnimationFrame(update);
      }
    }

    window.addEventListener('mousemove', function (e) {
      tx = e.clientX;
      ty = e.clientY;
      if (!seen) {
        seen = true;
        gx = tx;
        gy = ty;
        docEl.classList.add('glow-on');
      }
      if (!raf) raf = requestAnimationFrame(update);
    }, { passive: true });
  }

  /* ── Code copy buttons (article code blocks) ── */
  (function initCodeCopy() {
    var blocks = document.querySelectorAll('.description pre');
    if (!blocks.length) return;

    function legacyCopy(text) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      return ok;
    }

    blocks.forEach(function (pre) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'code-copy';
      btn.textContent = 'COPY';
      btn.setAttribute('aria-label', '复制代码 · COPY CODE');

      btn.addEventListener('click', function () {
        var code = pre.querySelector('code') || pre;
        var text = code.innerText;
        var done = function (ok) {
          btn.textContent = ok ? '✓ COPIED' : '✗ FAILED';
          btn.classList.toggle('copied', !!ok);
          setTimeout(function () {
            btn.textContent = 'COPY';
            btn.classList.remove('copied');
          }, 1400);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(
            function () { done(true); },
            function () { done(legacyCopy(text)); }
          );
        } else {
          done(legacyCopy(text));
        }
      });

      pre.appendChild(btn);
    });
  })();

  /* ── Lightbox for article images ── */
  (function initLightbox() {
    var imgs = document.querySelectorAll('.post-body img');
    if (!imgs.length) return;
    var box = null;

    function onKey(e) {
      if (e.key === 'Escape') close();
    }

    function close() {
      if (!box || !box.classList.contains('open')) return;
      box.classList.remove('open');
      document.body.classList.remove('lightbox-open');
      document.removeEventListener('keydown', onKey);
      setTimeout(function () {
        if (box && !box.classList.contains('open')) box.setAttribute('hidden', '');
      }, 320);
    }

    function open(src, alt) {
      if (!box) {
        box = document.createElement('div');
        box.className = 'lightbox';
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-label', '图片预览 · IMAGE PREVIEW');
        box.setAttribute('hidden', '');

        var big = document.createElement('img');
        big.alt = '';
        box.appendChild(big);

        var hint = document.createElement('div');
        hint.className = 'lightbox-hint';
        hint.textContent = 'CLICK / ESC TO CLOSE';
        box.appendChild(hint);

        box.addEventListener('click', close);
        document.body.appendChild(box);
      }
      var big = box.querySelector('img');
      big.src = src;
      big.alt = alt || '';
      box.removeAttribute('hidden');
      void box.offsetWidth; // restart the transition after a quick re-open
      box.classList.add('open');
      document.body.classList.add('lightbox-open');
      document.addEventListener('keydown', onKey);
    }

    imgs.forEach(function (img) {
      img.addEventListener('click', function () {
        open(img.getAttribute('data-full') || img.currentSrc || img.src, img.alt);
      });
    });
  })();

  /* ── Keyboard shortcuts: / focuses search, t scrolls back to top ── */
  document.addEventListener('keydown', function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (e.key === '/') {
      var input = document.querySelector('input[type="search"]');
      if (input) {
        e.preventDefault();
        input.focus();
      }
    } else if (e.key === 't' || e.key === 'T') {
      window.scrollTo({ top: 0, behavior: reducedMotion ? 'auto' : 'smooth' });
    }
  });
})();

/* ── Mermaid diagrams (lazy) ──
   ```mermaid fences are served as <div class="mermaid">source</div>. The
   bundle is ~3.5 MB, so it is fetched only when such a block exists, and each
   diagram is re-rendered when the paper/blueprint theme changes. */
(function initMermaid() {
  var nodes = Array.prototype.slice.call(document.querySelectorAll('.post-body .mermaid'));
  if (!nodes.length) return;

  var sources = nodes.map(function (el) { return el.textContent; });
  var renderSeq = 0;
  var rendering = false;
  var rerenderQueued = false;

  /* Resolve a CSS custom property to a concrete color: mermaid derives new
     shades from these values, so it cannot receive `var(--x)` strings. */
  function resolvedColor(name, fallback) {
    var probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;left:-9999px;top:0;color:var(' + name + ')';
    document.body.appendChild(probe);
    var value = window.getComputedStyle(probe).color;
    document.body.removeChild(probe);
    return value || fallback;
  }

  function themeConfig() {
    var paper = document.documentElement.getAttribute('data-theme') === 'paper';
    var bg = resolvedColor('--bg', paper ? '#f5f4f1' : '#0a1929');
    var fg = resolvedColor('--fg', paper ? '#111111' : '#e0f0ff');
    var muted = resolvedColor('--muted', paper ? '#6f6c66' : '#5a7a9a');
    var border = resolvedColor('--border', paper ? '#cbc9c3' : 'rgba(100, 200, 255, 0.2)');
    var card = resolvedColor('--bg-card', paper ? '#ffffff' : 'rgba(15, 35, 60, 0.8)');

    return {
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      themeVariables: {
        darkMode: !paper,
        background: bg,
        primaryColor: card,
        primaryTextColor: fg,
        primaryBorderColor: border,
        secondaryColor: card,
        secondaryTextColor: fg,
        secondaryBorderColor: border,
        tertiaryColor: bg,
        tertiaryTextColor: fg,
        tertiaryBorderColor: border,
        mainBkg: card,
        nodeBorder: border,
        nodeTextColor: fg,
        clusterBkg: bg,
        clusterBorder: border,
        lineColor: muted,
        textColor: fg,
        titleColor: fg,
        edgeLabelBackground: bg,
        fontFamily: window.getComputedStyle(document.body).fontFamily,
        fontSize: '14px'
      },
      flowchart: { useMaxWidth: true },
      sequence: { useMaxWidth: true },
      gantt: { useMaxWidth: true },
      class: { useMaxWidth: true },
      state: { useMaxWidth: true },
      er: { useMaxWidth: true },
      journey: { useMaxWidth: true }
    };
  }

  function showSource(el, source) {
    var pre = document.createElement('pre');
    var code = document.createElement('code');
    code.className = 'language-mermaid';
    code.textContent = source;
    pre.appendChild(code);
    el.innerHTML = '';
    el.appendChild(pre);
    el.setAttribute('data-rendered', 'error');
  }

  function renderOne(el, source) {
    var id = 'mermaid-diagram-' + (++renderSeq);
    try {
      return window.mermaid.render(id, source).then(function (result) {
        el.innerHTML = result.svg;
        el.setAttribute('data-rendered', '');
        if (typeof result.bindFunctions === 'function') result.bindFunctions(el);
      }).catch(function () {
        showSource(el, source);
      });
    } catch (err) {
      showSource(el, source);
      return Promise.resolve();
    }
  }

  function renderAll() {
    if (!window.mermaid) return;
    if (rendering) {
      rerenderQueued = true;
      return;
    }
    rendering = true;
    window.mermaid.initialize(themeConfig());
    var chain = Promise.resolve();
    nodes.forEach(function (el, i) {
      chain = chain.then(function () { return renderOne(el, sources[i]); });
    });
    chain.then(function () {
      rendering = false;
      if (rerenderQueued) {
        rerenderQueued = false;
        renderAll();
      }
    });
  }

  function load() {
    var script = document.createElement('script');
    script.src = '/vendor/mermaid/mermaid.min.js';
    script.onload = renderAll;
    script.onerror = function () {
      nodes.forEach(function (el, i) { showSource(el, sources[i]); });
    };
    document.head.appendChild(script);
  }

  window.addEventListener('fts:themechange', renderAll);
  load();
})();

/* ==========================================================================
   Inkase 官网 · 插件开发手册交互
   只做三件事：主题切换、移动端目录、当前章节高亮。
   ========================================================================== */
(function () {
  'use strict';

  var root = document.documentElement;

  /* ── 主题 ───────────────────────────────────────────────────────────── */
  var themeBtn = document.getElementById('docsTheme');
  var themeLabel = document.getElementById('docsThemeLabel');

  function applyTheme(theme) {
    var next = theme === 'light' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    try {
      localStorage.setItem('inkase-theme', next);
    } catch (e) {
      /* 隐私模式下写不进去，本次切换照常生效 */
    }
    if (themeBtn) {
      themeBtn.setAttribute('aria-pressed', next === 'light' ? 'true' : 'false');
    }
    if (themeLabel) {
      var zh = !/^en/i.test(root.lang || '');
      themeLabel.textContent = next === 'light'
        ? (zh ? '切换到深色主题' : 'Switch to dark theme')
        : (zh ? '切换到浅色主题' : 'Switch to light theme');
    }
  }

  if (themeBtn) {
    applyTheme(root.getAttribute('data-theme'));
    themeBtn.addEventListener('click', function () {
      applyTheme(root.getAttribute('data-theme') === 'light' ? 'dark' : 'light');
    });
  }

  /* ── 移动端目录 ─────────────────────────────────────────────────────── */
  var menuBtn = document.getElementById('docsMenuBtn');
  var sidebar = document.getElementById('docsSidebar');
  var scrim = document.getElementById('docsScrim');

  function setNav(open) {
    if (!sidebar) return;
    sidebar.classList.toggle('is-open', open);
    if (scrim) scrim.classList.toggle('is-open', open);
    if (menuBtn) menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  if (menuBtn) {
    menuBtn.addEventListener('click', function () {
      setNav(!sidebar.classList.contains('is-open'));
    });
  }
  if (scrim) {
    scrim.addEventListener('click', function () {
      setNav(false);
    });
  }
  if (sidebar) {
    sidebar.addEventListener('click', function (event) {
      var target = event.target;
      if (target && target.closest && target.closest('a')) setNav(false);
    });
  }
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') setNav(false);
  });

  /* ── 当前章节高亮 ───────────────────────────────────────────────────── */
  var links = Array.prototype.slice.call(
    document.querySelectorAll('.docs-nav a[href^="#"]')
  );
  if (links.length === 0) return;

  var byId = {};
  links.forEach(function (link) {
    byId[link.getAttribute('href').slice(1)] = link;
  });

  var sections = Array.prototype.slice.call(
    document.querySelectorAll('.docs-prose section[id]')
  ).filter(function (section) {
    return Boolean(byId[section.id]);
  });

  if (sections.length === 0) return;

  var ticking = false;

  function setActive(id) {
    links.forEach(function (link) {
      var active = link.getAttribute('href') === '#' + id;
      link.classList.toggle('is-active', active);
      if (active) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    });
  }

  function update() {
    ticking = false;
    var current = sections[0].id;
    for (var i = 0; i < sections.length; i += 1) {
      var rect = sections[i].getBoundingClientRect();
      if (rect.top <= 130) current = sections[i].id;
      else break;
    }
    setActive(current);
  }

  function onScroll() {
    if (ticking) return;
    ticking = true;
    window.requestAnimationFrame(update);
  }

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll, { passive: true });
  update();
})();

'use strict';
(() => {
  const desktop = window.nativeDesktop;
  const content = document.getElementById('catalog-content');
  const view = document.getElementById('browse-view');
  const toggle = document.getElementById('auto-motion-cover');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const preference = 'native-motion-covers';
  try { toggle.checked = localStorage.getItem(preference) !== 'off'; } catch {}
  const missing = new Map();
  const pausedHosts = new WeakSet();
  const enabled = () => toggle.checked && !reduced.matches && !document.hidden &&
    (playerCover || !view.hidden) && !navigator.connection?.saveData && !!desktop?.motionCover;
  let playerCover;
  let hero, visible = false, hovered, active, timer;

  function release() {
    clearTimeout(timer);
    if (!active) return;
    const { video, url, control } = active;
    active = null;
    control?.remove();
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.remove();
      URL.revokeObjectURL(url);
    }
  }

  function playbackControl(entry) {
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'cover-toggle';
    const update = () => {
      const paused = entry.video.paused;
      control.dataset.paused = String(paused);
      control.title = paused ? '播放动态封面' : '暂停动态封面';
      control.setAttribute('aria-label', control.title);
    };
    control.onclick = async () => {
      if (entry !== active) return;
      if (entry.video.paused) {
        pausedHosts.delete(entry.host);
        try { await entry.video.play(); } catch { if (active === entry) release(); }
        if (entry === active) entry.video.classList.add('playing');
      } else {
        pausedHosts.add(entry.host);
        entry.video.pause();
      }
      update();
    };
    update();
    entry.control = control;
    entry.host.append(control);
  }

  async function load(entry) {
    const {host, key} = entry;
    try {
      const bytes = await desktop.motionCover(key);
      if (active !== entry || !enabled() || !host.isConnected) return;
      if (bytes === false) {
        if (missing.size >= 200) missing.delete(missing.keys().next().value);
        missing.set(key, Date.now() + 10 * 60 * 1000);
      }
      if (!bytes?.byteLength) return;
      const video = entry.video = document.createElement('video');
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.disablePictureInPicture = true;
      video.setAttribute('aria-hidden','true');
      video.className = 'motion-cover';
      if (pausedHosts.has(host)) video.preload = 'none';
      video.onerror = () => { if (entry === active) release(); };
      entry.url = URL.createObjectURL(new Blob([bytes], {type:'video/mp4'}));
      video.src = entry.url;
      host.append(video);
      if (pausedHosts.has(host)) return playbackControl(entry);
      await video.play();
      if (entry !== active) return;
      video.classList.add('playing');
      if (host === hero || host === playerCover) playbackControl(entry);
    } catch { if (active === entry) release(); }
  }

  // Only one moving surface. A visible detail takes priority over its
  // related cards. Snapshots retain the poster, never a decoder or blob.
  function sync() {
    const target = playerCover || (visible && hero ? hero : hovered);
    const host = enabled() && target?.isConnected ? target : null;
    if (host && active?.host === host && active.key === host.dataset.motionKey) return;
    release();
    if (!host) return;
    const key = host.dataset.motionKey;
    if (!key || missing.get(key) > Date.now()) return;
    const entry = active = {host, key};
    timer = setTimeout(() => load(entry), host === hovered ? 500 : 100);
  }
  const visibility = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.target === hero) visible = entry.intersectionRatio >= .15;
      else if (entry.target === hovered && !entry.isIntersecting) clearHover();
    }
    sync();
  }, {threshold:[0,.15]});
  function clearHover() {
    if (hovered) visibility.unobserve(hovered);
    hovered = null;
    sync();
  }
  function inspect() {
    const next = content.querySelector('.release-cover[data-motion-key]');
    if (hero !== next) {
      if (hero) visibility.unobserve(hero);
      hero = next;
      visible = false;
      if (hero) visibility.observe(hero);
    }
    if (!hovered?.isConnected || !enabled()) clearHover();
    else sync();
  }
  const observer = new MutationObserver(inspect);
  observer.observe(content, {childList:true});
  observer.observe(view, {attributes:true, attributeFilter:['hidden']});
  document.addEventListener('visibilitychange', inspect);
  window.addEventListener('pagehide', release);
  reduced.addEventListener('change', inspect);
  toggle.onchange = () => {
    try { localStorage.setItem(preference, toggle.checked ? 'on' : 'off'); } catch {}
    inspect();
  };
  function detail(host, item, region) {
    delete host.dataset.motionKey;
    if (item.type === 'library-playlists' && /^pl\.[A-Za-z0-9._-]+$/.test(item.coverPlaylistId || '')) {
      host.dataset.motionKey = region + '/playlists/' + item.coverPlaylistId;
    }
    if (['albums','playlists','songs'].includes(item.type)) host.dataset.motionKey = region + '/' + item.type + '/' + item.id;
  }
  function card(host, item, region) {
    if (!['albums','playlists','library-playlists'].includes(item.type)) return;
    detail(host, item, region);
    const enter = () => {
      if (!enabled() || hovered === host) return;
      if (hovered) visibility.unobserve(hovered);
      hovered = host;
      visibility.observe(host);
      sync();
    };
    const leave = () => { if (hovered === host) clearHover(); };
    host.addEventListener('pointerenter', event => { if (event.pointerType !== 'touch') enter(); });
    host.addEventListener('pointerleave', leave);
    host.addEventListener('focus', () => { if (host.matches(':focus-visible')) enter(); });
    host.addEventListener('blur', leave);
  }
  function player(host, item, region) {
    if (host) detail(host, item, region);
    playerCover = host;
    sync();
  }
  window.nativeCovers = {detail, card, player};
})();

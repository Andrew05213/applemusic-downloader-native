'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const root = $('player'), audio = $('audio'), seek = $('seek'), lines = $('lyric-lines');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let current, expanded = false, focusReturn, items = [], index = -1, manual = false;
  const clock = seconds => Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2,'0');
  function fill(range) {
    range.style.setProperty('--fill', (range.valueAsNumber / Number(range.max) * 100) + '%');
  }
  function update() {
    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    seek.disabled = !duration;
    seek.max = duration || 1;
    seek.value = audio.currentTime || 0;
    fill(seek);
    $('elapsed').textContent = clock(audio.currentTime || 0);
    $('duration').textContent = duration ? clock(duration) : '–:––';
    seek.setAttribute('aria-valuetext', $('elapsed').textContent + ' / ' + $('duration').textContent);
    root.classList.toggle('playing', !audio.paused && !audio.ended);
    $('toggle-track').title = audio.paused ? '播放' : '暂停';
    $('track-volume').value = audio.muted ? 0 : audio.volume;
    fill($('track-volume'));
    const silent = audio.muted || audio.volume === 0;
    $('mute-track').setAttribute('aria-label', silent ? '取消静音' : '静音');
    root.classList.toggle('muted', silent);
    if (expanded) syncLyrics();
  }
  for (const event of ['timeupdate','durationchange','seeked','playing','pause','ended','volumechange','emptied','loadedmetadata']) {
    audio.addEventListener(event,update);
  }
  $('play-rate').onchange = event => {
    audio.defaultPlaybackRate = audio.playbackRate = Number(event.target.value);
  };
  $('toggle-track').onclick = () => {
    if (!audio.paused) audio.pause();
    else if (audio.src) audio.play().catch(() => { $('player-status').textContent = '暂时无法播放'; });
  };
  $('mute-track').onclick = () => {
    if (!audio.volume) { audio.volume = .5; audio.muted = false; }
    else audio.muted = !audio.muted;
  };
  $('track-volume').oninput = event => { audio.volume = event.target.valueAsNumber; audio.muted = false; };
  seek.oninput = () => {
    if (!seek.disabled) { audio.currentTime = seek.valueAsNumber; fill(seek); follow(); }
  };
  new MutationObserver(() => { $('now-status').textContent = $('player-status').textContent; })
    .observe($('player-status'), {childList:true,characterData:true,subtree:true});

  function centerLine() {
    if (index < 0 || manual || !expanded) return;
    const line = items[index].element;
    lines.scrollTo({top:line.offsetTop + line.offsetHeight / 2 - lines.clientHeight * .45,
      behavior:reduced.matches || audio.seeking ? 'instant' : 'smooth'});
  }
  function follow() {
    manual = false;
    $('follow-line').hidden = true;
    syncLyrics();
    centerLine();
  }
  function manualScroll() {
    if (!items.length) return;
    manual = true;
    $('follow-line').hidden = false;
  }
  $('follow-line').onclick = follow;
  lines.addEventListener('wheel',manualScroll,{passive:true});
  lines.addEventListener('touchmove',manualScroll,{passive:true});
  lines.addEventListener('keydown',e => {
    if (['ArrowDown','ArrowUp','PageDown','PageUp','Home','End','Tab'].includes(e.key)) manualScroll();
  });
  new ResizeObserver(() => {
    if (expanded && index >= 0 && !manual) {
      const line = items[index].element;
      lines.scrollTop = line.offsetTop + line.offsetHeight / 2 - lines.clientHeight * .45;
    }
  }).observe(lines);
  function syncLyrics() {
    let lo = 0, hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (items[mid].start <= audio.currentTime * 1000) lo = mid + 1;
      else hi = mid;
    }
    if (lo-1 === index) return;
    items[index]?.element.removeAttribute('aria-current');
    index = lo-1;
    items[index]?.element.setAttribute('aria-current','true');
    centerLine();
  }
  function renderLyrics(rows) {
    index = -1;
    items = [];
    lines.replaceChildren();
    lines.scrollTop = 0;
    for (const {text,start} of rows) {
      if (!text) continue;
      const timed = Number.isFinite(start) && start >= 0;
      const line = document.createElement(timed ? 'button' : 'p');
      line.textContent = text;
      if (timed) {
        line.onclick = () => {
          if (Number.isFinite(audio.duration) && start/1000 < audio.duration) {
            audio.currentTime = start / 1000;
            follow();
          }
        };
        items.push({start,element:line});
      }
      lines.append(line);
    }
    items.sort((a,b) => a.start - b.start);
    if (!lines.childElementCount) {
      const msg = document.createElement('p');
      msg.className = 'lyrics-empty';
      msg.textContent = '暂无歌词';
      lines.append(msg);
    }
    follow();
  }
  async function loadLyrics(entry) {
    if (entry.loaded) return follow();
    lines.textContent = '正在载入歌词…';
    const {item,region} = entry;
    let rows = [];
    if (/^[1-9]\d{0,19}$/.test(item.id) && /^[a-z]{2}$/.test(region)) {
      try {
        entry.request ||= window.nativeDesktop.api('/api/native/lyrics/' + region + '/' + item.id);
        const data = await entry.request;
        if (Array.isArray(data.lines)) rows = data.lines;
      } catch { entry.request = null; }
    }
    if (entry !== current || !expanded) return;
    entry.loaded = !!rows.length;
    renderLyrics(rows);
  }

  // Analyse a copy of the current stream. Never route the player's output
  // through Web Audio: a denied capture must not mute playback.
  let meter;
  function stopMeter() {
    if (!meter) return;
    cancelAnimationFrame(meter.frame);
    meter.stream.getTracks().forEach(t => t.stop());
    meter.ctx.close().catch(()=>{});
    meter = null;
    $('ambient-glow').style.removeProperty('transform');
    $('ambient-glow').style.removeProperty('opacity');
  }
  function startMeter() {
    stopMeter();
    if (!expanded || reduced.matches || audio.paused || document.hidden ||
        !audio.src.startsWith('blob:') || !audio.captureStream || audio.readyState < 2) return;
    try {
      const stream = audio.captureStream();
      if (!stream.getAudioTracks().length) return;
      const ctx = new AudioContext();
      meter = {ctx,stream};
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = .66;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const bins = new Uint8Array(analyser.frequencyBinCount);
      const glow = $('ambient-glow');
      let envelope = 0, last = 0;
      function frame(now) {
        if (!meter || meter.ctx !== ctx) return;
        meter.frame = requestAnimationFrame(frame);
        if (now-last < 33) return;
        last = now;
        analyser.getByteFrequencyData(bins);
        const bass = (bins[1]+bins[2]+bins[3]+bins[4])/1020;
        let peak = 0;
        for (let i = 5; i < 32; i++) peak = Math.max(peak,bins[i]);
        const energy = Math.max(bass,peak / 510);
        envelope += (energy*energy - envelope) * .32;
        glow.style.opacity = String(.22 + envelope * .6);
        glow.style.transform = 'scale('+(1.02 + envelope*.18)+') translateX('+(envelope*7)+'%)';
      }
      meter.frame = requestAnimationFrame(frame);
      ctx.resume().catch(() => { if (meter?.ctx === ctx) stopMeter(); });
    } catch { stopMeter(); }
  }
  audio.addEventListener('playing',startMeter);
  for (const event of ['pause','ended','waiting','emptied']) audio.addEventListener(event,stopMeter);
  document.addEventListener('visibilitychange',startMeter);
  reduced.addEventListener('change',startMeter);

  function display() {
    const {item,region,art} = current;
    $('now-title').textContent = item.title;
    $('now-artist').textContent = item.artist;
    for (const id of ['now-art','ambient-art','ambient-glow']) {
      const image = $(id);
      image.hidden = !art;
      image.onerror = () => { image.hidden = true; };
      if (art) image.src = art;
      else image.removeAttribute('src');
    }
    window.nativeCovers.player($('now-cover'),item,region);
    void loadLyrics(current);
    startMeter();
  }
  function expand(open) {
    if (expanded === open || (open && !current)) return;
    expanded = open;
    if (open) focusReturn = document.activeElement;
    for (const element of document.querySelectorAll('body > main,#sidebar,#app-header')) element.inert = open;
    root.classList.toggle('expanded', open);
    if (open) {
      display();
      $('collapse-player').focus({preventScroll:true});
    } else {
      stopMeter();
      window.nativeCovers.player(null);
      focusReturn?.focus({preventScroll:true});
    }
  }
  $('open-player').onclick = $('show-lyrics').onclick = () => expand(true);
  $('collapse-player').onclick = () => expand(false);
  document.addEventListener('keydown', e => {
    if (!expanded || e.defaultPrevented) return;
    if (e.key === 'Escape' && !$('play-rate').matches(':open')) {
      e.preventDefault();
      expand(false);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') expand(false);
  });
  window.nativePlayer = {
    set(item,region,art,queue,play) {
      current = {item,region,art};
      index = -1;
      items = [];
      lines.replaceChildren();
      $('follow-line').hidden = true;
      const pos = queue.findIndex(v=>v.id===item.id);
      for (const [id,delta] of [['previous-track',-1],['next-track',1]]) {
        const target = pos < 0 ? null : queue[pos+delta];
        $(id).disabled = !target;
        $(id).onclick = target ? () => play(target,queue,region) : null;
      }
      if (expanded) display();
      update();
    },
    close() {
      expand(false);
      current = null;
      focusReturn = null;
      for (const id of ['previous-track','next-track']) $(id).onclick = null;
      for (const id of ['now-art','ambient-art','ambient-glow','player-cover']) $(id).removeAttribute('src');
      for (const id of ['now-title','now-artist','player-title']) $(id).textContent = '';
      delete $('now-cover').dataset.motionKey;
      items = [];
      index = -1;
      lines.replaceChildren();
    }
  };
})();

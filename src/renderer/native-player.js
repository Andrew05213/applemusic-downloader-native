'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const root = $('player'), audio = $('audio'), seek = $('seek'), lines = $('lyric-lines');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let current, expanded = false, focusReturn, items = [], index = -1, manual = false;
  // An inert displacement texture bends only the backdrop at the glass rim.
  // Build it once, never read the cover, screen or audio into a canvas.
  function prepareGlass() {
    const canvas = document.createElement('canvas');
    const w = canvas.width = 360, h = canvas.height = 64;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const map = ctx.createImageData(w,h);
    for (let y=0;y<h;y++) {
      for (let x=0;x<w;x++) {
        const i = (y*w+x)*4;
        const dx = Math.max(0,1-Math.min(x,w-1-x)/8);
        const dy = Math.max(0,1-Math.min(y,h-1-y)/12);
        map.data[i] = 128 + (x<w/2 ? 1 : -1)*117*dx*dx;
        map.data[i+1] = 128 + (y<h/2 ? 1 : -1)*117*dy*dy;
        map.data[i+3] = 255;
      }
    }
    ctx.putImageData(map,0,0);
    const texture = $('dock-map');
    texture.addEventListener('error',()=>root.classList.remove('refracting'),{once:true});
    texture.setAttribute('href',canvas.toDataURL());
    root.classList.add('refracting');
  }
  const glassMotion = matchMedia('(prefers-reduced-motion:no-preference) and (prefers-reduced-transparency:no-preference) and (forced-colors:none)');
  let pointerFrame = 0;
  function releaseGlass() {
    cancelAnimationFrame(pointerFrame);
    pointerFrame = 0;
    root.classList.remove('tracking');
  }
  root.addEventListener('pointermove',event=>{
    if (expanded || !glassMotion.matches || event.pointerType==='touch') return;
    cancelAnimationFrame(pointerFrame);
    pointerFrame = requestAnimationFrame(()=>{
      pointerFrame = 0;
      if (expanded || root.hidden) return;
      const rect = root.getBoundingClientRect();
      root.style.setProperty('--glass-x',(event.clientX-rect.left)+'px');
      root.style.setProperty('--glass-y',(event.clientY-rect.top)+'px');
      root.classList.add('tracking');
    });
  });
  for (const name of ['pointerleave','pointercancel']) root.addEventListener(name,releaseGlass);
  glassMotion.addEventListener('change',releaseGlass);
  window.addEventListener('blur',releaseGlass);
  document.addEventListener('native-player-change',releaseGlass);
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
    if (expanded && !writingSeek) syncLyrics();
  }
  for (const event of ['timeupdate','durationchange','seeked','playing','pause','ended','volumechange','emptied','loadedmetadata']) {
    audio.addEventListener(event,update);
  }
  $('toggle-track').onclick = () => {
    if (!audio.paused) audio.pause();
    else if (audio.src) audio.play().catch(() => { $('player-status').textContent = '暂时无法播放'; });
  };
  $('mute-track').onclick = () => {
    if (!audio.volume) { audio.volume = .5; audio.muted = false; }
    else audio.muted = !audio.muted;
  };
  $('track-volume').oninput = event => { audio.volume = event.target.valueAsNumber; audio.muted = false; };
  // Some backends dispatch timeupdate during the assignment. Commit the audio
  // position immediately, but choose the visual destination only once.
  let writingSeek = false;
  function seekTo(seconds) {
    writingSeek = true;
    try { audio.currentTime = seconds; }
    finally { writingSeek = false; }
    if (expanded) follow();
  }
  seek.oninput = () => {
    if (!seek.disabled) { seekTo(seek.valueAsNumber); fill(seek); }
  };
  new MutationObserver(() => { $('now-status').textContent = $('player-status').textContent; })
    .observe($('player-status'), {childList:true,characterData:true,subtree:true});

  // The audio clock is authoritative, including pause, rate changes and seeks.
  // Natural line changes stagger a few rows. For interactive seeks move the
  // actual scroll position instead: the visible text stays clickable in flight.
  const spring = 'linear(0, .06 5%, .24 12%, .48 20%, .74 32%, .91 46%, .98 61%, 1 78%, 1)';
  let frameID;
  let glide;
  function stopGlide() {
    if (glide) cancelAnimationFrame(glide.frame);
    glide = null;
  }
  function glideTo(target) {
    if (glide?.target === target) return;
    const from = lines.scrollTop;
    const delta = target - from;
    const velocity = glide?.velocity || 0;
    stopGlide();
    if (Math.abs(delta)<1) return;
    // Critically damped travel. Preserve velocity on repeated scrubs, but
    // brake on reversal. Position is sampled from the clock, not frame count.
    const duration = Math.min(620, 330+Math.sqrt(Math.abs(delta))*10);
    const rate = 8/duration;
    const launch = Math.min(1,Math.max(0,velocity/(delta*rate)));
    const start = performance.now();
    const move = glide = {target,velocity:launch*delta*rate};
    function tick(now) {
      if (move!==glide) return;
      const elapsed = Math.max(0,now-start);
      if (elapsed>=duration) {
        lines.scrollTop = target;
        glide = null;
        return;
      }
      const t = elapsed*rate, decay = Math.exp(-t);
      move.velocity = delta*rate*(launch+(1-launch)*t)*decay;
      lines.scrollTop = target - delta*(1+(1-launch)*t)*decay;
      move.frame = requestAnimationFrame(tick);
    }
    move.frame = requestAnimationFrame(tick);
  }
  const shifting = new Map();
  function settle() {
    stopGlide();
    for (const {motion} of shifting.values()) motion.cancel();
    shifting.clear();
  }
  function centerLine(mode = 'auto') {
    if (manual || !expanded || !items.length) return;
    const old = lines.scrollTop;
    const line = items[index]?.element;
    const target = line ? line.offsetTop + line.offsetHeight / 2 - lines.clientHeight * .45 : 0;
    if (mode==='instant' || reduced.matches || document.hidden) {
      settle();
      lines.scrollTop = target;
      return;
    }
    if (mode==='glide' || glide || audio.seeking || !line || Math.abs(target-old)>lines.clientHeight/3) {
      return glideTo(target);
    }
    lines.scrollTop = target;
    const delta = lines.scrollTop - old;
    if (Math.abs(delta)<1) return;
    // Fast phrases can start mid-glide. Carry the remaining offset into the
    // next move instead of snapping the rows to the previous target first.
    const offsets = new Map();
    for (const [row,{motion,distance,rate,launch}] of shifting) {
      const progress = motion.effect.getComputedTiming().progress ?? 1;
      const t = Math.max(0,motion.currentTime-motion.effect.getTiming().delay)*rate;
      const speed = distance*rate*(launch+(1-launch)*t)*Math.exp(-t);
      offsets.set(row,{offset:distance*(1-progress),speed:progress>=1?0:speed});
    }
    settle();
    const phrase = (items[index+1]?.start - items[index].start) / audio.playbackRate;
    const lineDuration = Math.min(610, Math.max(190, (phrase || 800)*.82));
    for (let i = Math.max(0,index-6); i <= Math.min(index+6,items.length-1); i++) {
      const row = items[i].element;
      const previous = offsets.get(row);
      const distance = delta + (previous?.offset || 0);
      if (Math.abs(distance)<.5) continue;
      // Critically damped displacement: the outgoing line leads, following
      // lines settle progressively later. Never stall a moving line on retarget.
      const depth = Math.min(4, Math.max(-1,(i-index)*Math.sign(delta)));
      const duration = lineDuration*(1+depth*.055);
      const delay = previous?.speed ? 0 : (depth+1)*lineDuration*.048;
      const rate = 8/duration;
      const launch = Math.min(1,Math.max(0,(previous?.speed || 0)/(distance*rate)));
      const samples = Array.from({length:33},(_,n)=>{
        const t=n/4;
        return n===32 ? 1 : (1-(1+(1-launch)*t)*Math.exp(-t)).toFixed(5);
      });
      const motion = row.animate([{translate:'0 '+distance+'px'},{translate:'0 0'}],
        {duration,delay,easing:'linear('+samples.join(',')+')',fill:'backwards'});
      shifting.set(row,{motion,distance,rate,launch});
    }
  }
  function follow(mode = 'glide') {
    manual = false;
    lines.classList.remove('manual');
    $('follow-line').hidden = true;
    const before = index;
    syncLyrics(mode);
    if (before===index) centerLine(mode);
  }
  function manualScroll() {
    if (!items.length || manual) return;
    // Let the current row offsets finish instead of snapping them to zero.
    stopGlide();
    manual = true;
    lines.classList.add('manual');
    $('follow-line').hidden = false;
  }
  $('follow-line').onclick = () => follow();
  lines.addEventListener('wheel',manualScroll,{passive:true});
  lines.addEventListener('touchmove',manualScroll,{passive:true});
  lines.addEventListener('keydown',e => {
    if (['ArrowDown','ArrowUp','PageDown','PageUp','Home','End','Tab'].includes(e.key)) manualScroll();
  });
  const lyricResize = new ResizeObserver(() => centerLine('instant'));
  lyricResize.observe(lines);
  // Portrait lyrics use viewport-relative type even when the sheet width is capped.
  lyricResize.observe(root,{box:'border-box'});

  function paintWords(line, ms) {
    if (!line?.words.length) return;
    for (const part of line.words) {
      const fraction = Math.min(1, Math.max(0, (ms-part.start)/(part.end-part.start)));
      const progress = reduced.matches ? Number(ms>=part.start) : Math.round(fraction*1000)/1000;
      if (part.progress === progress) continue;
      part.progress = progress;
      part.span.style.setProperty('--lit', (progress*122-11)+'%');
      if (!reduced.matches) {
        const emphasis = Math.min(1,Math.max(0,(part.end-part.start-380)/650));
        const lift = Math.sin(progress*Math.PI) * emphasis;
        part.span.style.transform = lift ? 'translateY('+(-.075*lift)+'em) scale('+(1+.03*lift)+')' : '';
        part.span.style.textShadow = lift ? '0 0 .44em rgba(255,255,255,'+(.48*lift)+')' : '';
      }
    }
  }
  // Only a small window around the current cue needs distance styling.
  const lyricRadius = 4;
  function syncLyrics(mode = 'auto') {
    const ms = audio.currentTime*1000;
    let lo = 0, hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (items[mid].start <= ms) lo = mid + 1;
      else hi = mid;
    }
    if (lo-1 !== index) {
      for (const row of items.slice(Math.max(0,index-lyricRadius),index+lyricRadius+1)) {
        row.element.removeAttribute('aria-current');
        row.element.removeAttribute('data-near');
      }
      index = lo-1;
      for (let i=index-lyricRadius;i<=index+lyricRadius;i++) {
        items[i]?.element.setAttribute('data-near',String(Math.abs(i-index)));
      }
      items[index]?.element.setAttribute('aria-current','true');
      centerLine(mode);
    }
    paintWords(items[index],ms);
  }
  function runClock() {
    cancelAnimationFrame(frameID);
    const active = expanded && !document.hidden && !audio.paused && !audio.ended;
    root.classList.toggle('flowing',active);
    if (!active || reduced.matches || !items.length || lyricsPanel.hidden) return;
    const tick = () => {
      syncLyrics();
      frameID = requestAnimationFrame(tick);
    };
    frameID = requestAnimationFrame(tick);
  }
  for (const name of ['playing','pause','ended','emptied']) audio.addEventListener(name,runClock);
  audio.addEventListener('waiting',()=>{cancelAnimationFrame(frameID);root.classList.remove('flowing');});
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden) centerLine('instant');
    runClock();
  });
  reduced.addEventListener('change',()=>{
    settle();
    for (const row of items) for (const word of row.words) {
      word.span.removeAttribute('style');
      word.progress = undefined;
    }
    if (expanded) {
      syncLyrics('instant');
      centerLine('instant');
    }
    runClock();
  });

  function renderLyrics(rows) {
    settle();
    index = -1;
    items = [];
    lines.replaceChildren();
    lines.scrollTop = 0;
    let previousEnd = 0;
    for (const {text,start,end,words} of rows) {
      if (!text) continue;
      const timed = Number.isFinite(start) && start >= 0;
      if (timed && previousEnd != null && start-previousEnd>=5000) {
        const dots = document.createElement('div');
        dots.className = 'interlude';
        dots.setAttribute('role','img');
        dots.setAttribute('aria-label',items.length?'间奏':'前奏');
        for (let i=0;i<3;i++) dots.append(document.createElement('i'));
        lines.append(dots);
        items.push({start:previousEnd,element:dots,words:[]});
      }
      previousEnd = timed && end>start ? Math.max(previousEnd || 0,end) : null;
      const line = document.createElement(timed ? 'button' : 'p');
      const row = {start,element:line,words:[]};
      if (timed && Array.isArray(words) && words.length) {
        for (const part of words) {
          if (part.start<0 || part.end<=part.start) {
            line.append(part.text);
            continue;
          }
          // Spaces must wrap outside the inline-block, especially in Latin lyrics.
          if (part.text.startsWith(' ')) line.append(' ');
          const span = document.createElement('span');
          span.className = 'syllable';
          span.textContent = part.text.trimStart();
          line.append(span);
          row.words.push({...part,span});
        }
      } else line.textContent = text;
      if (timed) {
        line.onclick = () => {
          if (Number.isFinite(audio.duration) && start/1000 < audio.duration) {
            seekTo(start/1000);
          }
        };
        items.push(row);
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
    follow('instant');
    runClock();
  }
  async function loadLyrics(entry) {
    if (entry.loaded) { follow('instant'); runClock(); return; }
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
    if (entry.changed) window.nativeMotion?.enter(lines,'content');
    entry.changed = false;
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

  // The transport stays in place in the DOM. Only move the real destination
  // cover; do not clone the player, video decoder or its controls.
  let flight;
  function moveCover(from, target, opening) {
    if (reduced.matches || !from.width || !target.clientWidth) return;
    const to = target.getBoundingClientRect();
    const scale = to.width / target.offsetWidth;
    const dx = (from.left + from.width/2 - to.left - to.width/2)/scale;
    const dy = (from.top + from.height/2 - to.top - to.height/2)/scale;
    const ratio = from.width / to.width;
    const frames = [1,.67,.33,0].map(t=>({
      transform:'translate('+(dx*t)+'px,'+(dy*t-32*t*(1-t))+'px) scale('+(1+(ratio-1)*t)+')'
    }));
    flight = target.animate(frames,{duration:opening?510:370,easing:spring});
  }

  const fading = new Set();
  function clearArtMotion() {
    flight?.cancel();
    for (const layer of fading) layer.remove();
    fading.clear();
  }
  reduced.addEventListener('change',clearArtMotion);
  function dissolve(id) {
    const previous = $(id);
    if (previous.hidden || !previous.naturalWidth || reduced.matches) return;
    const layer = new Image();
    layer.alt = '';
    layer.src = previous.src;
    layer.className = 'previous-art';
    previous.parentElement.append(layer);
    fading.add(layer);
    const effect = layer.animate([{opacity:1,transform:'scale(1)'},{opacity:0,transform:'scale(1.055)'}],
      {duration:id==='now-art'?440:700,easing:'cubic-bezier(.4,0,.2,1)'});
    effect.onfinish = effect.oncancel = ()=>{layer.remove();fading.delete(layer);};
  }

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
  const lyricsPanel = $('lyrics-panel'), lyricsButton = $('show-lyrics');
  function setLyricsVisible(visible) {
    lyricsPanel.hidden = !visible;
    if (expanded) lyricsButton.setAttribute('aria-pressed',String(visible));
    else lyricsButton.removeAttribute('aria-pressed');
    lyricsButton.title = expanded && visible ? '隐藏歌词' : '查看歌词';
    lyricsButton.setAttribute('aria-label',lyricsButton.title);
  }
  function expand(open) {
    if (expanded === open || (open && !current)) return;
    const from = $(open?'player-cover':'now-cover').getBoundingClientRect();
    clearArtMotion();
    expanded = open;
    setLyricsVisible(true);
    runClock();
    if (open) focusReturn = document.activeElement;
    for (const element of document.querySelectorAll('body > main,#sidebar,#app-header')) element.inert = open;
    root.classList.toggle('expanded', open);
    document.dispatchEvent(new Event('native-player-change'));
    if (open) {
      display();
      $('collapse-player').focus({preventScroll:true});
    } else {
      settle();
      stopMeter();
      window.nativeCovers.player(null);
      focusReturn?.focus({preventScroll:true});
    }
    moveCover(from,$(open?'now-cover':'player-cover'),open);
  }
  $('open-player').onclick = () => expand(true);
  lyricsButton.onclick = () => {
    if (!expanded) return expand(true);
    setLyricsVisible(lyricsPanel.hidden);
    if (lyricsPanel.hidden) settle();
    else follow('instant');
    runClock();
  };
  $('collapse-player').onclick = () => expand(false);
  const panel = $('play-queue'), rows = $('queue-rows');
  // Each occurrence has its own song object, even when IDs repeat. Measure
  // just the visible slice so editing a long playlist doesn't force a scan.
  function visibleQueueRows() {
    const height = rows.firstElementChild?.offsetHeight;
    if (!height) return [];
    const start = Math.max(0,Math.floor(rows.scrollTop/height)-1);
    const end = Math.min(rows.childElementCount,Math.ceil((rows.scrollTop+rows.clientHeight)/height)+1);
    const visible = [];
    for (let i=start;i<end;i++) visible.push(rows.children[i]);
    return visible;
  }
  function queuePositions() {
    return new Map(visibleQueueRows().map(row=>[row.song,row.getBoundingClientRect().top]));
  }
  function moveQueueRows(before) {
    const limit = rows.clientHeight/3;
    const moves = visibleQueueRows().map(row=>[row,before.get(row.song)-row.getBoundingClientRect().top]);
    for (const [row,dy] of moves) {
      if (!Number.isFinite(dy) || Math.abs(dy)<1) continue;
      const shift = Math.max(-limit,Math.min(limit,dy));
      row.animate([{translate:'0 '+shift+'px',opacity:dy===shift?1:.4},{translate:'0 0',opacity:1}],
        {duration:280,easing:'cubic-bezier(.2,0,0,1)'});
    }
  }
  reduced.addEventListener('change',()=>{
    if (reduced.matches) for (const row of visibleQueueRows()) {
      for (const animation of row.getAnimations()) animation.cancel();
    }
  });
  function cue(song) {
    if (song && current) current.play(song,current.queue,current.region,song!==current.item);
  }
  function refreshQueue(focusIndex) {
    const {queue,pos} = current;
    for (const [id,delta] of [['previous-track',-1],['next-track',1]]) {
      const target = queue[pos+delta];
      $(id).disabled = !target;
      $(id).onclick = target ? () => cue(target) : null;
    }
    $('clear-upcoming').disabled = pos===queue.length-1;
    if (!panel.matches(':popover-open')) return;
    const before = focusIndex!=null && !reduced.matches ? queuePositions() : null;
    const fragment = document.createDocumentFragment();
    queue.forEach((song,i)=>{
      const row = document.createElement('div');
      row.song = song;
      if (i===pos) row.setAttribute('aria-current','true');
      function action(text,label,fn) {
        const button = document.createElement('button');
        button.textContent = text;
        button.title = label;
        button.setAttribute('aria-label',label);
        button.onclick = fn;
        row.append(button);
        return button;
      }
      const title = [song.title,song.artist].filter(Boolean).join(' · ');
      const songButton = action('',(i===pos?'正在播放 ':'播放 ')+title,()=>cue(song));
      for (const text of [song.title,song.artist]) {
        const line = document.createElement('span');
        line.textContent = text || '';
        songButton.append(line);
      }
      if (i===pos) {
        const badge=document.createElement('small');
        badge.textContent='当前';
        row.append(badge);
      } else {
        if (i>pos+1) action('↑','下一首播放 '+song.title,()=>{
          queue.splice(pos+1,0,queue.splice(i,1)[0]);
          refreshQueue(pos+1);
        });
        action('×','移除 '+song.title,()=>{
          queue.splice(i,1);
          if (i<pos) current.pos--;
          refreshQueue(Math.min(i,queue.length-1));
        });
      }
      fragment.append(row);
    });
    rows.replaceChildren(fragment);
    if (focusIndex!=null) {
      const focused = rows.children[focusIndex];
      focused.firstChild.focus({preventScroll:true});
      focused.scrollIntoView({block:'nearest',behavior:reduced.matches?'instant':'smooth'});
      if (before) moveQueueRows(before);
    }
  }
  $('clear-upcoming').onclick = ()=>{
    current.queue.splice(current.pos+1);
    refreshQueue(current.pos);
  };
  panel.ontoggle = ()=>{
    if (!current || !panel.matches(':popover-open')) return;
    refreshQueue();
    rows.children[current.pos].scrollIntoView({block:'center'});
  };
  audio.addEventListener('ended',()=>{
    if (audio.ended && current && audio.dataset.mode==='完整播放') cue(current.queue[current.pos+1]);
  });
  document.addEventListener('keydown', e => {
    if (e.key==='Escape' && panel.matches(':popover-open')) {
      e.preventDefault();
      panel.hidePopover();
      return;
    }
    if (!expanded || e.defaultPrevented) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      expand(false);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') expand(false);
  });
  window.nativePlayer = {
    append(song,region) {
      if (!current || current.region!==region) return false;
      current.queue.push({...song});
      refreshQueue();
      return true;
    },
    set(item,region,art,queue,play) {
      settle();
      cancelAnimationFrame(frameID);
      clearArtMotion();
      if (expanded && current?.art && current.art!==art) {
        dissolve('now-art');
        dissolve('ambient-art');
      }
      if (!$('dock-map').hasAttribute('href')) prepareGlass();
      const pos = queue.includes(item) ? queue.indexOf(item) : queue.findIndex(song=>song.id===item.id);
      const changed = !!current;
      current = {item,region,art,play,queue:pos<0?[item]:queue.slice(),pos:Math.max(0,pos),changed:changed && expanded};
      index = -1;
      items = [];
      lines.classList.remove('manual');
      lines.replaceChildren();
      $('follow-line').hidden = true;
      refreshQueue();
      if (panel.matches(':popover-open')) {
        rows.children[current.pos]?.scrollIntoView({block:'nearest',behavior:reduced.matches?'instant':'smooth'});
      }
      if (expanded) display();
      else {
        // Tint the dock with the same static artwork as the mini cover.
        const tint = $('ambient-art');
        tint.hidden = !art;
        tint.onerror = () => { tint.hidden = true; };
        if (art) tint.src = art;
        else tint.removeAttribute('src');
      }
      if (changed) window.nativeMotion?.enter(expanded ? $('now-title').parentElement : $('player-title').parentElement,'content');
      update();
    },
    close() {
      panel.hidePopover();
      rows.replaceChildren();
      releaseGlass();
      expand(false);
      clearArtMotion();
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

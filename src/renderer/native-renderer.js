'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const desktop = window.nativeDesktop;
  const motion = window.nativeMotion;
  const api = (path, method = 'GET', body) => desktop.api(path, { method, body });
  const state = { view: 'browse', session: 'checking', canDownload:false, gateGeneration:0, generation: 0, feed: 'home', detail: null, browseSnapshot:null, preferences: null, pending: new Set(), playing: '', playbackGeneration: 0, playbackItem:null, previewGeneration:0, previewPromise:null };
  let collectionPlayRequest = 0, segmentPlayer = null, playbackStopBarrier = Promise.resolve();
  const releaseStream = () => { segmentPlayer?.dispose(); segmentPlayer = null; };
  const viewHistory = [], detailHistory = [];
  let searching = false, sidebarLibraryRegion = '', sidebarLibraryRequest = 0;
  let runtimeReady = false, pendingCatalog = null;
  let signOutPending = false, reloadHomeOnSignIn = false;
  const sessionNames = { checking: '正在恢复会话', needs_login: '未登录', authenticating: '正在登录', needs_2fa: '等待验证码', needs_interaction: '等待账户验证交互', authenticated: '已验证登录', unverified: '会话暂未验证', runtime_unavailable: '本机服务不可用' };
  const statusNames = { queued: '排队中', running: '下载中', cancelling: '正在取消', succeeded: '完成', partial: '部分完成', failed: '失败', cancelled: '已取消', interrupted: '已中断', skipped: '已跳过', unavailable: '不可用' };
  let catalogMessage = '';
  const notice = text => { $('notice').textContent = text; motion?.feedback($('notice'),text); };
  function catalogNotice(text) {
    catalogMessage = text;
    if (state.view === 'browse') notice(text);
  }
  const node = (tag, text, className) => { const value = document.createElement(tag); if (text !== undefined) value.textContent = text; if (className) value.className = className; return value; };
  const button = (text, action, label = text) => { const value = node('button', text); value.type = 'button'; value.setAttribute('aria-label', label); value.onclick = () => Promise.resolve().then(action).catch(() => notice('操作暂未完成，请检查状态后重试。')); return value; };
  function artworkURL(url) {
    if (!/^https:\/\/[^/]+\.mzstatic\.com\//.test(url || '')) return '';
    return desktop.artworkURL ? desktop.artworkURL(url) : url;
  }
  function image(url) {
    const value = node('img', undefined, 'artwork');
    value.alt = '';
    value.loading = 'lazy';
    const src = artworkURL(url);
    if (src) value.src = src;
    return value;
  }
  function observe(session) {
    const previousSession=state.session;
    state.session = sessionNames[session?.state] ? session.state : 'runtime_unavailable';
    if (typeof session?.runtimeReady === 'boolean') runtimeReady = session.runtimeReady;
    $('account-state').textContent = sessionNames[state.session]; if(state.session !== 'authenticated') state.canDownload=false; $('session-light').dataset.state = state.canDownload ? 'authenticated' : state.session==='authenticated'?'unverified':state.session;
    $('session-light').title = sessionNames[state.session] + ' · 打开登录与状态';
    $('sidebar-session').textContent = sessionNames[state.session];
    if (state.session === 'needs_login' && previousSession !== 'needs_login') { sidebarLibraryRegion=''; ++sidebarLibraryRequest; $('sidebar-playlists').replaceChildren(); }
    syncSignOut();
    if (session?.region && /^[a-z]{2}$/.test(session.region) && !$('region').dataset.selected) {
      if (![...$('region').options].some(option => option.value === session.region)) { const option = node('option', session.region.toUpperCase()); option.value = session.region; $('region').append(option); }
      $('region').value = session.region;
    }
    if(state.session==='authenticated' && sidebarLibraryRegion!==$('region').value)void loadSidebarLibrary();
    for (const control of document.querySelectorAll('[data-download]')) control.disabled = !state.canDownload || control.dataset.available !== 'true';
    if(session?.region) void gate();
    if (state.session === 'authenticated' && previousSession !== 'authenticated') {
      jobNameAttempts.clear();
      if (state.view === 'tasks') void resolveJobNames();
      if (reloadHomeOnSignIn) {
        reloadHomeOnSignIn = false;
        if (state.feed === 'home' && !state.detail && !searching) resetHomeCatalog();
      }
    }
    resumeCatalog();
  }
  async function gate(){const generation=++state.gateGeneration;let ready=false;try{const caps=await api('/api/v1/capabilities');ready=state.session==='authenticated'&&caps.queue?.state==='ready'&&caps.jobExecutorConfigured===true&&caps.qualities?.[$('quality').value]?.available===true;}catch{}if(generation!==state.gateGeneration)return;state.canDownload=ready;$('session-light').dataset.state=ready?'authenticated':state.session==='authenticated'?'unverified':state.session;$('session-light').title=ready?'可提交当前音质的下载任务 · 不保证单曲最终成功':'当前尚不可提交下载 · 打开设置与状态';for(const control of document.querySelectorAll('[data-download]'))control.disabled=!ready||control.dataset.available!=='true';}
  function syncSignOut() {
    const control = $('sign-out');
    control.hidden = !signOutPending && (!desktop.signOut || !['authenticated', 'unverified'].includes(state.session));
    control.disabled = signOutPending || !runtimeReady;
    control.textContent = signOutPending ? '正在退出…' : '退出登录';
  }
  async function signOut() {
    if (signOutPending || $('sign-out').hidden || $('sign-out').disabled) return;
    const feedback = $('sign-out-feedback');
    signOutPending = true;
    syncSignOut();
    feedback.hidden = false;
    feedback.classList.remove('error');
    feedback.textContent = '正在退出登录…';
    try {
      const session = await desktop.signOut();
      if (session?.state !== 'needs_login') throw new Error('native_sign_out_failed');
      observe(session);
      void stopPlayback();
      reloadHomeOnSignIn = true;
      resetHomeCatalog();
      resumeCatalog();
      feedback.textContent = '已退出登录，下载记录和文件已保留。';
    } catch (error) {
      feedback.classList.add('error');
      feedback.textContent = /\bjob_active\b/.test(error?.message || '') ? '请先完成或取消队列中的下载任务，再退出登录。' : '暂时无法退出登录，请稍后重试。';
    } finally {
      signOutPending = false;
      syncSignOut();
    }
  }
  function updateNavigation() {
    document.querySelector('.native-toolbar').hidden = state.view==='browse'&&!!state.detail;
    $('manual-form').hidden = state.view !== 'tasks';
    $('browse-back').disabled = !((state.view==='browse' && (state.detail || searching)) || viewHistory.length);
    for(const control of document.querySelectorAll('[data-feed]')) { const active=state.view==='browse'&&!searching&&control.dataset.feed===state.feed;control.classList.toggle('selected',active);if(active)control.setAttribute('aria-current','page');else control.removeAttribute('aria-current'); }
    $('page-title').textContent = state.view==='browse' ? searching?'搜索':({home:'主页',discover:'新发现',library:'我的歌单'}[state.feed]||'主页') : {tasks:'下载任务',settings:'设置与状态'}[state.view];
    for(const control of document.querySelectorAll('.sidebar-playlist')) {if(state.view==='browse'&&state.detail?.id===control.dataset.id)control.setAttribute('aria-current','page');else control.removeAttribute('aria-current');}
  }
  function view(name, remember = true) {
    const changed = name !== state.view;
    if (changed) motion?.cancelAll();
    if (remember && changed) {
      viewHistory.push(state.view);
      if (viewHistory.length > 20) viewHistory.shift();
    }
    state.view = name;
    if (changed) notice(name === 'browse' ? catalogMessage : '');
    for (const value of ['browse', 'tasks', 'settings']) {
      $(value + '-view').hidden = value !== name;
      for (const control of document.querySelectorAll('[data-view="' + value + '"]')) {
        if (value === name) control.setAttribute('aria-current', 'page');
        else control.removeAttribute('aria-current');
      }
    }
    updateNavigation();
    if (changed) motion?.enter(name==='tasks'?$('page-title'):$(name+'-view'),'page',remember?1:-1);
    if (name === 'tasks') void jobs();
    if (name === 'settings') void settings();
  }
  async function loadSidebarLibrary(force = false) {
    if(!runtimeReady||state.session!=='authenticated')return;
    const region=$('region').value;if(!force&&sidebarLibraryRegion===region)return;sidebarLibraryRegion=region;const request=++sidebarLibraryRequest;
    try {const data=await desktop.api('/api/v1/catalog/library?'+new URLSearchParams({region,offset:'0'}),{method:'GET',catalogScope:'sidebar'});if(request!==sidebarLibraryRequest||state.session!=='authenticated'||region!==$('region').value)return;const list=$('sidebar-playlists');list.replaceChildren();for(const item of(data.groups||[]).flatMap(group=>group.items||[]).filter(item=>item.type==='library-playlists').slice(0,25)){const control=button('',()=>{view('browse');return detail(item);},'查看 '+item.title+' 详情');control.className='sidebar-playlist';control.dataset.id=item.id;control.append(image(item.artwork),node('span',item.title));list.append(control);}updateNavigation();}catch{/* Library failure never blocks the main catalog. */}
  }
  function detailPath(item, region=$('region').value) { const library=item.type==='library-playlists';return '/api/v1/catalog/'+(library?'library-detail':'detail')+'?'+new URLSearchParams({region,id:item.id,...(library?{}:{type:item.type}),offset:'0'}); }
  let prefetchActive=0;const prefetched=new Set();
  function preloadOnIntent(control, path) { if(!desktop.prefetchCatalog)return;let timer;const cancel=()=>{clearTimeout(timer);};const schedule=()=>{cancel();timer=setTimeout(()=>{const target=typeof path==='function'?path():path;if(prefetchActive>=2||prefetched.has(target)||navigator.connection?.saveData)return;prefetched.add(target);if(prefetched.size>256)prefetched.delete(prefetched.values().next().value);prefetchActive++;Promise.resolve(desktop.prefetchCatalog(target)).catch(()=>prefetched.delete(target)).finally(()=>prefetchActive--);},150);};control.addEventListener('pointerenter',schedule);control.addEventListener('focus',schedule);control.addEventListener('pointerleave',cancel);control.addEventListener('blur',cancel);control.addEventListener('click',cancel); }
  // Strip only known share metadata. Keep the original path for the backend's
  // strict URL checks, and never turn an invalid track selector into an album.
  function cleanShareURL(raw) {
    if (typeof raw !== 'string' || raw.length > 2048 || /[#\\\u0000-\u001f]/.test(raw)
        || !/^https:\/\/(?:beta\.|classical\.)?music\.apple\.com\//i.test(raw)) return '';
    const start = raw.indexOf('?');
    if (start < 0) return raw;
    const seen = new Set();
    let selected = '';
    for (const [key, value] of new URLSearchParams(raw.slice(start))) {
      if (seen.has(key)) return '';
      seen.add(key);
      if (key === 'i') {
        if (!/^\d{1,20}$/.test(value)) return '';
        selected = '?i=' + value;
      } else if (key === 'ls') {
        if (!/^(?:[01]|true|false)?$/.test(value)) return '';
      } else if (key === 'l') {
        if (!/^[a-zA-Z0-9._~-]{1,32}$/.test(value)) return '';
      } else if (!['itsct','itscg','uo','at','ct','mt','app'].includes(key) || !/^[a-zA-Z0-9._~-]{1,128}$/.test(value)) {
        return '';
      }
    }
    return raw.slice(0, start) + selected;
  }
  const invalidShareNotice = '链接无效或含不支持的参数，请重新复制 Apple Music 歌曲、专辑或歌单链接。';
  function queueFailureNotice(error, submitting) {
    // Electron can prefix the error with the IPC method. Never echo raw errors or URLs.
    const code = error?.message?.match(/\b[a-z_]+$/)?.[0];
    switch (code) {
      case 'invalid_request': return submitting ? '任务参数无效，请检查链接、音质和已有文件处理方式。' : invalidShareNotice;
      case 'browser_region_unavailable': return '未能在下载地区匹配此内容，请检查「设置与状态」中的下载地区和网络连接。';
      case 'native_auth_required':
      case 'native_session_unverified': return '登录会话尚未验证，请在「账号与服务」中重新验证。';
      case 'service_maintenance':
      case 'native_api_unavailable':
      case 'native_service_unavailable': return '本机下载服务尚未就绪，请稍后重试。';
      case 'native_api_connection_failed': return submitting
        ? '与本机服务的连接中断，请先刷新下载任务，避免重复提交。'
        : '无法连接本机服务，请在「设置与状态」中检查服务状态。';
      case 'native_api_timeout': return submitting
        ? '提交任务超时，请先刷新下载任务，避免重复提交。'
        : '解析链接超时，请检查网络后重试。';
      case 'incomplete_receipt': return '未收到完整的任务确认，请先刷新下载任务，避免重复提交。';
    }
    if (submitting) return '无法确认任务是否已加入，请先刷新下载任务，避免重复提交。';
    return '链接解析失败，请检查本机服务和网络后重试。';
  }
  async function queue(raw, title = '') {
    const url = cleanShareURL(raw);
    if (!url) { notice(invalidShareNotice); return; }
    if (state.session !== 'authenticated') { await desktop.openLogin(); return; }
    if (!state.canDownload) {notice('下载服务或所选音质尚未就绪，请稍后重试。');return;}
    const key = url + '|' + $('quality').value + '|' + $('existing').value; if (state.pending.has(key)) return; state.pending.add(key);
    notice('正在加入下载队列…');
    let submitting = false;
    try {
      let canonical = url;
      if (!/^https:\/\/[^/]+\/[a-z]{2}\/library\/playlists?\//i.test(url)) {
        canonical = (await api('/api/v1/browser-download/resolve', 'POST', { url }))?.url;
        if (typeof canonical !== 'string' || !canonical) throw new Error('native_api_response_invalid');
      }
      submitting = true;
      const result = await api('/api/v1/jobs', 'POST', { urls: [canonical], ...(title ? { titles: [title] } : {}), quality: $('quality').value, existingPolicy: $('existing').value });
      if (!Array.isArray(result?.jobs) || result.jobs.length !== 1 || !result.jobs[0]?.id || result.jobs[0].url !== canonical) throw new Error('incomplete_receipt');
      if (title) rememberJobName(canonical, title);
      notice('已加入下载队列。');
      if (historyOffset || historyFilter) changeHistory(0,'');
    } catch (error) { notice(queueFailureNotice(error, submitting)); }
    finally { state.pending.delete(key); }
  }
  function download(item, text = '') { const label='下载 ' + item.title,control = button('', () => queue(item.url, item.title), label);control.title=label;control.classList.add('download-action');control.append(icon('download'));if(text)control.append(node('span',text));control.dataset.download = ''; control.dataset.available = String(item.downloadable && item.type !== 'music-videos'); control.disabled = !state.canDownload || control.dataset.available !== 'true'; return control; }
  function safePreview(url) { try { const value = new URL(url); return value.protocol === 'https:' && !value.username && !value.password && !value.port && !value.hash && (value.hostname.endsWith('.mzstatic.com') || value.hostname === 'audio-ssl.itunes.apple.com') ? value.href : ''; } catch { return ''; } }
  async function stopPlayback(invalidate = true) { if(invalidate) { window.nativePlayer.close(); ++state.playbackGeneration; ++collectionPlayRequest; } releaseStream(); state.playing = ''; state.playbackItem=null; $('audio').pause(); $('audio').removeAttribute('src'); $('audio').load(); if(invalidate) $('player').hidden = true; playbackStopBarrier = Promise.all([playbackStopBarrier,api('/api/native/playback', 'DELETE').catch(() => {})]); await playbackStopBarrier; }
  function preview(item,generation){
    if(state.previewGeneration===generation)return state.previewPromise;
    state.previewGeneration=generation;
    state.previewPromise=(async()=>{
      if(generation!==state.playbackGeneration)return;
      releaseStream();
      let url=safePreview(item.previewUrl);
      if(!url&&item.discoveryTrack){
        try {const data=await api(detailPath(item,item.discoveryRegion));url=safePreview(data.resource?.previewUrl);}
        catch {/* A discovery entry has no preview until catalog detail is resolved. */}
        if(generation!==state.playbackGeneration)return;
      }
      if(!url){$('audio').pause();$('audio').removeAttribute('src');$('audio').load();$('player-status').textContent='当前歌曲无法播放或试听';return;}
      $('audio').dataset.mode='试听';$('audio').src=url;
      try{await $('audio').play();if(generation===state.playbackGeneration)$('player-status').textContent='试听 · 非完整歌曲';}
      catch{if(generation===state.playbackGeneration)$('player-status').textContent='试听暂不可用';}
    })();
    return state.previewPromise;
  }
  function visibleQueue(row) {
    return [...(row?.parentNode?.children || [])].map(node => node.song).filter(item => item?.type === 'songs' && !item.unavailableReason);
  }
  async function play(item, queue = [], region = $('region').value, advance = false) {
    ++collectionPlayRequest;
    if (!advance && state.playing === item.id && $('audio').src) { if ($('audio').paused) await $('audio').play(); else $('audio').pause(); return; }
    const generation = ++state.playbackGeneration; await stopPlayback(false); if(generation !== state.playbackGeneration) return; state.playing = item.id; state.playbackItem=item;
    const thumbnail = $('player-cover');
    const posterURL = artworkURL(item.artwork);
    window.nativePlayer.set(item, region, posterURL, queue, play);
    thumbnail.hidden = true;
    thumbnail.onload = () => { thumbnail.hidden = false; };
    thumbnail.onerror = () => { thumbnail.hidden = true; };
    if (posterURL) thumbnail.src = posterURL;
    else thumbnail.removeAttribute('src');
    if ($('player').hidden) { $('player').hidden = false; motion?.enter($('player'),'panel'); }
    $('player-title').textContent = item.title + (item.artist ? ' · ' + item.artist : ''); $('player-status').textContent = '正在准备播放…';
    let full = false;
    if (state.session === 'authenticated') {
      try {
        const result = await api('/api/native/playback', 'POST', { id: item.id, region });
        if (generation !== state.playbackGeneration) return;
        if (result.ok === true && result.mode === 'stream') {
          const current = () => generation === state.playbackGeneration && state.previewGeneration !== generation;
          segmentPlayer = new NativeSegmentPlayer($('audio'), result, desktop, () => { if(current())void preview(item,generation); }, text => { if(current())$('player-status').textContent=text; });
          $('audio').dataset.mode='完整播放'; await segmentPlayer.start(); full = true;
        } else if (result.ok === true && result.mode === 'full' && /^http:\/\/127\.0\.0\.1:\d+\/api\/native\/playback\/[a-f0-9]{32}$/.test(result.mediaURL)) { $('audio').dataset.mode='完整播放'; $('audio').src = result.mediaURL; await $('audio').play(); full = true; }
      } catch { /* The single play action may fall back only to a real preview. */ }
    }
    if (generation !== state.playbackGeneration) return;
    if (!full||state.previewGeneration===generation) {await preview(item,generation);return;}
    $('player-status').textContent = '';
  }
  function personalMixGroup(group, path) {
    const route = new URL(path, 'http://fixture').pathname;
    if (!['/api/v1/catalog/home', '/api/v1/catalog/recommendation'].includes(route) || group.type !== 'playlists') return false;
    return (group.items?.length > 0 && group.items.every(item => item.playlistType === 'personal-mix')) || /^(?:playlists made for you|made for you|专属推荐歌单|專屬推薦歌單|为你打造的歌单|為你打造的播放列表)$/i.test((group.title || '').trim());
  }
  async function playCollection(item, control) {
    const request = ++collectionPlayRequest, region = $('region').value;
    control.disabled = true; control.setAttribute('aria-busy', 'true');
    try {
      const data = await api('/api/v1/catalog/detail?' + new URLSearchParams({region, id:item.id, type:item.type, offset:'0'}));
      if (request !== collectionPlayRequest || region !== $('region').value) return;
      const first = (data.tracks || []).find(track => track.type === 'songs' && !track.unavailableReason);
      if (!first) { notice('此歌单暂无可播放的歌曲，请进入详情查看。'); return; }
      await play(first, data.tracks.filter(t => t.type==='songs' && !t.unavailableReason), region);
    } catch { if (request === collectionPlayRequest) notice('暂时无法播放此歌单，请进入详情重试。'); }
    finally { control.disabled = false; control.removeAttribute('aria-busy'); }
  }
  function personalMixCard(item) {
    const value = node('article', undefined, 'catalog-card personal-mix-card artwork-missing');
    const cover = button('', () => detail(item), '查看 ' + item.title + ' 详情');
    cover.className = 'catalog-artwork-action personal-mix-cover';
    preloadOnIntent(cover,()=>detailPath(item));
    const backdrop = image(item.artwork); backdrop.className = 'personal-mix-backdrop';
    const artwork = image(item.artwork); artwork.className = 'personal-mix-artwork';
    artwork.onload = () => value.classList.remove('artwork-missing');
    artwork.onerror = () => value.classList.add('artwork-missing');
    cover.append(backdrop, artwork, node('h3', item.title, 'personal-mix-title'));
    const summary = node('p', item.description || item.artist || 'Apple Music 为你精选', 'personal-mix-summary');
    const playButton = button('▶', () => playCollection(item, playButton), '播放 ' + item.title);
    playButton.className = 'personal-mix-play';
    value.append(cover, summary, playButton);
    return value;
  }
  function card(item, personalMix = false, related = false) {
    if (personalMix && item.type === 'playlists') return personalMixCard(item);
    const value = node('article', undefined, item.type==='artists'?'catalog-card artist-card':'catalog-card');
    {
      const label = '查看 ' + item.title + ' 详情';
      const cover = button('', () => detail(item), label); cover.className = 'catalog-artwork-action'; cover.append(image(item.artwork));
      window.nativeCovers.card(cover, item, $('region').value);
      const title = node('h3'); const link = button(item.title, () => detail(item), label); link.className = 'catalog-title-action'; title.append(link);
      preloadOnIntent(cover,()=>detailPath(item));preloadOnIntent(link,()=>detailPath(item));
      value.append(cover, title);
    }
    value.append(node('p',item.type==='artists'?'艺人':related&&/^\d{4}/.test(item.releaseDate||'')?item.releaseDate.slice(0,4)+'年':item.artist));
    if (item.type === 'songs') {
      const actions = node('div', undefined, 'card-actions');
      value.song = item;
      actions.append(button('▶', () => play(item, visibleQueue(value)), '播放 ' + item.title), download(item));
      value.append(actions);
    }
    return value;
  }
  function track(item, index) {
    const row = node('div', undefined, 'track-row');
    row.song=item;
    row.append(node('span', String(index+1), 'muted'),node('span', item.title),node('span', item.artist, 'muted artist'),
      node('span', item.duration ? Math.floor(item.duration/60000)+':'+String(Math.floor(item.duration/1000)%60).padStart(2,'0') : '', 'muted duration'),
      button('▶', () => play(item,visibleQueue(row)), '播放 '+item.title));
    if (item.type==='songs' && !item.unavailableReason) {
      const add = button('+',()=>{
        if (!window.nativePlayer.append(item,$('region').value)) return notice('请在当前播放地区添加歌曲。');
        notice('已加入播放列表：'+item.title);
      },'加入播放列表 '+item.title);
      add.title='加入播放列表末尾';
      add.className='add-upcoming';
      row.append(add);
    }
    row.append(download(item));
    return row;
  }
  function searchSongRow(item, subtitle=item.artist) {
    const row=node('article',undefined,'search-song-row');row.setAttribute('role','listitem');
    const label='查看 '+item.title+' 详情';
    const cover=button('',()=>detail(item),label);cover.className='catalog-artwork-action search-song-cover';cover.append(image(item.artwork));
    const title=node('h3');const link=button(item.title,()=>detail(item),label);link.className='catalog-title-action';link.title=item.title;title.append(link);
    const copy=node('div',undefined,'search-song-copy');const mobileArtist=node('p',subtitle,'search-song-mobile-artist');copy.append(title,mobileArtist);
    const artist=node('span',item.artist,'search-song-artist');artist.title=item.artist||'';
    const duration=node('span',item.duration>0?Math.floor(item.duration/60000)+':'+String(Math.floor(item.duration/1000)%60).padStart(2,'0'):'—','search-song-duration');
    row.song = item;
    const playButton=button('▶',()=>play(item, visibleQueue(row)),'播放 '+item.title);playButton.className='search-song-play';
    const downloadButton=download(item);downloadButton.className='search-song-download';
    preloadOnIntent(cover,()=>detailPath(item));preloadOnIntent(link,()=>detailPath(item));
    row.append(cover,copy,artist,duration,playButton,downloadButton);return row;
  }
  function searchBestCard(item){
    const control=button('',()=>detail(item),'查看最佳结果 '+item.title+' 详情');control.className='search-best-card'+(item.type==='artists'?' artist-result':'');
    const artwork=image(item.artwork);const copy=node('span',undefined,'search-best-copy');
    const type={artists:'艺人',albums:'专辑',songs:'歌曲',playlists:'歌单','music-videos':'音乐视频'}[item.type]||'作品';
    copy.append(node('strong',item.title),node('span',type+(item.type!=='artists'&&item.artist?' · '+item.artist:'')));
    control.title=item.title;control.append(artwork,copy);preloadOnIntent(control,()=>detailPath(item));return control;
  }
  function searchGroups(data){
    const order=['albums','songs','artists','playlists','music-videos'];
    const priority=kind=>kind==='artists'&&data.bestResults?.[0]?.type==='artists'?-1:order.indexOf(kind)<0?99:order.indexOf(kind);
    return [...(data.groups||[])].sort((a,b)=>priority(a.type)-priority(b.type));
  }
  function detailArtist(item){
    const line=node('p',undefined,'detail-artist');
    const valid=ref=>/^[1-9][0-9]{0,19}$/.test(ref.id||'');
    const refs=(item.artists||[]).filter(valid);
    if(!refs.length&&valid({id:item.artistId}))refs.push({id:item.artistId,name:item.relatedArtist||''});
    if(!refs.length){line.textContent=item.artist||'';return line;}
    if(!refs.some(ref=>ref.name)){line.append(document.createTextNode((item.artist||'')+' '));}
    refs.forEach((ref,index)=>{if(index)line.append(document.createTextNode('、'));const artist={id:ref.id,type:'artists',title:ref.name||'相关艺人'};const link=button(artist.title,()=>detail(artist),'查看艺人 '+artist.title+' 主页');link.className='detail-artist-link';preloadOnIntent(link,()=>detailPath(artist));line.append(link);});
    return line;
  }
  function artistHome(content,data){
    const item=data.resource,home=data.artistHome||{},songs=(home.topSongs||[]).slice(0,9),latest=home.latestRelease;
    const hero=node('section',undefined,'detail-hero artist-hero');const portrait=node('div',undefined,'artist-portrait');portrait.append(image(item.artwork));
    const title=node('div',undefined,'artist-title-row');const first=songs.find(song=>!song.unavailableReason);let playButton;
    playButton=button('▶',()=>first?play(first):playCollection(latest,playButton),'播放 '+item.title);playButton.className='artist-play';playButton.disabled=!first&&!latest;
    title.append(playButton,node('h1',item.title));hero.append(portrait,title);content.append(hero);
    if(latest||songs.length){
      const overview=node('div',undefined,'artist-overview');if(!latest)overview.classList.add('no-latest');
      if(latest){const section=node('section',undefined,'artist-latest');section.setAttribute('aria-label','最新发布');section.append(node('h2','最新发布'));const release=node('div',undefined,'artist-release-card');const cover=button('',()=>detail(latest),'查看 '+latest.title+' 详情');cover.className='catalog-artwork-action';cover.append(image(latest.artwork));const copy=node('div',undefined,'artist-release-copy');
        if(/^\d{4}-\d{2}-\d{2}/.test(latest.releaseDate||'')){const date=new Date(latest.releaseDate.slice(0,10)+'T00:00:00Z');if(!Number.isNaN(date.getTime()))copy.append(node('p',new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'long',day:'numeric',timeZone:'UTC'}).format(date),'artist-release-date'));}
        const heading=node('h3');const link=button(latest.title,()=>detail(latest),'查看 '+latest.title+' 详情');link.className='catalog-title-action';heading.append(link);copy.append(heading);if(latest.trackCount)copy.append(node('p',latest.trackCount+' 首歌曲'));copy.append(download(latest,'下载'));preloadOnIntent(cover,()=>detailPath(latest));preloadOnIntent(link,()=>detailPath(latest));release.append(cover,copy);section.append(release);overview.append(section);}
      if(songs.length){const section=node('section',undefined,'artist-top-songs');section.setAttribute('aria-label','歌曲排行');section.append(node('h2','歌曲排行'));const list=node('div',undefined,'search-song-list');list.setAttribute('role','list');list.setAttribute('aria-label','歌曲排行');for(const song of songs)list.append(searchSongRow(song,[song.albumTitle,/^\d{4}/.test(song.releaseDate||'')?song.releaseDate.slice(0,4)+'年':''].filter(Boolean).join(' · ')||song.artist));section.append(list);overview.append(section);}
      content.append(overview);
    }
  }
  // Keep the wash outside animated catalog containers, including when a
  // detached navigation snapshot is restored without rebuilding the hero.
  new MutationObserver(()=>{
    const tint = $('release-background');
    const src = $('catalog-content').querySelector('.release-hero .release-cover img')?.getAttribute('src');
    tint.hidden = !src;
    if (!src) tint.removeAttribute('src');
    else if (src!==tint.getAttribute('src')) tint.src=src;
  }).observe($('catalog-content'),{childList:true});
  function detailHeader(item, tracks = []) {
    const hero = node('div', undefined, 'detail-hero release-hero');
    hero.resource = item;
    const cover = node('div', undefined, 'release-cover');
    const poster = image(item.artwork);
    poster.loading = 'eager';
    cover.append(poster);
    window.nativeCovers.detail(cover, item, $('region').value);
    const info = node('div', undefined, 'detail-info');
    const type = {albums:'专辑', songs:'歌曲', playlists:'歌单', 'library-playlists':'歌单', 'music-videos':'音乐视频'}[item.type];
    const count = item.trackCount || tracks.length;
    const caption = [type, count > 1 && count + ' 首歌曲'].filter(Boolean).join(' · ');
    if (caption) info.append(node('span', caption, 'release-kind'));
    info.append(node('h1', item.title), detailArtist(item), node('p', detailTraits(item), 'detail-traits'));
    const actions = node('div', undefined, 'card-actions');
    if (tracks.length) actions.append(button('▶ 播放', () => play(tracks.find(track => !track.unavailableReason) || tracks[0], visibleQueue(hero.nextElementSibling))));
    actions.append(download(item, item.type === 'songs' ? '下载' : '下载全部'));
    info.append(actions);
    hero.append(cover, info);
    return hero;
  }
  function detailTraits(item) {const parts=[...(item.genres||[]).slice(0,1)];if(/^\d{4}/.test(item.releaseDate||''))parts.push(item.releaseDate.slice(0,4)+'年');const variants=item.audioVariants||[];if(variants.includes('hi-res-lossless'))parts.push('高解析度无损');else if(variants.includes('lossless'))parts.push('无损');if(variants.includes('dolby-atmos'))parts.push('Dolby Atmos');if(item.contentRating==='explicit')parts.push('E');return parts.join(' · ');}
  function drawDetailMetadata(content) { const item=content.querySelector('.detail-hero')?.resource;if(!item)return;const lines=[];if(/^\d{4}-\d{2}-\d{2}/.test(item.releaseDate||'')){const date=new Date(item.releaseDate.slice(0,10)+'T00:00:00Z');if(!Number.isNaN(date.getTime()))lines.push(new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'long',day:'numeric',timeZone:'UTC'}).format(date));}const list=content.querySelector('.track-list');const count=list.childElementCount,total=item.trackCount||count;const minutes=Math.floor([...list.children].reduce((sum,row)=>sum+Number(row.dataset.duration||0),0)/60000);if(total)lines.push(total+' 首歌曲'+(count>=total&&minutes?' · '+minutes+' 分钟':''));if(item.copyright)lines.push(item.copyright);if(item.recordLabel&&!(item.copyright||'').includes(item.recordLabel))lines.push(item.recordLabel);content.querySelector('.detail-metadata').textContent=lines.join('\n'); }
  async function relatedWorks(item, slot, generation) {
    if(!item.artistId){slot.hidden=true;return;}slot.hidden=false;const title='更多'+(item.relatedArtist||item.artist||'同音乐人')+'的作品';
    try{const data=await api('/api/v1/catalog/artist-albums?'+new URLSearchParams({region:$('region').value,id:item.artistId,offset:'0'}));if(generation!==state.generation||!slot.isConnected)return;const seen=new Set([item.id]),items=(data.groups||[]).flatMap(group=>group.items||[]).filter(value=>{if(value.type!=='albums'||seen.has(value.id))return false;seen.add(value.id);return true;}).slice(0,12);slot.replaceChildren();if(!items.length){slot.hidden=true;return;}slot.append(node('h2',title));const grid=node('div',undefined,'catalog-grid related-grid');for(const value of items)grid.append(card(value,false,true));slot.append(grid);}catch{if(generation!==state.generation||!slot.isConnected)return;slot.replaceChildren(node('h2',title));const feedback=node('div',undefined,'related-feedback');feedback.append(node('span','其他作品暂时无法载入'),button('重试',()=>relatedWorks(item,slot,generation)));slot.append(feedback);}
  }
  function discoverFeature(item, index) {
    const value = node('article',undefined,'discover-feature');
    const label = '查看 ' + item.title + ' 详情';
    const cover = button('',()=>detail(item),label);
    cover.className='catalog-artwork-action discover-feature-cover';
    window.nativeCovers.card(cover, item, $('region').value);
    const artwork = image(item.artwork);
    if(index<2)artwork.loading='eager';
    cover.append(artwork);
    value.append(node('p',item.editorialLabel||(item.type==='albums'?'专辑':'歌单'),'discover-kicker'));
    const title = node('h3');
    const link = button(item.title,()=>detail(item),label);
    link.className='catalog-title-action';link.title=item.title;title.append(link);
    value.append(title,node('p',item.artist,'discover-credit'),cover);
    if(item.description)value.append(node('p',item.description,'discover-description'));
    for(const control of [cover,link])preloadOnIntent(control,()=>detailPath(item));
    return value;
  }
  function renderDiscover(content, data) {
    for(const [index,group] of (data.groups||[]).entries()){
      if(!group.items?.length)continue;
      const featured=group.layout==='featured',tracks=group.layout==='tracks';
      const section=node('section',undefined,'discover-section');
      const title=group.title||(tracks?'新歌':featured?'编辑精选':'新发行与歌单');
      const heading=node('h2',title,featured?'discover-feature-heading':undefined);
      heading.id='discover-heading-'+index;
      section.setAttribute('aria-labelledby',heading.id);
      const row=node('div',undefined,'discover-shelf '+(featured?'discover-feature-shelf':tracks?'discover-track-shelf':'catalog-grid discover-cover-shelf'));
      row.tabIndex=0;
      row.setAttribute('role',tracks?'list':'group');
      row.setAttribute('aria-label',title);
      if(tracks)for(const item of group.items)row.append(searchSongRow({...item,discoveryTrack:true,discoveryRegion:data.storefront||$('region').value}));
      else for(const [i,item] of group.items.entries())row.append(featured?discoverFeature(item,i):card(item));
      const header=node('div',undefined,'discover-section-heading');
      const controls=node('div',undefined,'discover-scroll-actions');
      controls.hidden=true;
      const move = direction => row.scrollBy({left:direction*row.clientWidth});
      const prev=button('‹',()=>move(-1),'向左浏览 '+title);
      const next=button('›',()=>move(1),'向右浏览 '+title);
      section.syncDiscoveryShelf=()=>{
        const end=row.scrollWidth-row.clientWidth;
        controls.hidden=end<=1;
        prev.setAttribute('aria-disabled',String(row.scrollLeft<=1));
        next.setAttribute('aria-disabled',String(row.scrollLeft>=end-1));
      };
      row.addEventListener('scroll',section.syncDiscoveryShelf,{passive:true});
      controls.append(prev,next);header.append(heading,controls);
      section.append(header,row);content.append(section);
    }
    requestAnimationFrame(syncDiscoveryShelves);
  }
  function syncDiscoveryShelves(){for(const section of $('catalog-content').querySelectorAll('.discover-section'))section.syncDiscoveryShelf();}
  window.addEventListener('resize',syncDiscoveryShelves,{passive:true});
  const isDiscover = path => !!path && new URL(path,'http://fixture').pathname==='/api/v1/catalog/discover';
  function catalogCanBrowse(path) {
    const personalFeed = /^\/api\/v1\/catalog\/(home|library)(?:\?|$)/.test(path);
    return runtimeReady && !(personalFeed && ['checking','authenticating'].includes(state.session));
  }
  function catalogWaitNotice() {
    const message = state.session === 'runtime_unavailable' ? '本机服务暂不可用，恢复后将自动加载目录。' : '正在连接音乐目录…';
    if ($('notice').textContent !== message) catalogNotice(message);
  }
  function nextCatalogGeneration() {
    if (pendingCatalog?.groupMore) pendingCatalog.groupMore.disabled = false;
    pendingCatalog = null;
    return ++state.generation;
  }
  function resetHomeCatalog() {
    const generation = nextCatalogGeneration();
    prefetched.clear();
    searching = false;
    state.feed = 'home';
    discardDetail();
    const content = $('catalog-content');
    motion?.cancelTree(content);
    content.replaceChildren();
    $('catalog-more').hidden = true;
    $('refresh-catalog').removeAttribute('aria-busy');
    state.catalogPath = feedPath('home');
    // Settings keeps focus; returning to browse consumes the replacement request.
    pendingCatalog = { path: state.catalogPath, append: false, generation, retried: false };
  }
  function resumeCatalog() {
    if (state.view !== 'browse' || !pendingCatalog || pendingCatalog.generation !== state.generation) return;
    if (!catalogCanBrowse(pendingCatalog.path)) { catalogWaitNotice(); return; }
    const {path, append, retried, groupMore} = pendingCatalog;
    pendingCatalog = null;
    const target = new URL(path, 'http://fixture');
    // A saved session can restore a different region while the request waits.
    if (!append && target.searchParams.has('region')) target.searchParams.set('region', $('region').value);
    void browse(target.pathname + target.search, append, { retried, groupMore });
  }
  async function browse(path, append = false, { retried = false, groupMore } = {}) {
    const discoveryPage=isDiscover(path);
    if(!append && path!==state.catalogPath && (discoveryPage||isDiscover(state.catalogPath))){
      motion?.cancelTree($('catalog-content'));
      $('catalog-content').replaceChildren();
      $('catalog-more').hidden=true;
    }
    if(!append)state.catalogPath=path;
    const generation = nextCatalogGeneration();
    if (groupMore) groupMore.disabled = true;
    if (!catalogCanBrowse(path)) {
      pendingCatalog = { path, append, generation, retried, groupMore };
      $('refresh-catalog').removeAttribute('aria-busy');
      if (state.view === 'browse') catalogWaitNotice();
      return false;
    }
    motion?.cancelTree($('catalog-content'));$('refresh-catalog').setAttribute('aria-busy','true');
    catalogNotice(discoveryPage?'正在读取新发现…':'正在读取目录…');
    try {
      const data = await api(path); if (generation !== state.generation) return;
      const content = $('catalog-content'); if (!append) content.replaceChildren();
      const searchPage=new URL(path,'http://fixture').pathname==='/api/v1/catalog/search';
      // Later relationship pages contain tracks without repeating resource
      // metadata. Append them to the existing detail, keeping its header.
      const appendingTracks=append&&Array.isArray(data.tracks)&&!!content.querySelector('.track-list');
      if (discoveryPage) {
        renderDiscover(content,data);
      } else if ((data.resource&&data.resource.type!=='artists')||appendingTracks) {
        if (!append) {
          const related = node('section', undefined, 'detail-related');
          related.hidden = true;
          content.append(detailHeader(data.resource, data.tracks || []), node('div', undefined, 'track-list'), node('p', '', 'detail-metadata'), related);
          void relatedWorks(data.resource, related, generation);
        }
        const list = content.querySelector('.track-list');
        const start = list.childElementCount;
        const release = content.querySelector('.release-hero')?.resource;
        for (const [index,item] of (data.tracks || []).entries()) {
          const row=track(item,start+index);
          if (release?.type==='albums' && release.artist && item.artist===release.artist) row.classList.add('album-artist');
          row.dataset.duration=String(Math.max(0,item.duration||0));
          list.append(row);
        }
        drawDetailMetadata(content);
      } else {
        if(data.resource?.type==='artists'&&!append)artistHome(content,data);
        if(searchPage&&!append&&data.bestResults?.length){const section=node('section',undefined,'search-best');section.setAttribute('aria-label','最佳结果');section.append(node('h2','最佳结果'));const grid=node('div',undefined,'search-best-grid');for(const item of data.bestResults.slice(0,8))grid.append(searchBestCard(item));section.append(grid);content.append(section);}
        for (const group of searchPage?searchGroups(data):data.groups||[]) {
        const personalMix = personalMixGroup(group, path);
        const songSearch=searchPage&&group.type==='songs';
        if(searchPage&&!group.items?.length)continue;
        let grid=append&&searchPage?[...content.querySelectorAll('[data-search-kind]')].find(value=>value.dataset.searchKind===group.type):null;
        if(!grid){
          const title=personalMix ? '专属推荐歌单' : group.title || ({ songs: '歌曲', artists:'艺人', albums: '专辑', playlists: '歌单', 'library-playlists': '我的歌单' }[group.type] || '推荐');
          content.append(node('h2',title,personalMix?'personal-mixes-heading':undefined));
          const artistPage=state.detail?.type==='artists';
          grid=node('div',undefined,songSearch?'search-song-list':personalMix?'catalog-grid personal-mixes':searchPage||artistPage?'catalog-grid search-collection-grid'+(group.type==='artists'?' search-artists':''):'catalog-grid');
          if(searchPage)grid.dataset.searchKind=group.type;
          if(songSearch){grid.setAttribute('role','list');grid.setAttribute('aria-label',title);}
          if(personalMix){grid.tabIndex=0;grid.setAttribute('role','region');grid.setAttribute('aria-label','专属推荐歌单');}
          content.append(grid);
        }
        for (const item of group.items || []) grid.append(songSearch?searchSongRow(item):card(item,personalMix));
        if(Number.isInteger(group.nextOffset)&&!Number.isInteger(data.nextOffset)){
          const next=new URL(path,'http://fixture');next.searchParams.set('offset',String(group.nextOffset));
          if(group.recommendationId){next.pathname='/api/v1/catalog/recommendation';next.searchParams.delete('term');next.searchParams.delete('type');next.searchParams.set('id',group.recommendationId);}
          else if(next.pathname.endsWith('/search'))next.searchParams.set('type',group.type);
          const more=button('加载更多',()=>browse(next.pathname+next.search,true,{groupMore:more}),'加载更多 '+(group.title||group.type));more.dataset.catalogPage='';content.append(more);
        }
        }
      }
      const next = data.nextOffset; $('catalog-more').hidden = !Number.isInteger(next); $('catalog-more').onclick = () => { const url = new URL(path, 'http://fixture'); url.searchParams.set('offset', String(next)); void browse(url.pathname + url.search, true); };
      groupMore?.remove();
      if(!append)motion?.content(content);
      catalogNotice((data.resource||data.tracks?.length || data.groups?.some(group => group.items?.length)) ? '' : discoveryPage?'当前地区暂无发现内容。':'暂无内容。'); observe({ state: state.session }); return true;
    } catch (error) {
      if (generation === state.generation) {
        // The runtime can restart between the last state poll and this call.
        // Wait for its next readiness report and retry this navigation once.
        if (!retried && /\bnative_runtime_unavailable$/.test(error?.message || '')) {
          runtimeReady = false;
          pendingCatalog = { path, append, generation, retried: true, groupMore };
          if (state.view === 'browse') catalogWaitNotice();
          return false;
        }
        catalogNotice(discoveryPage?'新发现暂时无法载入，请检查网络后重试。':'目录暂不可用，请检查登录与网络后重试。');
        const content=$('catalog-content');
        if(discoveryPage&&!content.querySelector('.discover-section'))content.replaceChildren(button('重新载入',()=>browse(path)));
      }
      return false;
    }
    finally {
      if (groupMore && pendingCatalog?.groupMore !== groupMore) groupMore.disabled = false;
      if (generation === state.generation) $('refresh-catalog').removeAttribute('aria-busy');
    }
  }
  function discardDetail() { state.detail = null; state.browseSnapshot = null;detailHistory.length=0;updateNavigation(); }
  const feedPath = mode => '/api/v1/catalog/' + mode + '?' + new URLSearchParams({region:$('region').value,...(mode==='discover'?{}:{offset:'0'})});
  function feed(mode) { searching=false;discardDetail(); state.feed = mode;updateNavigation(); return browse(feedPath(mode)); }
  function takeSnapshot(){motion?.cancelTree($('catalog-content'));const content=document.createDocumentFragment();const scrolls=[...$('catalog-content').querySelectorAll('.catalog-grid,.search-song-list,.discover-shelf')].map(element=>({element,x:element.scrollLeft,y:element.scrollTop}));const snapshot={content,scrolls,detail:state.detail,path:state.catalogPath,region:$('region').value,moreHidden:$('catalog-more').hidden,moreAction:$('catalog-more').onclick,notice:$('notice').textContent,trigger:document.activeElement,x:window.scrollX,y:window.scrollY};content.append(...$('catalog-content').childNodes);return snapshot;}
  function detail(item, replace=false) {
    const entering = !state.detail;
    if (entering) {
      state.browseSnapshot = takeSnapshot();
    } else if(!replace&&(state.detail.id!==item.id||state.detail.type!==item.type)){detailHistory.push(takeSnapshot());if(detailHistory.length>10)detailHistory.shift();}
    state.detail = item;updateNavigation(); $('catalog-more').hidden = true; $('catalog-more').onclick = null;
    if (entering||!replace) { $('browse-back').focus({preventScroll:true}); window.scrollTo(0, 0); }
    return browse(detailPath(item));
  }
  function closeDetail() {
    if (!state.detail) return;
    motion?.cancelTree($('catalog-content'));$('refresh-catalog').removeAttribute('aria-busy');
    nextCatalogGeneration();
    const snapshot = detailHistory.length?detailHistory.pop():state.browseSnapshot;
    if(snapshot?.detail)state.detail=snapshot.detail;else discardDetail();updateNavigation();
    if (!snapshot || snapshot.region !== $('region').value) { void feed(state.feed); return; }
    state.catalogPath=snapshot.path;
    $('catalog-content').replaceChildren(snapshot.content); $('catalog-more').hidden = snapshot.moreHidden; $('catalog-more').onclick = snapshot.moreAction;
    for(const scroll of snapshot.scrolls||[]){scroll.element.scrollLeft=scroll.x;scroll.element.scrollTop=scroll.y;}
    requestAnimationFrame(syncDiscoveryShelves);
    for (const control of document.querySelectorAll('[data-catalog-page]')) control.disabled = false;
    catalogNotice(snapshot.notice === '正在读取目录…' ? '' : snapshot.notice); observe({state:state.session});
    if (snapshot.trigger?.isConnected) snapshot.trigger.focus({preventScroll:true});
    window.scrollTo(snapshot.x, snapshot.y);
    motion?.content($('catalog-content'),-1);
    const hero=$('catalog-content').querySelector('.detail-hero'),related=$('catalog-content').querySelector('.detail-related');if(hero?.resource?.artistId&&related&&!related.childElementCount)void relatedWorks(hero.resource,related,state.generation);
  }
  function goBack(){if(state.view==='browse'&&state.detail){closeDetail();return;}if(viewHistory.length){view(viewHistory.pop(),false);resumeCatalog();return;}if(searching)void feed(state.feed);}
  const jobCards = new Map(), jobOperations = new Map(), removedJobs = new Set();
  const jobNames = new Map(), jobNameAttempts = new Set(); let resolvingJobName = false;
  try { for (const [url,title] of Object.entries(JSON.parse(localStorage.getItem('native-v2-job-names') || '{}'))) if (typeof title === 'string') jobNames.set(url,title.slice(0,300)); } catch {}
  function rememberJobName(url, title) {
    if (typeof title !== 'string' || !title.trim()) return;
    jobNames.set(url,title.trim().slice(0,300));
    while(jobNames.size>256)jobNames.delete(jobNames.keys().next().value);
    try { localStorage.setItem('native-v2-job-names',JSON.stringify(Object.fromEntries(jobNames))); } catch {}
  }
  function jobResource(job) {
    try {
      const url = new URL(job.url), parts = url.pathname.split('/').filter(Boolean), selected = url.searchParams.get('i');
      const library = parts[1] === 'library';
      const type = selected ? 'songs' : library ? 'library-playlists' : ({album:'albums',song:'songs',playlist:'playlists','music-video':'music-videos'})[parts[1]];
      const id = selected || parts.at(-1);
      if (type && /^(?:\d+|(?:pl\.|p\.)[a-zA-Z0-9.-]+)$/.test(id) && /^[a-z]{2}$/i.test(parts[0])) return {region:parts[0],id,type,library};
    } catch {}
    return null;
  }
  function jobHeading(job) {
    if(job.title)return job.title;
    if(jobNames.has(job.url))return jobNames.get(job.url);
    const resource = jobResource(job);
    if(resource?.type==='songs'){const item=job.items?.find(item=>item.sourceId===resource.id);if(item?.name)return item.name;}
    const kind = resource ? {albums:'专辑',songs:'歌曲',playlists:'歌单','library-playlists':'私人歌单','music-videos':'音乐视频'}[resource.type] : '下载任务';
    return kind + (resource ? ' · ' + resource.id : '');
  }
  async function resolveJobNames() {
    if(resolvingJobName)return;resolvingJobName=true;
    try {
      while(state.view==='tasks'){
        const entry=[...jobCards.values()].find(card=>!card.job.title&&!jobNames.has(card.job.url)&&!jobNameAttempts.has(card.job.url)&&jobResource(card.job));
        if(!entry)break;
        const job=entry.job,resource=jobResource(job);jobNameAttempts.add(job.url);
        try {
          const result=await api('/api/v1/catalog/'+(resource.library?'library-detail':'detail')+'?'+new URLSearchParams({region:resource.region,id:resource.id,...(resource.library?{}:{type:resource.type}),offset:'0'}));
          if(result.resource?.title){rememberJobName(job.url,result.resource.title);for(const card of jobCards.values())if(card.job.url===job.url)card.querySelector('h3').textContent=jobHeading(card.job);}
        } catch { /* Do not block deletion or repeatedly retry catalog on every poll. */ }
      }
    } finally {resolvingJobName=false;}
  }
  const downloadFailures = {
    catalog_track_missing:'资料库有这首曲目，但未返回对应的 Apple Music 目录 ID。',
    track_source_missing:'歌单条目缺少曲目标识，无法识别这首曲目。',
    track_type_unsupported:'此歌单条目不是支持下载的歌曲或音乐视频。',
    duplicate_track:'歌单中已有同一目录曲目，本条已跳过。',
    playlist_no_downloadable_tracks:'未找到可下载的曲目，具体原因见下方各条目。',
    session_verification_pending:'Music 会话未完成复验。可重试未完成曲目。',
    license_failed:'解密许可获取失败。请重新验证会话，并检查该资源的地区与订阅权限。',
    session_rejected:'授权被拒绝（HTTP 401）。请到设置中重新验证或登录。',
    resource_forbidden:'资源访问被拒绝（HTTP 403）。请检查账号地区、订阅和资源权限。',
    resource_not_found:'当前地区找不到此资源（HTTP 404）。请切换下载地区或选择对应版本。',
    catalog_token_failed:'目录 Token 获取失败。请检查服务与网络后重试，无需反复输入验证码。',
    disk_full:'下载盘空间不足。请清理空间或更换下载位置后重试。',
    permission_denied:'无法写入文件。请检查下载目录权限、只读属性和文件占用。',
    decryption_failed:'媒体解密失败。请导出诊断，并检查解密服务后重试。',
    download_result_missing:'下载结果未确认完整。请检查文件并重试失败项，不等同于文件一定不存在。',
    retry_item_not_observed:'重试时未收到这首歌的处理记录，请导出诊断。',
    retry_source_missing:'在更新后的歌单中找不到原曲目，请检查歌单是否有变动。',
    credentials_failed:'下载凭据不可用。请到设置中检查登录与服务状态。',
    metadata_failed:'目录元数据解析失败。请检查地区和网络后重试。',
    manifest_failed:'媒体地址解析失败。请检查地区、资源可用性和网络。',
    manifest_lookup_failed:'请求媒体地址失败，未取得明确错误码。请导出诊断。',
    manifest_lookup_rejected:'媒体地址请求被拒绝，服务未提供明确的 HTTP 状态。请导出诊断。',
    manifest_read_failed:'已取得媒体地址，但读取播放清单失败。请导出诊断。',
    manifest_too_large:'播放清单超过安全读取上限，已停止读取。',
    manifest_queue_timeout_transient:'媒体地址请求排队超时，请稍后重试。',
    manifest_empty_transient:'媒体服务暂未返回播放地址，已自动重试，请稍后再试。',
    manifest_response_invalid:'媒体地址服务响应异常，请重试或导出诊断。',
    quality_unavailable:'这首歌曲暂不提供所选音质，请尝试其他音质。',
    media_failed:'媒体传输或解密失败，现有记录未提供更细原因。请导出诊断后重试。',
    media_http2_transient:'媒体服务器中断了 HTTP/2 传输，请检查网络后重试。',
    media_resume_unavailable_transient:'媒体传输中断，服务器未提供安全续传所需的信息。请重试此曲。',
    media_resume_rejected:'服务器未返回相同文件的预期字节范围，已停止拼接。请重试此曲。',
    media_resume_exhausted:'媒体传输反复中断，已达到续传次数上限。请检查网络后重试此曲。',
    output_failed:'无法准备输出文件。请检查下载位置、空间与文件占用。',
    lyrics_failed:'歌词文件写入失败。请检查下载目录权限与歌词设置。',
    tagging_failed:'音频标签写入失败。请检查文件占用和元数据设置。',
    muxing_failed:'兼容音频封装失败，文件未发布。请导出诊断查看原因，勿将临时文件视为下载完成。',
    publish_failed:'文件保存或重命名失败。请检查文件占用与目录权限。',
    validation_failed:'音频完整性校验失败。请重试此曲，勿将未校验文件视为成功。',
    track_unavailable:'此曲在当前地区没有可下载版本。',
    playlist_access_denied:'无权访问此歌单。请检查账号与歌单权限。',
    playlist_auth_required:'私人歌单需要有效登录。请重新验证会话。',
    playlist_not_found:'歌单不存在，或在当前地区不可用。',
    playlist_pagination_failed:'歌单曲目未能完整获取。请检查网络后重试。'
  };
  function downloadFailure(value) {
    if(value.firstErrorCode && value.firstErrorCode!==value.errorCode && value.status==='failed'){
      return downloadFailure({...value,firstErrorCode:''})+' 首次失败：'+downloadFailure({errorCode:value.firstErrorCode});
    }
    const code=value.errorCode||'',message=String(value.errorMessage||'');
    if(code==='validation_failed'&&/^音频完整性校验失败/.test(message))return message.slice(0,200);
    if(downloadFailures[code])return downloadFailures[code];
    const stage={metadata:'目录解析',manifest:'媒体地址解析',media:'媒体传输'}[code.split('_')[0]]||'下载';
    if(/_timeout_transient$/.test(code))return stage+'超时。请检查网络或本机服务后重试。';
    if(/_dns_transient$/.test(code))return stage+'无法解析服务器地址。请检查 DNS 或代理设置。';
    if(/_connection_transient$/.test(code))return stage+'连接被拒绝或中断。请检查服务与网络。';
    if(/_transient$/.test(code))return /HTTP 429/.test(message)?'上游请求过于频繁（HTTP 429）。请稍后重试。':/HTTP 5xx/.test(message)?'上游服务暂不可用（HTTP 5xx）。请稍后重试。':stage+'遇到临时网络或上游错误，请稍后重试。';
    return message ? '失败原因：'+message.slice(0,400) : '未获得明确失败原因，请导出诊断以便排查。';
  }
  function bytes(value) {const units=['B','KiB','MiB','GiB'];let unit=0;while(value>=1024&&unit<3){value/=1024;unit++;}return value.toFixed(unit?1:0)+' '+units[unit];}
  const jobProgressMemory=new Map();
  function freshTransfer(value){return value&&Number.isFinite(value.at)&&Date.now()-value.at<=4000&&value.at-Date.now()<=2000;}
  function activeTransferItems(job){
    const terminal=new Set((job.items||[]).filter(item=>['succeeded','failed','skipped','unavailable','cancelled','interrupted'].includes(item.status)).map(item=>item.sourceId));
    const seen=new Set();return (Array.isArray(job.transfer?.items)?job.transfer.items:[]).filter(item=>{
      if(typeof item.sourceId!=='string'||seen.has(item.sourceId)||terminal.has(item.sourceId)||!Number.isFinite(item.progress)||item.progress<0||item.progress>.99)return false;
      seen.add(item.sourceId);return true;
    });
  }
  function plannedTransferTotals(job){
    const t=job.transfer?.totals,valid=value=>Number.isSafeInteger(value)&&value>=0;
    if(!freshTransfer(job.transfer)||!t||!valid(t.items)||t.items<1||t.items>100000||!valid(t.unknownItems)||t.unknownItems>t.items||
      !valid(t.bytes)||!valid(t.totalBytes)||!valid(t.processedBytes)||t.bytes>t.totalBytes||t.processedBytes>t.totalBytes||
      typeof t.estimated!=='boolean'||(t.unknownItems>0&&!t.estimated)||!Number.isFinite(t.progress)||t.progress<0||t.progress>.99)return null;
    return t;
  }
  function jobProgress(job){
    const budget=plannedTransferTotals(job);
    const total=Math.max(Number.isFinite(job.total)?Math.max(0,job.total):0,budget?.items||0);
    const done=Math.min(total,['succeeded','failed','skipped','unavailable'].reduce((sum,key)=>sum+(Number.isFinite(job[key])?Math.max(0,job[key]):0),0));
    const active=['running','cancelling'].includes(job.status),fresh=freshTransfer(job.transfer),items=fresh?activeTransferItems(job):[];
    const identity=String(job.attempt||0)+'/'+String(job.startedAt||'')+'/'+total;
    let previous=jobProgressMemory.get(job.id);if(previous?.identity!==identity)previous=null;
    let value=done+items.reduce((sum,item)=>sum+item.progress,0),weighted=!!budget||!!items.length||!!previous?.weighted;
    // A selective retry plan describes this attempt, not prior completed tracks.
    // Retain the existing track-unit fallback when those scopes differ.
    if(active&&budget&&budget.items===total&&budget.totalBytes>0&&budget.unknownItems===0)value=total*budget.progress;
    if(active){value=Math.min(value,total*.99);if(fresh&&previous)value=Math.max(value,Math.min(previous.value,total*.99));}
    value=Math.max(0,Math.min(total,value));
    const unknown=budget?budget.unknownItems>0:items.some(item=>!(Number.isFinite(item.totalBytes)&&item.totalBytes>0)&&item.progress===0);
    const known=total>0&&!unknown&&!(active&&weighted&&!fresh);
    if(!active)jobProgressMemory.delete(job.id);else if(fresh){jobProgressMemory.set(job.id,{identity,value,weighted});if(jobProgressMemory.size>256)jobProgressMemory.delete(jobProgressMemory.keys().next().value);}
    return {total,done,value,known,weighted,percent:total?(value/total*100).toFixed(1).replace(/\.0$/,''):''};
  }
  function applyJobProgress(progress,p){
    progress.setAttribute('aria-label','下载与处理进度');progress.max=p.total||1;if(p.known)progress.value=p.value;else progress.removeAttribute('value');
    progress.setAttribute('aria-valuetext',p.known?(p.weighted?'预估进度 '+p.percent+'%，':'')+'已处理 '+p.done+' 首，共 '+p.total+' 首':'等待有效进度信息');
  }
  function transferAmount(job){
    const budget=plannedTransferTotals(job);
    if(budget)return '已下载 '+bytes(budget.bytes)+(budget.unknownItems>0?' · 总量待确认':' / '+(budget.estimated?'预计总量 ':'总量 ')+bytes(budget.totalBytes));
    const items=activeTransferItems(job);if(!items.length)return '';
    const valid=value=>Number.isSafeInteger(value)&&value>=0;
    if(items.some(item=>!valid(item.bytes)||!valid(item.totalBytes)))return '';
    const received=items.reduce((sum,item)=>sum+item.bytes,0),total=items.reduce((sum,item)=>sum+item.totalBytes,0);
    if(!valid(received)||!valid(total))return '';
    return '当前已接收 '+bytes(received)+(items.some(item=>item.totalBytes===0)?' · 总量待确认':' / '+bytes(total));
  }
  let monitorRequest=null,monitorJobs=[],monitorAt=0,monitorFailed=false;
  function drawMonitor(){
    const progress=$('monitor-progress'),title=$('monitor-title'),detail=$('monitor-detail'),speed=$('monitor-speed');
    const current=monitorJobs.find(job=>job.status==='running')||monitorJobs.find(job=>job.status==='cancelling')||monitorJobs[0];
    const stale=!monitorAt||Date.now()-monitorAt>4500;
    $('download-monitor').classList.toggle('idle', !current && !stale && !monitorFailed);
    $('sidebar-job-count').hidden=!monitorJobs.length;$('sidebar-job-count').textContent=String(monitorJobs.length)+(monitorJobs.length===100?'+':'');
    if(stale||monitorFailed){title.textContent='下载状态暂未更新';detail.textContent=monitorFailed?'连接中断，正在重试…':'等待下载服务响应…';speed.textContent='—';progress.removeAttribute('value');progress.setAttribute('aria-valuetext','状态暂不可用');return;}
    if(!current){title.textContent='暂无下载任务';detail.textContent='当前没有活动下载';speed.textContent='0 B/s';progress.max=1;progress.value=0;progress.setAttribute('aria-valuetext','暂无活动下载');return;}
    title.textContent=jobHeading(current);
    const fresh=monitorJobs.filter(job=>['running','cancelling'].includes(job.status)&&job.transfer&&Number.isFinite(job.transfer.at)&&Date.now()-job.transfer.at<=4000&&job.transfer.at-Date.now()<=2000);
    const downloading=fresh.filter(job=>job.transfer.phase==='downloading');
    const bps=downloading.reduce((sum,job)=>sum+(Number.isFinite(job.transfer.bytesPerSecond)?Math.max(0,job.transfer.bytesPerSecond):0),0);
    speed.textContent=downloading.length?bytes(bps)+'/s':'—';
    const p=jobProgress(current),{total,done}=p;
    const phase=current.status==='queued'?'排队中':current.status==='cancelling'?'正在取消':fresh.find(job=>job.id===current.id)?({preparing:'正在解析',downloading:'正在下载',decrypting:'正在解密',tagging:'正在写入标签',publish:'正在保存',processing:'正在处理'}[current.transfer?.phase]||'正在处理'):'等待传输状态';
    const amount=plannedTransferTotals(current)?transferAmount(current):'';
    detail.textContent=phase+(p.weighted&&p.known?' · 预估 '+p.percent+'%':'')+(amount?' · '+amount:total?' · 已处理 '+done+' / '+total+' 首':' · 正在解析曲目')+(monitorJobs.length>1?' · '+monitorJobs.length+(monitorJobs.length===100?'+':'')+' 项活动任务':'');
    applyJobProgress(progress,p);
  }
  function refreshMonitor(){if(monitorRequest)return monitorRequest;monitorRequest=(async()=>{try{const result=await api('/api/v1/jobs?active=true&limit=100&summary=true');if(!Array.isArray(result.jobs))throw new Error('invalid_jobs');monitorJobs=result.jobs.filter(job=>['queued','running','cancelling'].includes(job.status)&&!removedJobs.has(job.id));monitorAt=Date.now();monitorFailed=false;}catch{monitorFailed=true;}drawMonitor();})().finally(()=>monitorRequest=null);return monitorRequest;}
  function drawJobTransfer(card) {
    const job=card.job,field=card.querySelector('.job-transfer'),value=job.transfer;
    const p=jobProgress(job);applyJobProgress(card.querySelector('progress'),p);
    if(!['running','cancelling'].includes(job.status)){field.textContent='';return;}
    if(!freshTransfer(value)||!Number.isFinite(value.bytesPerSecond)||!Number.isFinite(value.bytes)){field.textContent='等待传输状态…';return;}
    const phase={preparing:'正在解析',downloading:'正在下载',processing:'正在处理',decrypting:'正在解密',tagging:'正在写入标签',publish:'正在保存'}[value.phase]||'正在处理';
    const amount=transferAmount(job)||'本次已接收 '+bytes(Math.max(0,value.bytes));
    const speed=value.phase==='downloading'?bytes(Math.max(0,value.bytesPerSecond))+'/s':'';
    const detail=phase+(p.weighted&&p.known?' · 预估 '+p.percent+'%':'')+' · '+amount;
    if(field.firstElementChild?.textContent!==detail||field.lastElementChild?.textContent!==speed)
      field.replaceChildren(node('span',detail),node('strong',speed));
  }
  let jobRefresh = null, jobListVersion = 0, jobListFailed = false, removalAcknowledged = false;
  const jobOperationErrors = {
    output_busy: '其他下载或文件删除正在进行。请稍后重试，或选择“仅删除任务”保留文件。',
    job_deleting: '此任务正在删除，请等待完成后刷新列表。',
    file_in_use: '文件正在被其他程序使用。请关闭播放器等程序后重试；任务记录已保留。',
    file_access_denied: '没有权限删除文件，或文件为只读。请检查权限，或选择“仅删除任务”。',
    file_changed: '文件已被修改，为避免误删已保留。可选择“仅删除任务”保留文件。',
    file_delete_failed: '部分文件未能删除，任务记录已保留。请检查文件占用和权限后重试，也可仅删除任务。',
    job_active: '任务仍在运行，请先取消，等待结束后再删除。',
    native_auth_required: '请先完成登录与会话验证，再继续任务。',
    service_maintenance: '服务正在停止或更新，请稍后重试。'
  };
  function jobError(error) {
    const message = String(error?.message || error || '');
    for (const [code, text] of Object.entries(jobOperationErrors)) if (new RegExp('\\b' + code + '\\b').test(message)) return text;
    if (/abort|timeout|timed out/i.test(message)) return '请求超时，结果尚未确认。正在刷新任务状态，请确认后再重试。';
    return '操作未完成，任务记录未确认删除。请检查本机服务后重试。';
  }
  function syncJobOperation(card) {
    const operation = jobOperations.get(card.dataset.jobId);
    card.setAttribute('aria-busy', String(!!operation));
    for (const control of card.querySelectorAll('[data-job-action]')) {
      control.disabled = !!operation;
      const label = operation?.action === control.dataset.jobAction ? (operation.deleting ? '正在删除…' : '正在处理…') : control.dataset.label;
      if (control.textContent !== label) {
        control.textContent = label;
        control.setAttribute('aria-label', label);
      }
    }
  }
  async function refreshJobsAfterMutation() {
    if (jobRefresh) await jobRefresh;
    if (state.view === 'tasks') await jobs();
  }
  const jobWaitingForSession = job => job.status === 'running' && job.waitingForSession === true;

  async function jobAction(id, action) {
    if (jobOperations.has(id) || removedJobs.has(id)) return;
    const deleting = action === 'record' || action === 'files';
    if (action === 'files' && !confirm('删除此任务及其拥有的下载文件？')) return;
    const card = jobCards.get(id);
    if (!card) return;
    if (action === 'recheck' && !jobWaitingForSession(card.job)) return;
    if (action === 'continue' && card.job.status !== 'interrupted') return;
    jobOperations.set(id, { action, deleting }); ++jobListVersion; removalAcknowledged = false;
    const feedback = card.querySelector('.job-feedback');
    feedback.textContent = deleting ? '正在删除，请稍候…' : action === 'recheck' ? '正在重新验证会话…' : '正在处理…'; feedback.classList.remove('error');motion?.feedback(feedback,feedback.textContent);
    syncJobOperation(card);
    const suffix = { record: '/record', files: '', cancel: '/cancel', retry: '/retry', continue: '/retry' }[action];
    try {
      if (action === 'recheck') {
        const session = await api('/api/native/recheck', 'POST');
        feedback.textContent = session?.state === 'authenticated' ? '会话已验证，任务将继续下载未完成的曲目。' :
          session?.state === 'needs_login' ? '需要重新登录，请打开登录与状态。' : '会话尚未恢复，恢复后任务会自动继续。';
        return;
      }
      try { await api('/api/v1/jobs/' + id + suffix, deleting ? 'DELETE' : 'POST'); }
      catch (error) { if (!deleting || !/\bnot_found\b/.test(String(error?.message || error))) throw error; }
      ++jobListVersion;
      if (deleting) {
        removedJobs.add(id); jobCards.delete(id); motion?.cancelTree(card);card.remove(); removalAcknowledged = true;
        $('jobs-status').textContent = action === 'record' ? '任务已删除，下载文件已保留。' : '任务及其拥有的文件已删除。';
      } else { feedback.textContent = action === 'cancel' ? '已请求取消。' : action === 'continue' ? '任务已重新排队，将继续下载未完成的曲目。' : '已请求重试。'; }
    } catch (error) {
      feedback.textContent = action === 'recheck' ? '暂时无法重新验证，任务将在会话恢复后自动继续。' : jobError(error); feedback.classList.add('error');
      motion?.feedback(feedback,feedback.textContent);
    } finally {
      jobOperations.delete(id); syncJobOperation(card);
      void refreshJobsAfterMutation();
    }
  }
  // The poll only receives counts and a revision. Keep at most one page of
  // track rows per expanded job; a closed card never requests its items.
  function jobDetails(card) {
    const limit=50, panel=node('details',undefined,'job-details'), caption=node('summary');
    const captionText=node('span');
    caption.append(captionText,icon('down'));
    const rows=node('ul'), controls=node('div',undefined,'job-page-controls'), status=node('span');
    status.setAttribute('role','status');
    const previous=button('上一页',()=>changePage(-limit)), next=button('下一页',()=>changePage(limit));
    const retry=button('重试加载',()=>{seenRevision=null;void refresh();});
    retry.hidden=true;
    controls.append(previous,status,next,retry);panel.append(caption,controls,rows);
    let offset=0, loadedOffset=-1, seenRevision=null, responseRevision=null, seenWaiting=false, signature='', pending=false;
    const visible=()=>panel.open&&state.view==='tasks'&&jobCards.get(card.job.id)===card;
    function changePage(delta) {
      offset+=delta;loadedOffset=-1;
      rows.replaceChildren();signature='';rows.scrollTop=0;
      sync();
    }
    function sync() {
      const count=card.job.itemCount||0;
      const label='曲目明细（'+count+' 首）';
      if(captionText.textContent!==label) {
        captionText.textContent=label;
        caption.title=label;
      }
      panel.hidden=!count;
      previous.hidden=next.hidden=count<=limit;
      const lastOffset=Math.floor(Math.max(0,count-1)/limit)*limit;
      if(offset>lastOffset){offset=lastOffset;loadedOffset=-1;signature='';rows.replaceChildren();}
      previous.disabled=offset===0;next.disabled=offset+limit>=count;
      if(count&&visible())void refresh();
    }
    async function refresh() {
      const job=card.job, revision=job.itemsRevision, start=offset;
      if(!visible()||pending||!job.itemCount||loadedOffset===start&&seenWaiting===jobWaitingForSession(job)&&(revision===seenRevision||revision===responseRevision))return;
      pending=true;rows.setAttribute('aria-busy','true');retry.hidden=true;
      if(loadedOffset!==start)status.textContent='正在加载曲目…';
      try {
        const page=await api('/api/v1/jobs/'+encodeURIComponent(job.id)+'/items?offset='+start+'&limit='+limit);
        if(!visible()||offset!==start)return;
        if(!Array.isArray(page.items)||page.items.length>limit||!Number.isSafeInteger(page.total)||page.total<0||typeof page.revision!=='string')throw Error('invalid_item_page');
        // A poll may already have observed newer durable item state in flight.
        if(card.job.itemsRevision!==revision&&page.revision!==card.job.itemsRevision)return;
        loadedOffset=start;seenRevision=revision;responseRevision=page.revision;
        const waiting=jobWaitingForSession(card.job);seenWaiting=waiting;
        // A change on another page need not disturb selection or scroll here.
        const newSignature=JSON.stringify([start,waiting,page.items]);
        if(signature!==newSignature) {
          const scroll=rows.scrollTop, fragment=document.createDocumentFragment();
          for(const item of page.items){
            const paused=waiting&&item.status==='interrupted'&&item.errorCode==='session_verification_pending';
            const row=node('li');
            row.dataset.status=item.status;
            row.append(node('span',item.name||item.sourceId),node('span',' · '+(paused?'等待会话恢复':statusNames[item.status]||item.status),'job-item-status'));
            if(['failed','unavailable','interrupted'].includes(item.status)||(item.status==='skipped'&&item.errorCode==='duplicate_track'))
              row.append(node('p',paused?'恢复后自动续跑未完成的曲目。':downloadFailure(item),'job-item-failure'));
            if(item.status==='succeeded'&&item.audioIntegrity?.repairApplied&&item.audioIntegrity.repairedFrameCount>0)
              row.append(node('p','已兼容修复 '+item.audioIntegrity.repairedFrameCount+' 个异常音频帧','job-item-note'));
            fragment.append(row);
          }
          rows.replaceChildren(fragment);rows.scrollTop=scroll;signature=newSignature;
        }
        status.textContent=page.items.length?(start+1)+'–'+(start+page.items.length)+' / '+page.total+' 首':'暂无曲目';
      } catch {
        if(!visible()||offset!==start||card.job.itemsRevision!==revision)return;
        loadedOffset=start;seenRevision=revision;responseRevision=null;seenWaiting=jobWaitingForSession(card.job);
        status.textContent='曲目明细加载失败';retry.hidden=false;
      } finally {
        pending=false;rows.removeAttribute('aria-busy');
        if(visible()&&(offset!==start||card.job.itemsRevision!==revision))void refresh();
      }
    }
    panel.ontoggle=sync;
    return {element:panel,update:sync};
  }
  function jobCounts(job) {
    const parts = [];
    if (job.total > 0) parts.push(job.total + ' 首');
    if (job.succeeded && job.succeeded !== job.total) parts.push('成功 ' + job.succeeded);
    if (job.failed) parts.push('失败 ' + job.failed);
    if (job.skipped) parts.push('跳过 ' + job.skipped);
    if (job.unavailable) parts.push('不可用 ' + job.unavailable);
    return parts.join(' · ');
  }
  function drawJob(job) {
    let card = jobCards.get(job.id);
    if (!card) {
      card = node('article', undefined, 'job'); card.dataset.jobId = job.id;
      const feedback = node('p', '', 'job-feedback'); feedback.setAttribute('role', 'status');
      const heading=node('div',undefined,'job-heading');const folderStatus=node('p','','job-folder-feedback');folderStatus.setAttribute('role','status');let folder;
      folder=button('',async()=>{if(folder.disabled)return;folder.disabled=true;folder.setAttribute('aria-busy','true');try{const result=await desktop.revealJobFolder(job.id);folderStatus.textContent=result?.revealed===false?'已打开下载目录，任务尚无可定位文件。':'';}catch(error){folderStatus.textContent=/native_directory_missing/.test(error?.message||'')?'保存目录不存在，请检查磁盘或目录。':'无法打开所在文件夹，请稍后重试。';}finally{folder.disabled=!desktop.revealJobFolder;folder.removeAttribute('aria-busy');}},'打开所在文件夹');folder.className='job-folder-button';folder.title='打开所在文件夹';folder.disabled=!desktop.revealJobFolder;
      folder.append(icon('folder'));
      const summary=node('p',undefined,'job-summary');
      summary.append(node('span',undefined,'job-state'),node('span',undefined,'job-counts'));
      heading.append(node('h3'),summary);
      const tools=node('div',undefined,'job-tools');
      tools.append(node('div',undefined,'job-actions'),folder);
      card.detailsView=jobDetails(card);
      const dot=node('span',undefined,'job-dot');
      dot.setAttribute('aria-hidden','true');
      card.append(dot,heading,tools,node('progress'),node('p','','job-transfer'),
        node('p','','job-failure'),folderStatus,feedback,card.detailsView.element);
      jobCards.set(job.id, card);
    }
    card.job=job;card.querySelector('h3').textContent = jobHeading(job);card.querySelector('h3').title=job.url;drawJobTransfer(card);
    const waitingForSession=jobWaitingForSession(job);
    const actionStatus = waitingForSession ? 'waiting-for-session' : job.status;
    const summary=card.querySelector('.job-summary');
    if(card.dataset.status!==actionStatus) {
      if(card.dataset.status)motion?.enter(summary,'feedback');
      card.dataset.status=actionStatus;
      const label=waitingForSession?'等待会话恢复':statusNames[job.status]||job.status;
      card.querySelector('.job-dot').title=label;
      summary.querySelector('.job-state').textContent=label;
      summary.title=label;
    }
    const counts=jobCounts(job);
    const counter=summary.querySelector('.job-counts');
    if(counter.textContent!==counts)counter.textContent=counts;
    card.querySelector('.job-failure').textContent=['failed','partial','interrupted'].includes(job.status)?downloadFailure(job.errorCode&&job.errorCode!=='execution_failed'?job:(job.firstFailedItem||job)):'';
    card.detailsView.update();
    // Preserve the actual button nodes across polling, including pointer-down
    // to pointer-up. Do not rebuild a pending action even if its status changes.
    if (card.actionStatus !== actionStatus && !jobOperations.has(job.id)) {
      const actions = card.querySelector('.job-actions'); actions.replaceChildren();
      const tools=card.querySelector('.job-tools');
      tools.querySelector('.job-more')?.remove();
      tools.querySelector('.job-menu')?.remove();
      const add = (label, action, parent=actions) => {
        const control = button(label, () => jobAction(job.id, action));
        control.dataset.jobAction = action;
        control.dataset.label = label;
        parent.append(control);
      };
      if (['queued', 'running', 'cancelling'].includes(job.status)) {
        if (waitingForSession) add('继续', 'recheck');
        add('取消', 'cancel');
      }
      else {
        if (job.status === 'interrupted') add('继续', 'continue');
        else if (['failed', 'partial', 'cancelled'].includes(job.status)) add('重试失败项', 'retry');
        const more=node('button',undefined,'job-more'), menu=node('div',undefined,'job-menu');
        more.type='button';
        more.title='更多操作';
        more.setAttribute('aria-label',more.title);
        more.append(icon('more'));
        menu.popover='auto';
        more.popoverTargetElement=menu;
        add('仅删除任务', 'record',menu);
        add('删除任务与文件', 'files',menu);
        tools.append(more,menu);
      }
      card.actionStatus = actionStatus;
    }
    syncJobOperation(card);
    return card;
  }
  let historyOffset=0,historyFilter='',retryingHistory=false;
  function historyPath(offset,filter){
    return '/api/v1/jobs?limit=30&summary=true'+(offset?'&offset='+offset:'')+(filter?'&filter='+filter:'');
  }
  function changeHistory(offset,filter){
    historyOffset=offset;historyFilter=filter;++jobListVersion;
    for(const b of $('history-filters').children)b.setAttribute('aria-pressed',String(b.dataset.filter===filter));
    $('history-prev').disabled=$('history-next').disabled=true;
    void refreshJobsAfterMutation();
  }
  for(const b of $('history-filters').children)b.onclick=()=>changeHistory(0,b.dataset.filter);
  $('history-prev').onclick=()=>changeHistory(Math.max(0,historyOffset-30),historyFilter);
  $('history-next').onclick=()=>changeHistory(historyOffset+30,historyFilter);
  $('history-retry').onclick=async()=>{
    if(retryingHistory)return;
    retryingHistory=true;
    const control=$('history-retry'),status=$('jobs-status'),targets=new Map();
    control.disabled=true;
    try{
      status.textContent='正在查找所有任务中的失败曲目…';
      const snapshot=await api('/api/v1/jobs?retryTargets=true');
      if(!Array.isArray(snapshot.targets))throw Error('invalid_snapshot');
      for(const {id,attempt} of snapshot.targets){
        if(typeof id!=='string'||!id||!Number.isSafeInteger(attempt)||attempt<0)throw Error('invalid_target');
        targets.set(id,attempt);
      }
      if(!targets.size){status.textContent='没有可单独重试的失败曲目。';return;}
      if(!confirm('重试全部历史记录中 '+targets.size+' 个任务的失败曲目？已成功的曲目不会重下，暂停的任务不会恢复。')){status.textContent='';return;}
      let done=0,processed=0;
      for(const [id,attempt] of targets){
        if(!jobOperations.has(id)&&!removedJobs.has(id)){
          try{await api('/api/v1/jobs/'+id+'/retry?failedOnlyAttempt='+attempt,'POST');done++;}catch{}
        }
        status.textContent='正在重新排队 '+(++processed)+' / '+targets.size;
      }
      ++jobListVersion;
      await refreshJobsAfterMutation();
      status.textContent='已重新排队 '+done+' 个任务。'+(done<targets.size?'另有 '+(targets.size-done)+' 个任务状态已变化或未能入队。':'');
    }catch{status.textContent='未能读取完整任务列表，请刷新后再试。';}
    finally{retryingHistory=false;control.disabled=false;}
  };
  function jobs() {
    if (jobRefresh) return jobRefresh;
    const version = jobListVersion;
    jobRefresh = (async () => {
      try {
        const result = await api(historyPath(historyOffset,historyFilter));
        if (state.view !== 'tasks' || version !== jobListVersion) return;
        if(!Array.isArray(result.jobs))throw Error('invalid_jobs');
        if(historyOffset&&!result.jobs.length){changeHistory(historyOffset-30,historyFilter);return;}
        $('history-pages').hidden=!historyOffset&&!result.hasMore;
        $('history-prev').disabled=!historyOffset;
        $('history-next').disabled=!result.hasMore;
        $('history-page').textContent='第 '+(1+historyOffset/30)+' 页';
        const list = $('jobs'), visible = new Set();
        list.querySelector('.jobs-empty')?.remove();
        let previous = null;
        for (const job of result.jobs || []) {
          if (removedJobs.has(job.id)) continue;
          visible.add(job.id); const card = drawJob(job);
          const next = previous ? previous.nextElementSibling : list.firstElementChild;
          if (next !== card) {const entering=!card.isConnected;list.insertBefore(card, next);if(entering)motion?.enter(card.querySelector('h3'),'card');}
          previous = card;
        }
        for (const [id, card] of jobCards) if (!visible.has(id) && !jobOperations.has(id)) { motion?.cancelTree(card);card.remove(); jobCards.delete(id); }
        if (!jobCards.size) list.append(node('p', historyFilter?'没有符合筛选条件的任务。':'还没有下载任务。', 'jobs-empty'));
        void resolveJobNames();
        if (jobListFailed) { $('jobs-status').textContent = ''; jobListFailed = false; }
      } catch {
        if (state.view !== 'tasks' || version !== jobListVersion) return;
        jobListFailed = true;
        $('jobs-status').textContent = removalAcknowledged ? '任务已删除，但列表刷新失败，稍后会自动重试。' : '任务列表刷新失败，已保留当前列表，稍后会自动重试。';
      }
    })().finally(() => { jobRefresh = null; });
    return jobRefresh;
  }
  // Reuse the built-in catalog storefronts, before session-specific options can be appended.
  const regionChoices = { '': '自动', ...Object.fromEntries([...$('region').options].map(option => [option.value, option.textContent])) };
  const regionValues = Object.keys(regionChoices);
  const fields = [['downloadRegion','下载地区',regionValues],['metadataRegion','元数据匹配地区',regionValues],['lyricsRegion','歌词地区',regionValues],['language','元数据语言',['','zh-CN','zh-TW','en-US','ja']],['lyricsType','歌词类型',['lyrics','syllable-lyrics']],['lyricsFormat','歌词格式',['lrc','ttml']],['coverFormat','封面格式',['jpg','png']],['coverSize','封面尺寸',['500x500','1000x1000','3000x3000','5000x5000']],['alacMax','ALAC 采样率上限',[44100,48000,96000,192000]],['audioIntegrityPolicy','音频完整性',['compatible','strict_lossless']],['saveLyrics','保存歌词文件'],['embedLyrics','嵌入歌词'],['embedCover','嵌入封面'],['saveArtistCover','保存艺人封面'],['saveAnimatedArtwork','保存动态封面'],['useSongInfoForPlaylist','歌单保留原专辑标签和曲序']];
  const preferenceChoices={downloadRegion:regionChoices,metadataRegion:{...regionChoices,'':'自动 · 跟随账号地区'},lyricsRegion:regionChoices,language:{'':'自动 · 跟随歌曲语言','zh-CN':'简体中文','zh-TW':'繁体中文','en-US':'英语',ja:'日语'},lyricsType:{lyrics:'逐行歌词','syllable-lyrics':'逐字歌词'},lyricsFormat:{lrc:'LRC',ttml:'TTML'},coverFormat:{jpg:'JPG',png:'PNG'},coverSize:{'500x500':'500 × 500 px','1000x1000':'1000 × 1000 px','3000x3000':'3000 × 3000 px','5000x5000':'5000 × 5000 px'},alacMax:{44100:'44.1 kHz',48000:'48 kHz',96000:'96 kHz',192000:'192 kHz'},audioIntegrityPolicy:{compatible:'兼容模式（默认）',strict_lossless:'严格无损'}};
  const preferenceLabel=(key,value)=>Object.hasOwn(preferenceChoices[key]||{},String(value))?preferenceChoices[key][String(value)]:String(value);
  function drawPreferences(value) { value = {...value,audioIntegrityPolicy:value.audioIntegrityPolicy==='strict_lossless'?'strict_lossless':'compatible'}; state.preferences = value; $('preference-fields').replaceChildren(); for (const [key, label, options] of fields) { const field = node('label', label, options ? '' : 'check'); const control = node(options ? 'select' : 'input'); control.dataset.preference = key; if (options) { for (const choice of options) { const option = node('option', preferenceLabel(key,choice)); option.value = String(choice); control.append(option); } if (![...control.options].some(option => option.value === String(value[key]))) { const option = node('option', preferenceLabel(key,value[key])); option.value = String(value[key]); control.append(option); } control.value = String(value[key]); } else { control.type = 'checkbox'; control.checked = value[key]; } field.append(control); $('preference-fields').append(field); } $('filename').value = value.songFileFormat;
    const albumTags = $('preference-fields').querySelector('[data-preference="useSongInfoForPlaylist"]');
    const hint = node('p', '关闭后，歌单名称和排序会替代原专辑名和曲序。文件名排序不受影响。');
    hint.id = 'playlist-tag-hint';
    albumTags.setAttribute('aria-describedby', hint.id);
    $('preference-fields').append(hint);
    albumTags.onchange = () => { hint.hidden = albumTags.checked; };
    albumTags.onchange();
    const audioIntegrity = $('preference-fields').querySelector('[data-preference="audioIntegrityPolicy"]');
    const audioHint = node('p');
    audioHint.id = 'audio-integrity-hint';
    const syncAudioHint = () => { audioHint.textContent = audioIntegrity.value === 'strict_lossless' ? '检测到音频数据异常时停止保存，不执行兼容修复。' : '自动修复已知的音频帧格式异常，尽可能保证完整播放。'; };
    audioIntegrity.setAttribute('aria-describedby', audioHint.id);
    audioIntegrity.addEventListener('change', syncAudioHint);
    syncAudioHint();
    $('preference-fields').append(audioHint);
    $('folder-format').value = value.folderFormat ?? '';
    $('folder-format').setCustomValidity('');
  }
  async function cacheSettings(){if(!desktop.cacheInfo){$('cache-usage').textContent='缓存设置需要新版桌面服务。';$('save-cache-limit').disabled=true;$('clear-cache').disabled=true;return;}try{const info=await desktop.cacheInfo();$('cache-limit').value=String(info.limitMB);$('cache-usage').textContent=info.available?'已用 '+bytes(info.usedBytes)+' / '+info.limitMB+' MB · '+info.entries+' 项目录与封面缓存':'缓存暂不可用，仍可在线浏览。';}catch{$('cache-usage').textContent='暂时无法读取缓存占用。';}}
  async function settings() {void cacheSettings(); try { const [preferences, concurrency, current] = await Promise.all([api('/api/v1/settings/download'), api('/api/v1/settings/download-concurrency'), api('/api/native/state')]); drawPreferences(preferences.settings); $('concurrency').value = concurrency.downloadConcurrency; $('download-directory').textContent = current.downloadDirectory || ''; $('runtime-state').textContent = current.runtime.phase === 'ready' ? 'Windows 原生服务 · 已就绪' : 'Windows 原生服务 · 正在启动'; } catch { notice('设置暂不可用，请检查本机服务。'); } }
  $('choose-download-directory').disabled=!desktop.chooseDownloadDirectory;
  $('choose-download-directory').onclick=async()=>{const control=$('choose-download-directory');if(control.disabled)return;control.disabled=true;try{const result=await desktop.chooseDownloadDirectory();if(result&&!result.canceled){$('download-directory').textContent=result.directory;$('directory-feedback').textContent='下载位置已保存，新任务生效；已有任务保留原位置。';}}catch(error){$('directory-feedback').textContent=/native_directory_denied/.test(error?.message||'')?'该目录不可写入，请重新选择。':'下载位置未更改，请检查目录后重试。';}finally{control.disabled=!desktop.chooseDownloadDirectory;}};
  $('save-cache-limit').onclick=async()=>{const limit=Number($('cache-limit').value);if(!$('cache-limit').value.trim()||!Number.isInteger(limit)||limit<0||limit>10240){$('cache-feedback').textContent='请输入 0–10240 MB，0 为关闭缓存。';return;}const control=$('save-cache-limit');control.disabled=true;try{await desktop.setCacheLimit(limit);prefetched.clear();await cacheSettings();$('cache-feedback').textContent=limit?'缓存上限已调整，超出容量的旧缓存已自动清理。':'缓存已关闭并清理。';}catch{$('cache-feedback').textContent='调整未完成，请重试。';}finally{control.disabled=false;}};
  $('clear-cache').onclick=async()=>{const control=$('clear-cache');control.disabled=true;try{await desktop.clearCache();prefetched.clear();await cacheSettings();$('cache-feedback').textContent='缓存已清理，下载文件与登录会话不受影响。';}catch{$('cache-feedback').textContent='清理未完成，请重试。';}finally{control.disabled=false;}};
  $('refresh-catalog').onclick=async()=>{const control=$('refresh-catalog');control.disabled=true;try{if(state.view==='tasks'){await Promise.all([jobs(),refreshMonitor()]);return;}if(state.view==='settings'){await settings();return;}nextCatalogGeneration();await desktop.refreshCatalog?.();prefetched.clear();detailHistory.length=0;void loadSidebarLibrary(true);if(state.detail){state.browseSnapshot=null;await detail(state.detail,true);}else if(searching)await browse(state.catalogPath);else await feed(state.feed);}catch{notice('刷新未完成，请稍后重试。');}finally{control.disabled=false;}};
  function insertToken(field, token) {
    field.setRangeText(token, field.selectionStart, field.selectionEnd, 'end');
    field.dispatchEvent(new Event('input', {bubbles:true}));
    field.focus();
  }
  for (const token of ['{tracknum:02d}', '{disk}', '{title}', '{artist}', '{album}', '{album_artist}', '{year}', '{song_id}', ' - ', '. ']) $('filename-tokens').append(button(token, () => insertToken($('filename'), token)));
  const folderTokens = {artist:'歌手', album:'专辑或歌单名', year:'年份', id:'ID', codec:'编码'};
  for (const [key, label] of Object.entries(folderTokens)) {
    const token = '{' + key + '}';
    const chip = button(label, () => insertToken($('folder-format'), token));
    chip.title = token;
    $('folder-tokens').append(chip);
  }
  function folderFormatError(value) {
    if (!value) return '';
    if (new TextEncoder().encode(value).length > 256) return '文件夹名称模板不能超过 256 字节。';
    const rest = value.replace(/\{([a-z]+)\}/g, (token, key) => Object.hasOwn(folderTokens, key) ? '' : token);
    if (/[{}]/.test(rest)) return '文件夹名称模板含有未知字段或不成对的大括号，请使用下方列出的字段。';
    if (/[\\/<>:"|?*\p{Cc}]/u.test(value) || /^[. ]*$/.test(value.trim())) return '请输入单个文件夹名称，不要包含路径或文件夹名禁用的字符。';
    return '';
  }
  $('folder-format').oninput = () => $('folder-format').setCustomValidity('');
  for (const control of document.querySelectorAll('[data-view]')) control.onclick = () => view(control.dataset.view);
  for (const control of document.querySelectorAll('[data-feed]')) control.onclick = () => { view('browse'); void feed(control.dataset.feed); };
  const compactSidebar=matchMedia('(max-width:900px)');
  let sidebarPreference='',compactSearchOpen=false;
  try{sidebarPreference=localStorage.getItem('native-v2-sidebar')||'';}catch{}
  function setSidebar(expanded,save=false){
    expanded=expanded&&!compactSidebar.matches;
    const changed=document.body.classList.contains('nav-open')!==expanded;
    document.body.classList.toggle('nav-open',expanded);
    const toggle=$('nav-toggle');toggle.disabled=compactSidebar.matches;
    toggle.setAttribute('aria-expanded',String(expanded));
    toggle.setAttribute('aria-label',compactSidebar.matches?'窄窗口使用图标导航':expanded?'收起侧边栏':'展开侧边栏');
    toggle.title=compactSidebar.matches?'拉宽窗口可展开侧边栏':expanded?'收起侧边栏':'展开侧边栏';
    // Reuse the same form and handlers; compact search occupies a content row,
    // never an overlay on the page or a second input with a stale query.
    const inlineSearch=!expanded&&compactSearchOpen,form=$('search-form');
    $('compact-search').hidden=!inlineSearch;
    if(inlineSearch)$('compact-search').append(form);
    else if(form.parentElement!==$('sidebar'))$('sidebar').insertBefore(form,document.querySelector('.sidebar-scroll'));
    if(changed)requestAnimationFrame(syncDiscoveryShelves);
    if(changed&&expanded&&!save)motion?.enter(document.querySelector('.sidebar-scroll'),'panel');
    if(save){sidebarPreference=expanded?'expanded':'collapsed';try{localStorage.setItem('native-v2-sidebar',sidebarPreference);}catch{}}
  }
  function syncSidebar(){
    if(compactSidebar.matches&&document.activeElement===$('search-input'))compactSearchOpen=true;
    const searchFocused=document.activeElement===$('search-input');
    setSidebar(sidebarPreference!=='collapsed');
    if(searchFocused&&$('search-input').getClientRects().length)$('search-input').focus();
  }
  compactSidebar.addEventListener('change',syncSidebar);syncSidebar();
  for(const control of document.querySelectorAll('#sidebar nav button'))control.title=control.getAttribute('aria-label');
  let sidebarTransition;
  $('nav-toggle').onclick = () => {
    const toggle = () => setSidebar(!document.body.classList.contains('nav-open'),true);
    if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return toggle();
    sidebarTransition?.skipTransition();
    sidebarTransition = document.startViewTransition(toggle);
    sidebarTransition.ready.catch(() => {});
  };
  function focusSearch() {
    compactSearchOpen = compactSidebar.matches;
    setSidebar(!compactSidebar.matches);
    $('search-input').focus();
    $('search-input').select();
  }
  $('sidebar-search-toggle').onclick = focusSearch;
  $('search-clear').onclick = () => {
    $('search-input').value = '';
    $('search-input').focus();
  };
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      focusSearch();
    }
  });
  for(const control of document.querySelectorAll('[data-feed]'))preloadOnIntent(control,()=>feedPath(control.dataset.feed));
  $('quality').onchange=()=>gate();
  $('session-light').onclick = () => { view('settings'); if(state.session !== 'authenticated') void desktop.openLogin().catch(()=>notice('登录窗口暂不可用。')); }; $('open-login').onclick = () => desktop.openLogin().catch(()=>notice('登录窗口暂不可用。')); $('recheck').onclick = () => desktop.recheck().catch(() => notice('验证暂不可用，请检查网络。'));
  $('sign-out').onclick = signOut;
  $('export-log').onclick = () => desktop.exportDiagnostics().catch(()=>notice('诊断导出未完成。')); $('browse-back').onclick = goBack;
  $('download-monitor').onclick=()=>view('tasks');
  document.addEventListener('keydown', event => { if(event.key==='Escape'&&!event.defaultPrevented&&state.view==='browse'&&state.detail){event.preventDefault();closeDetail();} });
  $('region').onchange = () => { $('region').dataset.selected = 'true';void loadSidebarLibrary(true); if (state.detail) { state.browseSnapshot = null;detailHistory.length=0; void detail(state.detail,true); } else void feed(state.feed); };
  $('search-input').addEventListener('keydown',event=>{if(event.key==='Escape'&&compactSearchOpen&&compactSidebar.matches){event.preventDefault();compactSearchOpen=false;setSidebar(false);$('sidebar-search-toggle').focus();}});
  $('search-form').onsubmit = event => { event.preventDefault(); view('browse'); searching=true;discardDetail();updateNavigation();if(compactSidebar.matches){compactSearchOpen=false;setSidebar(false);$('sidebar-search-toggle').focus();} void browse('/api/v1/catalog/search?' + new URLSearchParams({ region: $('region').value, term: $('search-input').value.trim(), type: '', offset: '0' })); };
  $('manual-form').onsubmit = event => { event.preventDefault(); void queue($('manual-url').value.trim()); };
  $('stop-playback').onclick = () => stopPlayback();
  for (const [event, label] of Object.entries({ playing: '', pause: '已暂停', ended: '播放结束' })) {
    $('audio').addEventListener(event, () => {
      const previewLabel = $('audio').dataset.mode === '试听' ? '试听' : '';
      $('player-status').textContent = [label, previewLabel].filter(Boolean).join(' · ');
    });
  }
  $('audio').onerror = () => { if(state.playbackItem&&$('audio').dataset.mode==='完整播放'){void preview(state.playbackItem,state.playbackGeneration);}else if(state.playbackItem)$('player-status').textContent = '音频暂不可用，请重试'; };
  try { const saved = JSON.parse(localStorage.getItem('native-v2-download-defaults') || '{}'); if (['aac-lc','alac','atmos','flac','mp3'].includes(saved.quality)) $('quality').value = saved.quality; if (['skip','overwrite','fail'].includes(saved.existing)) $('existing').value = saved.existing; } catch {}
  $('save-settings').onclick = async () => { if (!state.preferences) return;
    const folder = $('folder-format');
    const error = folderFormatError(folder.value);
    folder.setCustomValidity(error);
    if (error) { notice(error); folder.reportValidity(); return; }
    const next = { ...state.preferences, folderFormat: folder.value, songFileFormat: $('filename').value }; for (const control of document.querySelectorAll('[data-preference]')) next[control.dataset.preference] = control.type === 'checkbox' ? control.checked : control.dataset.preference === 'alacMax' ? Number(control.value) : control.value; try { await api('/api/v1/settings/download','PUT',next); await api('/api/v1/settings/download-concurrency','PUT',{downloadConcurrency:Number($('concurrency').value)}); localStorage.setItem('native-v2-download-defaults',JSON.stringify({quality:$('quality').value,existing:$('existing').value})); notice('设置已保存，下一个任务生效。'); } catch { notice('保存失败，请检查设置值。'); } };
  $('reset-settings').onclick = async () => { try { await api('/api/v1/settings/download','DELETE'); await api('/api/v1/settings/download-concurrency','DELETE'); $('quality').value='alac';$('existing').value='skip';localStorage.removeItem('native-v2-download-defaults');await settings();await gate(); } catch {notice('恢复默认未完成，请重试。');} };
  let receivedSessionEvent = false;
  desktop.onSession(session => { receivedSessionEvent = true; observe(session); });
  desktop.getState().then(session => { if (!receivedSessionEvent) observe(session); })
    .catch(() => { if (!receivedSessionEvent) observe({state:'runtime_unavailable'}); });
  const icons={home:['m3 10 9-7 9 7','M5 9v12h5v-7h4v7h5V9'],grid:['M3 3h7v7H3z','M14 3h7v7h-7z','M3 14h7v7H3z','M14 14h7v7h-7z'],library:['M5 3h14v18H5z','M8 7h8','M8 11h8','m9 16 2 2 4-4'],download:['M12 3v12','m7 10 5 5 5-5','M4 16v5h16v-5'],settings:['M10 2h4l.5 3 1.5 1 3-1 2 3.5-2.5 2v3l2.5 2-2 3.5-3-1-1.5 1-.5 3h-4l-.5-3-1.5-1-3 1-2-3.5 2.5-2v-3L3 8.5 5 5l3 1 1.5-1Z','M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0'],search:['M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14','m15 15 6 6'],sidebar:['M3 4h18v16H3z','M8 4v16'],music:['M9 18V5l10-2v13','m9 9 10-2','M5 16a3 2 0 1 0 0 4 3 2 0 0 0 0-4','M15 14a3 2 0 1 0 0 4 3 2 0 0 0 0-4'],refresh:['M20 11a8 8 0 1 0-2 6','M20 4v7h-7']};
  function icon(name){const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');svg.setAttribute('focusable','false');svg.classList.add('ui-icon');for(const d of icons[name]||[]){const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',d);svg.append(path);}return svg;}
  icons.back = ['M15 5l-7 7 7 7'];
  icons.link = ['M10 13.5a4.5 4.5 0 0 0 6.5 0l3-3a4.6 4.6 0 0 0-6.5-6.5l-1.7 1.7','M14 10.5a4.5 4.5 0 0 0-6.5 0l-3 3a4.6 4.6 0 0 0 6.5 6.5l1.7-1.7'];
  icons.plus = ['M5 12h14M12 5v14'];
  icons.folder = ['M3 7V5a1 1 0 0 1 1-1h5l2.5 3H20a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z','M3 9h18'];
  icons.more = ['M5 12h.01M12 12h.01M19 12h.01'];
  icons.down = ['m5 9 7 7 7-7'];
  icons.start = ['M5.4 5.4c0-1.48 1.18-2.14 2.46-1.4l11.48 6.62c1.3.75 1.3 2.01 0 2.76L7.86 20c-1.28.74-2.46.08-2.46-1.4Z'];
  const pauseBar = 'h2.9q1.3 0 1.3 1.3v15.8q0 1.3-1.3 1.3h-2.9q-1.3 0-1.3-1.3V4.1q0-1.3 1.3-1.3Z';
  icons.pause = ['M6.5 2.8'+pauseBar,'M14.6 2.8'+pauseBar];
  const skipTriangle = 'c0-.98.75-1.43 1.62-.93l8.84 5.1c.86.5.86 1.36 0 1.86l-8.84 5.1c-.87.5-1.62.05-1.62-.93Z';
  icons.next = ['M1 6.9'+skipTriangle,'M12 6.9'+skipTriangle];
  icons.previous = icons.next;
  icons.volume = ['M3 9h4l5-4v14l-5-4H3z','M16 8a6 6 0 0 1 0 8M19 5a10 10 0 0 1 0 14'];
  icons.mute = ['M3 9h4l5-4v14l-5-4H3zM16 10l5 5m0-5-5 5'];
  icons.lyrics = ['M6 4h12a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3h-7l-5 3v-3a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Z','M7 9h10M7 14h6'];
  icons.account = ['M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0','M4 20c.5-3.8 3.5-5.5 8-5.5s7.5 1.7 8 5.5'];
  icons.clear = ['M7 7l10 10M17 7L7 17'];
  icons.globe = ['M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0','M2 12h20','M12 2c-5.5 5-5.5 15 0 20 5.5-5 5.5-15 0-20Z'];
  for(const target of document.querySelectorAll('[data-icon]'))target.append(icon(target.dataset.icon));
  void feed('home'); void refreshMonitor();
  setInterval(() => {void refreshMonitor();drawMonitor();if (state.view === 'tasks') {void jobs();for(const card of jobCards.values())drawJobTransfer(card);} }, 1000);
})();

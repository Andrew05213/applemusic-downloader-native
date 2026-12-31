'use strict';
(() => {
  // These pages share the isolated UI partition. Apply the preference before first paint.
  const key = 'native-v2-theme';
  const accentKey = 'native-v2-accent';
  const html = document.documentElement;
  function applyAccent(value) {
    const accent = value === 'ice' ? 'ice' : 'red';
    html.dataset.accent = accent;
    const radio = document.querySelector('#accent-picker input[value="'+accent+'"]');
    if (radio) radio.checked = true;
  }
  let theme = 'dark';
  function apply(value) {
    theme = value === 'light' ? 'light' : 'dark';
    html.dataset.theme = theme;
    const radio = document.querySelector('.theme-picker input[value="'+theme+'"]');
    if (radio) radio.checked = true;
    if (document.querySelector('#player')) syncCaption();
  }
  function syncCaption() {
    const mode = document.querySelector('#player.expanded') ? 'player' : theme;
    window.nativeDesktop?.setAppearance?.(mode).catch(() => {});
  }
  try { apply(localStorage.getItem(key)); } catch { apply('dark'); }
  try { applyAccent(localStorage.getItem(accentKey)); } catch { applyAccent('red'); }
  window.addEventListener('storage', e => {
    if (e.key === key) apply(e.newValue);
    if (e.key === accentKey) applyAccent(e.newValue);
  });
  document.addEventListener('DOMContentLoaded', () => {
    const $ = id => document.getElementById(id);
    const picker = document.querySelector('[aria-labelledby="theme-label"]');
    if (!picker) return;
    apply(theme);
    applyAccent(html.dataset.accent);
    $('accent-picker').onchange = event => {
      applyAccent(event.target.value);
      try { localStorage.setItem(accentKey,html.dataset.accent); } catch {}
    };
    document.addEventListener('native-player-change',syncCaption);
    picker.onchange = event => {
      apply(event.target.value);
      try { localStorage.setItem(key,theme); } catch {}
    };
    const desktop = window.nativeDesktop;
    desktop?.getVersion?.().then(version => { $('app-version').textContent = version; }).catch(() => {});
    const check = $('check-update'), open = $('open-update'), message = $('update-message');
    check.onclick = async () => {
      check.disabled = true;
      check.setAttribute('aria-busy','true');
      open.hidden = true;
      message.parentElement.hidden = false;
      message.textContent = '正在检查更新…';
      try {
        const result = await desktop.checkUpdate();
        if (result.error === 'limited') message.textContent = 'GitHub 暂时限制了请求，请稍后再试。';
        else if (result.error) throw Error('update_unavailable');
        else if (result.version) {
          message.textContent = '发现新版本 ' + result.version + '，请下载 ' + result.installer;
          open.hidden = false;
        } else message.textContent = '当前架构暂无可用更新。';
      } catch { message.textContent = '无法连接 GitHub，请检查网络后重试。'; }
      finally { check.disabled = false; check.removeAttribute('aria-busy'); }
    };
    open.onclick = async () => {
      try { await desktop.openUpdate(); }
      catch { message.textContent = '无法打开发布页，请检查默认浏览器。'; }
    };
  });
})();

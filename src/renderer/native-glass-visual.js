/* Presentation-only state for the native Glass shell.
 * Does not read media, playback or account data, nor dispatch application actions.
 */
(() => {
  "use strict";
  const nav = document.querySelector("#sidebar nav");
  if (nav) {
    let frame = 0;
    const update = () => {
      frame = 0;
      const selected = nav.querySelector(":scope > button[aria-current=page]");
      if (!selected) {
        nav.removeAttribute("data-glass-indicator-ready");
        return;
      }
      const row = selected.getBoundingClientRect();
      const bounds = nav.getBoundingClientRect();
      if (!row.height || !bounds.height) {
        nav.removeAttribute("data-glass-indicator-ready");
        return;
      }
      nav.style.setProperty("--glass-indicator-y", `${row.top - bounds.top}px`);
      nav.style.setProperty("--glass-indicator-height", `${row.height}px`);
      nav.setAttribute("data-glass-indicator-ready", "");
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    new MutationObserver(schedule).observe(nav, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-current", "class", "hidden"]
    });
    new ResizeObserver(schedule).observe(nav);
    schedule();
  }
  const player = document.getElementById("player");
  const cover = document.getElementById("now-cover");
  const panel = document.getElementById("lyrics-panel");
  if (!player || !cover) return;
  const held = new Set();
  let timer = 0;
  let geometryFrame = 0;
  let wasExpanded = false;
  let keyboard = false;
  const expanded = () => !player.hidden && player.classList.contains("expanded");
  const queue = document.getElementById("play-queue");
  // Opening the player focuses Collapse even after a mouse click. Preserve
  // keyboard focus, active drags and the queue without pinning pointer focus.
  const busy = () => held.size > 0 || queue?.matches(":popover-open") ||
    (keyboard && player.matches(":focus-within")) || !!player.querySelector(":active");
  const updateShift = () => {
    geometryFrame = 0;
    if (!expanded()) return;
    const rect = cover.getBoundingClientRect();
    if (!rect.height || !cover.offsetHeight) return;
    const scale = rect.height / cover.offsetHeight;
    if (!Number.isFinite(scale) || scale <= 0) return;
    const transform = getComputedStyle(cover).transform;
    const visualOffset = transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42 * scale;
    const originalCenter = rect.top + rect.height / 2 - visualOffset;
    const center = player.getBoundingClientRect().top + player.clientHeight / 2;
    player.style.setProperty("--glass-cover-shift", `${(center - originalCenter) / scale}px`);
  };
  const scheduleGeometry = () => {
    if (!geometryFrame) geometryFrame = requestAnimationFrame(updateShift);
  };
  const arm = () => {
    clearTimeout(timer);
    // :active can persist until after pointerup. Check it at expiry only.
    if (!expanded()) return;
    timer = setTimeout(() => {
      if (!expanded() || busy()) return;
      updateShift();
      player.setAttribute("data-glass-idle", "");
    }, 3000);
  };
  const wake = () => {
    if (!expanded()) return;
    player.removeAttribute("data-glass-idle");
    arm();
  };
  const syncExpanded = () => {
    const isExpanded = expanded();
    const changed = isExpanded !== wasExpanded;
    wasExpanded = isExpanded;
    if (!isExpanded) {
      clearTimeout(timer);
      held.clear();
      player.removeAttribute("data-glass-idle");
      return;
    }
    scheduleGeometry();
    if (changed) wake();
  };
  window.addEventListener("pointermove", wake, {passive:true});
  window.addEventListener("wheel", wake, {passive:true});
  queue?.addEventListener("toggle", wake);
  window.addEventListener("pointerdown", event => {
    keyboard = false;
    if (!expanded()) return;
    held.add(event.pointerId);
    wake();
  }, {passive:true});
  for (const name of ["pointerup", "pointercancel"]) {
    window.addEventListener(name, event => {
      held.delete(event.pointerId);
      wake();
    }, {passive:true});
  }
  window.addEventListener("keydown", () => { keyboard = true; wake(); }, true);
  window.addEventListener("keyup", arm);
  window.addEventListener("blur", () => { held.clear(); arm(); });
  player.addEventListener("focusin", wake);
  player.addEventListener("focusout", () => setTimeout(arm, 0));
  new MutationObserver(syncExpanded).observe(player, {attributes:true, attributeFilter:["class","hidden"]});
  if (panel) new MutationObserver(scheduleGeometry).observe(panel, {attributes:true, attributeFilter:["hidden","class"]});
  const geometryObserver = new ResizeObserver(scheduleGeometry);
  geometryObserver.observe(player);
  geometryObserver.observe(cover);
  syncExpanded();
})();

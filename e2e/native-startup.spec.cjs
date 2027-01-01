'use strict';
const { test, expect } = require('@playwright/test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const url = pathToFileURL(path.resolve(__dirname, '../src/renderer/native-startup.html')).href;
async function install(page, { delayed = false } = {}) {
  await page.addInitScript(({ delayed }) => {
    window.startupCalls = [];
    window.nativeStartup = {
      getState: () => delayed ? new Promise(resolve => { window.resolveStartup = resolve; }) : Promise.resolve({ phase: 'loading' }),
      onState: fn => { window.startupUpdate = fn; },
      enter: async () => { window.startupCalls.push('enter'); },
      quit: async () => { window.startupCalls.push('quit'); },
    };
  }, { delayed });
  await page.goto(url);
}
for (const width of [1280, 390]) test(`startup shows only a small centered animated logo on a solid background at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 720 });
  await install(page);
  await expect(page.locator('#startup-logo')).toBeVisible();
  await expect(page.locator('#startup-error')).toBeHidden();
  await expect(page.locator('button:visible,input,iframe,webview,header,aside')).toHaveCount(0);
  const result = await page.locator('#startup-logo').evaluate(logo => {
    const rect = logo.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, width: rect.width, animation: getComputedStyle(logo).animationName, background: getComputedStyle(document.body).backgroundColor, overflow: document.documentElement.scrollWidth > innerWidth };
  });
  expect(Math.abs(result.x - width / 2)).toBeLessThan(1);
  expect(Math.abs(result.y - 360)).toBeLessThan(1);
  expect(result.width).toBeLessThanOrEqual(51);
  expect(result.animation).toBe('startup-breathe');
  expect(result.background).toBe('rgb(28, 28, 30)');
  expect(result.overflow).toBe(false);
  await page.screenshot({ path: `test-results/native-startup-${width}.png` });
});
test('translated x64 shows offline ARM64 instructions even when the guest fails before handoff', async ({page}) => {
  await page.setViewportSize({width:760,height:500});
  await install(page,{delayed:true});
  const guide = page.locator('#arm64-migration');
  await page.evaluate(()=>window.startupUpdate({phase:'loading',arm64Migration:'recommended'}));
  await expect(guide.locator('summary')).toContainText('仿真运行 x64');
  await expect(guide.locator('ol')).toBeHidden();
  await page.evaluate(()=>{
    window.startupUpdate({phase:'failed',reason:'local_service',arm64Migration:'guest_failed'});
    window.resolveStartup({phase:'loading'});
  });
  await expect(guide.locator('summary')).toContainText('x64 运行组件启动失败');
  await expect(guide.locator('ol')).toBeVisible();
  for (const text of ['-Setup-arm64.exe','备份','卸载 x64','请勿直接覆盖','任务记录','重新登录']) {
    await expect(guide).toContainText(text);
  }
  await expect(page.locator('#startup-enter')).toBeInViewport();
  await expect(page.locator('#startup-quit')).toBeInViewport();
  await expect(page.locator('#startup-export')).toBeInViewport();
  expect(await page.evaluate(()=>window.startupCalls)).toEqual([]);
  await page.locator('#startup-enter').click();
  expect(await page.evaluate(()=>window.startupCalls)).toEqual(['enter']);
});

test('ordinary boot failures retain their recovery message without migration instructions', async ({page}) => {
  await install(page);
  await page.evaluate(()=>window.startupUpdate({phase:'failed',reason:'local_service'}));
  await expect(page.locator('#arm64-migration')).toBeHidden();
  await expect(page.locator('#arm64-migration')).toBeEmpty();
  await expect(page.locator('#startup-message')).toContainText('本机服务未就绪');
  await page.evaluate(()=>window.startupUpdate({phase:'failed',reason:'version_mismatch',arm64Migration:'recommended'}));
  await expect(page.locator('#startup-message')).toContainText('版本不一致');
  await expect(page.locator('#arm64-migration ol')).toBeHidden();
});

test('startup respects reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' }); await install(page);
  expect(await page.locator('#startup-logo').evaluate(logo => getComputedStyle(logo).animationName)).toBe('none');
});
test('failed startup has keyboard-accessible entry and quit rather than an endless logo', async ({ page }) => {
  await install(page);
  await page.evaluate(() => window.startupUpdate({ phase: 'failed' }));
  await expect(page.getByRole('status')).toBeVisible();
  await page.getByRole('button', { name: '进入应用', exact: true }).focus(); await page.keyboard.press('Enter');
  await page.getByRole('button', { name: '退出', exact: true }).click();
  expect(await page.evaluate(() => window.startupCalls)).toEqual(['enter', 'quit']);
});
test('a late initial snapshot cannot hide an already received startup failure', async ({ page }) => {
  await install(page, { delayed: true });
  await page.evaluate(() => { window.startupUpdate({ phase: 'failed' }); window.resolveStartup({ phase: 'loading' }); });
  await expect(page.getByRole('status')).toBeVisible();
});

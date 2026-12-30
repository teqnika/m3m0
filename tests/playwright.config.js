const { defineConfig } = require('playwright/test');

module.exports = defineConfig({
  testDir: '.',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  timeout: 15000,
  globalSetup: './workers-build.js',
  projects: [
    { name: 'main' }, // 単体版と Docker 版
    { name: 'workers', testMatch: 'server.spec.js', timeout: 30000 }, // Cloudflare Workers 版
  ],
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  use: {
    browserName: 'chromium',
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    viewport: { width: 1100, height: 800 },
  },
});

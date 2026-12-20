# Contributing · 参与贡献

Issues and pull requests are welcome, in English or Chinese. 欢迎用中文或英文提交 Issue 和 PR。

## Set up · 准备

You need Node.js 22+ and Google Chrome. Go 1.22+ is needed for the local service. There is nothing to `npm install`.

```bash
npm run build:bridge
```

```bash
npm run dev
```

`npm run dev` opens a separate Chrome profile with the extension loaded. After a change, run `npm run dev:reload`.

## Pull requests · 提交 PR

1. Fork the repository and create a branch from `main`.
2. Keep each pull request to one topic. Add a test for behaviour you change. Test interface changes by clicking in the real side panel (see `openSidePanel` in `tests/e2e.test.mjs`).
3. Run the checks:

```bash
npm test
```

```bash
npm run test:bridge
```

4. Describe what changed and which system and browser you tested.

## Project rules · 约定

- No runtime dependencies and no build step for the extension. The service uses the Go standard library only.
- New interface text goes into all 10 files in `extension/i18n/`. `npm run i18n:check` finds missing keys.
- The default engine must not attach the debugger for ordinary steps, and runs must not take over the tab the user is viewing.
- Flows, scripts and AI clients must not be able to enable system-level input or restart the browser.
- Never include tokens, cookies, personal data or recordings of real accounts in code, tests, issues or screenshots.

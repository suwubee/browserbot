# BrowserBot

**Open-source browser automation extension for Chrome and Edge, with a recorder, AI agent and MCP server.** Record what you do, replay it, schedule it, or let Claude Code, Cursor or Codex drive the browser you are already signed in to.

English · [简体中文](README.zh-CN.md) · [Download](../../releases/latest) · [MIT License](LICENSE)

![A product list scraped from a page, with the flow steps in the side panel](docs/images/run.png)

- **Record and replay.** Click through a task once. Pause, undo a step, pick text to extract, turn typed values into parameters.
- **MCP server for AI coding tools.** Works with Claude Code, Codex, Cursor, VS Code and Claude Desktop. The AI can save what it did as a flow you can run later without AI.
- **Runs where you want.** One tab, every tab of chosen sites, or the whole browser. Runs stay in the background and leave the tab you are reading alone.
- **System-level mouse and keyboard.** BrowserBot moves the desktop pointer and sends operating system events through CGEvent on macOS, SendInput on Windows and XTEST on Linux. The browser reports `isTrusted=true`. Windows can identify these events as software input.
- **No debugging banner by default.** Ordinary steps use DOM events. For real input (`isTrusted=true`), restart the browser silently with one click or use system-level input.
- **Web scraping.** Lists to CSV or JSON, network responses, SSE and WebSocket messages.
- **AI flows.** Describe a task and get editable steps. Claude, OpenAI and compatible gateways, with your own API key.
- **Scheduling, monitoring and notifications**, HTTP API and a Python client.
- **No build step, no dependencies, no telemetry.** Flows and settings stay in your browser. 10 interface languages.

## Install

1. Download the zip for your system from [Releases](../../releases/latest) and unzip it into a folder you will keep.

   | System | File ends with |
   |---|---|
   | macOS (Apple silicon and Intel) | `-mac.zip` |
   | Windows (x64) | `-win.zip` |
   | Linux (x64 and arm64) | `-linux.zip` |

2. Open `chrome://extensions` (Edge: `edge://extensions`), turn on **Developer mode**, click **Load unpacked** and choose the unzipped folder.
3. Click the BrowserBot icon, or press `Alt+Shift+B`, to open the side panel.

Keep Developer mode on. Chrome disables unpacked extensions without it.

To run from source, load the `extension` folder of this repository. The local service is not stored in git: build it with `npm run build:bridge` (Go 1.22+), or skip it if you do not need MCP, the HTTP API, one-click restart or system-level input.

### Update BrowserBot

The top of **Settings** shows your version, [GitHub releases](https://github.com/suwubee/browserbot/releases/latest) and **Check for updates**. By default, BrowserBot checks for stable releases daily and adds a dot to Settings when an update is available. Choose **Check manually** to turn off automatic checks. Checks use the public GitHub releases API and send no flows, page content or credentials.

Choose **Check daily and download** to save the ZIP for your system in the `BrowserBot` folder under Downloads, or click **Download ZIP** when an update is available. Click **Show in folder**, extract the ZIP into the **existing extension folder** and replace the old files. Open **Manage extensions**, reload BrowserBot and refresh the tabs you want to automate. Unpacked extensions cannot overwrite their own installation folders. Keeping the same folder preserves the extension ID, flows and settings.

Version 0.2.5 fixes a blank panel after installation or a silent restart. Reload the extension once when upgrading from an older version. You can keep the 0.2.4 local service.

## Tutorial

### 1. Record your first flow

![Recording: the page and the side panel both show the step count](docs/images/record.png)

1. Open the page where the task starts and click **Record** in the side panel.
2. Do the task as usual. The panel and a small bar on the page show the step count. **Undo step** removes a mistake.
3. To read something from the page, click **Get text**, then click the element.
4. Click **Stop**. Tick the values that change from run to run; BrowserBot asks for them before each run.
5. Click **Try it**.

![After recording, a typed value becomes a parameter](docs/images/params.png)

Passwords are never recorded. They become a secret parameter that you enter at run time.

### 2. Choose where it runs

Pick the target at the bottom of the panel: a single tab, **Tabs of chosen sites** (`example.com`, `shop.com/orders*`), or **Whole browser**. Multi-tab runs list the tabs first, run one after another and report a result for each. The choice is saved with the flow.

![The tabs are listed before a whole-browser run](docs/images/scope.png)

### 3. Connect an AI tool through MCP

1. In **Settings**, tick **Local bridge**. If it says the service is not installed, download it there and run the command shown. This is needed once; Node and Python are not required.
2. Open the **Developer API** page and copy the command for your tool. For Claude Code it looks like this:

```bash
claude mcp add --scope user --transport http browserbot http://127.0.0.1:17310/mcp --header "Authorization: Bearer <token>"
```

3. Ask for something, for example: *"Open my orders page, collect the order numbers, and save the steps as a BrowserBot flow for all shop.com tabs."*

Main tools: `browser_snapshot`, `browser_run_steps`, `browser_save_flow`, `browser_run_flow`, `browser_screenshot`, `browser_open_tab`. Several AI tools can share one browser window: each works in its own background tab, tagged with its name. A tab that a tool opened closes when the tool releases it, or after 30 idle minutes; your own tabs are never closed.

### 4. Remove the debugging banner

Chrome shows a banner whenever an extension uses the debugger API. BrowserBot avoids that API for ordinary steps. If you do see the banner, click **Restart browser silently**. Your windows and tabs come back, and the banner stays away until you next quit the browser. Unsent form text and private windows are lost. The button needs the local service; without it, the panel shows the right command for your browser.

Opening the browser the usual way later is not silent. To make it easy, click **Create desktop icon** in Settings and open the browser with that icon from then on. If the browser is already open without silent mode, the icon asks first, then restarts it and restores your pages. If it is already silent, the icon just brings it to the front.

### 5. Use the real mouse and keyboard

1. Tick **Local bridge** in Settings and install the local service.
2. Set the engine to **System-level input**. On macOS, allow BrowserBot under **Privacy & Security → Accessibility**. Windows needs no permission. Linux needs X11, or a browser started with `--ozone-platform=x11` on Wayland.
3. Run the flow and leave the mouse alone. The browser window must stay in front; moving the mouse stops the run.

Only you can enable system-level input in Settings. Before pressing a mouse button, BrowserBot checks the foreground window and uses the pointer position reported by the page. For element clicks it also checks that the original element is still enabled and under the pointer. A blocked click fails without falling back to a scripted click.

If the page cannot confirm a click, check the result before trying again. The step skips automatic retries when the page reports too few click events. For important actions, add a step that checks the expected result, such as a confirmation number.

### 6. Call it from a script

```bash
curl -s -X POST http://127.0.0.1:17310/api/runSteps -H "content-type: application/json" -H "authorization: Bearer $(cat ~/.browserbot/token)" -d '{"steps":[{"cmd":"open","target":"https://example.com"},{"cmd":"extract","target":"tag:h1","value":"title"}]}'
```

```python
from browserbot import BrowserBot   # extension/bridge/browserbot.py, standard library only

page = BrowserBot().page()
page.get('https://www.bing.com')
page.ele('@name=q').input('browser automation', enter=True)
rows = page.scrape('css:#b_results > li.b_algo', {'title': 'css:h2', 'link': 'css:h2 a | href'})
```

### 7. Work with iframes and file uploads

Use the element picker or `browser_snapshot` to find controls and text in accessible, visible frames, including nested cross-origin frames. A locator searches the main page first. When several frames match, use the full path from the snapshot, such as `#outer >> #second >> #pick`. A `ref` is useful for the current snapshot.

In the side panel, select **Quick add → Upload files**, then pick a file input, its label or a button that opens a file chooser. This adds one `upload` step. Skip the preceding click. In the side panel, leave the value blank to choose files for this run. The selection stays out of the saved flow.

```python
page.ele('#outer >> #second >> #pick').upload('~/Downloads/sample.pdf')
```

For MCP and scheduled runs, provide an absolute path on the browser machine. Examples include `D:\\docs\\sample.pdf` in JSON on Windows, `/Users/ana/Downloads/sample.pdf` on macOS and `/home/ana/Downloads/sample.pdf` on Linux. Use an array of paths for multiple files or names containing a semicolon. Upload steps use CDP and may show the debugging banner. Check the site's confirmation after selecting files and submitting the form.

The progress bar shows the transfer from the panel to the page. On sites that upload immediately, you can wait for a new confirmation and stop on an error. Both indicators must be absent or hidden before the step starts. If confirmation times out after file selection, check the site before retrying. BrowserBot skips automatic retries in this case.

```python
page.ele('#frame >> #pick', timeout=30).upload(
    '~/Downloads/sample.pdf',
    success='#frame >> .upload-complete',
    failure='#frame >> .upload-error',
)
```

With bridge 0.2.4, `browser_snapshot` accepts a unique iframe URL fragment in `frame`. Use `maxItems: 0` for text only.

## Tested and not tested

- Tested on macOS with Chrome: an end-to-end suite that clicks through the real side panel, and a test that restarts an isolated browser. System-level input was also measured with the real mouse and keyboard on one Mac; the automated tests use a simulated driver.
- Tested on Windows 11 with Chrome 159 and Edge 159 using local pages. Tests covered system-level clicks at 80%, 100%, 125% and 150% page zoom, dragging, wheel input and typing. Both browsers stopped clicks when a target was covered or disabled on hover.
- The Linux driver has been tested with a simulated X server. Tests on a real Linux desktop are still needed.
- The local service is not code-signed, so Windows and Chrome may warn about the download.

## Privacy and security

- Flows, settings and recordings stay in your browser. BrowserBot contacts only the AI provider you configure and the sites your flows open.
- The API key is stored unencrypted in the extension's local storage, like most extensions of this kind.
- The local service listens on `127.0.0.1` only and requires a token. Anyone with that token can control your signed-in browser, so treat it like a password.
- Use it only with accounts and sites you are allowed to automate.

## Documentation

The detailed documents are in Chinese: [full guide](README.zh-CN.md), [architecture](docs/ARCHITECTURE.md), [command reference](docs/DSL.md). The command reference is also in the extension, in your language, on the Developer API page.

## Contributing

Pull requests and issues are welcome, in English or Chinese. See [CONTRIBUTING.md](CONTRIBUTING.md).

```bash
npm test
```

## Acknowledgements

BrowserBot is an independent implementation. Its design drew on the public documentation and ideas of these projects, with thanks:

- [DrissionPage](https://github.com/g1879/DrissionPage): locator syntax, network listening and the shape of the Python interface
- [UI.Vision](https://github.com/A9T9/RPA): command table, recording and the idea of system-level input. BrowserBot can import its JSON macros
- [Playwright MCP](https://github.com/microsoft/playwright-mcp): waking a browser extension through a connect page

These projects are not affiliated with BrowserBot. Names belong to their owners.

## License

[MIT](LICENSE)

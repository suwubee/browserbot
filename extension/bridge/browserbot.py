"""BrowserBot Python 客户端（仅用标准库）。

通过 BrowserBot 本机服务（插件「设置 → 本机桥接」启用后自动运行，地址 http://127.0.0.1:17310）驱动装了 BrowserBot 插件的日常 Chrome：
不需要 --remote-debugging-port，也不需要单独的浏览器配置，登录态直接可用。

用法：

    from browserbot import BrowserBot

    bot = BrowserBot()                      # 自动读取 ~/.browserbot/token
    page = bot.page()                       # 当前活动标签页
    page.get('https://www.bing.com')
    page.ele('@name=q').input('browser automation', enter=True)
    rows = page.scrape('css:#b_results > li.b_algo', {'title': 'css:h2', 'link': 'css:h2 a | href'})

    bot = BrowserBot(agent='日报脚本')       # 多个程序同时操作时声明自己是谁：操作过的标签页别人只能看、不能操作
    page = bot.open_tab('https://example.com')  # 开一个自己的标签页（放在单独的窗口里）

    page.listen.start('api/list')           # 先监听
    page.ele('text=下一页').click()          # 再触发
    pkt = page.listen.wait()                # 拿到接口 JSON
    print(pkt.body)
    bot.release()                           # 结束后释放调试连接

每个方法都会翻译成一个 BrowserBot 步骤，在浏览器里执行（自动等待元素、真实鼠标键盘事件）。
"""

import base64
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

__all__ = ['BrowserBot', 'BrowserBotError', 'Page', 'Element']


class BrowserBotError(RuntimeError):
    pass


def _read_token():
    p = Path.home() / '.browserbot' / 'token'
    if p.exists():
        return p.read_text(encoding='utf-8').strip()
    raise BrowserBotError('找不到 token：请先在插件「设置 → 本机桥接」中启用并安装本机服务（会生成 ~/.browserbot/token）')


class BrowserBot:
    def __init__(self, host='127.0.0.1', port=17310, token=None, timeout=600, agent=None):
        """agent：这个脚本的名字。多个 AI / 脚本同时操作同一个浏览器时，插件给你操作过的标签页打上你的名字，
        别人只能看不能操作；不传 tab_id 时用你自己的标签页。不传则不占用标签页，也不能操作别人占用的。"""
        self.base = 'http://%s:%d' % (host, port)
        self.token = token or os.environ.get('BROWSERBOT_TOKEN') or _read_token()
        self.timeout = timeout
        self.agent = agent or os.environ.get('BROWSERBOT_AGENT')

    # ---------- 底层调用 ----------
    def _request(self, path, payload=None):
        data = None if payload is None else json.dumps(payload).encode('utf-8')
        headers = {'content-type': 'application/json', 'authorization': 'Bearer ' + self.token}
        if self.agent:
            headers['x-browserbot-agent'] = urllib.parse.quote(self.agent)
        req = urllib.request.Request(
            self.base + path,
            data=data,
            method='GET' if payload is None else 'POST',
            headers=headers,
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                body = json.loads(r.read().decode('utf-8'))
        except urllib.error.HTTPError as e:
            try:
                body = json.loads(e.read().decode('utf-8'))
            except Exception:
                raise BrowserBotError('HTTP %d' % e.code) from None
        except urllib.error.URLError as e:
            raise BrowserBotError('连接本机服务失败（插件「设置 → 本机桥接」是否已启用、服务是否已安装？）：%s' % e.reason) from None
        if isinstance(body, dict) and body.get('error'):
            raise BrowserBotError(body['error'])
        return body

    def call(self, method, **params):
        """调用插件 API（与面板、MCP 使用的是同一套方法）。"""
        params = {k: v for k, v in params.items() if v is not None}
        return self._request('/api/' + method, params).get('result')

    def status(self):
        return self._request('/status')

    # ---------- 常用封装 ----------
    def run_steps(self, steps, tab_id=None, vars=None, persist=True, **settings):
        """执行一组步骤，返回变量字典；失败时抛出 BrowserBotError。"""
        if persist:
            settings['persist'] = True
        r = self.call('runSteps', steps=steps, tabId=tab_id, vars=vars or {}, settings=settings)
        if not r.get('ok'):
            raise BrowserBotError(r.get('error') or r.get('status'))
        return r.get('vars') or {}

    def run_flow(self, flow, vars=None, tab_id=None):
        """运行插件里保存的流程（id 或名称），返回变量字典。"""
        r = self.call('run', flowId=flow, vars=vars or {}, tabId=tab_id, wait=True)
        if not r.get('ok'):
            raise BrowserBotError(r.get('error') or r.get('status'))
        return r.get('vars') or {}

    def flows(self):
        return self.call('listFlows')

    def get_flow(self, flow):
        return self.call('getFlow', id=flow)

    def save_flow(self, flow):
        return self.call('saveFlow', flow=flow)

    def tabs(self):
        return self.call('tabs')

    def snapshot(self, tab_id=None, frame=None):
        return self.call('snapshot', tabId=tab_id, frame=frame)

    def screenshot(self, path=None, tab_id=None, full=False):
        url = self.call('screenshot', tabId=tab_id, full=full)['url']
        data = base64.b64decode(url.split(',', 1)[1])
        if path:
            Path(path).write_bytes(data)
        return data

    def page(self, tab_id=None):
        return Page(self, tab_id)

    def open_tab(self, url=None, new_window=None, new_tab=None):
        """打开自己的标签页并标记为自己在操作，返回它的 Page。默认在已有窗口的后台打开；
        已经开过一个时换成新网址接着用，new_tab=True 再开一个；new_window=True 放在自己的窗口里。"""
        r = self.call('openTab', url=url, newWindow=new_window, newTab=new_tab)
        return Page(self, r['tabId'])

    def release_tab(self, tab_id=None, keep=None):
        """用完时释放标签页，自己开的会一并关闭（keep=True 只释放、不关闭）；省略 tab_id 则释放自己占用的全部标签页。"""
        return self.call('releaseTab', tabId=tab_id, keep=keep)

    def release(self, tab_id=None):
        """停止网络监听并断开调试连接（浏览器顶部提示条消失）。"""
        return self.call('detach', tabId=tab_id)


class Packet(dict):
    """网络数据包：url / method / status / headers / body（JSON 自动解析）/ postData"""

    def __getattr__(self, k):
        if k == 'post_data':
            k = 'postData'
        try:
            return self[k]
        except KeyError:
            raise AttributeError(k) from None


class Listener:
    def __init__(self, page):
        self._page = page

    def start(self, targets='', method=None, res_type=None):
        opts = {}
        if method:
            opts['method'] = method
        if res_type:
            opts['types'] = res_type
        self._page._run({'cmd': 'listen', 'target': targets, 'opts': opts})

    def wait(self, targets='', timeout=15):
        v = self._page._run({'cmd': 'waitPacket', 'target': targets, 'value': '_pkt', 'opts': {'timeout': int(timeout * 1000)}})
        return Packet(v.get('_pkt') or {})

    def stop(self):
        self._page._run({'cmd': 'stopListen'})


class Scroller:
    def __init__(self, page):
        self._page = page

    def to_top(self):
        self._page._run({'cmd': 'scroll', 'value': 'top'})

    def to_bottom(self):
        self._page._run({'cmd': 'scroll', 'value': 'bottom'})

    def down(self, pixel=300):
        self._page._run({'cmd': 'scroll', 'value': str(int(pixel))})

    def up(self, pixel=300):
        self._page._run({'cmd': 'scroll', 'value': str(-int(pixel))})

    def to_see(self, loc):
        self._page._run({'cmd': 'scroll', 'target': loc})


class Page:
    def __init__(self, bot, tab_id=None):
        self.bot = bot
        self.tab_id = tab_id or bot.call('targetTab')['id']
        self.listen = Listener(self)
        self.scroll = Scroller(self)

    def _run(self, *steps, **settings):
        return self.bot.run_steps(list(steps), tab_id=self.tab_id, **settings)

    # 导航
    def get(self, url):
        self._run({'cmd': 'open', 'target': url})
        return self

    def back(self):
        self._run({'cmd': 'back'})

    def forward(self):
        self._run({'cmd': 'forward'})

    def refresh(self):
        self._run({'cmd': 'reload'})

    @property
    def title(self):
        return self.bot.call('targetTab', tabId=self.tab_id)['title']

    @property
    def url(self):
        return self.bot.call('targetTab', tabId=self.tab_id)['url']

    # 元素
    def ele(self, loc, index=1, timeout=None):
        return Element(self, loc, index, timeout)

    def eles(self, loc):
        n = self.bot.call('read', tabId=self.tab_id, target=loc, prop='count') or 0
        return [Element(self, loc, i + 1) for i in range(n)]

    def wait_ele(self, loc, state='visible', timeout=10):
        self._run({'cmd': 'waitFor', 'target': loc, 'value': state, 'opts': {'timeout': int(timeout * 1000)}})

    # 数据
    def scrape(self, item_loc, fields=None, limit=0):
        v = self._run({'cmd': 'scrape', 'target': item_loc, 'value': '_rows', 'opts': {'fields': fields or {}, 'limit': limit}})
        return v.get('_rows') or []

    def run_js(self, code):
        """在页面主环境执行 JS，可 return 值。"""
        return self._run({'cmd': 'eval', 'target': '_js', 'value': code}).get('_js')

    def wait(self, seconds):
        self._run({'cmd': 'wait', 'value': str(int(seconds * 1000))})

    def press(self, keys):
        self._run({'cmd': 'press', 'value': keys})

    def screenshot(self, path=None, full=False):
        return self.bot.screenshot(path, tab_id=self.tab_id, full=full)

    def ai(self, instruction, max_steps=10):
        """让插件里配置的 AI 观察页面并完成指令，返回 AI 的结果。"""
        return self._run({'cmd': 'ai', 'value': instruction, 'opts': {'maxSteps': max_steps}}).get('$ai')


class Element:
    def __init__(self, page, loc, index=1, timeout=None):
        self.page = page
        self.loc = loc
        self.index = index
        self.timeout = timeout

    def __repr__(self):
        return '<Element %s [%d]>' % (self.loc, self.index)

    def _opts(self, **extra):
        o = {}
        if self.index != 1:
            o['index'] = self.index
        if self.timeout:
            o['timeout'] = int(self.timeout * 1000)
        o.update(extra)
        return o

    def _step(self, cmd, value=None, **opts):
        s = {'cmd': cmd, 'target': self.loc, 'opts': self._opts(**opts)}
        if value is not None:
            s['value'] = value
        return self.page._run(s)

    def _prop(self, prop):
        return self._step('extract', '_v', prop=prop).get('_v')

    # 动作
    def click(self, by_js=False):
        self._step('click', **({'engine': 'dom'} if by_js else {}))
        return self

    def double_click(self):
        self._step('dblclick')
        return self

    def right_click(self):
        self._step('rightClick')
        return self

    def hover(self):
        self._step('hover')
        return self

    def input(self, text, clear=True, enter=False):
        self._step('type', str(text), clear=clear, enter=enter)
        return self

    def clear(self):
        self._step('type', '')
        return self

    def select(self, text_or_value):
        self._step('select', str(text_or_value))
        return self

    def check(self, on=True):
        self._step('check' if on else 'uncheck')
        return self

    def upload(self, *paths, success=None, failure=None):
        """选择本机文件。自动上传的网站可以指定上传后出现的成功和失败提示定位。"""
        opts = {k: v for k, v in {'success': success, 'failure': failure}.items() if v}
        self._step('upload', [str(Path(p).expanduser().resolve()) for p in paths], **opts)
        return self

    def drag_to(self, target_loc):
        self._step('drag', target_loc)
        return self

    def wait_displayed(self, timeout=10):
        self.page._run({'cmd': 'waitFor', 'target': self.loc, 'value': 'visible', 'opts': self._opts(timeout=int(timeout * 1000))})
        return self

    def ele(self, sub_loc):
        """在当前元素内查找子元素。"""
        return Element(self.page, '%s >> nth=%d >> %s' % (self.loc, self.index, sub_loc), 1, self.timeout)

    # 属性
    @property
    def text(self):
        return self._prop('text')

    @property
    def html(self):
        return self._prop('html')

    @property
    def value(self):
        return self._prop('value')

    @property
    def link(self):
        return self._prop('link')

    def attr(self, name):
        return self._prop('@' + name)

    @property
    def exists(self):
        return (self.page.bot.call('read', tabId=self.page.tab_id, target=self.loc, prop='count') or 0) >= self.index


if __name__ == '__main__':
    bot = BrowserBot()
    print('bridge 状态：', bot.status())
    page = bot.page()
    print('当前页面：', page.title, page.url)

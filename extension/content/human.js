// 拟人操作的轨迹与节奏：内容脚本（合成事件）和后台（CDP 真实输入）共用。只做计算，不碰页面。
// 时间用对数正态分布（人的反应时间右偏：多数接近中位数，偶尔明显更久），移动用时按费茨定律估算。
(() => {
  if (globalThis.BBHuman) return;

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const rand = (a, b) => a + Math.random() * (b - a);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
  const logNormal = (median, sigma) => median * Math.exp(sigma * gauss());

  const PACE = { fast: 0.55, normal: 1, slow: 1.8 };
  const paceOf = (pace) => PACE[pace] || 1;

  const FRAME = 16; // 鼠标事件大约每帧一次

  // 一段移动，按帧采样（不含起点）：弯曲的贝塞尔曲线 + 钟形速度 + 垂直于路径的低频抖动
  function stroke(from, to, ms, shake) {
    const dx = to.x - from.x, dy = to.y - from.y;
    const dist = Math.hypot(dx, dy) || 1;
    const nx = -dy / dist, ny = dx / dist;
    const bend = clamp(gauss() * 0.09, -0.2, 0.2) * Math.min(dist, 700);
    const a = rand(0.2, 0.4), b = rand(0.6, 0.85), k = rand(0.2, 0.8);
    const c1 = { x: from.x + dx * a + nx * bend, y: from.y + dy * a + ny * bend };
    const c2 = { x: from.x + dx * b + nx * bend * k, y: from.y + dy * b + ny * bend * k };
    const n = Math.max(2, Math.round(ms / FRAME));
    const amp = Math.min(1.6, dist / 120) * shake;
    const f1 = rand(1.2, 2.4), f2 = rand(3.5, 6), p1 = rand(0, 6.28), p2 = rand(0, 6.28);
    const pts = [];
    for (let i = 1; i <= n; i++) {
      const u = i / n;
      const w = u ** 0.88; // 加速比减速快，速度峰值靠前
      const t = w * w * w * (10 + w * (6 * w - 15)); // 两头慢、中间快
      const v = 1 - t;
      const env = Math.sin(Math.PI * u); // 起止点不抖
      const wob = ((Math.sin(6.283 * f1 * u + p1) * 0.7 + Math.sin(6.283 * f2 * u + p2) * 0.3) * amp + gauss() * 0.3 * shake) * env;
      pts.push({
        x: v ** 3 * from.x + 3 * v * v * t * c1.x + 3 * v * t * t * c2.x + t ** 3 * to.x + nx * wob,
        y: v ** 3 * from.y + 3 * v * v * t * c1.y + 3 * v * t * t * c2.y + t ** 3 * to.y + ny * wob,
      });
    }
    return pts;
  }

  // 从 from 移到 to 的完整轨迹：[{x, y, dt}]，dt 是距上一点的毫秒数，最后一点正好是 to。
  //   size：目标的短边（越小越慢）；bounds：{w, h} 视口，轨迹不出界；pace：fast / normal / slow
  function path(from, to, { size = 40, pace, bounds } = {}) {
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    if (dist < 1) return [];
    const k = paceOf(pace);
    const ms = clamp((70 + 110 * Math.log2(dist / Math.max(size, 8) + 1)) * logNormal(1, 0.18) * k, 60, 1600);
    let strokes = [{ from, to, ms, shake: 1, pause: 0 }];
    if (dist > 120 && Math.random() < 0.55) {
      // 远距离常见两段式：先快速到目标附近（有时过冲），停一下再修正
      const ux = (to.x - from.x) / dist, uy = (to.y - from.y) / dist;
      const miss = Math.min(16, dist * rand(0.015, 0.05)) * (Math.random() < 0.4 ? 1 : -1);
      const side = gauss() * Math.abs(miss) * 0.5;
      const aim = { x: to.x + ux * miss - uy * side, y: to.y + uy * miss + ux * side };
      strokes = [
        { from, to: aim, ms: ms * 0.82, shake: 1, pause: 0 },
        { from: aim, to, ms: clamp(ms * 0.3, 70, 320), shake: 0.4, pause: rand(20, 90) * k },
      ];
    }
    const out = [];
    let last = { x: Math.round(from.x), y: Math.round(from.y) }, wait = 0;
    for (const s of strokes) {
      wait += s.pause;
      for (const p of stroke(s.from, s.to, s.ms, s.shake)) {
        wait += FRAME;
        const x = Math.round(bounds ? clamp(p.x, 0, bounds.w - 1) : p.x), y = Math.round(bounds ? clamp(p.y, 0, bounds.h - 1) : p.y);
        if (x === last.x && y === last.y) continue; // 没动就没有事件，时间算进下一点
        out.push({ x, y, dt: wait });
        last = { x, y };
        wait = 0;
      }
    }
    if (out.length) Object.assign(out[out.length - 1], { x: to.x, y: to.y });
    else out.push({ x: to.x, y: to.y, dt: wait });
    return out;
  }

  // 元素上的落点：靠近中心的正态分布，不落到边缘；大元素也只在中心附近。rect: {x, y, w, h}
  function clickPoint({ x, y, w, h }) {
    const px = clamp(gauss() * Math.min(w * 0.14, 30), -w * 0.3, w * 0.3);
    const py = clamp(gauss() * Math.min(h * 0.14, 14), -h * 0.3, h * 0.3);
    return { x: Math.round(x + w / 2 + px), y: Math.round(y + h / 2 + py) };
  }

  const dwell = (pace) => clamp(logNormal(85, 0.45) * paceOf(pace), 25, 500); // 到位后、按下前
  const pressMs = () => clamp(logNormal(88, 0.28), 45, 220); // 按下到抬起
  const dblGap = () => clamp(logNormal(105, 0.25), 55, 220); // 双击的两次之间
  const keyHold = () => clamp(logNormal(72, 0.28), 30, 170); // 按键按住

  // 上一个键按下到这个键按下的间隔
  function keyGap(ch, prev, pace) {
    let ms = logNormal(105, 0.38);
    if (prev && /[\s.,;:!?，。；：！？、]/.test(prev)) ms *= 1.45; // 词或句子之后慢一点
    if (ch && ch !== ch.toLowerCase()) ms *= 1.25; // 大写要按 Shift
    if (ch && ch === prev) ms *= 0.8; // 连按同一个键更快
    if (Math.random() < 0.03) ms += logNormal(420, 0.4); // 偶尔停一下
    return clamp(ms * paceOf(pace), 25, 1800);
  }

  // 一步结束到下一步开始的停顿：按操作类型取中位数，对数正态抖动，偶尔明显停顿（像在看页面）。
  // 逻辑、读取、等待类步骤（set / if / extract / waitFor…）不是人手操作，不停顿。
  const STEP_MS = {
    open: 1100, back: 900, forward: 900, reload: 1000, newTab: 900, switchTab: 500, closeTab: 500,
    click: 520, dblclick: 520, rightClick: 520, check: 400, uncheck: 400, select: 480, hover: 420,
    type: 450, press: 300, scroll: 700, drag: 650, upload: 800,
  };
  function stepPause(cmd, pace) {
    const base = STEP_MS[cmd];
    if (!base) return 0;
    let ms = logNormal(base, 0.42);
    if (Math.random() < 0.07) ms += logNormal(1400, 0.5);
    return clamp(ms * paceOf(pace), 60, 8000);
  }

  // 超过这个长度的文本不逐字敲（人也会粘贴），否则一步要跑很久
  const MAX_TYPED = 300;

  globalThis.BBHuman = { rand, path, clickPoint, dwell, pressMs, dblGap, keyHold, keyGap, stepPause, MAX_TYPED };
})();

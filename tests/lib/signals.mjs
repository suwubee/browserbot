// 分析 tests/site/observe.html 记录的事件：页面脚本能看到的轨迹、落点、按键和间隔
export const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
export const sd = (a) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
export const stat = (a) => ({ n: a.length, mean: mean(a), sd: sd(a), min: a.length ? Math.min(...a) : NaN, max: a.length ? Math.max(...a) : NaN });


export function analyze(log) {
  const clicks = [], presses = [], dwell = [], keyGaps = [], holds = [], gaps = [];
  let seg = [], down = null, lastKey = null, keyDown = null;
  const core = log.filter((e) => ['mousemove', 'mousedown', 'mouseup', 'click', 'keydown', 'keyup'].includes(e.type));
  for (let i = 0; i < core.length; i++) {
    const e = core[i];
    if (e.type === 'mousemove') seg.push(e);
    else if (e.type === 'mousedown') { down = e; if (seg.length) dwell.push(e.t - seg.at(-1).t); }
    else if (e.type === 'mouseup' && down) { presses.push(e.t - down.t); down = null; }
    else if (e.type === 'keydown') { if (lastKey != null) keyGaps.push(e.t - lastKey); lastKey = e.t; keyDown = e.t; }
    else if (e.type === 'keyup' && keyDown != null) { holds.push(e.t - keyDown); keyDown = null; }
    else if (e.type === 'click') {
      const pts = seg;
      seg = [];
      const r = e.rect;
      const entry = { moves: pts.length, offset: r ? Math.hypot(e.x - (r.x + r.w / 2), e.y - (r.y + r.h / 2)) : NaN, hover: e.hover, trusted: e.trusted, caps: e.caps };
      if (pts.length >= 3) {
        const from = pts[0], to = { x: e.x, y: e.y };
        const straight = Math.hypot(to.x - from.x, to.y - from.y);
        let len = 0, dev = 0;
        const ux = (to.x - from.x) / (straight || 1), uy = (to.y - from.y) / (straight || 1);
        const speeds = [];
        for (let j = 1; j < pts.length; j++) {
          const d = Math.hypot(pts[j].x - pts[j - 1].x, pts[j].y - pts[j - 1].y);
          len += d;
          const dt = pts[j].t - pts[j - 1].t;
          if (dt > 0) speeds.push(d / dt);
        }
        for (const p of pts) dev = Math.max(dev, Math.abs((p.x - from.x) * uy - (p.y - from.y) * ux));
        if (straight > 80) Object.assign(entry, { ratio: len / straight, dev, ms: e.t - from.t, speedCv: sd(speeds) / (mean(speeds) || 1) });
      }
      clicks.push(entry);
    }
    // 一个操作结束到下一个操作开始的间隔（下一个操作是鼠标操作时才能明确区分）
    const nx = core[i + 1];
    if (nx && (e.type === 'click' || e.type === 'keyup') && (nx.type === 'mousemove' || nx.type === 'mousedown')) gaps.push(nx.t - e.t);
    if (e.type !== 'keydown' && e.type !== 'keyup') lastKey = null;
  }
  const down0 = log.filter((e) => e.type === 'pointerdown');
  const pick = (k) => clicks.map((c) => c[k]).filter((x) => x !== undefined && !Number.isNaN(x));
  const mm = log.filter((e) => e.type === 'mousemove');
  const keys = log.filter((e) => e.type === 'keydown');
  return {
    clicks: clicks.length,
    trustedClicks: mean(clicks.map((c) => (c.trusted ? 1 : 0))),
    trustedKeys: keys.length ? mean(keys.map((k) => (k.trusted ? 1 : 0))) : NaN,
    movesPerClick: stat(pick('moves')),
    pathRatio: stat(pick('ratio')),
    pathDeviation: stat(pick('dev')),
    moveMs: stat(pick('ms')),
    speedCv: stat(pick('speedCv')),
    clickOffset: stat(pick('offset')),
    distinctOffsets: new Set(pick('offset').map((x) => x.toFixed(1))).size,
    pressMs: stat(presses),
    dwellMs: stat(dwell),
    keyGapMs: stat(keyGaps),
    keyHoldMs: stat(holds),
    actionGapMs: stat(gaps),
    hoverAtClick: mean(clicks.map((c) => (c.hover ? 1 : 0))),
    sourceCapabilities: mean(clicks.map((c) => (c.caps ? 1 : 0))),
    movementNonZero: mm.length ? mean(mm.map((m) => (m.mx || m.my ? 1 : 0))) : NaN,
    pressureAtDown: stat(down0.map((d) => d.pressure)),
  };
}


/** Three small SVG charts: a line, columns, and columns split into shares. All redraw to fit their box. */

const NS = 'http://www.w3.org/2000/svg';
const PAD = { top: 16, right: 12, bottom: 24, left: 44 };

const svgEl = (tag, attrs = {}, text) => {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
};
const num = (n) => Math.round(n).toLocaleString();

/** Whole-number gridlines that cover lo..hi. */
function ticks(lo, hi, about = 4) {
  const raw = Math.max(1, (hi - lo) / about);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(1, [1, 2, 5, 10].map((s) => s * mag).find((s) => s >= raw));
  const out = [];
  for (let v = Math.floor(lo / step) * step; ; v += step) {
    out.push(v);
    if (v >= hi) return out;
  }
}

const tip = () => document.getElementById('tip');
function showTip(html, x, y) {
  const t = tip();
  t.innerHTML = html;
  t.hidden = false;
  const { width, height } = t.getBoundingClientRect();
  t.style.left = `${Math.max(8, Math.min(x - width / 2, innerWidth - width - 8))}px`;
  t.style.top = `${y - height - 12 < 8 ? y + 18 : y - height - 12}px`;
}
export const hideTip = () => { tip().hidden = true; };

// After a tap the numbers stay up until the next tap elsewhere, or a scroll.
let held = null; // { area, release }
function letGo(e) {
  if (!held || e?.target === held.area) return;
  held.release();
  held = null;
}
document.addEventListener('pointerdown', letGo);
addEventListener('scroll', () => letGo(), { passive: true });

const observers = new Set();
/** Call before replacing the page, so old charts stop listening. */
export function clearCharts() {
  observers.forEach((o) => o.disconnect());
  observers.clear();
  held = null;
  hideTip();
}

function mount(box, label, draw) {
  let last = '';
  const redraw = () => {
    const width = Math.round(box.clientWidth);
    const height = Math.round(box.clientHeight);
    if (!width || !height || last === `${width}x${height}`) return;
    last = `${width}x${height}`;
    const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img', 'aria-label': label });
    draw(svg, width, height);
    box.replaceChildren(svg);
  };
  const o = new ResizeObserver(redraw);
  o.observe(box);
  observers.add(o);
  redraw();
}

function grid(svg, width, values, y, unit = '') {
  for (const v of values) {
    svg.append(
      svgEl('line', { x1: PAD.left, x2: width - PAD.right, y1: y(v), y2: y(v), class: v === 0 ? 'axis' : 'grid' }),
      svgEl('text', { x: PAD.left - 8, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' }, `${num(Math.abs(v))}${unit}`)
    );
  }
}

/** Evenly spaced date labels that never collide or run off the edge. */
function dateLabels(svg, width, height, items, x) {
  const every = Math.max(1, Math.ceil(items.length / Math.max(2, Math.floor((width - PAD.left) / 84))));
  for (let i = items.length - 1; i >= 0; i -= every) {
    const at = x(i);
    if (at < PAD.left + 14) break;
    const nearEdge = at > width - 34;
    svg.append(svgEl('text', {
      x: nearEdge ? width - PAD.right : at, y: height - 6, class: 'tick', 'text-anchor': nearEdge ? 'end' : 'middle',
    }, items[i].short));
  }
}

/**
 * Pointer position -> nearest item, for mouse and touch alike. With `onPick`, a click
 * opens the item; on a touch screen the first tap shows its numbers, the second opens it.
 */
function hover(svg, count, xOf, onItem, onLeave, onPick) {
  const area = svgEl('rect', { x: 0, y: 0, width: '100%', height: '100%', fill: 'transparent' });
  const nearest = (e, rect) => {
    const px = e.clientX - rect.left;
    let best = 0;
    for (let i = 1; i < count; i++) if (Math.abs(xOf(i) - px) < Math.abs(xOf(best) - px)) best = i;
    return best;
  };
  const move = (e) => {
    const rect = svg.getBoundingClientRect();
    area.style.cursor = onItem(nearest(e, rect), rect) ? 'pointer' : '';
  };
  let tapped = null;
  if (onPick) {
    area.addEventListener('click', (e) => {
      const i = nearest(e, svg.getBoundingClientRect());
      if (e.pointerType === 'touch' && tapped !== i) tapped = i; else onPick(i);
    });
  }
  area.addEventListener('pointermove', move);
  area.addEventListener('pointerdown', move);
  const release = () => { onLeave(); hideTip(); tapped = null; };
  area.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'touch') held = { area, release }; else release();
  });
  svg.append(area);
}

/** points: [{ value, short, long }] */
export function lineChart(box, { points, label, unit }) {
  mount(box, label, (svg, width, height) => {
    const values = points.map((p) => p.value);
    const least = Math.min(...values);
    const t = ticks(least, Math.max(least + 1, ...values)); // a flat line still needs a scale
    const lo = t[0];
    const hi = t[t.length - 1];
    const x = (i) => PAD.left + (points.length < 2 ? 0 : (i / (points.length - 1)) * (width - PAD.left - PAD.right - 6));
    const y = (v) => PAD.top + (1 - (v - lo) / (hi - lo)) * (height - PAD.top - PAD.bottom);

    grid(svg, width, t, y);
    dateLabels(svg, width, height, points, x);
    svg.append(svgEl('path', { d: points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(''), class: 'line' }));

    const guide = svgEl('line', { y1: PAD.top, y2: height - PAD.bottom, class: 'guide', visibility: 'hidden' });
    const dot = svgEl('circle', { r: 4.5, class: 'dot' });
    const place = (i) => { dot.setAttribute('cx', x(i)); dot.setAttribute('cy', y(points[i].value)); };
    place(points.length - 1);
    svg.append(guide, dot);

    hover(svg, points.length, x, (i, rect) => {
      place(i);
      guide.setAttribute('x1', x(i));
      guide.setAttribute('x2', x(i));
      guide.setAttribute('visibility', 'visible');
      showTip(`<b>${num(points[i].value)} ${unit}</b><span>${points[i].long}</span>`, rect.left + x(i), rect.top + y(points[i].value));
    }, () => { place(points.length - 1); guide.setAttribute('visibility', 'hidden'); });
  });
}

/** A column with rounded corners at the data end and a square foot on the baseline. */
function column(x, width, base, end) {
  const h = Math.abs(end - base);
  const r = Math.min(4, width / 2, h);
  const s = end < base ? 1 : -1;
  return `M${x},${base}V${end + s * r}Q${x},${end} ${x + r},${end}H${x + width - r}Q${x + width},${end} ${x + width},${end + s * r}V${base}Z`;
}

/**
 * bins: [{ short, long, values: { key: n } }]
 * series: [{ key, label, cls, down }]; `down` series hang below the zero line.
 * onPick(i) runs when someone opens a column that has anything in it.
 */
export function columnChart(box, { bins, series, label, onPick }) {
  mount(box, label, (svg, width, height) => {
    const max = (down) => Math.max(0, ...series.filter((s) => !!s.down === down).flatMap((s) => bins.map((b) => b.values[s.key])));
    const t = ticks(-max(true), Math.max(1, max(false)));
    const lo = t[0];
    const hi = t[t.length - 1];
    const y = (v) => PAD.top + (1 - (v - lo) / (hi - lo)) * (height - PAD.top - PAD.bottom);
    const slot = (width - PAD.left - PAD.right) / bins.length;
    const bar = Math.max(2, Math.min(24, slot - 2));
    const x = (i) => PAD.left + slot * (i + 0.5);

    const band = svgEl('rect', { y: PAD.top, height: height - PAD.top - PAD.bottom, width: slot, class: 'band', visibility: 'hidden' });
    svg.append(band);
    grid(svg, width, t, y);
    dateLabels(svg, width, height, bins, x);
    bins.forEach((b, i) => series.forEach((s) => {
      const v = b.values[s.key];
      if (v) svg.append(svgEl('path', { d: column(x(i) - bar / 2, bar, y(0) + (s.down ? 1 : 0), y(s.down ? -v : v)), class: `fill ${s.cls}` }));
    }));

    const any = (i) => series.some((s) => bins[i].values[s.key]);
    const hint = matchMedia('(hover: hover)').matches ? 'Click to see who' : 'Tap again to see who';
    hover(svg, bins.length, x, (i, rect) => {
      band.setAttribute('x', PAD.left + slot * i);
      band.setAttribute('visibility', 'visible');
      const lines = series.map((s) => `<b><i class="key ${s.cls}"></i>${num(bins[i].values[s.key])} ${s.label}</b>`).join('');
      showTip(`${lines}<span>${bins[i].long}</span>${onPick && any(i) ? `<span class="hint">${hint}</span>` : ''}`, rect.left + x(i), rect.top + y(Math.max(0, ...series.filter((s) => !s.down).map((s) => bins[i].values[s.key]))));
      return onPick && any(i);
    }, () => band.setAttribute('visibility', 'hidden'), onPick && ((i) => { if (any(i)) onPick(i); }));
  });
}

/**
 * Columns that all add up to 100%, split from top to bottom in the order of `series`.
 * columns: [{ counts: [n, ...], texts: ['13%', ...], long, short }], where only some have
 * a `short` label for the axis.
 * series: [{ label, cls }]
 */
export function shareChart(box, { columns, series, label }) {
  mount(box, label, (svg, width, height) => {
    const y = (v) => PAD.top + (1 - v / 100) * (height - PAD.top - PAD.bottom);
    const slot = (width - PAD.left - PAD.right) / columns.length;
    const bar = Math.max(1, Math.min(24, slot - (slot < 9 ? 1 : 2)));
    const x = (i) => PAD.left + slot * (i + 0.5);

    grid(svg, width, [0, 25, 50, 75, 100], y, '%');
    const drawn = columns.map((c, i) => {
      const g = svgEl('g');
      const total = c.counts.reduce((a, b) => a + b, 0);
      let above = 0;
      c.counts.forEach((n, k) => {
        if (!n) return;
        const top = y(100 - (above / total) * 100);
        above += n;
        const bottom = y(100 - (above / total) * 100) - (above < total ? 2 : 0); // a gap before the next share
        g.append(svgEl('rect', { x: x(i) - bar / 2, y: top, width: bar, height: Math.max(1, bottom - top), class: `fill ${series[k].cls}` }));
      });
      svg.append(g);
      return g;
    });

    const labelled = columns.map((c, i) => [c.short, i]).filter(([text]) => text);
    const every = Math.ceil(labelled.length / Math.max(1, Math.floor((width - PAD.left) / 62)));
    labelled.filter((_, k) => k % every === 0).forEach(([text, i]) => {
      const nearEdge = x(i) > width - 34;
      svg.append(svgEl('text', {
        x: nearEdge ? width - PAD.right : x(i), y: height - 6, class: 'tick', 'text-anchor': nearEdge ? 'end' : 'middle',
      }, text));
    });

    const fade = (picked) => drawn.forEach((g, i) => g.setAttribute('opacity', picked == null || picked === i ? 1 : 0.4));
    hover(svg, columns.length, x, (i, rect) => {
      fade(i);
      const lines = series.map((s, k) => `<b><i class="key ${s.cls}"></i>${columns[i].texts[k]} ${s.label}</b>`).join('');
      showTip(`${lines}<span>${columns[i].long}</span>`, rect.left + x(i), rect.top + PAD.top);
    }, () => fade(null));
  });
}

/* PDF engine: reads the text layout of each page, removes the translated text from the
   original content stream (graphics, images and numbers stay untouched) and sets the
   Vietnamese text in the same place. Uses pdf.js to read and pdf-lib to write. */
const Engine = (() => {
  const mul = (m, n) => [m[0]*n[0]+m[2]*n[1], m[1]*n[0]+m[3]*n[1], m[0]*n[2]+m[2]*n[3], m[1]*n[2]+m[3]*n[3], m[0]*n[4]+m[2]*n[5]+m[4], m[1]*n[4]+m[3]*n[5]+m[5]];
  const at = (m, x, y) => [m[0]*x+m[2]*y+m[4], m[1]*x+m[3]*y+m[5]];
  const ROT = { 0:[1,0,0,1,0,0], 90:[0,-1,1,0,0,0], 180:[-1,0,0,-1,0,0], 270:[0,1,-1,0,0,0] };
  const INV = { 0:ROT[0], 90:ROT[270], 180:ROT[180], 270:ROT[90] };
  const median = a => { const b = [...a].sort((x, y) => x - y); return b.length ? b[b.length >> 1] : 0; };
  const LETTERS = /\p{L}{2,}/u;

  /* ---------- 1. read every glyph, in the order of the content stream ---------- */
  async function readPage(page) {
    const O = pdfjsLib.OPS, list = await page.getOperatorList({ annotationMode: 0 });
    const fonts = {}, names = new Set();
    list.fnArray.forEach((f, i) => f === O.setFont && names.add(list.argsArray[i][0]));
    await Promise.all([...names].map(n => new Promise(done => {
      const t = setTimeout(done, 4000);
      try { page.commonObjs.get(n, f => { clearTimeout(t); fonts[n] = fontInfo(f || {}); done(); }); } catch { clearTimeout(t); done(); }
    })));
    let s = { ctm:[1,0,0,1,0,0], font:null, size:1, cs:0, ws:0, h:1, lead:0, rise:0, mode:0, fill:'0 0 0', clip:null };
    let clipNext = false; const meet = (a, b) => a ? { x0:Math.max(a.x0, b.x0), x1:Math.min(a.x1, b.x1), y0:Math.max(a.y0, b.y0), y1:Math.min(a.y1, b.y1) } : b;
    let tm = [1,0,0,1,0,0], lx = 0, ly = 0, x = 0, y = 0, path = [];
    const stack = [], shows = [], shapes = [];
    const rgb = a => [a[0], a[1], a[2]].map(v => +(v / 255).toFixed(3)).join(' ');
    const box = (m, a, b, c, d) => { const p = [at(m,a,b), at(m,c,b), at(m,a,d), at(m,c,d)], X = p.map(q => q[0]), Y = p.map(q => q[1]); return { x0:Math.min(...X), x1:Math.max(...X), y0:Math.min(...Y), y1:Math.max(...Y) }; };
    const move = (a, b) => { lx += a; ly += b; x = lx; y = ly; };
    const applyClip = () => { if (clipNext && path.length) s.clip = meet(s.clip, box(s.ctm, Math.min(...path.map(p => p[0])), Math.min(...path.map(p => p[1])), Math.max(...path.map(p => p[2])), Math.max(...path.map(p => p[3])))); clipNext = false; path = []; };
    const show = b => { const c = s.clip ? { ...meet(s.clip, b), img:b.img } : b; if (c.x1 >= c.x0 && c.y1 >= c.y0) shapes.push(c); };
    for (let i = 0; i < list.fnArray.length; i++) {
      const a = list.argsArray[i];
      switch (list.fnArray[i]) {
        case O.save: stack.push({ ...s }); break;
        case O.restore: if (stack.length) s = stack.pop(); break;
        case O.transform: s.ctm = mul(s.ctm, a); break;
        case O.paintFormXObjectBegin: stack.push({ ...s }); if (a && a[0]) s.ctm = mul(s.ctm, a[0]); if (a && a[1]) s.clip = meet(s.clip, box(s.ctm, ...a[1])); break;
        case O.paintFormXObjectEnd: if (stack.length) s = stack.pop(); break;
        case O.beginText: tm = [1,0,0,1,0,0]; lx = ly = x = y = 0; break;
        case O.setFont: s.font = a[0]; s.size = a[1]; break;
        case O.setCharSpacing: s.cs = a[0]; break;
        case O.setWordSpacing: s.ws = a[0]; break;
        case O.setHScale: s.h = a[0] / 100; break;
        case O.setLeading: s.lead = -a[0]; break;
        case O.setTextRise: s.rise = a[0]; break;
        case O.setTextRenderingMode: s.mode = a[0]; break;
        case O.moveText: move(a[0], a[1]); break;
        case O.setLeadingMoveText: s.lead = a[1]; move(a[0], a[1]); break;
        case O.nextLine: move(0, s.lead); break;
        case O.setTextMatrix: tm = a.length === 1 ? a[0] : [...a]; lx = ly = x = y = 0; break;
        case O.setFillRGBColor: s.fill = rgb(a); break;
        case O.setFillColorN: s.fill = '0 0 0'; break;
        case O.constructPath: {
          const [ops, c] = a; let j = 0, cur = null;
          const add = (px, py) => { if (!cur) path.push(cur = [px, py, px, py]); else { cur[0] = Math.min(cur[0], px); cur[1] = Math.min(cur[1], py); cur[2] = Math.max(cur[2], px); cur[3] = Math.max(cur[3], py); } };
          for (const o of ops) {
            if (o === O.rectangle) { const [rx, ry, w, h] = [c[j], c[j+1], c[j+2], c[j+3]]; j += 4; cur = null; add(rx, ry); add(rx + w, ry + h); cur = null; }
            else if (o === O.moveTo) { cur = null; add(c[j], c[j+1]); j += 2; }
            else { const n = o === O.lineTo ? 2 : o === O.curveTo ? 6 : o === O.closePath ? 0 : 4; for (let e = 0; e < n; e += 2) add(c[j+e], c[j+e+1]); j += n; }
          }
          break;
        }
        case O.stroke: case O.closeStroke: case O.fill: case O.eoFill: case O.fillStroke: case O.eoFillStroke: case O.closeFillStroke: case O.closeEOFillStroke: case O.shadingFill:
          for (const p of path) show(box(s.ctm, ...p)); applyClip(); break;
        case O.endPath: applyClip(); break;
        case O.clip: case O.eoClip: clipNext = true; break;
        case O.paintImageXObject: case O.paintInlineImageXObject: case O.paintImageMaskXObject: case O.paintJpegXObject:
          show({ ...box(s.ctm, 0, 0, 1, 1), img:true }); break;
        case O.showText: {
          const base = mul(s.ctm, tm), g = [], fs = s.size; let px = 0;
          for (const q of a[0]) {
            if (typeof q === 'number') { px -= q * fs / 1000; if (g.length) g[g.length-1].kern = (g[g.length-1].kern || 0) + q; else g.lead0 = (g.lead0 || 0) + q; continue; }
            if (!q) { g.bad = true; continue; }
            const w = q.width * fs * (fonts[s.font]?.unit || .001), adv = w + s.cs + (q.isSpace ? s.ws : 0);
            const p = at(base, x + px * s.h, y + s.rise), e = at(base, x + (px + w) * s.h, y + s.rise);
            const mx = (p[0] + e[0]) / 2, my = (p[1] + e[1]) / 2 + s.size * Math.abs(base[3]) * .3, C = s.clip;
            g.push({ u: C && (mx < C.x0 || mx > C.x1 || my < C.y0 || my > C.y1) ? '' : uni(q.unicode || '', fonts[s.font]), x:p[0], y:p[1], ex:e[0], ey:e[1], adv: fs ? -adv / fs * 1000 : 0 });
            px += adv;
          }
          x += px * s.h;
          const dir = (Math.round(Math.atan2(base[1], base[0]) * 180 / Math.PI) + 360) % 360;
          shows.push({ k:shows.length, g, size:Math.hypot(base[2], base[3]) * Math.abs(fs), font:fonts[s.font] || fontInfo({}), color:s.fill, mode:s.mode, dir });
        }
      }
    }
    /* turn the page so that its main text runs left to right */
    const tally = {};
    for (const o of shows) for (const q of [0, 90, 180, 270]) if (Math.min(Math.abs(o.dir - q), 360 - Math.abs(o.dir - q)) <= 2) { o.q = q; tally[q] = (tally[q] || 0) + o.g.length; }
    const turn = +(Object.entries(tally).sort((a, b) => b[1] - a[1])[0]?.[0] || 0), R = ROT[turn];
    const v = page.view, view = box(R, v[0], v[1], v[2], v[3]);
    const seen = shows.reduce((n, o) => n + (o.mode === 3 ? 0 : o.g.length), 0), hid = shows.reduce((n, o) => n + (o.mode === 3 ? o.g.length : 0), 0), scan = hid > 2 * seen;
    const frags = [];
    for (const o of shows) {
      if (o.mode === 3 && !scan) continue;                 // invisible copy of text that is already visible
      if (o.q !== turn || o.size < 2 || o.font.vertical) continue;
      let cur = null; const end = () => { if (cur && cur.t.trim()) frags.push(cur); cur = null; };
      o.g.forEach((g, i) => {
        const [a, b] = at(R, g.x, g.y), [c] = at(R, g.ex, g.ey);
        const u = g.u.replace(/[\uFB00-\uFB06]/g, m => m.normalize('NFKC')).replace(/[\u0000-\u001f\u00ad]/g, '');
        if (/^\s*$/.test(u)) { if (u) { end(); if (frags.length) frags[frags.length-1].sp = true; } return; }
        if (cur && (a - cur.x1 > .1 * o.size || a < cur.x1 - .5 * o.size)) end();
        if (!cur) cur = { t:'', x0:a, x1:c, y:b, size:o.size, f:o.font, c:o.color, mode:o.mode, k:o.k, i0:i, i1:i };
        cur.t += u; cur.x1 = Math.max(cur.x1, c); cur.i1 = i;
      });
      end(); if (scan && frags.length) frags[frags.length-1].sp = true;
    }
    /* publisher symbol fonts with coded names: only signs, always standing alone */
    const byFont = new Map(); for (const f of frags) byFont.set(f.f, [...(byFont.get(f.f) || []), f]);
    for (const [f, l] of byFont) if (!f.pi && /Adv(PS|P\d|Pi)|pi\b|symbol/i.test(f.n) && l.every(q => PI[q.t] && q.t.length === 1)) for (const q of l) q.t = PI[q.t];
    return { frags: frags.filter(f => f.x1 > view.x0 && f.x0 < view.x1 && f.y > view.y0 && f.y < view.y1), shows, shapes: shapes.map(b => ({ ...box(R, b.x0, b.y0, b.x1, b.y1), img:b.img })), turn, view };
  }
  /* "Mathematical Pi" fonts label ± as 6, = as 5, < as a comma... put the real sign back */
  const PI = { '1':'+', '2':'−', '3':'×', '4':'÷', '5':'=', '6':'±', '7':'∓', ',':'<', '.':'>', '#':'≤', '$':'≥', '%':'∞' };
  const uni = (u, f) => f?.pi && PI[u] ? PI[u] : u;
  function fontInfo(f) {
    const n = f.name || '';
    return { pi: /math(ematical)?-?pi|AdvPi1|AdvP4C4E74|MathPi/i.test(n), n, unit: f.isType3Font && f.fontMatrix ? f.fontMatrix[0] : .001, vertical: !!f.vertical,
      b: !!(f.bold || f.black) || /bold|black|heavy|semibold|demi|medi\b|-bd|\.B(I)?$/i.test(n),
      i: !!f.italic || /ital|obliq|-it\b|\.B?I$/i.test(n),
      serif: /times|serif|charis|roman|bembo|galliard|stone serif|mercury|tiempos|minion|garamond|georgia|cambria|palatino|palladio|bookman|century|charter|utopia|nimbusrom|libertin|stix|caslon|baskerville|sabon|dante|swift|scala|warnock|CMR|CMB|CMTI|SFRM/i.test(n) && !/sans/i.test(n) ? true
        : /arial|helvet|sans|calibri|verdana|frutiger|univers|myriad|gill|futura|roboto|opensans|lato|tahoma|segoe|gothic|optima|franklin|meta|shaker/i.test(n) ? false : f.isSerifFont !== undefined ? !!f.isSerifFont : f.fallbackName ? !/sans/.test(f.fallbackName) : true,
      math: /math|symbol|CMSY|CMMI|CMEX|MSAM|MSBM|pi\b|dingbat/i.test(n) };
  }

  /* ---------- 2. letters -> lines -> paragraphs ---------- */
  function segments(P) {
    const fr = [];
    const seen = new Map();
    for (const f of P.frags) {                      // text drawn twice to look bold
      const key = f.t + '|' + Math.round(f.y / 2), old = (seen.get(key) || []).find(o => Math.abs(o.x0 - f.x0) < .12 * f.size && Math.abs(o.y - f.y) < .12 * f.size);
      if (old) { (old.dup = old.dup || []).push(f); continue; }
      seen.set(key, [...(seen.get(key) || []), f]); fr.push(f);
    }
    fr.sort((a, b) => b.y - a.y || a.x0 - b.x0);
    const big = fr.filter(f => f.t.length);
    /* superscripts and subscripts join the text they touch */
    const grid = new Map(), cell = y => Math.round(y / 12);
    for (const f of big) for (const c of [cell(f.y) - 1, cell(f.y), cell(f.y) + 1]) { if (!grid.has(c)) grid.set(c, []); grid.get(c).push(f); }
    for (let pass = 0; pass < 3; pass++) for (const f of big) {
      if (f.host) continue;
      for (const g of grid.get(cell(f.y)) || []) {
        if (g === f) continue;
        const h = g.host || g; if (h === f || h.size * .86 < f.size) continue;
        const dy = (f.y - h.y) / h.size; if (dy < -.4 || dy > .65) continue;
        const r = (f.x0 - g.x1) / h.size, l = (g.x0 - f.x1) / h.size;
        if ((r > -.25 && r < .3) || (!g.host && l > -.1 && l < .5 && Math.abs(dy) > .1)) { f.host = h; f.v = dy > .1 ? 1 : dy < -.04 ? -1 : 0; break; }
      }
    }
    const rows = [];
    for (const f of big) if (!f.host) {
      let r = null; for (let i = rows.length - 1; i >= 0 && i > rows.length - 6; i--) if (Math.abs(rows[i].y - f.y) < .22 * Math.min(f.size, rows[i].size)) { r = rows[i]; break; }
      if (!r) rows.push(r = { y:f.y, size:f.size, f:[] }); r.f.push(f); f.row = r;
    }
    for (const f of big) if (f.host) { let h = f.host; while (h.host) h = h.host; f.host = h; h.row.f.push(f); }
    const split = (edges, cols) => {
      const out = [];
      for (const r of rows) {
        r.f.sort((a, b) => a.x0 - b.x0);
        const gaps = r.f.slice(1).map((f, i) => f.x0 - r.f[i].x1).filter(g => g > .12 * r.size), md = median(gaps), even = gaps.length > 3 && Math.max(...gaps) < 1.35 * Math.min(...gaps), m = gaps.length > 3 ? (even ? md : Math.min(md, .75 * r.size)) : 0;
        let cur = null; const mine = [];
        r.f.forEach((f, i) => {
          const g = i ? f.x0 - Math.max(...cur.f.slice(-3).map(q => q.x1)) : 0, z = Math.max(f.size, cur ? cur.f[cur.f.length-1].size : 0);
          const label = cur && g < 3.5 * z && /^(table|fig(ure)?|box|algorithm|panel)\.?\s*[\dA-Z][\w.–-]{0,5}[.:|]?$/i.test(cur.f.map(q => q.t).join(' '));
          if (label) { cur.f.push(f); return; }
          if (!cur || g > Math.max(.95 * z, 2.2 * m) || (g > .55 * z && g > 1.25 * m && edges?.some(e => Math.abs(e - f.x0) < 1.2)) || (g > .3 * z && cols?.some(e => Math.abs(e.x - f.x0) < 1 && r.y < e.y1 + 2 * z && r.y > e.y0 - 2 * z))) mine.push(cur = { f:[] });
          cur.f.push(f);
        });
        if (cols) for (const s of mine) s.row = r;
        for (const s of mine) { s.sibs = mine.length; out.push(finish(s)); }
      }
      return out;
    };
    const first = split(), tally = new Map();
    for (const s of first) if (s.x1 - s.x0 > 8 * s.size) { const k = Math.round(s.x0); tally.set(k, (tally.get(k) || 0) + 1); }
    const cols = [];                                       // left edges shared by table rows
    for (const s of first) if (s.sibs >= 3) { const c = cols.find(c => Math.abs(c.x - s.x0) < 1); if (c) { c.n++; c.y0 = Math.min(c.y0, s.y); c.y1 = Math.max(c.y1, s.y); } else cols.push({ x:s.x0, n:1, y0:s.y, y1:s.y }); }
    const segs = split([...tally].filter(e => e[1] >= 8).map(e => e[0]), cols.filter(c => c.n >= 4)), byRow = new Map();
    /* a loosely justified line was cut at its wide spaces: put it back when its neighbour spans the same width */
    for (const s of segs) byRow.set(s.row, [...(byRow.get(s.row) || []), s]);
    const wide = segs.filter(s => s.x1 - s.x0 > 12 * s.size), gone = new Set();
    for (const row of byRow.values()) for (const W of wide) {
      const d = Math.abs(W.y - row[0].y); if (d < 2 || d > 1.9 * W.size) continue;
      const m = row.filter(s => !gone.has(s) && s.x0 > W.x0 - 1.5 && s.x1 < W.x1 + 1.5); if (m.length < 2) continue;
      const a = m[0], z = m[m.length-1], g = m.slice(1).map((s, i) => s.x0 - m[i].x1);
      if (a.x0 - W.x0 > 3 * W.size || Math.abs(z.x1 - W.x1) > 1.5 || Math.max(...g) > 3.2 * W.size || Math.abs(a.size - W.size) > .6 || m.filter(s => LETTERS.test(s.t)).length < m.length * .6) continue;
      if (row.length > m.length ? false : m.length > 3 && wide.filter(q => Math.abs(q.x0 - W.x0) < 2).length < 3) continue;
      a.f = m.flatMap(s => s.f); m.slice(1).forEach(s => gone.add(s)); finish(a); a.sibs = row.length - m.length + 1;
    }
    const rowsL = [...byRow.values()].map(r => r.filter(s => !gone.has(s)));
    for (const row of rowsL) {                             // same for a line with no neighbour of its own
      if (row.length < 2 || row.length > 5) continue; const a = row[0], b = row[row.length-1], z = a.size, w = wide.filter(q => Math.abs(q.x0 - a.x0) < 1.5 && Math.abs(q.x1 - b.x1) < 1.5);
      if (w.length < 3 || row.some((s, i) => !LETTERS.test(s.t) || (i && s.x0 - row[i-1].x1 > 3.2 * z))) continue;
      if (rowsL.some(r => r !== row && r.length > 1 && Math.abs(r[0].y - a.y) < 2.4 * z && r[0].x0 < b.x1 && r[r.length-1].x1 > a.x0)) continue;
      a.f = row.flatMap(s => s.f); row.slice(1).forEach(s => gone.add(s)); finish(a); a.sibs = 1;
    }
    return segs.filter(s => !gone.has(s));
  }
  const gapAt = (s, i) => { const d = s.f[i].x0 - s.f[i-1].x1; return d > s.gap || (s.f[i-1].sp && !s.spaced && d > (s.f[i-1].mode === 3 ? .01 : .04) * s.size); };
  function finish(s) {
    const n = {}; let chars = 0, b = 0, it = 0;
    for (const f of s.f) { const L = f.t.length; if (!f.host) { const z = f.size.toFixed(1); n[z] = (n[z] || 0) + L; } chars += L; if (f.f.b) b += L; if (f.f.i) it += L; }
    s.size = +(Object.entries(n).sort((a, c) => c[1] - a[1])[0]?.[0] || s.f[0].size);
    s.y = median(s.f.filter(f => !f.host).map(f => f.y)) || s.f[0].y;
    s.x0 = Math.min(...s.f.map(f => f.x0)); s.x1 = Math.max(...s.f.map(f => f.x1)); s.b = b / chars;
    const h = s.f[0]; s.bul = s.f.length > 1 && !h.host && [...h.t].length === 1 && h.f.n !== s.f[1].f.n && s.f[1].x0 - h.x1 > .25 * s.size && !/[0-9]/.test(h.t) && (h.f.math || !s.f.slice(1).some(f => f.f.n === h.f.n));
    s.gap = .095 * s.size;                                  // l e t t e r s p a c e d headings
    if (s.f.length > 4 && s.f.filter(f => f.t.length === 1 && /\p{L}/u.test(f.t)).length > .8 * s.f.length) s.spaced = true, s.gap = 1.5 * median(s.f.slice(1).map((f, i) => f.x0 - s.f[i].x1));
    s.t = s.f.map((f, i) => (i && gapAt(s, i) ? ' ' : '') + f.t).join('');
    const w = s.f.findIndex((f, i) => i && gapAt(s, i)); s.w1 = (w > 0 ? s.f[w-1].x1 : s.x1) - s.x0;
    return s;
  }
  const BUL = /^([•▪●■◆►‣○◦–—*·\uf0b7]|\(?[a-z][.)])\s*/u, NUM = /^\(?\d{1,3}(\.\d{1,2})*[.)\]]?\s/;
  function paragraphs(segs, shapes) {
    segs.sort((a, b) => b.y - a.y || a.x0 - b.x0);
    const rules = shapes.filter(r => r.y1 - r.y0 < 2.5 && r.x1 - r.x0 > 12);
    const stacks = [], open = [];
    const over = (a, b) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
    for (const s of segs) {
      let best = null;
      for (let i = open.length - 1; i >= 0; i--) {
        const st = open[i], p = st.l[st.l.length-1], d = p.y - s.y;
        if (d > 3 * p.size) { if (d > 80) open.splice(i, 1); continue; }
        if (d < .5 * s.size || over(p, s) < .5 * Math.min(p.x1 - p.x0, s.x1 - s.x0)) continue;
        if (!best || d < best.d) best = { st, p, d };
      }
      let ok = false;
      if (best) {
        const { st, p, d } = best, z = Math.min(p.size, s.size);
        ok = Math.abs(p.size - s.size) < .1 * z && d < (st.lead ? st.lead * 1.22 : 1.75 * z) && !((p.b > .9) !== (s.b > .9) && (p.b < .35 || s.b < .35))
          && !rules.some(r => r.y0 < p.y - .1 * z && r.y1 > s.y + .3 * z && over(r, s) > .5 * (s.x1 - s.x0) && r.x1 - r.x0 > (p.x1 - p.x0) * 1.06);
        const at = open.indexOf(st);
        if (ok) { st.l.push(s); st.lead = st.lead ? Math.min(st.lead, d) : d; } else if (at >= 0) open.splice(at, 1);
      }
      if (!ok) { const st = { l:[s], lead:0 }; stacks.push(st); open.push(st); }
    }
    const out = [];
    for (const { l } of stacks) {
      const L = Math.min(...l.map(s => s.x0)), X = Math.max(...l.map(s => s.x1)), z = median(l.map(s => s.size)), W = X - L;
      const body = W > 10 * z && l.filter(s => s.x1 - s.x0 > .86 * W).length >= Math.max(2, l.length * .4), tab = !body && l.some(s => s.sibs >= 3);
      const mid = l.length > 1 && l.every(s => Math.abs((s.x0 + s.x1) / 2 - (L + X) / 2) < .4 * z) && l.some(s => s.x0 > L + z && s.x1 < X - z);
      let cur = [l[0]]; const push = () => out.push(block(cur, tab, mid, L, X));
      for (let i = 1; i < l.length; i++) {
        const p = l[i-1], s = l[i], low = /^[\p{Ll}(,;]/u.test(s.t), stop = /[.:;?!]["”’)\]]*(\d|,)*$/.test(p.t);
        const room = (mid ? W - (p.x1 - p.x0) : X - p.x1) - .3 * z > s.w1 + .25 * z;
        let cut;
        if (s.bul || s.f[0].v === 1) cut = true;
        else if (BUL.test(s.t) && !(low && !stop && !room && !/^[•▪●■◆►‣○◦]/.test(s.t))) cut = true;
        else if (tab) cut = !(LETTERS.test(s.t) && LETTERS.test(p.t) && (low || /[-–,/(]$|\b(of|and|or|the|with|for|in|to|a|by)$/i.test(p.t)));
        else if (low && !stop) cut = false;
        else if (NUM.test(s.t) && (room || stop) && s.x0 < L + 2 * z) cut = true;
        else if (room) cut = true;
        else cut = !mid && s.x0 - p.x0 > .7 * z && s.x0 - p.x0 < 4 * z && !BUL.test(cur[0].t) && !NUM.test(cur[0].t) && cur.length > 1;
        if (cut) { push(); cur = []; }
        cur.push(s);
      }
      push();
    }
    return out;
  }
  function block(l, tab, mid, L, X) {
    let mark = null; if (l[0].bul) { mark = l[0].f.shift(); l[0].bul = false; finish(l[0]); l[0].bul = false; }
    const fr = l.flatMap(s => s.f), z = median(l.map(s => s.size)), cnt = {}; let n = 0, b = 0, it = 0, se = 0;
    for (const f of fr) { const k = f.t.length; n += k; if (f.f.b) b += k; if (f.f.i) it += k; if (f.f.serif) se += k; cnt[f.c] = (cnt[f.c] || 0) + k; }
    const color = Object.entries(cnt).sort((a, c) => c[1] - a[1])[0][0], cols = [], B = b > .6 * n, I = it > .6 * n;
    const x0 = Math.min(...l.map(s => s.x0)), x1 = Math.max(...l.map(s => s.x1));
    let src = '', open = '';
    const tagOf = f => { const a = []; if (f.f.b && !B) a.push('b'); if (f.f.i && !I && !f.f.math) a.push('i'); if (f.v === 1) a.push('sup'); if (f.v === -1) a.push('sub'); if (f.c !== color && f.t.length > 1) { let i = cols.indexOf(f.c); if (i < 0) i = cols.push(f.c) - 1; a.push('c' + (i + 1)); } return a.join(','); };
    const close = o => o.split(',').filter(Boolean).reverse().map(t => `</${t}>`).join(''), openT = o => o.split(',').filter(Boolean).map(t => `<${t}>`).join('');
    l.forEach((s, li) => s.f.forEach((f, i) => {
      const prev = i ? s.f[i-1] : null, sp = prev ? gapAt(s, i) : li > 0 && !/[\p{L}][-‐]$/u.test(src);
      const t = tagOf(f);
      if (t !== open) { src += close(open) + (sp ? ' ' : '') + openT(t); open = t; } else if (sp) src += ' ';
      src += f.t;
    }));
    src += close(open);
    const leads = l.slice(1).map((s, i) => l[i].y - s.y), full = l.slice(0, -1);
    const just = l.length > 2 && full.filter(s => Math.abs(s.x1 - x1) < .12 * z).length >= full.length * .8;
    return { l, fr, src: src.normalize('NFC'), plain: l.map(s => s.t).join(' '), x0, x1, y:l[0].y, yb:l[l.length-1].y, size:z, lead: leads.length ? median(leads) : 0,
      align: mid ? 'c' : just ? 'j' : 'l', ind: l.length > 1 && !mid ? l[0].x0 - Math.min(...l.slice(1).map(s => s.x0)) : 0, B, I, serif: se > .5 * n, color, cols, tab, mark,
      ord: Math.min(...fr.map(f => f.k)), hidden: fr.filter(f => f.mode === 3).length > fr.length / 2, colL:L, colR:X };
  }
  function keepReason(b) {
    const t = b.plain.trim(), letters = (t.match(/\p{L}/gu) || []).length, odd = (t.match(/[\ue000-\uf8ff\ufffd]/g) || []).length;
    if (!LETTERS.test(t)) return 'num';
    if (odd > .15 * t.length || /\(cid:\d+\)/.test(t)) return 'odd';
    if (b.fr.reduce((n, f) => n + (f.f.math ? f.t.length : 0), 0) > .4 * t.length || (letters < .35 * t.length && t.length < 60 && !/\p{L}{3,}/u.test(t))) return 'math';
    if (/^(https?:\/\/|www\.|doi:?\s*10\.|10\.\d{4})\S*$/i.test(t) || /^\S+@\S+\.\S+$/.test(t)) return 'url';
    return '';
  }

  async function analyse(page, n) {
    const P = await readPage(page), segs = segments(P);
    let bl = paragraphs(segs, P.shapes);
    /* a drop capital goes back to its paragraph */
    for (const d of bl.filter(b => /^\p{Lu}$/u.test(b.plain))) {
      const h = bl.filter(b => b !== d && d.size > 1.7 * b.size && b.x0 > d.x0 - 2 && b.l[0].x0 - d.x1 < 1.5 * b.size && b.l[0].x0 >= d.x1 - 2 && b.y > d.y - 2 && b.y < d.y + 1.2 * d.size).sort((a, b) => b.y - a.y)[0];
      if (h) { h.src = d.plain + h.src; h.plain = d.plain + h.plain; h.fr = [...d.fr, ...h.fr]; h.x0 = Math.min(h.x0, d.x0); h.ind = 0; d.gone = true; }
    }
    bl = bl.filter(b => !b.gone).sort((a, b) => a.ord - b.ord);
    bl.forEach((b, i) => { b.id = `${n}.${i + 1}`; b.keep = keepReason(b); b.top = b.y + .78 * b.size; b.bot = b.yb - .24 * b.size; for (const f of b.fr) f.blk = b; });
    page.cleanup();
    return { n, blocks:bl, shapes:P.shapes, turn:P.turn, view:P.view, nShows:P.shows.length,
      shows:P.shows.map(o => ({ n:o.g.length, bad:o.g.bad, lead0:o.g.lead0 || 0, adv:o.g.map(g => g.adv), kern:o.g.map(g => g.kern || 0) })) };
  }
  /* reference list: keep the entries in the original language */
  function markReferences(pages) {
    let on = false, refSize = 0; const like = t => /\b(19|20)\d\d\b/.test(t) && /et al|doi|https?:|\d\s*[:(]\s*[\de]|;\s*\d|\p{Lu}\p{Ll}+,? (\p{Lu}\.? ?){1,3}[,.]/u.test(t);
    for (const p of pages) { const from = on ? 0 : -1; let start = from; p.blocks.forEach((b, i) => {
      const t = b.plain.trim();
      if (/^(\d+\.?\s*)?(references?( list)?( and notes)?|bibliography|literature cited|works cited|r\s?e\s?f\s?e\s?r\s?e\s?n\s?c\s?e\s?s)\s*:?$/i.test(t)) { on = true; start = i + 1; return; }
      if (!on || b.keep) return;
      if (/^(appendix|annex|supplement|figure legends)/i.test(t) && t.length < 90) { on = false; return; }
      const near = p.blocks[i-1]?.ref || p.blocks[i+1] && like(p.blocks[i+1].plain);
      if (like(t) || (t.length < 260 && near && !b.B && (NUM.test(t) || /doi|\d{2,}[-–]\d+|https?:/.test(t)))) b.ref = true;
    });
      const rf = p.blocks.filter(b => b.ref); if (rf.length > 1) refSize = median(rf.map(b => b.size));
      if (rf.length > 4 && start >= 0) for (const b of p.blocks.slice(start)) if (!b.keep && !b.B && Math.abs(b.size - refSize) < .3 && b.plain.length < 260 && (NUM.test(b.plain) || !/^\p{Lu}/u.test(b.plain))) b.ref = true; }
  }

  /* ---------- 3. set Vietnamese text ---------- */
  const files = {};
  const fontBytes = n => files[n] = files[n] || fetch(`fonts/${n}.ttf`).then(r => { if (!r.ok) throw Error('font ' + n); return r.arrayBuffer(); });
  const metrics = {};
  async function loadMetrics() {
    if (metrics.ready) return;
    const names = ['serif','sans'].flatMap(f => ['r','b','i','bi'].map(s => f + '-' + s)).concat('sym-r');
    await Promise.all(names.map(async n => { const f = fontkit.create(new Uint8Array(await fontBytes(n))); metrics[n] = { has:new Set(f.characterSet), w:new Map(), f }; }));
    metrics.ready = true;
  }
  const cw = (n, c) => { const m = metrics[n]; let v = m.w.get(c); if (v === undefined) { v = m.f.glyphForCodePoint(c).advanceWidth / m.f.unitsPerEm; m.w.set(c, v); } return v; };
  const TAG = /<(\/?)(b|i|n|sup|sub|c\d+)>/g;
  function atoms(text, b) {
    const on = {}, out = []; let last = 0, m, word = null;
    const feed = s => {
      for (const ch of s) {
        if (/[ \t\n\r]/.test(ch)) { word = null; continue; }
        if (!word) out.push(word = { r:[] });
        const B_ = (b.B && !on.n) || on.b, I_ = b.I || on.i, base = (b.serif ? 'serif-' : 'sans-') + (B_ ? 'b' : '') + (I_ ? 'i' : '') + (!B_ && !I_ ? 'r' : ''), c = ch.codePointAt(0);
        const font = metrics[base].has.has(c) ? base : metrics['sym-r'].has.has(c) ? 'sym-r' : base, v = on.sup ? 1 : on.sub ? -1 : 0;
        const ci = Object.keys(on).find(k => k[0] === 'c' && on[k]), color = (ci && b.cols[ci.slice(1) - 1]) || b.color, q = word.r[word.r.length-1];
        if (q && q.font === font && q.v === v && q.color === color) q.t += ch; else word.r.push({ t:ch, font, v, color });
      }
    };
    text = text.normalize('NFC').replace(/\u00a0/g, ' '); TAG.lastIndex = 0;
    while ((m = TAG.exec(text))) { feed(text.slice(last, m.index)); on[m[2]] = m[1] ? 0 : 1; last = TAG.lastIndex; }
    feed(text.slice(last));
    for (const w of out) { w.w = 0; for (const r of w.r) { r.w = 0; for (const ch of r.t) r.w += cw(r.font, ch.codePointAt(0)); r.w *= r.v ? .66 : 1; w.w += r.w; } }
    return out;
  }
  function chop(w, max) {                                 // a word wider than the line
    const parts = []; let cur = { r:[], w:0 };
    for (const r of w.r) for (const ch of r.t) {
      const v = cw(r.font, ch.codePointAt(0)) * (r.v ? .66 : 1);
      if (cur.w + v > max && cur.r.length) { parts.push(cur); cur = { r:[], w:0 }; }
      const q = cur.r[cur.r.length-1]; if (q && q.src === r) { q.t += ch; q.w += v; } else cur.r.push({ ...r, t:ch, w:v, src:r }); cur.w += v;
    }
    parts.push(cur); return parts;
  }
  const spaceW = b => cw((b.serif ? 'serif-' : 'sans-') + (b.B ? 'b' : 'r'), 32);
  function wrap(at, b, W, size, hs, allowChop) {          // -> lines, or null when a word does not fit
    const em = size * hs, sp = spaceW(b), lines = []; let cur = null, first = Math.max(0, Math.min(b.ind, 4 * b.size)) / em, rest = Math.max(0, Math.min(-b.ind, 4 * b.size)) / em;
    const max = W / em, start = () => { const off = lines.length ? rest : first; lines.push(cur = { w:[], len:0, off, max:max - off }); };
    start();
    const put = w => { if (cur.w.length && cur.len + sp + w.w > cur.max + .02) start(); cur.len += (cur.w.length ? sp : 0) + w.w; cur.w.push(w); };
    for (const w of at) { if (w.w > max - Math.max(first, rest) + .02) { if (!allowChop) return null; chop(w, max - Math.max(first, rest)).forEach(put); } else put(w); }
    return lines;
  }
  /* what stands around a paragraph */
  function space(pm, r) {
    const z = r.size, all = [];
    for (const b of pm.blocks) if (!r.set.has(b)) for (const s of b.l) all.push({ x0:s.x0, x1:s.x1, y0:s.y - .24 * s.size, y1:s.y + .78 * s.size });
    let right = Math.max(...pm.blocks.map(b => b.x1), r.x1), left = Math.min(...pm.blocks.map(b => b.x0), r.x0), bottom = Math.max(pm.view.y0 + 14, Math.min(r.bot, Math.min(...pm.blocks.map(b => b.bot))));
    const inside = [];
    for (const s of pm.shapes) {
      if (s.x0 <= r.x0 + 1 && s.x1 >= r.x1 - 1 && s.y0 <= r.bot + 2 && s.y1 >= r.top - 2) inside.push(s); else all.push(s);
    }
    for (const s of inside) { right = Math.min(right, s.x1 - .3 * z); left = Math.max(left, s.x0 + .3 * z); bottom = Math.max(bottom, s.y0 + .2 * z); }
    for (const o of all) {
      if (o.x1 > r.x0 + 1 && o.x0 < r.x1 - 1 && o.y1 <= r.bot + .3 * z) bottom = Math.max(bottom, o.y1 + .15 * z);
      if (o.y1 > r.bot + 1 && o.y0 < r.top - 1) { if (o.x0 >= r.x1 - .3 * z) right = Math.min(right, o.x0 - .5 * z); if (o.x1 <= r.x0 + .3 * z) left = Math.max(left, o.x1 + .5 * z); }
    }
    return { right:Math.max(right, r.x1), left:Math.min(left, r.x0), bottom:Math.min(bottom, r.bot) };
  }
  function regions(pm, tr) {
    const list = pm.blocks.filter(b => tr[b.id] && !b.keep && tr[b.id].replace(/\s+/g, '') !== b.src.replace(/\s+/g, '')).sort((a, b) => b.top - a.top), out = [];
    const busy = [...pm.shapes, ...pm.blocks.filter(b => !tr[b.id] || b.keep).map(b => ({ x0:b.x0, x1:b.x1, y0:b.bot, y1:b.top }))]; const inList = new Set(list); for (const b of pm.blocks) if (tr[b.id] && !b.keep && !inList.has(b)) busy.push({ x0:b.x0, x1:b.x1, y0:b.bot, y1:b.top });
    for (const b of list) {
      let r = null;
      const anchored = b.mark || pm.blocks.some(o => o !== b && !inList.has(o) && Math.abs(o.y - b.y) < .2 * b.size && o.x1 <= b.x0 + 1 && b.x0 - o.x1 < 4 * b.size);
      if (!b.tab && !anchored) for (const q of out) {
        const p = q.b[q.b.length-1], gap = p.bot - b.top;
        if (q.tab || b.hidden !== p.hidden || p.align === 'c' !== (b.align === 'c') || gap < -1 || gap > 2.4 * b.size) continue;
        const w = Math.min(b.x1, q.x1) - Math.max(b.x0, q.x0); if (w < .8 * Math.min(b.x1 - b.x0, q.x1 - q.x0) || Math.abs(b.x0 - q.x0) > 5 * b.size) continue;
        const em2 = 2.5 * b.size, multi = b.l.length > 1; if (multi ? Math.abs(b.x1 - (q.mx ?? b.x1)) > em2 || q.x1 > b.x1 + em2 : q.mx && b.x1 > q.mx + em2) continue;
        if (busy.some(o => o.x1 > b.x0 && o.x0 < b.x1 && o.y1 < p.bot + 1 && o.y0 > b.top - 1)) continue;
        if (pm.blocks.some(o => o !== b && !q.set.has(o) && o.x1 > b.x0 && o.x0 < b.x1 && o.top < p.bot + 1 && o.bot > b.top - 1)) continue;
        r = q; break;
      }
      if (!r) out.push(r = { b:[], set:new Set(), x0:b.x0, x1:b.x1, top:b.top, bot:b.bot, tab:b.tab, size:b.size });
      r.b.push(b); r.set.add(b); if (b.l.length > 1) r.mx = Math.max(r.mx ?? -1e9, b.x1); r.x0 = Math.min(r.x0, b.x0); r.x1 = Math.max(r.x1, b.x1); r.bot = Math.min(r.bot, b.bot); r.size = Math.max(r.size, b.size);
    }
    return out;
  }
  function fit(r, cap) {
    const H = r.top - r.bottom, one = r.b.length === 1 && r.b[0].l.length === 1;
    let last;
    for (let s = Math.min(1, cap || 1); s > .47; s -= .02) for (const [ld, hx] of [[1,1],[.95,1],[.95,.96],[.9,.95]]) {
      let h = .78 * r.b[0].size * (1 - s), ok = true; const sets = [];
      r.b.forEach((b, i) => {
        const size = b.size * s, lead = Math.max(1.13 * size, (b.lead || 1.2 * b.size) * s * ld), hs = b.hs * hx;
        const wide = b.align === 'c' || b.align === 'r', L = wide ? r.cl : b.x0, X = wide ? r.cr : r.xr;
        const lines = wrap(r.at[i], b, X - L, size, hs, s < .66);
        if (!lines) { ok = false; return; }
        const gap = i ? Math.max(0, r.b[i-1].bot - b.top) * s * ld : 0;
        h += gap; sets.push({ b, lines, size, lead, hs, L, X, y: r.top - h - .78 * size }); h += (lines.length - 1) * lead + 1.02 * size;
      });
      if (!ok) continue;
      last = { s, sets, over: h > H + .8 };
      if (h <= H + .8 || (one && sets[0].lines.length === 1 && h <= H + .3 * r.size)) return last;
    }
    return last;
  }
  function typeset(pm, tr) {
    const rs = regions(pm, tr), over = [];
    for (const r of rs) {
      const sp = space(pm, r); r.bottom = sp.bottom; r.xr = r.x1; r.cl = r.x0; r.cr = r.x1;
      const single = r.b.every(b => b.l.length === 1);
      if (single || r.tab) r.xr = Math.max(r.x1, sp.right);
      if (r.b[0].align === 'c' || single) { const c = (r.x0 + r.x1) / 2, h = Math.min(c - sp.left, sp.right - c); r.cl = Math.min(r.x0, c - h); r.cr = Math.max(r.x1, c + h); }
      if (single && !r.tab && r.b.length === 1) {           // a line alone in the middle of the page is centred
        const b = r.b[0], c = (b.x0 + b.x1) / 2, pc = (Math.min(...pm.blocks.map(q => q.x0)) + Math.max(...pm.blocks.map(q => q.x1))) / 2;
        if (Math.abs(c - pc) < 4 && b.x0 - sp.left > 3 * b.size) b.align = 'c';
        else if (Math.abs(b.x1 - Math.max(...pm.blocks.map(q => q.x1))) < 2 && b.x0 - sp.left > 3 * b.size && b.x0 > pc) { b.align = 'r'; r.cl = sp.left; r.cr = b.x1; }
      }
      r.at = r.b.map(b => {
        if (!b.hs) { let w = 0, o = 0; for (const f of b.fr) if (!f.host) { const n = (b.serif ? 'serif-' : 'sans-') + (f.f.b ? 'b' : 'r'); for (const ch of f.t) w += cw(n, ch.codePointAt(0)) * f.size; o += f.x1 - f.x0; } b.hs = w ? Math.min(1, Math.max(.88, o / w)) : 1; }
        return atoms(tr[b.id], b);
      });
      r.fit = fit(r);
    }
    /* paragraphs of the same size share one scale, so the page looks even */
    const groups = {};
    for (const r of rs) if (!r.tab && r.b.reduce((n, b) => n + b.l.length, 0) > 2) (groups[Math.round(median(r.b.map(b => b.size)) * 2)] = groups[Math.round(median(r.b.map(b => b.size)) * 2)] || []).push(r);
    for (const r of rs) if (r.tab) { const k = 't' + Math.round(r.x0 / 3) + '|' + Math.round(r.size * 2); (groups[k] = groups[k] || []).push(r); }
    for (const g of Object.values(groups)) { const m = Math.min(...g.map(r => r.fit.s).filter(s => s > .78), 1); for (const r of g) if (r.fit.s > m + .001) r.fit = fit(r, m); }
    for (const r of rs) if (r.fit.over) for (const b of r.b) over.push(b.id);
    return { rs, over };
  }
  const F = v => (Math.round(v * 1000) / 1000).toString();
  function drawOps(rs, fonts, use, turn, bg) {
    const o = ['q', INV[turn].map(F).join(' ') + ' cm'];
    for (const r of rs) for (const b of r.b) if (bg && (bg.all || b.hidden)) for (const s of b.l) o.push(`${bg.at(s)} rg ${F(s.x0 - 1)} ${F(s.y - .26 * s.size)} ${F(s.x1 - s.x0 + 2)} ${F(1.12 * s.size)} re f`);
    o.push('BT 0 Tr 0 Tc 0 Tw 0 Ts');
    for (const r of rs) for (const { b, lines, size, lead, hs, L, y } of r.fit.sets) {
      const em = size * hs, sp = spaceW(b); o.push(F(hs * 100) + ' Tz');
      lines.forEach((ln, i) => {
        const free = ln.max - ln.len, extra = b.align === 'j' && i < lines.length - 1 && ln.w.length > 1 && free > 0 && free < ln.max * .35 ? free / (ln.w.length - 1) : 0;
        let x = L + ln.off * em + (b.align === 'c' ? free * em / 2 : b.align === 'r' ? free * em : 0); const yy = y - i * lead;
        let run = null; const flush = () => { if (!run) return; o.push(`${run.color} rg /${use(run.font)} ${F(run.size)} Tf 1 0 0 1 ${F(run.x)} ${F(run.y)} Tm [${run.a.join('')}] TJ`); run = null; };
        ln.w.forEach((w, wi) => {
          if (wi) { if (run && !run.v && run.font !== 'sym-r') { run.a.push(fonts[run.font].encodeText(' ').toString()); const real = cw(run.font, 32), want = sp + extra; if (Math.abs(real - want) > .001) run.a.push(F((real - want) * 1000)); } else flush(); x += (sp + extra) * em; }
          for (const g of w.r) {
            if (!run || run.font !== g.font || run.v !== g.v || run.color !== g.color) { flush(); run = { ...g, x, y: yy + (g.v > 0 ? .34 : g.v < 0 ? -.14 : 0) * size, size: size * (g.v ? .66 : 1), a:[] }; }
            run.a.push(fonts[g.font].encodeText(g.t).toString()); x += g.w * em;
          }
        });
        flush();
      });
    }
    o.push('ET', 'Q'); return o.join('\n');
  }

  /* ---------- 4. take the old text out of the content stream ---------- */
  function* tokens(d) {
    const ws = c => c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0, dl = c => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;
    let i = 0; const n = d.length;
    while (i < n) {
      const c = d[i];
      if (ws(c)) { i++; continue; }
      if (c === 37) { while (i < n && d[i] !== 10 && d[i] !== 13) i++; continue; }
      const s = i;
      if (c === 40) { let k = 1; i++; while (i < n && k) { if (d[i] === 92) i++; else if (d[i] === 40) k++; else if (d[i] === 41) k--; i++; } yield { t:'s', s, e:i }; continue; }
      if (c === 60 && d[i+1] !== 60) { while (i < n && d[i] !== 62) i++; i++; yield { t:'h', s, e:i }; continue; }
      if (c === 60 || (c === 62 && d[i+1] === 62)) { i += 2; yield { t:'p', s, e:i }; continue; }
      if (c === 47) { i++; while (i < n && !ws(d[i]) && !dl(d[i])) i++; yield { t:'n', s, e:i }; continue; }
      if (dl(c)) { i++; yield { t:'p', s, e:i }; continue; }
      while (i < n && !ws(d[i]) && !dl(d[i])) i++;
      const w = String.fromCharCode(...d.subarray(s, Math.min(i, s + 40)));
      if (/^[+\-.\d]/.test(w)) yield { t:'d', s, e:i, v:parseFloat(w) || 0 };
      else {
        yield { t:'o', s, e:i, w };
        if (w === 'ID') { i++; for (; i < n; i++) if (d[i] === 69 && d[i+1] === 73 && ws(d[i-1]) && (i + 2 >= n || ws(d[i+2]))) { let ok = true; for (let j = i + 2; j < Math.min(n, i + 12); j++) if (d[j] > 127) ok = false; if (ok) break; } i += 2; yield { t:'o', s:i - 2, e:i, w:'EI' }; }
      }
    }
  }
  function strBytes(d, t) {
    const o = [];
    if (t.t === 'h') { let h = ''; for (let i = t.s + 1; i < t.e - 1; i++) { const c = String.fromCharCode(d[i]); if (/[0-9a-f]/i.test(c)) h += c; } if (h.length % 2) h += '0'; for (let i = 0; i < h.length; i += 2) o.push(parseInt(h.substr(i, 2), 16)); return o; }
    const E = { 110:10, 114:13, 116:9, 98:8, 102:12 };
    for (let i = t.s + 1; i < t.e - 1; i++) {
      let c = d[i];
      if (c === 92) { c = d[++i]; if (c >= 48 && c <= 55) { let v = c - 48; for (let k = 0; k < 2 && d[i+1] >= 48 && d[i+1] <= 55; k++) v = v * 8 + d[++i] - 48; o.push(v & 255); } else if (c === 13) { if (d[i+1] === 10) i++; } else if (c !== 10) o.push(E[c] || c); }
      else if (c === 13) { if (d[i+1] === 10) i++; o.push(10); } else o.push(c);
    }
    return o;
  }
  const latin = s => { const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; };
  const join = parts => { let n = 0; for (const p of parts) n += p.length; const o = new Uint8Array(n); n = 0; for (const p of parts) { o.set(p, n); n += p.length; } return o; };
  function readStream(s) {
    if (s instanceof PDFLib.PDFRawStream) return PDFLib.decodePDFRawStream(s).decode();
    if (s.getUnencodedContents) return s.getUnencodedContents(); return s.getContents();
  }
  function strip(ctx, d, res, cuts, shows, st, depth) {
    const N = PDFLib.PDFName, out = []; let from = 0, args = [], bal = 0, low = 0; const forms = [];
    const swap = (s, e, txt) => { out.push(d.subarray(from, s), latin(txt)); from = e; };
    for (const t of tokens(d)) {
      if (t.t !== 'o') { args.push(t); continue; }
      const w = t.w, s0 = args.length ? args[0].s : t.s;
      if (w === 'q') bal++; else if (w === 'Q') { bal--; low = Math.min(low, bal); }
      else if (w === 'Tj' || w === 'TJ' || w === "'" || w === '"') {
        const k = st.k++, cut = cuts.get(k);
        if (cut) {
          const info = shows[k], strs = args.filter(a => a.t === 's' || a.t === 'h').map(a => strBytes(d, a)), bytes = strs.flat(), len = info.n && !info.bad ? bytes.length / info.n : 0;
          const whole = cut.size >= info.n || (len !== 1 && len !== 2); let a = info.lead0 ? F(info.lead0) + ' ' : '', sum = 0;
          for (let i = 0; i < info.n; i++) {
            if (whole || cut.has(i)) sum += info.adv[i];
            else { if (sum) { a += F(sum) + ' '; sum = 0; } a += '<' + bytes.slice(i * len, i * len + len).map(v => v.toString(16).padStart(2, '0')).join('') + '>'; }
            sum += info.kern[i];
          }
          if (sum) a += F(sum);
          const pre = w === "'" ? 'T* ' : w === '"' ? `${args[0].v} Tw ${args[1].v} Tc T* ` : '';
          swap(s0, t.e, ` ${pre}[${a}] TJ `);
        }
      } else if (w === 'Do' && args.length && depth < 10) {
        const nm = N.of(String.fromCharCode(...d.subarray(args[args.length-1].s + 1, args[args.length-1].e))), xo = res?.lookup(N.of('XObject')), f = xo?.lookup?.(nm);
        if (f?.dict && f.dict.lookup(N.of('Subtype'))?.toString() === '/Form') {
          const k0 = st.k, fr = f.dict.lookup(N.of('Resources')) || res, r = strip(ctx, readStream(f), fr, cuts, shows, st, depth + 1);
          let hit = false; for (let k = k0; k < st.k; k++) if (cuts.has(k)) { hit = true; break; }
          if (hit) {
            const nd = ctx.flateStream(r.data); for (const [key, v] of f.dict.entries()) if (!/^\/(Filter|DecodeParms|Length|DL)$/.test(key.toString())) nd.dict.set(key, v);
            nd.dict.set(N.of('Resources'), r.res(fr)); const name = 'TrX' + st.x++; forms.push([name, ctx.register(nd)]); swap(s0, t.e, ` /${name} Do `);
          }
        }
      }
      args = [];
    }
    out.push(d.subarray(from));
    return { data:join(out), low, bal, res: base => {
      const r = base ? base.clone(ctx) : ctx.obj({});
      if (forms.length) { const x = base?.lookup(N.of('XObject')), c = x ? x.clone(ctx) : ctx.obj({}); for (const [n, ref] of forms) c.set(N.of(n), ref); r.set(N.of('XObject'), c); }
      return r;
    } };
  }
  function contents(node) {
    const c = node.Contents(); if (!c) return new Uint8Array(0);
    const parts = []; if (c instanceof PDFLib.PDFArray) for (let i = 0; i < c.size(); i++) parts.push(readStream(c.lookup(i)), latin('\n')); else parts.push(readStream(c));
    return join(parts);
  }

  /* apply translations to one page of a pdf-lib document */
  function applyPage(doc, page, pm, tr, fonts, sample) {
    const { rs, over } = typeset(pm, tr); if (!rs.length) return { over };
    const ctx = doc.context, N = PDFLib.PDFName, cuts = new Map();
    const cut = f => { if (!cuts.has(f.k)) cuts.set(f.k, new Set()); const c = cuts.get(f.k); for (let i = f.i0; i <= f.i1; i++) c.add(i); (f.dup || []).forEach(cut); };
    for (const r of rs) for (const b of r.b) b.fr.forEach(cut);
    const orig = contents(page.node), res0 = page.node.Resources(), st = { k:0, x:0 };
    let s = strip(ctx, orig, res0, cuts, pm.shows, st, 0), cover = false;
    if (st.k !== pm.nShows) { cover = true; s = { data:orig, low:s.low, bal:s.bal, res: b => b ? b.clone(ctx) : ctx.obj({}) }; }   // could not match: paint over instead
    const res = s.res(res0), fd = res.lookup(N.of('Font')), fdict = fd ? fd.clone(ctx) : ctx.obj({}), used = new Set();
    const use = n => { if (!used.has(n)) { used.add(n); fdict.set(N.of('Tr' + n.replace('-', '')), fonts[n].ref); } return 'Tr' + n.replace('-', ''); };
    const needBg = cover || rs.some(r => r.b.some(b => b.hidden));
    const ops = drawOps(rs, fonts, use, pm.turn, needBg ? { all:cover, at: sample || (() => '1 1 1') } : null);
    res.set(N.of('Font'), fdict); page.node.set(N.of('Resources'), res);
    const data = join([latin('q\n' + 'q\n'.repeat(-s.low)), s.data, latin('\n' + 'Q\n'.repeat(Math.max(0, s.bal - s.low)) + 'Q\n'), latin(ops)]);
    page.node.set(N.of('Contents'), ctx.register(ctx.flateStream(data)));
    return { over, cover };
  }
  async function embed(doc, pms, trOf) {
    doc.registerFontkit(fontkit); const need = new Set();
    for (const pm of pms) for (const b of pm.blocks) if (trOf[b.id] && !b.keep) for (const w of atoms(trOf[b.id], b)) for (const r of w.r) need.add(r.font);
    for (const n of [...need]) need.add(n);
    const fonts = {}; for (const n of need) fonts[n] = await doc.embedFont(await fontBytes(n), { subset:false, customName:'BanDich-' + n });
    return fonts;
  }
  const open = bytes => PDFLib.PDFDocument.load(bytes, { updateMetadata:false, throwOnInvalidObject:false, password:'' }).catch(() => PDFLib.PDFDocument.load(bytes, { updateMetadata:false }));
  /* pictures with translated words lie over the page: [{ jpg, m, rects }] */
  async function lay(doc, page, list) {
    for (const o of list || []) { const im = await doc.embedJpg(o.jpg), L = PDFLib, name = page.node.newXObject('TrHinh', im.ref); page.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(...o.m), ...o.rects.map(r => L.rectangle(...r)), L.clip(), L.endPath(), L.drawObject(name), L.popGraphicsState()); }
  }
  async function previewPage(src, pm, tr, sample, figs) {
    await loadMetrics();
    const doc = await PDFLib.PDFDocument.create(), [p] = await doc.copyPages(src, [pm.n - 1]); doc.addPage(p);
    const info = applyPage(doc, p, pm, tr, await embed(doc, [pm], tr), sample);
    await lay(doc, p, figs); return { bytes: await doc.save({ useObjectStreams:false }), ...info };
  }
  async function build(bytes, pms, tr, { both, samples, tick, figs }) {
    await loadMetrics();
    const doc = await open(bytes), src = both ? await open(bytes) : null, fonts = await embed(doc, pms, tr), pages = doc.getPages(), done = [], failed = [];
    for (const pm of pms) { try { applyPage(doc, pages[pm.n - 1], pm, tr, fonts, samples?.[pm.n]); await lay(doc, pages[pm.n - 1], await figs?.(pm)); done.push(pm.n); } catch (e) { console.warn('page', pm.n, e); failed.push(pm.n); } tick?.(pm.n); await new Promise(r => setTimeout(r)); }
    if (both) { const cp = await doc.copyPages(src, done.map(n => n - 1)); done.forEach((n, i) => doc.insertPage(n - 1 + i, cp[i])); }
    return { bytes: await doc.save(), failed };
  }
  const toPage = (pm, x, y) => at(INV[pm.turn], x, y), fromPage = (pm, x, y) => at(ROT[pm.turn], x, y);
  return { toPage, fromPage, analyse, markReferences, previewPage, build, open, loadMetrics, typeset };
})();

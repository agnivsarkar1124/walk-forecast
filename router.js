// Shade-aware campus routing. Building shade only: no trees or terrain.
(function (root) {
  const LAT = 30.286, LON = -97.736, KY = 111320, KX = KY * Math.cos(LAT * Math.PI / 180), CELL = 50;
  const RAD = Math.PI / 180;
  const xy = (lat, lon) => [(lon - LON) * KX, (lat - LAT) * KY];

  function sun(date) { // NOAA approximation
    const start = Date.UTC(date.getUTCFullYear(), 0, 1);
    const day = Math.floor((date - start) / 864e5) + 1;
    const hour = date.getUTCHours() + date.getUTCMinutes() / 60;
    const g = 2 * Math.PI / 365 * (day - 1 + (hour - 12) / 24);
    const c = Math.cos, s = Math.sin;
    const eqt = 229.18 * (7.5e-5 + .001868*c(g) - .032077*s(g) - .014615*c(2*g) - .040849*s(2*g));
    const dec = .006918 - .399912*c(g) + .070257*s(g) - .006758*c(2*g) + .000907*s(2*g) - .002697*c(3*g) + .00148*s(3*g);
    const ha = ((hour * 60 + eqt + 4 * LON) / 4 - 180) * RAD, la = LAT * RAD;
    const el = Math.asin(s(la)*s(dec) + c(la)*c(dec)*c(ha));
    const az = Math.atan2(s(ha), c(ha)*s(la) - Math.tan(dec)*c(la)) + Math.PI;
    return { el: el / RAD, az: (az / RAD) % 360 };
  }

  // +1 = want shade, -1 = want sun, 0 = no preference. Default curve; routes.js
  // shifts it using the personal comfort model.
  function preference(t) {
    const p = [[20,-1],[35,-.8],[55,-.2],[65,0],[75,0],[85,.5],[100,1]];
    if (t <= p[0][0]) return -1;
    for (let i = 1; i < p.length; i++) {
      const [a, x] = p[i-1], [b, y] = p[i];
      if (t <= b) return x + (y - x) * (t - a) / (b - a);
    }
    return 1;
  }

  function create(graph, buildings) {
    const grid = new Map();
    let top = 0;
    for (const [h, ring] of buildings) {
      const pts = ring.map(([a, o]) => xy(a, o));
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      const b = { h, pts };
      top = Math.max(top, h);
      for (let i = Math.floor(Math.min(...xs)/CELL); i <= Math.floor(Math.max(...xs)/CELL); i++)
        for (let j = Math.floor(Math.min(...ys)/CELL); j <= Math.floor(Math.max(...ys)/CELL); j++) {
          const k = i + ',' + j;
          if (!grid.has(k)) grid.set(k, []);
          grid.get(k).push(b);
        }
    }
    function inside(x, y, pts) {
      let hit = false;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [ax, ay] = pts[i], [bx, by] = pts[j];
        if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) hit = !hit;
      }
      return hit;
    }
    function shaded(x, y, s) {
      if (s.el <= 0) return true;
      const t = Math.tan(s.el * RAD), reach = Math.min(top / t, 600);
      const dx = Math.sin(s.az * RAD), dy = Math.cos(s.az * RAD), seen = new Set();
      for (let d = 0; d <= reach + CELL / 2; d += CELL / 2) {
        const cx = Math.floor((x + dx*d)/CELL), cy = Math.floor((y + dy*d)/CELL);
        for (let i = cx - 1; i <= cx + 1; i++) for (let j = cy - 1; j <= cy + 1; j++)
          for (const b of grid.get(i + ',' + j) || []) {
            if (seen.has(b)) continue;
            seen.add(b);
            if (inside(x, y, b.pts)) continue;
            const limit = Math.min(reach, b.h / t);
            for (let k = 1; k < b.pts.length; k++) {
              const [ax, ay] = b.pts[k-1], ex = b.pts[k][0] - ax, ey = b.pts[k][1] - ay;
              const den = dx*ey - dy*ex;
              if (!den) continue;
              const u = ((ax - x)*ey - (ay - y)*ex) / den, v = ((ax - x)*dy - (ay - y)*dx) / den;
              if (u >= 0 && u < limit && v >= 0 && v <= 1) return true;
            }
          }
      }
      return false;
    }

    const pos = {}, adj = {}, roadNodes = new Set();
    const WALK = new Set(['footway','path','pedestrian','steps','corridor','cycleway','living_street']);
    for (const id in graph.nodes) pos[id] = xy(...graph.nodes[id]);
    for (const e of graph.edges) if (e.kind === 'secondary' || e.kind === 'tertiary') { roadNodes.add(String(e.a)); roadNodes.add(String(e.b)); }
    graph.edges.forEach((e, i) => {
      const a = String(e.a), b = String(e.b);
      (adj[a] = adj[a] || []).push([b, i]);
      (adj[b] = adj[b] || []).push([a, i]);
      e.walk = WALK.has(e.kind);
      e.cross = e.walk ? 0.5 * (roadNodes.has(a) + roadNodes.has(b)) : 0;
    });

    function nearest(lat, lon) {
      const [x, y] = xy(lat, lon);
      let best = null, bd = Infinity;
      for (const id in pos) {
        const d = Math.hypot(pos[id][0] - x, pos[id][1] - y);
        if (d < bd) { bd = d; best = id; }
      }
      return { id: best, meters: bd };
    }

    function route(from, to, when, pref) {
      const s = sun(when), cache = new Map();
      const shade = i => {
        if (!cache.has(i)) {
          const e = graph.edges[i], [ax, ay] = pos[e.a], [bx, by] = pos[e.b];
          const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 4));
          let hits = 0;
          for (let k = 0; k < n; k++) hits += shaded(ax + (bx-ax)*(k+.5)/n, ay + (by-ay)*(k+.5)/n, s);
          cache.set(i, e.covered || s.el <= 0 ? 1 : hits / n);
        }
        return cache.get(i);
      };
      const heap = [[0, from]], dist = { [from]: 0 }, prev = {}, done = new Set();
      const push = item => {
        let i = heap.push(item) - 1;
        while (i && heap[(i-1)>>1][0] > item[0]) { heap[i] = heap[(i-1)>>1]; i = (i-1)>>1; }
        heap[i] = item;
      };
      const pop = () => {
        const first = heap[0], last = heap.pop();
        if (heap.length) {
          let i = 0;
          for (;;) {
            let c = 2*i + 1;
            if (c >= heap.length) break;
            if (c + 1 < heap.length && heap[c+1][0] < heap[c][0]) c++;
            if (heap[c][0] >= last[0]) break;
            heap[i] = heap[c]; i = c;
          }
          heap[i] = last;
        }
        return first;
      };
      while (heap.length) {
        const [cost, n] = pop();
        if (done.has(n)) continue;
        done.add(n);
        if (n === to) break;
        for (const [m, i] of adj[n] || []) {
          const e = graph.edges[i];
          const bad = pref > 0 ? 1 - shade(i) : pref < 0 ? shade(i) : 0;
          const next = cost + e.m * ((e.walk ? 1 : 1.6) + 1.5 * Math.abs(pref) * bad) + 25 * e.cross;
          if (!(m in dist) || next < dist[m]) { dist[m] = next; prev[m] = [n, i]; push([next, m]); }
        }
      }
      if (from !== to && !prev[to]) return null;
      const ids = [to], used = [];
      for (let n = to; n !== from; n = prev[n][0]) { used.push(prev[n][1]); ids.push(prev[n][0]); }
      let meters = 0, shadedM = 0, crossings = 0;
      for (const i of used) { meters += graph.edges[i].m; shadedM += graph.edges[i].m * shade(i); crossings += graph.edges[i].cross; }
      return { path: ids.reverse().map(id => graph.nodes[id]), meters, shade: meters ? shadedM / meters : 0, crossings, sun: s };
    }
    return { nearest, route };
  }

  const api = { create, sun, preference };
  if (typeof module !== 'undefined') module.exports = api; else root.CampusRouter = api;
})(this);

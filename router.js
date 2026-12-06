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

  // Fraction of direct sun that still reaches the ground under a tree crown.
  // An assumption, not measured, and the same all year.
  const TREE_TRANSMISSION = 0.25;
  const CANOPY_MAX_REACH_M = 150;

  // canopy (optional): { meta: canopy.json, levels: Uint8Array of meta.width*meta.height }
  function create(graph, buildings, canopy) {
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
    // Highest canopy top anywhere, used to bound the ray march.
    let canopyTop = 0;
    if (canopy) for (let i = 0; i < canopy.levels.length; i++) if (canopy.levels[i] > canopyTop) canopyTop = canopy.levels[i];
    const canopyTopM = canopyTop * (canopy ? canopy.meta.height_step_m : 0);

    // Height of the tree canopy at a point, in metres (0 = none).
    function canopyAt(x, y) {
      if (!canopy) return 0;
      const m = canopy.meta;
      const col = Math.floor((x - m.west_m) / m.cell_m), row = Math.floor((m.north_m - y) / m.cell_m);
      if (col < 0 || col >= m.width || row < 0 || row >= m.height) return 0;
      return canopy.levels[row * m.width + col] * m.height_step_m;
    }

    // How much of the direct sun reaches this point, as [with trees, buildings only].
    // 0 is fully blocked, 1 is open sky.
    function sunlight(x, y, s) {
      if (s.el <= 0) return [0, 0];
      if (shaded(x, y, s)) return [0, 0];
      if (!canopy || canopyTopM <= 0) return [1, 1];
      const t = Math.tan(s.el * RAD);
      const reach = Math.min(canopyTopM / t, CANOPY_MAX_REACH_M);
      const dx = Math.sin(s.az * RAD), dy = Math.cos(s.az * RAD), step = canopy.meta.cell_m;
      for (let d = 0; d <= reach; d += step) {
        if (canopyAt(x + dx * d, y + dy * d) > d * t) return [TREE_TRANSMISSION, 1];
      }
      return [1, 1];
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

    // Share of the grid that has canopy, and its lat/lon box, for the map overlay.
    let canopyCover = 0, canopyBounds = null;
    if (canopy) {
      const m = canopy.meta;
      for (let i = 0; i < canopy.levels.length; i++) if (canopy.levels[i]) canopyCover++;
      canopyCover /= canopy.levels.length;
      canopyBounds = [
        [LAT + (m.north_m - m.height * m.cell_m) / KY, LON + m.west_m / KX],
        [LAT + m.north_m / KY, LON + (m.west_m + m.width * m.cell_m) / KX],
      ];
    }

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
      // [shade, shade from buildings alone] for one edge
      const parts = i => {
        if (!cache.has(i)) {
          const e = graph.edges[i], [ax, ay] = pos[e.a], [bx, by] = pos[e.b];
          const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 4));
          let total = 0, built = 0;
          for (let k = 0; k < n; k++) {
            const [sun, noTrees] = sunlight(ax + (bx-ax)*(k+.5)/n, ay + (by-ay)*(k+.5)/n, s);
            total += 1 - sun;
            built += 1 - noTrees;
          }
          cache.set(i, e.covered || s.el <= 0 ? [1, 1] : [total / n, built / n]);
        }
        return cache.get(i);
      };
      const shade = i => parts(i)[0];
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
      let meters = 0, shadedM = 0, builtM = 0, crossings = 0;
      for (const i of used) {
        const e = graph.edges[i], [total, built] = parts(i);
        meters += e.m; shadedM += e.m * total; builtM += e.m * built; crossings += e.cross;
      }
      return { path: ids.reverse().map(id => graph.nodes[id]), meters, crossings, sun: s,
        shade: meters ? shadedM / meters : 0,
        buildingShade: meters ? builtM / meters : 0 };
    }
    return { nearest, route, canopyAt, hasCanopy: !!canopy, canopyCover, canopyBounds };
  }

  const api = { create, sun, preference };
  if (typeof module !== 'undefined') module.exports = api; else root.CampusRouter = api;
})(this);

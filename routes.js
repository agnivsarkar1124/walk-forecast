(async function () {
  const $ = id => document.getElementById(id);
  const say = t => { $('status').textContent = t; };
  const map = L.map('map').setView([30.286, -97.736], 16);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
  const layer = L.layerGroup().addTo(map);

  const local = new Date(Date.now() - new Date().getTimezoneOffset() * 6e4);
  $('when').value = local.toISOString().slice(0, 16);

  let router;
  try {
    say('Loading campus data...');
    const [g, b] = await Promise.all(['campus_graph.json', 'buildings.json'].map(async u => {
      const r = await fetch(u);
      if (!r.ok) throw new Error(u + ' returned ' + r.status);
      return r.json();
    }));
    router = CampusRouter.create(g, b);
    say('Click your start, then your destination.');
  } catch (err) { say('Could not load campus data: ' + err.message); return; }

  let points = [], run = 0;

  // Your ratings (saved by the main page in this browser) move the neutral point
  // of the shade/sun preference to the temperature you find most comfortable.
  function personalShift() {
    let ratings = [];
    try { ratings = JSON.parse(localStorage.getItem('walkForecastState_v1'))?.ratings || []; } catch (e) { /* use default */ }
    const net = trainPersonalNet(ratings);
    if (!net) return { shift: 0, note: `Using default temperature preferences (${ratings.length} of 3 ratings needed).` };
    const ideal = findIdealTemp(net);
    // No peak inside the rated range: only shift as far as the ratings support.
    let shift = ideal.edge === 'cold' ? Math.min(0, ideal.lo - 70)
      : ideal.edge === 'hot' ? Math.max(0, ideal.hi - 70)
      : ideal.edge === 'only' ? 0 : ideal.idealTemp - 70;
    shift = Math.max(-15, Math.min(15, shift));
    const way = shift ? `${Math.abs(shift)}°F ${shift < 0 ? 'cooler' : 'warmer'} than default` : 'same as default';
    return { shift, note: `Personalized from ${ratings.length} ratings: your neutral point is ${way}.` };
  }
  const personal = personalShift();
  $('personal').textContent = personal.note;

  async function forecast(when) {
    const url = 'https://api.open-meteo.com/v1/forecast?latitude=30.286&longitude=-97.736&hourly=apparent_temperature&temperature_unit=fahrenheit&timeformat=unixtime&past_days=1&forecast_days=16';
    const r = await fetch(url);
    if (!r.ok) throw new Error('forecast unavailable');
    const h = (await r.json()).hourly;
    const target = when.getTime() / 1000;
    const i = h.time.findIndex(t => Math.abs(t - target) <= 1800);
    if (i < 0 || h.apparent_temperature[i] == null) throw new Error('no forecast for that time');
    return h.apparent_temperature[i];
  }

  const averages = new Map();

  // Mean feels-like at this local hour, within 3 days of this date, over the past 5 years.
  async function historical(when) {
    const key = `${when.getMonth()}-${when.getDate()}-${when.getHours()}`;
    if (averages.has(key)) return averages.get(key);
    let last = new Date().getFullYear();
    // Skip this year unless the whole window is safely in the archive.
    if (new Date(last, when.getMonth(), when.getDate() + 3) > Date.now() - 7 * 864e5) last--;
    const years = await Promise.all([0, 1, 2, 3, 4].map(async back => {
      const day = offset => new Date(Date.UTC(last - back, when.getMonth(), when.getDate() + offset)).toISOString().slice(0, 10);
      const url = 'https://archive-api.open-meteo.com/v1/archive?latitude=30.286&longitude=-97.736&hourly=apparent_temperature' +
        `&temperature_unit=fahrenheit&timezone=America%2FChicago&start_date=${day(-3)}&end_date=${day(3)}`;
      const r = await fetch(url);
      if (!r.ok) throw new Error('history unavailable');
      const h = (await r.json()).hourly;
      return h.apparent_temperature.filter((v, i) => v != null && Number(h.time[i].slice(11, 13)) === when.getHours());
    }));
    const values = years.flat();
    if (!values.length) throw new Error('no history for that time');
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    averages.set(key, mean);
    return mean;
  }

  async function update() {
    if (points.length < 2) return;
    const mine = ++run;
    const when = new Date($('when').value);
    if (isNaN(when)) return say('Pick a date and time.');
    let temp = parseFloat($('temp').value), source = 'your value';
    if (isNaN(temp)) {
      try { temp = await forecast(when); source = 'Open-Meteo forecast'; }
      catch (e) {
        say('No forecast for that time. Checking past years...');
        try { temp = await historical(when); source = 'estimate: 5-year average, no forecast available'; }
        catch (e2) { if (mine === run) say('Could not get weather. Enter a feels-like temperature.'); return; }
      }
    }
    if (mine !== run) return;
    const [a, b] = points.map(p => router.nearest(p.lat, p.lng));
    const pref = CampusRouter.preference(temp - personal.shift);
    const simple = router.route(a.id, b.id, when, 0);
    const comfort = router.route(a.id, b.id, when, pref);
    if (!simple || !comfort) return say('No walking route found.');
    layer.clearLayers();
    points.forEach(p => L.circleMarker(p, { radius: 7 }).addTo(layer));
    L.polyline(simple.path, { color: '#d32f2f', weight: 7, opacity: .7 }).addTo(layer);
    L.polyline(comfort.path, { color: '#1565c0', weight: 4, dashArray: '8 6' }).addTo(layer);
    const line = (name, r) => `${name}: ${(r.meters / 1.35 / 60).toFixed(1)} min, ` +
      (r.sun.el > 0 ? `${Math.round(r.shade * 100)}% building shade` : 'sun is down');
    const want = pref > 0 ? 'seeking shade' : pref < 0 ? 'seeking sun' : 'no sun or shade preference';
    say(`Feels like ${Math.round(temp)}°F (${source}), ${want}.\n${line('Simple (red)', simple)}\n${line('Comfort (blue, dashed)', comfort)}`);
  }

  map.on('click', e => {
    if (points.length === 2) { points = []; layer.clearLayers(); run++; }
    const near = router.nearest(e.latlng.lat, e.latlng.lng);
    if (near.meters > 80) return say('That point is too far from a mapped walkway.');
    points.push(e.latlng);
    L.circleMarker(e.latlng, { radius: 7 }).addTo(layer);
    if (points.length === 1) say('Now click your destination.'); else update();
  });
  $('when').addEventListener('change', update);
  $('temp').addEventListener('change', update);
})();

# Walk Forecast

Forecasts what the walk to each class will feel like, learns your personal
weather preferences from ratings, and routes you through shade when it is hot
or sun when it is cold.

**Live:** [forecast](https://agnivsarkar1124.github.io/walk-forecast) ·
[campus comfort routes](https://agnivsarkar1124.github.io/walk-forecast/routes.html)

Plain HTML, CSS and JavaScript — no build step, backend, or API key. The
machine learning is split in two: a comfort model written from scratch that
runs in the browser, and a PyTorch tree-canopy model trained offline whose
output ships as a static file.

![Campus comfort routes with the predicted tree canopy overlay](docs/routes.png)

## 1. Tree canopy from aerial imagery (PyTorch)

Buildings are not enough. On the Dean Keeton sidewalks, building shade at 1pm
is 38% in September and 60% in December but only 1–2% on June 21 — summer sun
is too high for walls to help. Tree crowns shade from above, so they work at
exactly the hours that matter.

`canopy/` holds the pipeline:

| Script | What it does |
|---|---|
| `build_labels.py` | Rasterises 2021 lidar onto the NAIP image grid. Pixels are labelled canopy where high-vegetation returns stand ≥2 m above interpolated ground and above any roof. |
| `train_canopy.py` | Trains a U-Net (4-band RGB+NIR input, ~2M parameters) with BCE + Dice loss, AdamW and one-cycle scheduling. |
| `export_canopy.py` | Runs the model over every tile and writes `canopy.png`, a 2 m grid of crown heights for the browser. |

**Evaluation.** Splits are by whole tile, never by random crop: 12 tiles train,
2 validate, and the 2 covering campus are held out and scored once. Thresholds
for both the model and the baseline are chosen on validation only.

| Model | IoU on held-out campus tiles |
|---|---|
| U-Net | **0.756** |
| NDVI threshold | 0.609 |

Training ignores pixels where lidar says canopy but the imagery shows no
vegetation at all — mostly places cleared between the 2021 lidar and the 2022
imagery. Test labels are left unfiltered.

![Aerial imagery and the lidar-derived canopy labels used for training](docs/canopy-labels.png)

**Honest caveat:** for this campus the lidar alone is more accurate than the
model, and the exported heights come from lidar. The model earns its place by
updating canopy from newer imagery and by extending to areas that have aerial
imagery but no usable lidar. Test labels are lidar-derived, so they carry the
same errors as the training labels.

## 2. Shade-aware routing

- **Walkway graph:** 34,457 nodes and 681 km of footways, paths, steps and
  walkable streets, built from OpenStreetMap by `update_campus_data.py` and
  reduced to its largest connected component.
- **Sun position:** NOAA solar-position approximation for the chosen minute.
- **Shade:** rays cast against 18,508 building footprints with heights from
  OpenStreetMap tags, then marched through the canopy grid. Crowns are treated
  as letting a quarter of the direct sun through.
- **Routing:** Dijkstra over a cost combining distance, sun or shade exposure,
  and a penalty for crossing arterial roads. The shade term flips sign with
  temperature, so cold days route toward sun.
- **Temperature:** Open-Meteo forecast, a 5-year hourly average when the date
  is beyond the forecast window, or a value you type.

Each route reports its shade split by source, so the canopy's contribution is
visible rather than implied.

## 3. Personal comfort model (no ML libraries)

Rate a walk from 0 to 100. From three ratings on, the app predicts how you
would rate other conditions from feels-like temperature, humidity, wind, chance
of rain and rain amount. Two models, both with hand-derived gradients, Adam and
L2 regularisation:

- a neural network — 5 inputs, 8 tanh units, sigmoid output;
- a parametric curve with a learned temperature peak and separate falloff on
  the cold and hot sides.

From 10 ratings, 5-fold cross-validation picks whichever predicts held-out
ratings better; below that the curve is used. Both start from a weak prior that
very hot and very cold are uncomfortable, and an ideal temperature is only
reported inside the range you have actually rated.

`node evaluate_models.js` reproduces the comparison on synthetic raters across
six preference shapes (mean absolute error, 0–100 scale, lower is better):

| Ratings | Predict the mean | Curve | Neural network |
|---|---|---|---|
| 10 | 22.6 | **13.2** | 13.3 |
| 20 | 22.1 | 9.7 | **8.2** |
| 60 | 22.0 | 8.5 | **5.9** |

The network wins once there is enough data and on preference shapes the curve
cannot represent, such as two separate comfortable bands. These are synthetic
raters, not real users.

The learned comfort peak also shifts the temperature at which the router starts
preferring shade over sun, so the two systems are connected.

## Other features

- 7-day forecast per leg of your actual class schedule, with walking routes
  from OSRM and a straight-line fallback.
- Feels-like temperature (heat index or wind chill) with an 11-tier colour
  scale, shown alongside the raw temperature.
- Comfort score per leg blending temperature, wind and precipitation, capped by
  the worst single factor, plus badges for storms, heavy rain and extreme heat
  or cold.
- Month tabs giving a typical week from 5 years of history, for questions like
  "what will the 8am walk feel like in October".
- Home location is required to be within ~2 miles of a university, checked
  against the Overpass API.
- Everything persists in `localStorage`; there are no accounts.

## Running it

```bash
git clone https://github.com/agnivsarkar1124/walk-forecast.git
cd walk-forecast
python3 -m http.server 8000     # a server is needed; opening the file will not work
```

Then open <http://localhost:8000>.

To rebuild the map data: `python3 update_campus_data.py`.

To rebuild the canopy you need lidar and NAIP tiles from the
[TxGIO DataHub](https://data.geographic.texas.gov), then:

```bash
python canopy/build_labels.py NAIP.jp2 lidar/*.laz
python canopy/train_canopy.py --epochs 30
python canopy/export_canopy.py
```

## Limitations

- Canopy comes from June imagery and is treated as blocking the same fraction
  of sun all year, which overstates winter shade for deciduous trees.
- The NAIP tile stops at longitude −97.75, so the western edge of West Campus
  has no canopy data.
- Terrain and slope are ignored, so an uphill route costs the same as a flat
  one.
- Some building heights are missing from OpenStreetMap and are guessed.
- Crossing waits are not included in walk times.
- The curve mapping temperature to a shade preference is an assumption, not
  something measured.
- Comfort-model results are from synthetic raters; canopy results are scored
  against lidar-derived labels. Neither has been validated against hand labels
  or real users.
- Routes have been spot-checked, not systematically verified.

## Data

Map data © OpenStreetMap contributors (ODbL). Lidar and NAIP imagery from the
Texas Geographic Information Office. Weather from Open-Meteo. Walking routes
from OSRM on FOSSGIS servers.

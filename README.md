# Walk Forecast

Forecasts what the walk to each class will feel like, learns your weather
preferences from ratings, and routes you through shade when it is hot or sun
when it is cold.

**Live:** [forecast](https://agnivsarkar1124.github.io/walk-forecast) ·
[campus comfort routes](https://agnivsarkar1124.github.io/walk-forecast/routes.html) ·
PyTorch, computer vision, JavaScript, OpenStreetMap

Two models: a tree-canopy segmenter trained offline whose output ships as a
static file, and a comfort model written from scratch that trains in the
browser. No build step, backend, or API key.

## Results

**Tree canopy segmentation.** Splits are by whole tile, never random crop: 12
tiles train, 2 validate, and the 2 covering campus are held out and scored
once. Thresholds for both the model and the baseline are chosen on validation
only.

| Model | IoU on held-out campus tiles |
|---|---|
| **U-Net (4-band NAIP imagery)** | **0.756** |
| NDVI threshold baseline | 0.609 |

**Personal comfort model.** `node evaluate_models.js` reproduces this on
synthetic raters across six preference shapes (mean absolute error, 0–100
scale, lower is better):

| Ratings given | Predict the mean | Parametric curve | Neural network |
|---|---|---|---|
| 10 | 22.6 | **13.2** | 13.3 |
| 20 | 22.1 | 9.7 | **8.2** |
| 60 | 22.0 | 8.5 | **5.9** |

The network wins once there is enough data, and on shapes the curve cannot
represent such as two separate comfortable bands. Below 10 ratings the curve is
used outright.

![Campus comfort routes with the predicted tree canopy overlay](docs/routes.png)

## How it works

### 1. Tree canopy from aerial imagery (PyTorch)

Buildings alone are not enough. On the Dean Keeton sidewalks, building shade at
1pm is 38% in September and 60% in December but only 1–2% on June 21 — summer
sun is too high for walls to help. Crowns shade from above, so they work at
exactly the hours that matter.

| Script | What it does |
|---|---|
| `canopy/build_labels.py` | Rasterises 2021 lidar onto the NAIP image grid. A pixel is canopy where high-vegetation returns stand ≥2 m above interpolated ground and above any roof. |
| `canopy/train_canopy.py` | Trains a U-Net (4-band RGB+NIR input, ~2M parameters) with BCE + Dice loss, AdamW and one-cycle scheduling. |
| `canopy/export_canopy.py` | Runs the model over every tile and writes `canopy.png`, a 2 m grid of crown heights for the browser. |

Training ignores pixels where lidar says canopy but the imagery shows no
vegetation at all — mostly ground cleared between the 2021 lidar and the 2022
imagery. Test labels are left unfiltered.

![Aerial imagery and the lidar-derived canopy labels used for training](docs/canopy-labels.png)

**Why a model when the lidar is right there:** for this campus it is not
needed, and the exported heights come from lidar. The model earns its place by
updating canopy from newer imagery, and by extending to areas that have aerial
imagery but no usable lidar.

### 2. Shade-aware routing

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
- **Temperature:** Open-Meteo forecast, a 5-year hourly average beyond the
  forecast window, or a value you type.

Every route reports its shade split by source, so the canopy's contribution is
visible rather than implied.

### 3. Personal comfort model (no ML libraries)

Rate a walk 0–100. From three ratings on, the app predicts how you would rate
other conditions from feels-like temperature, humidity, wind, chance of rain
and rain amount. Two models, both with hand-derived gradients, Adam and L2
regularisation:

- a neural network — 5 inputs, 8 tanh units, sigmoid output;
- a parametric curve with a learned temperature peak and separate falloff on
  the cold and hot sides.

From 10 ratings, 5-fold cross-validation picks whichever predicts held-out
ratings better. Both start from a weak prior that very hot and very cold are
uncomfortable, and an ideal temperature is only reported inside the range you
have actually rated. The learned peak also shifts the temperature at which the
router starts preferring shade over sun, so the two systems are connected.

## Project structure

| File | Role |
|---|---|
| `preference-model.js` | Both comfort models, hand-derived gradients, cross-validation |
| `evaluate_models.js` | Synthetic-rater benchmark |
| `router.js` | Sun position, building and canopy ray casting, Dijkstra |
| `routes.js` / `routes.html` | Comfort-route map and canopy overlay |
| `app.js` / `index.html` | 7-day schedule forecast |
| `canopy/` | Label building, U-Net training, canopy export |
| `update_campus_data.py` | Walkway graph and building footprints from OpenStreetMap |

## Run it

```bash
git clone https://github.com/agnivsarkar1124/walk-forecast.git
cd walk-forecast
python3 -m http.server 8000     # a server is needed; opening the file will not work
node evaluate_models.js         # reproduce the comfort-model benchmark
```

Then open <http://localhost:8000>.

Rebuild the map data with `python3 update_campus_data.py`. Rebuilding the
canopy needs lidar and NAIP tiles from the
[TxGIO DataHub](https://data.geographic.texas.gov):

```bash
python canopy/build_labels.py NAIP.jp2 lidar/*.laz
python canopy/train_canopy.py --epochs 30
python canopy/export_canopy.py
```

## Limitations

- Canopy comes from June imagery and is treated as blocking the same fraction
  of sun all year, overstating winter shade for deciduous trees.
- Canopy IoU is scored against lidar-derived labels, which carry their own
  errors; comfort-model results are from synthetic raters. Neither has been
  checked against hand labels or real users.
- The NAIP tile stops at longitude −97.75, so the western edge of West Campus
  has no canopy data.
- Terrain is ignored, so an uphill route costs the same as a flat one.
- Some OpenStreetMap building heights are missing and are guessed.
- Crossing waits are not in walk times.
- The curve mapping temperature to a shade preference is an assumption, not a
  measurement.
- Routes have been spot-checked, not systematically verified.

## Data

Map data © OpenStreetMap contributors (ODbL). Lidar and NAIP imagery from the
Texas Geographic Information Office. Weather from Open-Meteo. Walking routes
from OSRM on FOSSGIS servers.

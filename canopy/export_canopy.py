#!/usr/bin/env python3
"""Run the trained U-Net over every tile and export a canopy height grid for the web app.

Usage: python export_canopy.py
Reads ~/canopy-data/tiles/*.npz, ~/canopy-data/canopy_unet.pt and canopy_results.json.
Writes canopy.png (grayscale, 0.25 m per level) and canopy.json (grid metadata),
aligned to the router's local metres-from-origin grid.
"""
import json, glob, os, sys
import numpy as np, torch
from pyproj import CRS, Transformer
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from train_canopy import UNet, predict

# Must match router.js
LAT, LON = 30.286, -97.736
KY = 111320.0
KX = KY * np.cos(np.radians(LAT))
# App area (south, west, north, east) -- keep in step with update_campus_data.py
BBOX = (30.2730, -97.7580, 30.3080, -97.7150)
CELL_M = 2.0
HEIGHT_STEP = 0.25        # metres per stored level
MAX_HEIGHT = 63.0         # 255 * 0.25
DEFAULT_HEIGHT = 8.0      # canopy predicted where lidar gives no height
IMAGE_CRS = "EPSG:26914"  # NAIP tiles

def main():
    root = os.path.expanduser("~/canopy-data")
    with open(os.path.join(root, "canopy_results.json")) as f:
        threshold = json.load(f)["unet_threshold"]
    device = "mps" if torch.backends.mps.is_available() else "cuda" if torch.cuda.is_available() else "cpu"
    model = UNet().to(device)
    model.load_state_dict(torch.load(os.path.join(root, "canopy_unet.pt"), map_location=device))
    model.eval()
    print(f"device: {device}, canopy threshold: {threshold}")

    south, west, north, east = BBOX
    x0, y0 = (west - LON) * KX, (south - LAT) * KY
    x1, y1 = (east - LON) * KX, (north - LAT) * KY
    W = int(np.ceil((x1 - x0) / CELL_M))
    H = int(np.ceil((y1 - y0) / CELL_M))
    grid = np.zeros((H, W), np.uint8)
    print(f"grid {W} x {H} cells of {CELL_M} m")

    to_wgs = Transformer.from_crs(CRS(IMAGE_CRS), CRS("EPSG:4326"), always_xy=True)
    paths = sorted(glob.glob(os.path.join(root, "tiles", "*.npz")))
    if not paths:
        sys.exit("No tiles found")
    for path in paths:
        name = os.path.basename(path)
        with np.load(path) as d:
            image, lidar_h, tr = d["image"], d["height_m"].astype(np.float32), d["transform"]
        prob = predict(model, image, device)
        mask = prob > threshold
        if not mask.any():
            print(f"{name}: no canopy predicted")
            continue
        rows, cols = np.nonzero(mask)
        # pixel centres -> UTM -> lon/lat -> router metres
        ux = tr[2] + (cols + 0.5) * tr[0] + (rows + 0.5) * tr[1]
        uy = tr[5] + (cols + 0.5) * tr[3] + (rows + 0.5) * tr[4]
        lon, lat = to_wgs.transform(ux, uy)
        gx = np.floor(((lon - LON) * KX - x0) / CELL_M).astype(np.int64)
        gy = np.floor((y1 - (lat - LAT) * KY) / CELL_M).astype(np.int64)   # row 0 = north
        inside = (gx >= 0) & (gx < W) & (gy >= 0) & (gy < H)
        if not inside.any():
            print(f"{name}: outside the app area")
            continue
        h = lidar_h[rows, cols]
        h = np.where(h > 0, h, DEFAULT_HEIGHT)
        levels = np.clip(np.round(np.minimum(h, MAX_HEIGHT) / HEIGHT_STEP), 1, 255).astype(np.uint8)
        flat = (gy[inside] * W + gx[inside])
        np.maximum.at(grid.reshape(-1), flat, levels[inside])
        print(f"{name}: {mask.mean() * 100:.1f}% canopy, {inside.sum():,} pixels placed")

    Image.fromarray(grid, mode="L").save(os.path.join(root, "canopy.png"), optimize=True)
    meta = {"west_m": x0, "north_m": y1, "cell_m": CELL_M, "width": W, "height": H,
            "height_step_m": HEIGHT_STEP, "origin": {"lat": LAT, "lon": LON},
            "source": "U-Net canopy prediction from NAIP 2022 imagery; heights from 2021 lidar",
            "threshold": threshold}
    with open(os.path.join(root, "canopy.json"), "w") as f:
        json.dump(meta, f, indent=2)
    covered = 100 * np.count_nonzero(grid) / grid.size
    print(f"\ncanopy.png: {covered:.1f}% of cells have canopy, "
          f"{os.path.getsize(os.path.join(root, 'canopy.png')) / 1e6:.2f} MB")
    print("Copy canopy.png and canopy.json into your walk-forecast folder.")

if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Turn one lidar tile into tree-canopy labels on the NAIP imagery grid.

Usage: python build_labels.py IMAGE.jp2 TILE.laz [TILE.laz ...]
Writes <tile>.npz (image: R,G,B,NIR; label: 1 tree, 0 not, 255 no data;
height_m) and <tile>_preview.png into ~/canopy-data/tiles.
"""
import sys, os
import numpy as np, laspy, rasterio
from rasterio.windows import Window
from pyproj import CRS, Transformer
from scipy import ndimage
from PIL import Image

HIGH_VEG, BUILDING, GROUND, NOISE = 5, 6, 2, (7, 18)
MIN_TREE_M = 2.0
FT = 1200 / 3937  # US survey foot in meters

def build(image_path, laz_path, out_dir):
    name = os.path.splitext(os.path.basename(laz_path))[0]
    with rasterio.open(image_path) as src, laspy.open(laz_path) as las:
        crs = las.header.parse_crs()
        horizontal = crs.sub_crs_list[0] if crs.is_compound else crs
        to_img = Transformer.from_crs(horizontal, CRS.from_wkt(src.crs.to_wkt()), always_xy=True)
        z_to_m = FT if "foot" in horizontal.axis_info[0].unit_name.lower() else 1.0

        # Image window covering the lidar tile.
        h = las.header
        xs, ys = to_img.transform([h.x_min, h.x_min, h.x_max, h.x_max], [h.y_min, h.y_max, h.y_min, h.y_max])
        inv = ~src.transform
        cols, rows = zip(*[inv * (x, y) for x, y in zip(xs, ys)])
        c0, r0 = max(0, int(np.floor(min(cols)))), max(0, int(np.floor(min(rows))))
        c1, r1 = min(src.width, int(np.ceil(max(cols)))), min(src.height, int(np.ceil(max(rows))))
        window = Window(c0, r0, c1 - c0, r1 - r0)
        transform = src.window_transform(window)
        image = src.read(window=window)
        H, W = image.shape[1:]
        print(f"{name}: image window {W} x {H} pixels")

        veg = np.full(H * W, -np.inf, np.float32)     # highest high-vegetation point
        roof = np.full(H * W, -np.inf, np.float32)    # highest building point
        ground = np.full(H * W, np.inf, np.float32)   # lowest ground point
        seen = np.zeros(H * W, bool)
        inv = ~transform
        done = 0
        for pts in las.chunk_iterator(2_000_000):
            x, y = to_img.transform(np.asarray(pts.x), np.asarray(pts.y))
            col = np.floor(inv.a * x + inv.b * y + inv.c).astype(np.int64)
            row = np.floor(inv.d * x + inv.e * y + inv.f).astype(np.int64)
            z = (np.asarray(pts.z) * z_to_m).astype(np.float32)
            cls = np.asarray(pts.classification)
            ok = (col >= 0) & (col < W) & (row >= 0) & (row < H) & ~np.isin(cls, NOISE)
            idx = row * W + col
            seen[idx[ok]] = True
            for code, grid, op in ((HIGH_VEG, veg, np.maximum), (BUILDING, roof, np.maximum), (GROUND, ground, np.minimum)):
                m = ok & (cls == code)
                op.at(grid, idx[m], z[m])
            done += len(z)
            print(f"  read {done:,} of {h.point_count:,} points", end="\r")
        print()

    veg, roof, ground, seen = (a.reshape(H, W) for a in (veg, roof, ground, seen))
    # Fill ground under trees and buildings from the nearest measured ground.
    missing = ~np.isfinite(ground)
    if missing.all():
        sys.exit(f"{name}: no ground points overlap the image")
    nearest = ndimage.distance_transform_edt(missing, return_distances=False, return_indices=True)
    ground = ground[tuple(nearest)]

    height = np.where(np.isfinite(veg), veg - ground, 0).astype(np.float32)
    tree = (height >= MIN_TREE_M) & (veg > roof)
    tree = ndimage.median_filter(tree.astype(np.uint8), size=3)  # remove speckle
    # "No data" where there are no lidar returns for several meters around.
    covered = ndimage.binary_closing(seen, iterations=5) | seen
    label = np.where(covered, tree, 255).astype(np.uint8)

    os.makedirs(out_dir, exist_ok=True)
    np.savez_compressed(os.path.join(out_dir, name + ".npz"), image=image, label=label,
                        height_m=np.where(label == 1, height, 0).astype(np.float16),
                        transform=np.array(transform)[:6])

    # Sanity check: living trees should have high NDVI (near-infrared vs red).
    red, nir = image[0].astype(np.float32), image[3].astype(np.float32)
    ndvi = (nir - red) / np.maximum(nir + red, 1)
    print(f"  tree cover {100 * (label == 1).sum() / max(1, (label != 255).sum()):.1f}% of covered pixels")
    if (label == 1).any() and (label == 0).any():
        print(f"  mean NDVI: tree {ndvi[label == 1].mean():.2f}, not tree {ndvi[label == 0].mean():.2f}")

    rgb = np.moveaxis(image[:3], 0, 2)
    overlay = rgb.copy()
    overlay[label == 1] = (0.45 * rgb[label == 1] + 0.55 * np.array([255, 0, 255])).astype(np.uint8)
    # Full-resolution crop from the middle, plain and labelled, side by side.
    s = min(600, H, W)
    r, c = (H - s) // 2, (W - s) // 2
    pair = np.hstack([rgb[r:r+s, c:c+s], np.full((s, 8, 3), 255, np.uint8), overlay[r:r+s, c:c+s]])
    Image.fromarray(pair).save(os.path.join(out_dir, name + "_preview.png"))
    print(f"  saved {name}.npz and {name}_preview.png in {out_dir}")

if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    for laz in sys.argv[2:]:
        build(sys.argv[1], laz, os.path.expanduser("~/canopy-data/tiles"))

#!/usr/bin/env python3
"""Train a small U-Net to find tree canopy in 4-band NAIP imagery.

Usage: python train_canopy.py [--epochs 30]
Reads ~/canopy-data/tiles/*.npz. Tiles ending a3/a4 (campus) are the test set,
b3/c2 are validation (model and threshold selection), the rest are training.
Saves ~/canopy-data/canopy_unet.pt and canopy_results.json.
"""
import argparse, glob, json, os, random, time
import numpy as np, torch
from torch import nn
import torch.nn.functional as F

TEST, VAL = ("a3", "a4"), ("b3", "c2")
CROP, BATCH, STEPS = 256, 8, 200
CONTRADICTION_NDVI = -0.05  # training only: "tree" with no sign of vegetation is ignored

def ndvi(img):
    red, nir = img[0].astype(np.float32), img[3].astype(np.float32)
    return (nir - red) / np.maximum(nir + red, 1)

def load(folder):
    splits = {"train": [], "val": [], "test": []}
    for path in sorted(glob.glob(os.path.join(folder, "*.npz"))):
        tile = os.path.splitext(os.path.basename(path))[0][-2:]
        with np.load(path) as d:
            item = (d["image"], d["label"])
        splits["test" if tile in TEST else "val" if tile in VAL else "train"].append(item)
    for name, items in splits.items():
        print(f"{name}: {len(items)} tiles")
        if not items:
            raise SystemExit(f"No {name} tiles found in {folder}")
    return splits

def block(a, b):
    return nn.Sequential(nn.Conv2d(a, b, 3, padding=1, bias=False), nn.BatchNorm2d(b), nn.ReLU(inplace=True),
                         nn.Conv2d(b, b, 3, padding=1, bias=False), nn.BatchNorm2d(b), nn.ReLU(inplace=True))

class UNet(nn.Module):
    def __init__(self, w=32):
        super().__init__()
        c = [w, w*2, w*4, w*8]
        self.down = nn.ModuleList([block(4, c[0]), block(c[0], c[1]), block(c[1], c[2]), block(c[2], c[3])])
        self.up = nn.ModuleList([nn.ConvTranspose2d(c[i+1], c[i], 2, stride=2) for i in (2, 1, 0)])
        self.merge = nn.ModuleList([block(c[i]*2, c[i]) for i in (2, 1, 0)])
        self.out = nn.Conv2d(c[0], 1, 1)

    def forward(self, x):
        skips = []
        for i, layer in enumerate(self.down):
            x = layer(x if i == 0 else F.max_pool2d(x, 2))
            skips.append(x)
        for up, merge, skip in zip(self.up, self.merge, reversed(skips[:-1])):
            x = merge(torch.cat([up(x), skip], 1))
        return self.out(x)[:, 0]

def sample_batch(tiles):
    xs, ys = [], []
    while len(xs) < BATCH:
        img, lab = random.choice(tiles)
        r, c = random.randrange(img.shape[1] - CROP + 1), random.randrange(img.shape[2] - CROP + 1)
        x, y = img[:, r:r+CROP, c:c+CROP], lab[r:r+CROP, c:c+CROP].copy()
        if (y != 255).mean() < 0.5:
            continue
        y[(y == 1) & (ndvi(x) < CONTRADICTION_NDVI)] = 255
        k, flip = random.randrange(4), random.random() < 0.5
        x, y = np.rot90(x, k, (1, 2)), np.rot90(y, k)
        if flip:
            x, y = x[:, :, ::-1], y[:, ::-1]
        gain = random.uniform(0.85, 1.15)  # lighting differences
        xs.append(np.clip(x.astype(np.float32) / 255 * gain, 0, 1))
        ys.append(y.copy())
    return torch.from_numpy(np.stack(xs)), torch.from_numpy(np.stack(ys))

def loss_fn(logits, y):
    valid = (y != 255).float()
    target = (y == 1).float()
    bce = (F.binary_cross_entropy_with_logits(logits, target, reduction="none") * valid).sum() / valid.sum().clamp(min=1)
    p = torch.sigmoid(logits) * valid
    t = target * valid
    dice = 1 - (2 * (p * t).sum() + 1) / (p.sum() + t.sum() + 1)
    return bce + dice

@torch.no_grad()
def predict(model, img, device, size=512, margin=32):
    """Probability map for a whole tile, in overlapping pieces."""
    model.eval()
    _, H, W = img.shape
    out = np.zeros((H, W), np.float32)
    core = size - 2 * margin
    padded = np.pad(img, ((0, 0), (margin, margin + core), (margin, margin + core)), mode="reflect")
    for r in range(0, H, core):
        for c in range(0, W, core):
            x = torch.from_numpy(padded[:, r:r+size, c:c+size].astype(np.float32) / 255)[None].to(device)
            p = torch.sigmoid(model(x))[0].cpu().numpy()[margin:margin+core, margin:margin+core]
            h, w = min(core, H - r), min(core, W - c)
            out[r:r+h, c:c+w] = p[:h, :w]
    return out

THRESHOLDS = np.round(np.arange(-0.3, 0.91, 0.05), 2)

def iou_by_threshold(tiles, score):
    """IoU against the unfiltered lidar labels, pooled over tiles, per threshold."""
    inter = np.zeros(len(THRESHOLDS)); union = np.zeros(len(THRESHOLDS))
    for img, lab in tiles:
        s = score(img)
        valid = lab != 255
        s, t = s[valid], lab[valid] == 1
        for i, th in enumerate(THRESHOLDS):
            p = s > th
            inter[i] += np.count_nonzero(p & t); union[i] += np.count_nonzero(p | t)
    return inter / np.maximum(union, 1)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--epochs", type=int, default=30)
    ap.add_argument("--data", default="~/canopy-data")
    args = ap.parse_args()
    root = os.path.expanduser(args.data)
    random.seed(0); torch.manual_seed(0)
    device = "mps" if torch.backends.mps.is_available() else "cuda" if torch.cuda.is_available() else "cpu"
    print("device:", device)
    data = load(os.path.join(root, "tiles"))
    model = UNet().to(device)
    opt = torch.optim.AdamW(model.parameters(), lr=1e-3, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, 1e-3, total_steps=args.epochs * STEPS)
    best, best_th, path = -1.0, 0.5, os.path.join(root, "canopy_unet.pt")
    for epoch in range(1, args.epochs + 1):
        model.train()
        start, total = time.time(), 0.0
        for _ in range(STEPS):
            x, y = sample_batch(data["train"])
            loss = loss_fn(model(x.to(device)), y.to(device))
            opt.zero_grad(); loss.backward(); opt.step(); sched.step()
            total += loss.item()
        scores = iou_by_threshold(data["val"], lambda img: predict(model, img, device))
        i = int(scores.argmax())
        if scores[i] > best:
            best, best_th = float(scores[i]), float(THRESHOLDS[i])
            torch.save(model.state_dict(), path)
        print(f"epoch {epoch}: loss {total / STEPS:.3f}, val IoU {scores[i]:.3f} (best {best:.3f}), {time.time() - start:.0f}s", flush=True)

    # Test once, with thresholds chosen on validation only.
    model.load_state_dict(torch.load(path, map_location=device))
    ndvi_th = float(THRESHOLDS[int(iou_by_threshold(data["val"], ndvi).argmax())])
    at = lambda scores, th: float(scores[int(np.argmin(np.abs(THRESHOLDS - th)))])
    results = {"test_tiles": TEST, "labels": "lidar-derived",
               "unet_iou": at(iou_by_threshold(data["test"], lambda im: predict(model, im, device)), best_th),
               "unet_threshold": best_th,
               "ndvi_iou": at(iou_by_threshold(data["test"], ndvi), ndvi_th), "ndvi_threshold": ndvi_th}
    with open(os.path.join(root, "canopy_results.json"), "w") as f:
        json.dump(results, f, indent=2)
    print(json.dumps(results, indent=2))

if __name__ == "__main__":
    main()

import os
import json
import math
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMG_PATH = os.path.join(BASE_DIR, 'assets', 'portrait-source.jpg')
OUT_JS = os.path.join(BASE_DIR, 'portrait-data.js')
SCRATCH_DIR = os.environ.get(
    'ASCII_SCRATCH_DIR',
    os.path.join(BASE_DIR, 'tools', 'preview'),
)
os.makedirs(SCRATCH_DIR, exist_ok=True)

# Crop empty ceiling above head (y: 194..1024 -> 546x830) without altering pose
Y_OFF = 194
W, H = 546, 830
COLS = 224
ROWS = 240
CW = W / COLS
CH = H / ROWS

# Region IDs
R_HAIR = 1
R_FACE = 2
R_EYE_L = 3
R_EYE_R = 4
R_BINDI = 5
R_HAND = 6
R_BODY = 7


def shift_poly(poly):
    return [(x, y - Y_OFF) for (x, y) in poly]


def point_in_poly(x, y, poly):
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi + 1e-9) + xi):
            inside = not inside
        j = i
    return inside


def dist_to_poly_edges(x, y, poly):
    min_d = 1e9
    n = len(poly)
    for i in range(n):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % n]
        dx, dy = x2 - x1, y2 - y1
        l2 = dx * dx + dy * dy
        if l2 < 1e-9:
            d = math.hypot(x - x1, y - y1)
        else:
            t = max(0.0, min(1.0, ((x - x1) * dx + (y - y1) * dy) / l2))
            d = math.hypot(x - (x1 + t * dx), y - (y1 + t * dy))
        if d < min_d:
            min_d = d
    return min_d


def lift_color_for_ascii(r, g, b, gamma=0.62, min_peak=92.0, sat_boost=1.10):
    """Lift dark RGBs for black-background ASCII while preserving hue and saturation."""
    peak = max(r, g, b, 1.0)
    lifted_peak = max(min_peak, ((peak / 255.0) ** gamma) * 255.0)
    scale = lifted_peak / peak
    nr, ng, nb = r * scale, g * scale, b * scale
    if sat_boost != 1.0:
        mean = (nr + ng + nb) / 3.0
        nr = mean + (nr - mean) * sat_boost
        ng = mean + (ng - mean) * sat_boost
        nb = mean + (nb - mean) * sat_boost
    return (
        max(0.0, min(255.0, nr)),
        max(0.0, min(255.0, ng)),
        max(0.0, min(255.0, nb)),
    )


def remove_forehead_mark(bgr_crop):
    """Cleanly inpaint the red dot and smudge on the forehead into natural skin."""
    mask = np.zeros(bgr_crop.shape[:2], dtype=np.uint8)
    cv2.ellipse(mask, (328, 284 - Y_OFF), (9, 15), 0, 0, 360, 255, -1)
    return cv2.inpaint(bgr_crop, mask, 9, cv2.INPAINT_TELEA)


# Carefully traced region polygons (in original 546x1024 coords, shifted by Y_OFF)
HAIR_POLY = shift_poly([
    (300, 275), (308, 250), (326, 232), (352, 224), (380, 224), (404, 235),
    (422, 252), (430, 282), (434, 315), (438, 352), (442, 384), (448, 404),
    (418, 396), (412, 360), (412, 336), (426, 314), (420, 294), (404, 296),
    (390, 276), (370, 256), (345, 250), (324, 256), (308, 276), (300, 295)
])

HAIR_LEFT_NECK_POLY = shift_poly([
    (306, 372), (324, 382), (324, 394), (304, 392)
])

FACE_POLY = shift_poly([
    (335, 250), (360, 252), (378, 265), (394, 286), (404, 300),
    (420, 294), (428, 314), (414, 336), (403, 344), (392, 366),
    (372, 379), (350, 384), (332, 380), (316, 368), (308, 350),
    (300, 336), (301, 314), (300, 295), (308, 274), (320, 258)
])

NECK_POLY = shift_poly([
    (325, 372), (396, 360), (415, 402), (392, 456), (362, 470), (344, 452), (325, 402)
])

DRESS_POLY = shift_poly([
    (268, 396), (325, 392), (344, 450), (362, 468), (390, 450), (412, 400),
    (446, 408), (482, 424), (514, 444), (524, 488), (508, 560), (504, 596),
    (460, 608), (444, 606), (450, 665), (454, 735), (456, 795), (464, 838),
    (484, 886), (510, 936), (538, 985), (546, 1005), (546, 1024), (0, 1024), (0, 778),
    (36, 750), (82, 718), (132, 684), (182, 646), (228, 604), (250, 580),
    (262, 540), (244, 515), (242, 460), (248, 416)
])

ARM_L_POLY = shift_poly([
    (254, 526), (268, 538), (248, 594), (234, 596), (238, 560)
])

ARM_R_POLY = shift_poly([
    (452, 596), (498, 594), (508, 680), (516, 746), (524, 772), (546, 792),
    (546, 834), (514, 822), (494, 796), (482, 772), (482, 746), (470, 675), (456, 616)
])

# Eye definitions (almond apertures) in cropped coordinates
EYE_L = {'cx': 313.5, 'cy': 313.5 - Y_OFF, 'rx': 12.5, 'ry': 7.5, 'tilt': -0.22}
EYE_R = {'cx': 360.5, 'cy': 302.0 - Y_OFF, 'rx': 14.5, 'ry': 8.0, 'tilt': -0.22}


def eye_local_coords(x, y, eye):
    dx = x - eye['cx']
    dy = y - eye['cy']
    ct, st = math.cos(eye['tilt']), math.sin(eye['tilt'])
    rx_p = dx * ct + dy * st
    ry_p = -dx * st + dy * ct
    u = rx_p / eye['rx']
    v = ry_p / eye['ry']
    if abs(u) >= 1.0:
        return None
    max_v = (1.0 - u * u) ** 0.70
    if abs(v) <= max_v:
        return (u, v / (max_v + 1e-6), max_v)
    return None


def build_foreground_mask(bgr_crop):
    h, w = bgr_crop.shape[:2]
    fg_bin = np.zeros((h, w), dtype=np.uint8)
    for poly in [HAIR_POLY, HAIR_LEFT_NECK_POLY, FACE_POLY, NECK_POLY, DRESS_POLY, ARM_L_POLY, ARM_R_POLY]:
        cv2.fillPoly(fg_bin, [np.array(poly, dtype=np.int32)], 255)

    gc_mask = np.full((h, w), cv2.GC_BGD, dtype=np.uint8)
    dil = cv2.dilate(fg_bin, np.ones((5, 5), np.uint8))
    ero = cv2.erode(fg_bin, np.ones((7, 7), np.uint8))
    gc_mask[dil == 255] = cv2.GC_PR_BGD
    gc_mask[fg_bin == 255] = cv2.GC_PR_FGD
    gc_mask[ero == 255] = cv2.GC_FGD

    for poly in [HAIR_POLY, HAIR_LEFT_NECK_POLY, FACE_POLY, NECK_POLY, ARM_L_POLY, ARM_R_POLY]:
        cv2.fillPoly(gc_mask, [np.array(poly, dtype=np.int32)], cv2.GC_FGD)

    stone_gaps = [
        shift_poly([(454, 618), (464, 618), (482, 745), (484, 795), (514, 838), (538, 935), (495, 882), (466, 825), (456, 770)]),
        shift_poly([(440, 380), (495, 380), (520, 440), (482, 422), (446, 405)]),
        shift_poly([(290, 345), (305, 345), (314, 372), (298, 375)]),
    ]
    for gap in stone_gaps:
        cv2.fillPoly(gc_mask, [np.array(gap, dtype=np.int32)], cv2.GC_BGD)

    bgd_model = np.zeros((1, 65), np.float64)
    fgd_model = np.zeros((1, 65), np.float64)
    cv2.grabCut(bgr_crop, gc_mask, None, bgd_model, fgd_model, 3, cv2.GC_INIT_WITH_MASK)

    mask = np.where((gc_mask == cv2.GC_FGD) | (gc_mask == cv2.GC_PR_FGD), 1.0, 0.0)
    mask = cv2.GaussianBlur(mask.astype(np.float32), (3, 3), 0)
    return mask


# Load, crop, and remove forehead mark cleanly
bgr_full = cv2.imread(IMG_PATH)
if bgr_full is None:
    raise FileNotFoundError(f'Source image not found: {IMG_PATH}')
bgr_crop = remove_forehead_mark(bgr_full[Y_OFF:Y_OFF + H, :W])
rgb_crop = cv2.cvtColor(bgr_crop, cv2.COLOR_BGR2RGB)

fg_mask = build_foreground_mask(bgr_crop)

# Subtle detail-preserving sharpening so facial features, eyes & dress patterns remain crisp on zoom
pil_rgb = Image.fromarray(rgb_crop).filter(ImageFilter.UnsharpMask(radius=1.3, percent=115, threshold=2))
pil_gray = pil_rgb.convert('L')
smooth_gray = pil_gray.filter(ImageFilter.GaussianBlur(radius=0.45))
smooth_rgb = pil_rgb.filter(ImageFilter.GaussianBlur(radius=0.35))

raw_arr = np.array(pil_gray, dtype=float)
sm_arr = np.array(smooth_gray, dtype=float)
rgb_arr = np.array(pil_rgb, dtype=float)
sm_rgb_arr = np.array(smooth_rgb, dtype=float)

# Rich ASCII density ramp matching reference aesthetic
RAMP = " .,:;-~=+*!?#%@08&$"

raw_cells = []
region_counts = {1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0}

for r in range(ROWS):
    y0, y1 = int(r * CH), max(int(r * CH) + 1, int((r + 1) * CH))
    cy = (r + 0.5) * CH
    for c in range(COLS):
        x0, x1 = int(c * CW), max(int(c * CW) + 1, int((c + 1) * CW))
        cx = (c + 0.5) * CW

        m_val = float(fg_mask[y0:y1, x0:x1].mean())
        if m_val < 0.35:
            continue

        val_sm = sm_arr[y0:y1, x0:x1].mean()
        val_raw = raw_arr[y0:y1, x0:x1].mean()
        val_p90 = np.percentile(raw_arr[y0:y1, x0:x1], 90)
        raw_v = 0.35 * val_sm + 0.48 * val_raw + 0.17 * val_p90

        cell_rgb = 0.70 * rgb_arr[y0:y1, x0:x1].mean(axis=(0, 1)) + 0.30 * sm_rgb_arr[y0:y1, x0:x1].mean(axis=(0, 1))
        cr, cg, cb = float(cell_rgb[0]), float(cell_rgb[1]), float(cell_rgb[2])

        el = eye_local_coords(cx, cy, EYE_L)
        er = eye_local_coords(cx, cy, EYE_R)

        region = R_BODY
        extra = {}

        if el is not None:
            region = R_EYE_L
            extra = {'u': round(el[0], 3), 'v': round(el[1], 3)}
        elif er is not None:
            region = R_EYE_R
            extra = {'u': round(er[0], 3), 'v': round(er[1], 3)}
        elif point_in_poly(cx, cy, FACE_POLY) or point_in_poly(cx, cy, NECK_POLY):
            region = R_FACE
        elif point_in_poly(cx, cy, ARM_L_POLY) or point_in_poly(cx, cy, ARM_R_POLY):
            region = R_HAND
        elif point_in_poly(cx, cy, HAIR_POLY) or point_in_poly(cx, cy, HAIR_LEFT_NECK_POLY):
            region = R_HAIR
        elif point_in_poly(cx, cy, DRESS_POLY):
            region = R_BODY
        else:
            region = R_HAIR

        # Soft feather along cropped left skirt edge (x: 0..16)
        left_fade = min(1.0, max(0.0, (cx - 1.0) / 14.0)) if cx < 16.0 else 1.0
        edge_alpha = min(1.0, m_val) * left_fade

        if region == R_HAIR:
            v = min(172.0, max(58.0, 56.0 + raw_v * 1.65)) * edge_alpha
            cr_out = max(86.0, min(168.0, cr * 2.4 + 62.0)) * edge_alpha
            cg_out = max(78.0, min(152.0, cg * 2.2 + 56.0)) * edge_alpha
            cb_out = max(76.0, min(146.0, cb * 2.1 + 54.0)) * edge_alpha
            threshold = 20.0
        elif region in (R_EYE_L, R_EYE_R):
            # Crisp eye contrast for zoomed clarity
            norm_e = max(0.0, min(1.0, (raw_v - 18.0) / 205.0))
            v = min(255.0, (norm_e ** 1.08) * 255.0)
            cr_out, cg_out, cb_out = lift_color_for_ascii(cr, cg, cb, gamma=0.72, min_peak=42.0, sat_boost=1.05)
            threshold = -1.0
        elif region == R_FACE:
            # Spread facial shading smoothly across the ASCII ramp for crisp zoomed 3D features
            norm_f = max(0.0, min(1.0, (raw_v - 22.0) / 215.0))
            v = min(255.0, max(0.0, (norm_f ** 0.96) * 245.0)) * edge_alpha
            cr_out, cg_out, cb_out = lift_color_for_ascii(cr, cg, cb, gamma=0.76, min_peak=72.0, sat_boost=1.06)
            cr_out *= edge_alpha
            cg_out *= edge_alpha
            cb_out *= edge_alpha
            threshold = 12.0
        elif region == R_HAND:
            v = min(255.0, max(0.0, (raw_v - 4.0) * 1.20)) * edge_alpha
            cr_out, cg_out, cb_out = lift_color_for_ascii(cr, cg, cb, gamma=0.76, min_peak=76.0, sat_boost=1.06)
            cr_out *= edge_alpha
            cg_out *= edge_alpha
            cb_out *= edge_alpha
            threshold = 14.0
        else:
            norm_v = max(0.0, min(1.0, (raw_v - 16.0) / 210.0))
            contrasted = (norm_v ** 0.85) * 0.72 + (norm_v ** 1.45) * 0.28
            v = min(255.0, max(0.0, 46.0 + contrasted * 209.0)) * edge_alpha
            cr_out, cg_out, cb_out = lift_color_for_ascii(cr, cg, cb, gamma=0.56, min_peak=112.0, sat_boost=1.16)
            cr_out *= edge_alpha
            cg_out *= edge_alpha
            cb_out *= edge_alpha
            threshold = 20.0

        if v < threshold:
            continue

        hw = 0.0
        hs = 0
        hz = 0
        if region == R_HAIR:
            d_face = dist_to_poly_edges(cx, cy, FACE_POLY)
            w_dist = min(1.0, d_face / 38.0)
            w_vert = min(1.0, max(0.0, (cy - 30.0) / 140.0))
            hw = max(0.06, min(0.85, 0.22 * w_dist + 0.65 * (w_dist ** 0.7) * (0.35 + 0.65 * w_vert)))

            if cy < 76:
                hz = 0
                hs = int((cx - 295) / 18) % 8
            elif cx < 340:
                hz = 1
                hs = int((cy - 40) / 16) % 8
            elif cy > 155:
                hz = 4
                hs = int((cx - 400) / 14) % 10
            else:
                hz = 2
                hs = int((cy - 40) / 16) % 12

            outer_c = max(0, c - 1) if cx < 350 else min(COLS - 1, c + 1)
            ox0, ox1 = int(outer_c * CW), int((outer_c + 1) * CW)
            is_edge = 1 if fg_mask[y0:y1, ox0:ox1].mean() < 0.5 and cy > 35 else 0
            extra['edge'] = is_edge

        if region == R_HAIR:
            idx = min(len(RAMP) - 1, max(2, int((v / 255.0) ** 0.78 * (len(RAMP) - 1))))
        elif region == R_BODY:
            idx = min(len(RAMP) - 1, max(2, int((v / 255.0) ** 0.80 * (len(RAMP) - 1))))
        elif region == R_FACE:
            idx = 0 if v < 10 else min(len(RAMP) - 1, max(1, int((v / 255.0) ** 0.94 * (len(RAMP) - 1))))
        else:
            idx = 0 if v < 10 else min(len(RAMP) - 1, max(1, int((v / 255.0) ** 0.88 * (len(RAMP) - 1))))
        lum = int(min(255, 0 if v < 10 else (52 + v * 0.80)))

        if region in (R_EYE_L, R_EYE_R):
            u_int = int(round(extra['u'] * 100))
            v_int = int(round(extra['v'] * 100))
        else:
            u_int = extra.get('edge', 0)
            v_int = 0

        rgb_clamped = (
            int(max(0, min(255, round(cr_out)))),
            int(max(0, min(255, round(cg_out)))),
            int(max(0, min(255, round(cb_out)))),
        )
        raw_cells.append([c, r, idx, lum, region, int(round(hw * 100)), hs, hz, u_int, v_int, rgb_clamped])
        region_counts[region] += 1

# Quantize cell RGBs into a richer 160-color palette + 5 dedicated eye/lid colors
N_COLORS = 160
N_CELLS = len(raw_cells)
swatch = Image.new('RGB', (N_CELLS, 1))
swatch.putdata([cell[10] for cell in raw_cells])
q_swatch = swatch.quantize(colors=N_COLORS, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
raw_pal = q_swatch.getpalette()[:N_COLORS * 3]
palette_rgb = []
for i in range(0, len(raw_pal), 3):
    palette_rgb.append([int(raw_pal[i]), int(raw_pal[i + 1]), int(raw_pal[i + 2])])

pal_arr = np.array(palette_rgb, dtype=float)
cells = []
for cell in raw_cells:
    rgb_vec = np.array(cell[10], dtype=float)
    dists = np.sum((pal_arr - rgb_vec) ** 2, axis=1)
    color_idx = int(np.argmin(dists))
    cells.append(cell[:10] + [color_idx])

forehead_box = rgb_arr[int(298 - Y_OFF):int(306 - Y_OFF), 348:366]
lid_med = np.median(forehead_box.reshape(-1, 3), axis=0)
lid_skin_rgb = [int(round(x)) for x in lift_color_for_ascii(lid_med[0], lid_med[1], lid_med[2], gamma=0.76, min_peak=76.0, sat_boost=1.05)]
lash_rgb = [45, 30, 30]
iris_rgb = [48, 30, 28]
sclera_rgb = [232, 218, 212]
catch_rgb = [255, 252, 248]

eye_palette_indices = []
for col in [lid_skin_rgb, lash_rgb, iris_rgb, sclera_rgb, catch_rgb]:
    eye_palette_indices.append(len(palette_rgb))
    palette_rgb.append(col)

# Save high-res diagnostics
prev = Image.new('RGB', (1092, 1660), (0, 0, 0))
pdraw = ImageDraw.Draw(prev)
try:
    font = ImageFont.truetype('C:/Windows/Fonts/consola.ttf', int(1660 / ROWS * 1.12))
except Exception:
    font = ImageFont.load_default()
sx_p, sy_p = 1092 / COLS, 1660 / ROWS

for cell in cells:
    c, r, idx, lum, reg, hw, hs, hz, u_int, v_int, c_idx = cell
    if idx > 0:
        col = tuple(palette_rgb[c_idx])
        pdraw.text((c * sx_p, r * sy_p), RAMP[idx], fill=col, font=font)

prev.save(os.path.join(SCRATCH_DIR, 'ascii_preview_hi.png'))
prev.crop((500, 20, 960, 500)).save(os.path.join(SCRATCH_DIR, 'ascii_face_zoom_hi.png'))

payload = {
    'cols': COLS,
    'rows': ROWS,
    'srcW': W,
    'srcH': H,
    'ramp': RAMP,
    'palette': palette_rgb,
    'eyePalette': eye_palette_indices,
    'faceCenter': [348 / W, (320 - Y_OFF) / H],
    'eyes': {
        'left': {'cx': EYE_L['cx'] / W, 'cy': EYE_L['cy'] / H, 'rx': EYE_L['rx'] / W, 'ry': EYE_L['ry'] / H},
        'right': {'cx': EYE_R['cx'] / W, 'cy': EYE_R['cy'] / H, 'rx': EYE_R['rx'] / W, 'ry': EYE_R['ry'] / H},
    },
    'cells': cells,
}

with open(OUT_JS, 'w', encoding='utf-8') as f:
    f.write('// Auto-generated high-res colored ASCII portrait (224x240 grid)\n')
    f.write('window.PORTRAIT_DATA = ')
    json.dump(payload, f, separators=(',', ':'))
    f.write(';\n')

print('Total cells exported:', len(cells))
print('Region breakdown:', region_counts)
print('Palette colors:', len(palette_rgb))
print('JS size (KB):', round(os.path.getsize(OUT_JS) / 1024, 1))

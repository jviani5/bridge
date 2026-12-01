# Draws Bridge's app icon: a Mackinac-style suspension bridge at dusk on a macOS tile.
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter
S = 4                      # supersampling for smooth edges
N = 1024 * S
img = Image.new("RGBA", (N, N), (0, 0, 0, 0))

# macOS icon grid: 824px rounded square centred in 1024, with a soft drop shadow.
box = (100 * S, 100 * S, 924 * S, 924 * S)
radius = 233 * S
shadow = Image.new("RGBA", (N, N), (0, 0, 0, 0))
ImageDraw.Draw(shadow).rounded_rectangle((box[0], box[1] + 14 * S, box[2], box[3] + 14 * S), radius, fill=(10, 8, 40, 120))
img = Image.alpha_composite(img, shadow.filter(ImageFilter.GaussianBlur(22 * S)))

# Dusk: deep violet sky glowing purple at the horizon, darker water below.
HORIZON = 640
def lerp(a, b, k):
    return tuple(round(a[i] + (b[i] - a[i]) * k) for i in range(3))
small = Image.new("RGB", (256, 256))
px = small.load()
for y in range(256):
    v = y / 255 * 1024
    for x in range(256):
        if v < HORIZON:
            k = max(0.0, min(1.0, (v - 100) / (HORIZON - 100)))
            # Violet overhead, Bridge purple lower down, a warm sunset band at the horizon.
            c = lerp((28, 26, 78), (110, 98, 236), min(1, k / 0.72) ** 1.4) if k < 0.72 else lerp((110, 98, 236), (255, 160, 128), ((k - 0.72) / 0.28) ** 1.3)
        else:
            k = max(0.0, min(1.0, (v - HORIZON) / (924 - HORIZON)))
            c = lerp((70, 52, 140), (12, 14, 46), k ** 0.6)
        px[x, y] = c
grad = small.resize((N, N), Image.BICUBIC)
mask = Image.new("L", (N, N), 0)
ImageDraw.Draw(mask).rounded_rectangle(box, radius, fill=255)
tile = Image.new("RGBA", (N, N), (0, 0, 0, 0))
tile.paste(grad, (0, 0), mask)

IVORY = (246, 238, 214, 255)
CABLE = (148, 232, 196, 255)
DECK_Y, TOP_Y = 600, 318
T1, T2 = 330, 694
SAG = 230
def s(v): return v * S
def main_cable(x):
    mid, half = (T1 + T2) / 2, (T2 - T1) / 2
    return TOP_Y + SAG * (1 - ((x - mid) / half) ** 2)
def side_cable(x, tower, anchor):
    k = (x - tower) / (anchor - tower)
    return TOP_Y + (DECK_Y - 12 - TOP_Y) * k + 30 * k * (1 - k)

bridge = Image.new("RGBA", (N, N), (0, 0, 0, 0))
d = ImageDraw.Draw(bridge)
# Suspenders from the cables down to the deck.
for x in range(T1 + 24, T2 - 10, 24):
    d.line([(s(x), s(main_cable(x))), (s(x), s(DECK_Y))], fill=(246, 238, 214, 120), width=s(4))
for tower, anchor in ((T1, 60), (T2, 964)):
    step = -24 if anchor < tower else 24
    for x in range(tower + step, anchor, step):
        y = side_cable(x, tower, anchor)
        if y < DECK_Y - 16:
            d.line([(s(x), s(y)), (s(x), s(DECK_Y))], fill=(246, 238, 214, 110), width=s(4))
# Main and side cables.
pts = [(s(x), s(main_cable(x))) for x in range(T1, T2 + 1, 4)]
d.line(pts, fill=CABLE, width=s(13), joint="curve")
for tower, anchor in ((T1, 60), (T2, 964)):
    rng = range(tower, anchor, -4) if anchor < tower else range(tower, anchor, 4)
    d.line([(s(x), s(side_cable(x, tower, anchor))) for x in rng], fill=CABLE, width=s(11), joint="curve")
# Deck with a light rail on top.
d.rectangle((s(60), s(DECK_Y), s(964), s(DECK_Y + 22)), fill=(26, 74, 66, 255))
d.rectangle((s(60), s(DECK_Y), s(964), s(DECK_Y + 6)), fill=IVORY)
# Towers: two legs with cross-braces, standing on piers in the water.
for t in (T1, T2):
    for leg in (t - 22, t + 22):
        d.rectangle((s(leg - 9), s(TOP_Y - 18), s(leg + 9), s(HORIZON + 46)), fill=IVORY)
    for by in (TOP_Y - 4, TOP_Y + 92, TOP_Y + 196):
        d.rectangle((s(t - 31), s(by), s(t + 31), s(by + 14)), fill=IVORY)
    d.rectangle((s(t - 40), s(HORIZON + 40), s(t + 40), s(HORIZON + 62)), fill=(200, 190, 168, 255))

# Warm lights along the cables, with a soft glow.
lights = Image.new("RGBA", (N, N), (0, 0, 0, 0))
ld = ImageDraw.Draw(lights)
spots = [(x, main_cable(x)) for x in range(T1 + 34, T2 - 20, 34)]
spots += [(x, side_cable(x, T1, 60)) for x in range(T1 - 40, 120, -44)]
spots += [(x, side_cable(x, T2, 964)) for x in range(T2 + 40, 904, 44)]
spots += [(T1, TOP_Y - 26), (T2, TOP_Y - 26)]
for x, y in spots:
    ld.ellipse((s(x - 7), s(y - 7), s(x + 7), s(y + 7)), fill=(255, 220, 140, 255))
glow = lights.filter(ImageFilter.GaussianBlur(14 * S))

# Reflection: the bridge flipped into the water, faint and blurred.
reflection = bridge.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
offset = 2 * (HORIZON + 52) - N
shifted = Image.new("RGBA", (N, N), (0, 0, 0, 0))
shifted.paste(reflection, (0, s(offset) if offset >= 0 else 0))
shifted = shifted.filter(ImageFilter.GaussianBlur(5 * S))
alpha = shifted.getchannel("A").point(lambda a: a * 0.38)
shifted.putalpha(alpha)
water = Image.new("L", (N, N), 0)
ImageDraw.Draw(water).rectangle((0, s(HORIZON + 62), N, N), fill=255)
shifted.putalpha(Image.composite(shifted.getchannel("A"), Image.new("L", (N, N), 0), water))

# Ripples: light streaks on the water under the bridge.
ripples = Image.new("RGBA", (N, N), (0, 0, 0, 0))
rd = ImageDraw.Draw(ripples)
for i, (y, x0, x1) in enumerate([(730, 250, 420), (760, 560, 780), (790, 300, 470), (820, 600, 720), (850, 380, 560)]):
    rd.rounded_rectangle((s(x0), s(y), s(x1), s(y + 6)), radius=s(3), fill=(255, 190, 160, 70 - i * 8))
scene = Image.alpha_composite(tile, shifted)
scene = Image.alpha_composite(scene, ripples)
scene = Image.alpha_composite(scene, glow)
scene = Image.alpha_composite(scene, bridge)
scene = Image.alpha_composite(scene, lights)
clipped = Image.new("RGBA", (N, N), (0, 0, 0, 0))
clipped.paste(scene, (0, 0), mask)
img = Image.alpha_composite(img, clipped)

directory = Path(__file__).resolve().parent
source = img.resize((1024, 1024), Image.Resampling.LANCZOS)
source.save(directory / "icon-source.png")
source.resize((128, 128), Image.Resampling.LANCZOS).save(directory / "icon.png")

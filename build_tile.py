"""יוצר את assets/tile-spend.webp — אריח הבית של משחק ההוצאות."""
from PIL import Image, ImageDraw, ImageFont

W, H = 1024, 765
INK = (22, 19, 15)
PAPER = (239, 234, 220)
CARD = (251, 248, 240)
SAND = (232, 193, 112)
SAND_DARK = (214, 172, 88)
BRICK = (192, 69, 43)

FONT_BOLD = "C:/Windows/Fonts/consolab.ttf"
FONT_BLACK = "C:/Windows/Fonts/ariblk.ttf"


def draw_text(draw, text, size, xy, fill, font_path=FONT_BOLD, shadow=(8, 8), anchor="mm"):
    font = ImageFont.truetype(font_path, size)
    x, y = xy
    draw.text((x + shadow[0], y + shadow[1]), text, font=font, fill=INK, anchor=anchor)
    draw.text((x, y), text, font=font, fill=fill, anchor=anchor)
    return font


def load_face(height):
    face = Image.open("assets/face.png").convert("RGBA")
    scale = height / face.height
    face = face.resize((round(face.width * scale), height), Image.LANCZOS)
    alpha = face.getchannel("A")
    if alpha.getextrema() == (255, 255):
        # לתמונה אטומה: הרקע הלבן הופך לשקוף
        pixels = face.load()
        for y in range(face.height):
            for x in range(face.width):
                r, g, b, a = pixels[x, y]
                if r > 238 and g > 238 and b > 238:
                    pixels[x, y] = (r, g, b, 0)
    return face


def paste_shadow(canvas, sprite, xy, offset=10):
    shadow = Image.new("RGBA", sprite.size, (0, 0, 0, 0))
    shadow.putalpha(sprite.getchannel("A"))
    shadow = shadow.point(lambda value: 255 if value > 90 else 0)
    black = Image.new("RGBA", sprite.size, INK + (255,))
    black.putalpha(shadow.getchannel("A"))
    canvas.paste(black, (xy[0] + offset, xy[1] + offset), black)
    canvas.paste(sprite, xy, sprite)


def draw_bill(draw, x, y, width, height, label="$"):
    draw.rectangle([x, y, x + width, y + height], fill=CARD, outline=INK, width=7)
    draw.rectangle([x + 14, y + 14, x + width - 14, y + height - 14], outline=INK, width=3)
    font = ImageFont.truetype(FONT_BLACK, 46)
    draw.text((x + width // 2, y + height // 2 - 2), label, font=font, fill=BRICK, anchor="mm")


def draw_coin(draw, cx, cy, radius):
    draw.ellipse([cx - radius, cy - radius, cx + radius, cy + radius], fill=CARD, outline=INK, width=7)
    font = ImageFont.truetype(FONT_BLACK, int(radius * 1.2))
    draw.text((cx, cy - 2), "$", font=font, fill=INK, anchor="mm")


def build():
    canvas = Image.new("RGB", (W, H), SAND)
    draw = ImageDraw.Draw(canvas)

    # רשת עדינה של רקע בסגנון ארקייד
    for x in range(0, W, 48):
        draw.line([(x, 0), (x, H)], fill=SAND_DARK, width=1)
    for y in range(0, H, 48):
        draw.line([(0, y), (W, y)], fill=SAND_DARK, width=1)

    draw_text(draw, "SPEND", 150, (W // 2, 118), BRICK, shadow=(10, 10))
    draw_text(draw, "TORA OMADA MONEY", 52, (W // 2, 236), INK, shadow=(5, 5))

    # ערימת שטרות משמאל
    draw_bill(draw, 96, 470, 250, 118)
    draw_bill(draw, 148, 398, 250, 118)
    draw_coin(draw, 430, 590, 54)
    draw_coin(draw, 322, 640, 38)

    # הפרצוף עם עיני דולר מימין
    face = load_face(392)
    face_x = W - face.width - 96
    face_y = H - face.height - 64
    paste_shadow(canvas, face, (face_x, face_y), offset=12)

    eye_font = ImageFont.truetype(FONT_BLACK, 52)
    for x_ratio, y_ratio in ((0.300, 0.551), (0.668, 0.539)):
        ex = face_x + round(face.width * x_ratio)
        ey = face_y + round(face.height * y_ratio)
        for dx in (-4, 0, 4):
            for dy in (-4, 0, 4):
                draw.text((ex + dx, ey + dy), "$", font=eye_font, fill=INK, anchor="mm")
        draw.text((ex, ey), "$", font=eye_font, fill=SAND, anchor="mm")

    # מסגרת
    draw.rectangle([0, 0, W - 1, H - 1], outline=INK, width=12)

    canvas.save("assets/tile-spend.webp", "WEBP", quality=90)


if __name__ == "__main__":
    build()

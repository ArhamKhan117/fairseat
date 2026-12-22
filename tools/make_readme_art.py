"""README art for Fairseat, drawn with Pillow from the product's own design tokens.

    python -m tools.make_readme_art            write every image to assets/readme/
    python -m tools.make_readme_art --check    report what would change, write nothing

Needs Python 3.10+ with `pip install -r tools/requirements-readme-art.txt`, and `pnpm install` first, because the
fonts are the web app's own (Inter, JetBrains Mono, Instrument Serif from apps/web/node_modules).

Output, committed because GitHub renders a README from the repository:
    hero-dark.png, hero-light.png   the opening lockup, transparent outside a rounded card, one per colour scheme
    pipeline.png                    one drop from commitment to the door, three columns
    handshake.png                   how the fan's agent and the seller check each other, as a sequence
    draw.png                        the commit, reveal and rank draw on a timeline, and its five public checks
    repository.png                  what runs where: agents and clients, services, contracts
    tree.png                        the annotated file tree, with drawn connector lines

Why it is built this way (each rule exists because the alternative was measured and found wrong):
- Colours are read from apps/web/src/styles/base.css, never re-typed. Fairseat's chrome is monochrome, so the accent is
  the product's ink (`--primary`); the logo's steel (`--mark-b`) is the second tone for bullet dots and the hero.
  With an ink accent the accent and the text colour coincide, so emphasis carries a second cue: the emphasised panel's
  title is set in the product's serif, and directories in the tree are bold with a trailing slash.
- The logo is drawn from the SVG paths in Logo.tsx (MARK_ARCH, MARK_FIGURE), so the mark cannot drift from the app.
- The fonts are latin subsets, so every string is checked against each font's character map before anything is
  written; a missing glyph would otherwise render as an empty box.
- A variable font object is mutated by set_variation_by_axes, so there is one object per (face, size, weight).
- audit() checks every text colour on every surface it can land on and exits 1 without writing below 4.5:1.
- Translucent washes are pre-composited (blend), because ImageDraw overwrites alpha instead of compositing; the
  wash is 6%, not 10%, because an ink accent at 10% failed the audit on the dark band (4.31:1).
- Everything renders at SCALE = 2 and is reduced with LANCZOS to 960 px wide, the width of a README column.
- One flow() pass gives every line's position and the panel height, so measuring and drawing cannot disagree.
- Gutters widen to fit the widest arrow label, and arrow labels sit above the line with no knockout box.
- wrap() raises if a single word is wider than its column, instead of letting it overflow a panel.
"""

from __future__ import annotations

import argparse
import colorsys
import math
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

from fontTools.ttLib import TTFont
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "assets" / "readme"
BASE_CSS = ROOT / "apps/web/src/styles/base.css"
LOGO_TSX = ROOT / "apps/web/src/components/Logo.tsx"
MODULES = ROOT / "apps/web/node_modules"
FONTS = {
    "sans": MODULES / "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
    "mono": MODULES / "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2",
    "serif": MODULES / "@fontsource/instrument-serif/files/instrument-serif-latin-400-normal.woff2",
}

SCALE = 2
FIGURE_WIDTH = 960
PAD = 30
PANEL_PAD = 15
ITEM_GAP = 10
PANEL_GAP = 14
MIN_GUTTER = 26
BULLET = 13
# The highlight wash. The design system's 10% assumes a coloured accent; Fairseat's accent is ink, which has full
# contrast with the page, so 10% reads as a grey block and measured 4.31:1 for muted text on the dark band. 6% keeps
# every text role above 4.8:1 in both themes and still reads as a band.
BAND_ALPHA = 0.06


def px(value: float) -> int:
    return round(value * SCALE)


# ---------------------------------------------------------------- colour


def parse_hex(colour: str) -> tuple[int, int, int]:
    text = colour.strip().lstrip("#")
    if len(text) != 6:
        raise ValueError(f"expected #RRGGBB, got {colour!r}")
    return tuple(int(text[i:i + 2], 16) for i in (0, 2, 4))


def relative_luminance(colour: str) -> float:
    def channel(value: int) -> float:
        c = value / 255
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

    r, g, b = (channel(v) for v in parse_hex(colour))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast_ratio(foreground: str, background: str) -> float:
    a, b = relative_luminance(foreground), relative_luminance(background)
    return (max(a, b) + 0.05) / (min(a, b) + 0.05)


def meets_aa(foreground: str, background: str) -> bool:
    return contrast_ratio(foreground, background) >= 4.5


def blend(top: str, bottom: str, alpha: float) -> str:
    """`top` at `alpha` over `bottom`, as an opaque hex colour."""
    t, b = parse_hex(top), parse_hex(bottom)
    return "#%02X%02X%02X" % tuple(round(t[i] * alpha + b[i] * (1 - alpha)) for i in range(3))


def readable_accent(accent: str, *surfaces: str) -> str:
    """Nearest colour to `accent` (same hue and saturation) that clears AA on every surface given."""
    hue, saturation, value = colorsys.rgb_to_hsv(*[c / 255 for c in parse_hex(accent)])

    def at(v: float) -> str:
        return "#%02X%02X%02X" % tuple(round(c * 255) for c in colorsys.hsv_to_rgb(hue, saturation, v))

    def passes(colour: str) -> bool:
        return all(meets_aa(colour, s) for s in surfaces)

    if passes(accent):
        return accent
    for step in range(1, 46):
        for direction in (-1, 1):
            v = value + direction * step * 0.02
            if 0.0 <= v <= 1.0 and passes(at(v)):
                return at(v)
    return accent


def css_tokens(selector: str) -> dict[str, str]:
    """The custom properties of one rule in base.css, so figures use the product's own colours."""
    css = BASE_CSS.read_text()
    start = css.index(selector + " {")
    return dict(re.findall(r"--([\w-]+):\s*([^;]+);", css[start:css.index("}", start)]))


@dataclass(frozen=True)
class Palette:
    name: str
    page: str
    surface: str
    surface_alt: str
    border: str
    border_strong: str
    text: str
    text_secondary: str
    text_muted: str
    accent: str
    accent_text: str
    band: str
    rule: str
    steel: str
    mark_a: str
    mark_b: str


def palettes() -> tuple[Palette, Palette]:
    light, dark = css_tokens(":root"), css_tokens(":root[data-theme='dark']")
    light_surface = "#FAFAFB"
    light_band = blend(light["primary"], light_surface, BAND_ALPHA)
    light_palette = Palette(
        name="light",
        page="#FFFFFF",
        surface=light_surface,
        surface_alt="#F2F2F4",
        border="#DFDFE4",
        border_strong="#B9B9C2",
        text="#131316",
        text_secondary="#43434E",
        text_muted="#5F5F6B",
        accent=light["primary"],
        accent_text=readable_accent(light["primary"], light_surface, light_band),
        band=light_band,
        rule="#E4E4E9",
        steel=light["mark-b"],
        mark_a=light["mark-a"],
        mark_b=light["mark-b"],
    )
    dark_surface = dark["panel-2"]
    dark_band = blend(dark["primary"], dark_surface, BAND_ALPHA)
    dark_palette = Palette(
        name="dark",
        page=dark["canvas"],
        surface=dark_surface,
        surface_alt=dark["sunk"],
        border=dark["line"],
        border_strong=dark["line-strong"],
        text=dark["ink"],
        text_secondary=dark["ink-2"],
        text_muted=dark["muted"],
        accent=dark["primary"],
        accent_text=readable_accent(dark["primary"], dark_surface, dark_band),
        band=dark_band,
        rule=dark["line"],
        steel=dark["mark-b"],
        mark_a=dark["mark-a"],
        mark_b=dark["mark-b"],
    )
    return light_palette, dark_palette


def audit(palette: Palette) -> list[str]:
    """Every text role against every surface it can land on. AA or it is a defect."""
    problems = []
    for surface_name, surface in (("page", palette.page), ("card", palette.surface), ("band", palette.band)):
        for role in ("text", "text_secondary", "text_muted", "accent_text"):
            colour = getattr(palette, role)
            ratio = contrast_ratio(colour, surface)
            mark = "ok  " if ratio >= 4.5 else "FAIL"
            line = f"  {mark}  {palette.name:5} {role:15} {colour} on the {surface_name:4} {surface}  {ratio:5.2f}:1"
            print(line)
            if ratio < 4.5:
                problems.append(line.strip())
    return problems


# ---------------------------------------------------------------- type

_fonts: dict[tuple[str, float, int], ImageFont.FreeTypeFont] = {}
_kind_of: dict[int, str] = {}
_cmaps: dict[str, set[int]] = {}
MISSING: set[tuple[str, str]] = set()
PROBE = ImageDraw.Draw(Image.new("RGB", (8, 8)))


def font(kind: str, size: float, weight: int = 400) -> ImageFont.FreeTypeFont:
    """One object per (face, size, weight): setting a variation mutates the font object."""
    key = (kind, size, weight)
    if key not in _fonts:
        f = ImageFont.truetype(str(FONTS[kind]), round(size * SCALE))
        if kind != "serif":
            f.set_variation_by_axes([weight])
        _fonts[key] = f
        _kind_of[id(f)] = kind
    return _fonts[key]


def glyphs_ok(text: str, f: ImageFont.FreeTypeFont) -> None:
    kind = _kind_of[id(f)]
    if kind not in _cmaps:
        _cmaps[kind] = set(TTFont(str(FONTS[kind])).getBestCmap())
    for ch in text:
        if ord(ch) not in _cmaps[kind]:
            MISSING.add((kind, ch))


def tl(text: str, f: ImageFont.FreeTypeFont) -> float:
    glyphs_ok(text, f)
    return PROBE.textlength(text, font=f)


def line_height(f: ImageFont.FreeTypeFont) -> int:
    ascent, descent = f.getmetrics()
    return int((ascent + descent) * 1.32)


def put(draw: ImageDraw.ImageDraw, x: float, y: float, text: str, f, fill: str) -> None:
    """Text at the top of its line box, with the leading split above and below."""
    glyphs_ok(text, f)
    ascent, descent = f.getmetrics()
    draw.text((x, y + (line_height(f) - ascent - descent) // 2), text, font=f, fill=fill)


def wrap(text: str, f, max_width: float) -> list[str]:
    """Wrap on measured widths. A word wider than the column is an error, not an overflow."""
    if not text:
        return []
    words = text.split()
    for word in words:
        if tl(word, f) > max_width:
            raise ValueError(f"{word!r} is wider than its column ({tl(word, f):.0f} > {max_width:.0f})")
    lines, current = [], words[0]
    for word in words[1:]:
        if tl(f"{current} {word}", f) <= max_width:
            current = f"{current} {word}"
        else:
            lines.append(current)
            current = word
    lines.append(current)
    return lines


TRACK = 0.14  # letter spacing of mono kickers, in ems, as the dashboard's labels


def spaced_width(text: str, f) -> float:
    size = f.size
    return sum(tl(c, f) for c in text) + size * TRACK * (len(text) - 1)


def put_spaced(draw, x: float, y: float, text: str, f, fill: str) -> None:
    for c in text:
        put(draw, x, y, c, f, fill)
        x += tl(c, f) + f.size * TRACK


F_FIG_TITLE = lambda: font("serif", 25)  # noqa: E731
F_FIG_SUB = lambda: font("sans", 9)  # noqa: E731
F_KICK = lambda: font("mono", 7.5, 500)  # noqa: E731
F_TITLE = lambda: font("sans", 12, 600)  # noqa: E731
F_TITLE_EM = lambda: font("serif", 18)  # noqa: E731
F_SUB = lambda: font("sans", 9)  # noqa: E731
F_LABEL = lambda: font("sans", 10, 600)  # noqa: E731
F_MONO = lambda: font("mono", 9, 500)  # noqa: E731
F_NOTE = lambda: font("sans", 9)  # noqa: E731
F_ARROW = lambda: font("sans", 8)  # noqa: E731


# ---------------------------------------------------------------- the mark, from Logo.tsx


def logo_paths() -> tuple[str, str]:
    tsx = LOGO_TSX.read_text()
    arch = re.search(r"MARK_ARCH = '([^']+)'", tsx).group(1)
    figure = re.search(r"MARK_FIGURE = '([^']+)'", tsx).group(1)
    return arch, figure


def arc(x1, y1, r, sweep, x2, y2, steps=72, large=0):
    """SVG elliptical arc (circular, unrotated) from (x1, y1) to (x2, y2), as points."""
    dx, dy = (x1 - x2) / 2, (y1 - y2) / 2
    d2 = dx * dx + dy * dy
    r = max(r, math.sqrt(d2))
    k = math.sqrt(max(0.0, (r * r - d2) / d2)) if d2 else 0.0
    if large == sweep:
        k = -k
    cx, cy = k * dy + (x1 + x2) / 2, -k * dx + (y1 + y2) / 2
    t1, t2 = math.atan2(y1 - cy, x1 - cx), math.atan2(y2 - cy, x2 - cx)
    dt = t2 - t1
    if sweep == 0 and dt > 0:
        dt -= 2 * math.pi
    if sweep == 1 and dt < 0:
        dt += 2 * math.pi
    return [(cx + r * math.cos(t1 + dt * i / steps), cy + r * math.sin(t1 + dt * i / steps)) for i in range(1, steps + 1)]


def path_points(d: str) -> list[tuple[float, float]]:
    """The absolute M, H, V, A and Z commands the mark uses, as a polygon."""
    tokens = re.findall(r"[MHVAZ]|-?\d*\.?\d+", d)
    points: list[tuple[float, float]] = []
    x = y = 0.0
    i = 0

    def num() -> float:
        nonlocal i
        i += 1
        return float(tokens[i - 1])

    cmd = ""
    while i < len(tokens):
        if tokens[i].isalpha():
            cmd = tokens[i]
            i += 1
        if cmd == "M":
            x, y = num(), num()
            points.append((x, y))
        elif cmd == "H":
            x = num()
            points.append((x, y))
        elif cmd == "V":
            y = num()
            points.append((x, y))
        elif cmd == "A":
            r, _ry, _rot, large, sweep, x2, y2 = (num() for _ in range(7))
            points.extend(arc(x, y, r, int(sweep), x2, y2, large=int(large)))
            x, y = x2, y2
        elif cmd == "Z":
            break
        else:
            raise ValueError(f"unsupported path command {cmd!r} in the mark")
    return points


def mark_image(size: int, arch_fill: str, figure_fill: str | None, tile: str | None = None, tile_arch: str = "", tile_figure: str = "") -> Image.Image:
    """The arch mark at `size` device pixels, drawn 8x and reduced. With `tile`, the dashboard's square tile."""
    big = size * 8
    unit = big / 32
    image = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    arch, figure = (path_points(p) for p in logo_paths())
    if tile:
        draw.rounded_rectangle((0, 0, big - 1, big - 1), radius=round(8 * unit), fill=tile)
        draw.polygon([(x * unit, y * unit) for x, y in arch], fill=tile_arch)
        draw.polygon([(x * unit, y * unit) for x, y in figure], fill=tile_figure)
    else:
        # Logo.tsx BARE: translate(16 16) scale(1.36) translate(-16 -16) translate(0 -0.2)
        bare = lambda p: (((p[0] - 16) * 1.36 + 16) * unit, ((p[1] - 0.2 - 16) * 1.36 + 16) * unit)  # noqa: E731
        draw.polygon([bare(p) for p in arch], fill=arch_fill)
        if figure_fill:
            draw.polygon([bare(p) for p in figure], fill=figure_fill)
    return image.resize((size, size), Image.LANCZOS)


def header_tile(size: int) -> Image.Image:
    light = css_tokens(":root")
    return mark_image(size, "", None, tile=light["mark-tile"], tile_arch=light["mark-tile-a"], tile_figure=light["mark-tile-b"])


# ---------------------------------------------------------------- shared figure parts


class Figure:
    """A white page with the header every figure opens with: tile mark, serif title, subtitle, rule."""

    def __init__(self, palette: Palette, title: str, subtitle: str):
        self.p, self.title, self.subtitle = palette, title, subtitle
        self.W = px(FIGURE_WIDTH)

    def header_left(self) -> int:
        return px(PAD) + px(30) + px(14)

    def subtitle_lines(self) -> list[str]:
        return wrap(self.subtitle, F_FIG_SUB(), self.W - px(PAD) - self.header_left())

    def header_height(self) -> int:
        return px(PAD) + line_height(F_FIG_TITLE()) - px(6) + len(self.subtitle_lines()) * line_height(F_FIG_SUB()) + px(20)

    def canvas(self, height: int) -> tuple[Image.Image, ImageDraw.ImageDraw]:
        height += height % SCALE
        image = Image.new("RGB", (self.W, height), self.p.page)
        return image, ImageDraw.Draw(image)

    def draw_header(self, image: Image.Image, draw: ImageDraw.ImageDraw) -> None:
        top, left = px(PAD), px(PAD)
        tile = header_tile(px(30))
        image.paste(tile, (left, top), tile)
        put(draw, self.header_left(), top - px(9), self.title, F_FIG_TITLE(), self.p.text)
        y = top + line_height(F_FIG_TITLE()) - px(6)
        for line in self.subtitle_lines():
            put(draw, self.header_left(), y, line, F_FIG_SUB(), self.p.text_muted)
            y += line_height(F_FIG_SUB())
        rule_y = self.header_height() - px(11)
        draw.line([(left, rule_y), (self.W - px(PAD), rule_y)], fill=self.p.rule, width=SCALE // 2 or 1)

    def finish(self, image: Image.Image) -> Image.Image:
        return image.resize((image.width // SCALE, image.height // SCALE), Image.LANCZOS)


def arrowhead(draw, x: float, y: float, direction: int, fill: str) -> None:
    """A 6 px head whose tip is at (x, y), pointing right (1) or left (-1)."""
    draw.polygon([(x - direction * px(7), y - px(4)), (x, y), (x - direction * px(7), y + px(4))], fill=fill)


@dataclass
class Item:
    label: str
    note: str = ""
    mono: bool = False
    codes: str = ""


@dataclass
class Panel:
    title: str
    items: list[Item] = field(default_factory=list)
    kicker: str = ""
    subtitle: str = ""
    emphasis: bool = False
    x: int = 0
    y: int = 0
    width: int = 0
    height: int = 0


def flow(panel: Panel, width: int, pad: int = PANEL_PAD):
    """Every line as (dx, dy, font, text, role, bullet) from the panel's padding, and the content height."""
    inner = width - 2 * px(pad)
    lines, y = [], 0
    if panel.kicker:
        text = panel.kicker.upper()
        if spaced_width(text, F_KICK()) > inner:
            raise ValueError(f"kicker {text!r} is wider than its panel")
        lines.append((0, y, F_KICK(), text, "kicker", False))
        y += line_height(F_KICK()) + px(3)
    title_font = F_TITLE_EM() if panel.emphasis else F_TITLE()
    for text in wrap(panel.title, title_font, inner):
        lines.append((0, y, title_font, text, "title", False))
        y += line_height(title_font)
    for text in wrap(panel.subtitle, F_SUB(), inner):
        lines.append((0, y, F_SUB(), text, "subtitle", False))
        y += line_height(F_SUB())
    if panel.items:
        y += px(9)
    for k, item in enumerate(panel.items):
        if k:
            y += px(ITEM_GAP)
        label_font = F_MONO() if item.mono else F_LABEL()
        for n, text in enumerate(wrap(item.label, label_font, inner - px(BULLET))):
            lines.append((px(BULLET), y, label_font, text, "label", n == 0))
            y += line_height(label_font)
        for text in wrap(item.note, F_NOTE(), inner - px(BULLET)):
            lines.append((px(BULLET), y, F_NOTE(), text, "note", False))
            y += line_height(F_NOTE())
        for text in wrap(item.codes, F_MONO(), inner - px(BULLET)):
            lines.append((px(BULLET), y, F_MONO(), text, "code", False))
            y += line_height(F_MONO())
    return lines, y


def measure(panel: Panel, width: int, pad: int = PANEL_PAD) -> int:
    return 2 * px(pad) + flow(panel, width, pad)[1]


def draw_panel(draw, p: Palette, panel: Panel, pad: int = PANEL_PAD) -> None:
    draw.rounded_rectangle(
        (panel.x, panel.y, panel.x + panel.width, panel.y + panel.height),
        radius=px(12),
        fill=p.surface,
        outline=p.accent if panel.emphasis else p.border,
        width=SCALE * (2 if panel.emphasis else 1),
    )
    colours = {"kicker": p.text_muted, "title": p.accent_text if panel.emphasis else p.text, "subtitle": p.text_muted, "label": p.text, "note": p.text_secondary, "code": p.accent_text}
    for dx, dy, f, text, role, bullet in flow(panel, panel.width, pad)[0]:
        x, y = panel.x + px(pad) + dx, panel.y + px(pad) + dy
        if role == "kicker":
            put_spaced(draw, x, y, text, f, colours[role])
            continue
        if bullet:
            dot = y + line_height(f) // 2 - px(2)
            draw.ellipse([x - px(BULLET) + px(2), dot, x - px(BULLET) + px(6), dot + px(4)], fill=p.steel)
        put(draw, x, y, text, f, colours[role])


# ---------------------------------------------------------------- columns (pipeline, repository)


class ColumnFigure(Figure):
    def __init__(self, palette, title, subtitle, columns: list[list[Panel]], arrows: list[tuple[str, str, str]]):
        super().__init__(palette, title, subtitle)
        self.columns, self.arrows = columns, arrows
        self.layout()

    def gutter(self) -> int:
        needed = px(MIN_GUTTER)
        for _, _, label in self.arrows:
            if label:
                needed = max(needed, int(tl(label, F_ARROW())) + px(26))
        return needed

    def layout(self) -> None:
        gutter = self.gutter()
        n = len(self.columns)
        width = (self.W - 2 * px(PAD) - gutter * (n - 1)) // n
        top = self.header_height()
        bottoms = []
        for c, column in enumerate(self.columns):
            y = top
            for panel in column:
                panel.x, panel.y, panel.width = px(PAD) + c * (width + gutter), y, width
                panel.height = measure(panel, width)
                y += panel.height + px(PANEL_GAP)
            bottoms.append(y - px(PANEL_GAP))
        # Columns end on one line: the last panel of a shorter column grows to the tallest column's bottom.
        floor = max(bottoms)
        for column, bottom in zip(self.columns, bottoms):
            column[-1].height += floor - bottom
        self.height = floor + px(PAD)

    def arrow_y(self, a: Panel, b: Panel) -> int:
        lo, hi = max(a.y, b.y) + px(16), min(a.y + a.height, b.y + b.height) - px(16)
        if lo > hi:
            raise ValueError(f"arrow {a.title!r} -> {b.title!r}: the panels do not overlap vertically")
        centre = a.y + a.height // 2
        return centre if lo <= centre <= hi else (lo + hi) // 2

    def render(self) -> Image.Image:
        image, draw = self.canvas(self.height)
        self.draw_header(image, draw)
        for column in self.columns:
            for panel in column:
                draw_panel(draw, self.p, panel)
        lookup = {panel.title: panel for column in self.columns for panel in column}
        for source, target, label in self.arrows:
            a, b = lookup[source], lookup[target]
            y = self.arrow_y(a, b)
            x1, x2 = a.x + a.width, b.x
            draw.line([(x1 + px(4), y), (x2 - px(7), y)], fill=self.p.border_strong, width=SCALE)
            arrowhead(draw, x2 - px(1), y, 1, self.p.border_strong)
            if label:
                f = F_ARROW()
                put(draw, (x1 + x2) // 2 - tl(label, f) // 2, y - line_height(f) - px(1), label, f, self.p.text_muted)
        return self.finish(image)


def pipeline(p: Palette) -> Image.Image:
    columns = [
        [
            Panel(
                "The organiser commits",
                kicker="01  Before entry opens",
                items=[
                    Item("createDrop", "Terms hashed and anchored: event, price in EUDemo, seats, allowance per fan, age and residence rules, entry window", mono=True),
                    Item("sha256(secret)", "The draw commitment, on chain before the first entry", mono=True),
                ],
            ),
            Panel(
                "The fan proves, privately",
                kicker="02  Once per organiser",
                items=[
                    Item("Age 18+ and Nordic residence", "A zero-knowledge proof from the account that owns the agent"),
                    Item("Document issuer and number", "Revealed once, kept only as a keyed hash: the fan id"),
                    Item("Mandate", "Tickets, spend and expiry, anchored from the fan's own account, fee sponsored"),
                    Item("Fan Pass", "A CIS-4 credential to a key the agent holds"),
                ],
            ),
        ],
        [
            Panel(
                "A draw, not a queue",
                kicker="03  Entry window, then the draw",
                emphasis=True,
                items=[
                    Item("Agents check each other", "Registry badge, owner and a host-bound signature, on both sides"),
                    Item("One allowance per identity document per organiser", "A second agent of the same fan is refused", codes="ALLOWANCE_SHARED"),
                    Item("seed = sha256(secret, block, entries hash)", "The block is the first finalized after the close; a secret not revealed within an hour lets anyone void the drop", mono=True),
                    Item("rank = sha256(seed, drop key)", "Written in pages of up to 400, each score strictly higher than the last, up to 100,000 entries", mono=True),
                ],
            ),
            Panel(
                "By design, never",
                kicker="Will not do",
                items=[Item("Store a document number"), Item("Hold the fans' money"), Item("Rank by speed or by account")],
            ),
        ],
        [
            Panel(
                "Winners pay over x402",
                kicker="04  Buy window",
                items=[
                    Item("Reserve, pay, confirm", "EUDemo from the agent's wallet straight to the organiser; the facilitator sponsors the fee"),
                    Item("Read back from the node", "Payer, payee and exact amount, before confirm records the payment hash"),
                    Item("The ticket is a credential", "CIS-4, to a fresh holder key, issued in the same confirm transaction"),
                ],
            ),
            Panel(
                "Works once at the door",
                kicker="05  Event day",
                items=[
                    Item("Proof reveals event, tier, number", "Never the fan"),
                    Item("Revoked as admitted", "The same ticket again is refused", codes="TICKET_NOT_VALID"),
                    Item("Returns go down the draw order", "Face value back, the refund recorded on chain once"),
                ],
            ),
        ],
    ]
    arrows = [
        ("The organiser commits", "A draw, not a queue", "commitment"),
        ("The fan proves, privately", "A draw, not a queue", "Fan Pass"),
        ("A draw, not a queue", "Winners pay over x402", "draw order"),
    ]
    return ColumnFigure(p, "One drop, from commitment to the door", "Every step that decides who gets a seat leaves a record on Concordium testnet that anyone can check; the fan's identity never does.", columns, arrows).render()


def repository(p: Palette) -> Image.Image:
    columns = [
        [
            Panel(
                "Fan agent",
                kicker="agents/fan-agent",
                subtitle="An MCP server, driven by any MCP host such as Claude",
                items=[
                    Item("12 tools", "find_drops, enter_drop, buy_tickets, auto_mode, ticket_to_phone, return_ticket and more"),
                    Item("Pays only within its mandate", "Only the drop's organiser, only the reserved amount, counted across both sellers"),
                    Item("Signs with its own key", "Never reads the owner's recovery phrase"),
                ],
            ),
            Panel(
                "Web app",
                kicker="apps/web",
                items=[
                    Item("Drop pages read the chain", "Draw recompute and payment reconcile run in the browser"),
                    Item("Enrolment, door check, console", "Wallet for Web, or WalletConnect for the ID App"),
                ],
            ),
        ],
        [
            Panel(
                "Seller agents",
                kicker="services/box-office",
                subtitle="Box office 2346 and last call 2347",
                items=[
                    Item("A2A for discovery", "message/send at /a2a; entering and buying stay on signed HTTP and x402"),
                    Item("Dry run before every call", "A refusal costs no transaction"),
                ],
            ),
            Panel("Draw service", kicker="services/draw", items=[Item("Holds the draw secrets", "Reveals with the first finalized block after the close, then ranks in pages")]),
            Panel(
                "Attestor and facilitator",
                kicker="services/attestor, facilitator",
                items=[
                    Item("Enrolment and Fan Pass", "Keeps a keyed hash, never the document number"),
                    Item("Sponsored fees", "Journals every submitted hash before finality"),
                ],
            ),
        ],
        [
            Panel(
                "Drops contract",
                kicker="contracts/drops  <13274,0>",
                emphasis=True,
                items=[
                    Item("Draw, reservations, payments, refunds", "Payment hashes scoped per organiser; every refund recorded once"),
                    Item("Also the CIS-4 ticket registry", "Confirm and ticket issue are one transaction"),
                    Item("81 tests, verifiable build", "No upgrade entrypoint: what is reviewed is what runs"),
                ],
            ),
            Panel(
                "Concordium services",
                kicker="Hosted by Concordium",
                items=[Item("Agent Registry", "Badges, agent wallets, pinned cards"), Item("Verify and Access V1", "Anchored request and audit record")],
            ),
            Panel("Fan Pass registry", kicker="contracts/credential-registry", items=[Item("<13213,0>", "Concordium's CIS-4 example, one instance", mono=True)]),
        ],
    ]
    arrows = [
        ("Fan agent", "Seller agents", "A2A, x402"),
        ("Seller agents", "Drops contract", "calls"),
        ("Draw service", "Drops contract", "reveal, rank"),
        ("Attestor and facilitator", "Fan Pass registry", "issue"),
    ]
    return ColumnFigure(p, "What runs where", "Agents and clients on the left, the four services in the middle, the chain on the right. Every service holds only its own key.", columns, arrows).render()


# ---------------------------------------------------------------- handshake (sequence)


@dataclass
class Message:
    source: int
    target: int
    label: str
    note: str = ""
    codes: str = ""


class Sequence(Figure):
    """Lifelines for each actor, messages as arrows between them, groups as bands."""

    def __init__(self, palette, title, subtitle, actors: list[Panel], groups: list[tuple[str, list[Message]]], banded: int):
        super().__init__(palette, title, subtitle)
        self.actors, self.groups, self.banded = actors, groups, banded
        n = len(actors)
        self.col = (self.W - 2 * px(PAD)) // n
        self.centres = [px(PAD) + self.col * i + self.col // 2 for i in range(n)]
        top = self.header_height()
        for i, actor in enumerate(actors):
            actor.x, actor.y, actor.width = px(PAD) + self.col * i + px(8), top, self.col - px(16)
        tallest = max(measure(a, a.width, 12) for a in actors)
        for actor in actors:
            actor.height = tallest
        self.rows_top = top + tallest + px(22)
        self.gaps: list[tuple[float, float, float, float]] = []
        self.plan = self.layout_rows()
        self.height = self.plan[-1][1] + px(10) + px(PAD)

    def text_width(self, m: Message) -> int:
        if m.source == m.target:
            return self.col - px(44)
        return abs(self.centres[m.target] - self.centres[m.source]) - px(28)

    def message_lines(self, m: Message, number: int):
        """(font, text, role) lines of one message; the first label line carries the step number."""
        width = self.text_width(m)
        lines = []
        for n, text in enumerate(wrap(m.label, F_LABEL(), width - px(20))):
            lines.append((F_LABEL(), text, "label" if n else "first"))
        lines += [(F_NOTE(), t, "note") for t in wrap(m.note, F_NOTE(), width)]
        lines += [(F_MONO(), t, "code") for t in wrap(m.codes, F_MONO(), width)]
        return lines

    def layout_rows(self):
        """One pass gives every group's and row's position: (kind, y, payload)."""
        plan, y, number = [], self.rows_top, 0
        for g, (name, messages) in enumerate(self.groups):
            group_top = y
            plan.append(("group", y, (g, name)))
            y += line_height(F_KICK()) + px(12)
            for m in messages:
                number += 1
                lines = self.message_lines(m, number)
                text_height = sum(line_height(f) for f, _, _ in lines)
                # Where the text sits, so a lifeline crossing it breaks around it instead of striking through.
                widest = max(tl(t, f) + (px(20) if role in ("first", "label") else 0) for f, t, role in lines)
                if m.source == m.target:
                    tx = self.centres[m.source] + px(26)
                    self.gaps.append((tx, tx + widest, y, y + text_height))
                else:
                    mid = (self.centres[m.source] + self.centres[m.target]) / 2
                    self.gaps.append((mid - widest / 2, mid + widest / 2, y, y + text_height))
                if m.source == m.target:
                    plan.append(("self", y, (m, number, lines)))
                    y += max(text_height, px(30)) + px(16)
                else:
                    plan.append(("message", y, (m, number, lines)))
                    y += text_height + px(8) + px(20)
            plan.append(("end", y, (g, group_top)))
            y += px(14)
        plan.append(("bottom", y - px(14), None))
        return plan

    def render(self) -> Image.Image:
        image, draw = self.canvas(self.height)
        p = self.p
        self.draw_header(image, draw)
        left, right = px(PAD), self.W - px(PAD)
        # Bands first, so lifelines and text land on top of them.
        for kind, y, payload in self.plan:
            if kind == "end" and payload[0] == self.banded:
                draw.rounded_rectangle((left, payload[1] - px(10), right, y - px(4)), radius=px(8), fill=p.band)
        bottom = self.plan[-1][1]
        for actor, x in zip(self.actors, self.centres):
            y = actor.y + actor.height
            while y < bottom:
                end = min(y + px(4), bottom)
                hidden = any(gx0 - px(8) <= x <= gx1 + px(8) and y < gy1 + px(4) and end > gy0 - px(4) for gx0, gx1, gy0, gy1 in self.gaps)
                if not hidden:
                    draw.line([(x, y), (x, end)], fill=p.border_strong, width=SCALE)
                y += px(8)
        for actor in self.actors:
            draw_panel(draw, p, actor, 12)
        for kind, y, payload in self.plan:
            if kind == "group":
                put_spaced(draw, left + px(10), y, payload[1].upper(), F_KICK(), p.text_muted)
            elif kind in ("message", "self"):
                self.draw_message(draw, kind, y, *payload)
        return self.finish(image)

    def badge(self, draw, x: float, y: float, f, number: int) -> None:
        """The step number in an ink disc, centred on the first label line."""
        r = px(7)
        cy = y + line_height(f) // 2
        draw.ellipse((x, cy - r, x + 2 * r, cy + r), fill=self.p.accent)
        nf = font("mono", 7.5, 700)
        text = str(number)
        bbox = draw.textbbox((0, 0), text, font=nf)
        draw.text((x + r - (bbox[0] + bbox[2]) / 2, cy - (bbox[1] + bbox[3]) / 2), text, font=nf, fill=self.p.page)

    def draw_message(self, draw, kind: str, y: int, m: Message, number: int, lines) -> None:
        p = self.p
        colours = {"first": p.text, "label": p.text, "note": p.text_secondary, "code": p.accent_text}
        badge_w = px(14) + px(6)
        if kind == "self":
            x0 = self.centres[m.source]
            tx = x0 + px(26)
            cursor = y
            for f, text, role in lines:
                if role == "first":
                    self.badge(draw, tx, cursor, f, number)
                    put(draw, tx + badge_w, cursor, text, f, colours[role])
                else:
                    put(draw, tx + badge_w if role == "label" else tx, cursor, text, f, colours[role])
                cursor += line_height(f)
            top, low = y + px(6), y + px(26)
            draw.line([(x0 + px(2), top), (x0 + px(16), top), (x0 + px(16), low), (x0 + px(8), low)], fill=p.accent, width=SCALE)
            arrowhead(draw, x0 + px(2), low, -1, p.accent)
            return
        xa, xb = self.centres[m.source], self.centres[m.target]
        mid = (xa + xb) // 2
        cursor = y
        for f, text, role in lines:
            if role == "first":
                total = badge_w + tl(text, f)
                self.badge(draw, mid - total / 2, cursor, f, number)
                put(draw, mid - total / 2 + badge_w, cursor, text, f, colours[role])
            else:
                put(draw, mid - tl(text, f) / 2, cursor, text, f, colours[role])
            cursor += line_height(f)
        ay = cursor + px(8)
        direction = 1 if xb > xa else -1
        draw.line([(xa + direction * px(3), ay), (xb - direction * px(7), ay)], fill=p.accent, width=SCALE)
        arrowhead(draw, xb - direction * px(1), ay, direction, p.accent)
        draw.ellipse((xa - px(3), ay - px(3), xa + px(3), ay + px(3)), fill=p.accent)


def handshake(p: Palette) -> Image.Image:
    actors = [
        Panel("Fan agent", kicker="Token 2344", subtitle="MCP server, its own wallet", emphasis=True),
        Panel("Box office", kicker="Token 2346", subtitle="Seller agent, its own wallet"),
        Panel("Agent Registry", kicker="Concordium", subtitle="agent_of, check_badge, cards"),
        Panel("Concordium testnet", kicker="<13274,0>", subtitle="Drops contract and anchors"),
    ]
    groups = [
        (
            "The fan agent checks the seller",
            [
                Message(0, 1, "Identity, with a fresh challenge", "A2A message/send to the host the agent dialled"),
                Message(1, 0, "Challenge signed by the agent wallet", "", codes="seller-proof/v2 | token | host | challenge"),
                Message(0, 2, "Who is token 2346?", "Owner, agent wallet and status; every badge check true; the card's service endpoints"),
                Message(0, 0, "The host must be the card's endpoint", "Otherwise the seller is refused", codes="IMPOSTOR_SELLER RELAYED_SELLER_PROOF"),
            ],
        ),
        (
            "The seller checks the fan agent",
            [
                Message(0, 1, "A signed entry with a Fan Pass proof", "Signed over method, host, path, body hash, time and nonce"),
                Message(1, 2, "Who is token 2344?", "The signature must verify with the registered agent wallet"),
                Message(1, 3, "Mandate, revocation and allowance", "Consent anchored from the fan's own account; one allowance per identity document per organiser"),
                Message(1, 0, "Entry recorded, or a reason code", "Every refusal has a stable code", codes="ALLOWANCE_SHARED MANDATE_REVOKED"),
            ],
        ),
    ]
    return Sequence(p, "How two agents trust each other", "Neither side takes the other's word. Each reads the other's identity from the Agent Registry and checks a signature made with the registered agent wallet.", actors, groups, banded=0).render()


# ---------------------------------------------------------------- the draw (timeline)


class DrawFigure(Figure):
    STATIONS = [
        ("Before entry opens", Panel("Commit", [Item("sha256(secret)", "The draw service picks a secret; its hash is anchored with the drop", mono=True)])),
        ("Entry window", Panel("Enter", [Item("entries hash", "Each entry chains in its drop key and quantity, in order", mono=True)])),
        ("At the close", Panel("Pick the block", [Item("first finalized block", "The first block finalized strictly after the close: nobody chooses it", mono=False)])),
        ("Within an hour", Panel("Reveal", [Item("seed = sha256(secret, block, entries hash)", "If the secret is not revealed in time, anyone can void the drop", mono=True)], emphasis=True)),
        ("Pages of 400", Panel("Rank", [Item("sha256(seed, drop key)", "Lowest first; the contract takes a page only if scores keep rising", mono=True)])),
        ("Buy window", Panel("Seats in order", [Item("allocation", "Winners buy; a return or a lapse passes the seat to the next in the order", mono=True)])),
    ]
    CHECKS = [
        "secret matches the commitment anchored at creation",
        "block is the first finalized after the close",
        "entries hash covers the recorded entries",
        "seed = sha256(secret || block hash || entries hash)",
        "ranking matches the contract",
    ]

    def __init__(self, palette):
        super().__init__(palette, "The draw, as anyone can recompute it", "The organiser commits before the first entry, the chain picks the block, and the order follows from hashes. scripts/recompute-draw.ts and every drop page rerun it from chain data.")
        n = len(self.STATIONS)
        gap = px(10)
        avail = self.W - 2 * px(PAD) - gap * (n - 1)
        # The reveal holds the one long formula, so its column is wider than the others.
        weights = [1.35 if panel.emphasis else 1.0 for _, panel in self.STATIONS]
        self.axis_y = self.header_height() + line_height(F_KICK()) + px(14)
        top = self.axis_y + px(18)
        x = px(PAD)
        for weight, (_, panel) in zip(weights, self.STATIONS):
            panel.x, panel.y, panel.width = x, top, int(avail * weight / sum(weights))
            x += panel.width + gap
        tallest = max(measure(panel, panel.width, 12) for _, panel in self.STATIONS)
        for _, panel in self.STATIONS:
            panel.height = tallest
        self.order_top = top + tallest + px(PANEL_GAP)
        self.order_height = px(12) * 2 + line_height(F_KICK()) + px(8) + px(14) + px(10) + line_height(F_NOTE())
        self.checks_top = self.order_top + self.order_height + px(PANEL_GAP)
        self.check_w = (self.W - 2 * px(PAD) - 2 * px(14) - px(10) * (len(self.CHECKS) - 1)) // len(self.CHECKS)
        tallest_check = max(len(wrap(c, F_NOTE(), self.check_w)) for c in self.CHECKS) * line_height(F_NOTE())
        self.checks_height = px(14) * 2 + line_height(F_KICK()) + px(10) + px(18) + px(8) + tallest_check
        self.height = self.checks_top + self.checks_height + px(PAD)

    def render(self) -> Image.Image:
        p = self.p
        image, draw = self.canvas(self.height)
        self.draw_header(image, draw)
        centres = [panel.x + panel.width // 2 for _, panel in self.STATIONS]
        # The axis: time runs left to right, one node per on-chain step.
        draw.line([(centres[0], self.axis_y), (self.W - px(PAD) - px(8), self.axis_y)], fill=p.accent, width=SCALE)
        arrowhead(draw, self.W - px(PAD), self.axis_y, 1, p.accent)
        for (when, panel), x in zip(self.STATIONS, centres):
            text = when.upper()
            put_spaced(draw, x - spaced_width(text, F_KICK()) / 2, self.axis_y - px(10) - line_height(F_KICK()), text, F_KICK(), p.text_muted)
            draw.line([(x, self.axis_y), (x, panel.y)], fill=p.border_strong, width=SCALE)
            r = px(6) if panel.emphasis else px(4)
            if panel.emphasis:
                draw.ellipse((x - r - px(3), self.axis_y - r - px(3), x + r + px(3), self.axis_y + r + px(3)), fill=p.page, outline=p.accent, width=SCALE)
            draw.ellipse((x - r, self.axis_y - r, x + r, self.axis_y + r), fill=p.accent)
            draw_panel(draw, p, panel, 12)
        self.draw_order(draw)
        self.draw_checks(draw)
        return self.finish(image)

    def draw_order(self, draw) -> None:
        """A schematic draw order: one square per entry, the first ones allocated seats, the next one waiting."""
        p = self.p
        left, right, top = px(PAD), self.W - px(PAD), self.order_top
        draw.rounded_rectangle((left, top, right, top + self.order_height), radius=px(12), fill=p.surface, outline=p.border, width=SCALE)
        x, y = left + px(14), top + px(12)
        put_spaced(draw, x, y, "THE ORDER, SCHEMATIC", F_KICK(), p.text_muted)
        y += line_height(F_KICK()) + px(8)
        size, gap, entries, seats = px(14), px(5), 34, 12
        for i in range(entries):
            sx = x + i * (size + gap)
            box = (sx, y, sx + size, y + size)
            if i < seats:
                draw.rounded_rectangle(box, radius=px(3), fill=p.accent)
            elif i == seats:
                draw.rounded_rectangle(box, radius=px(3), fill=p.steel)
            else:
                draw.rounded_rectangle(box, radius=px(3), fill=p.page, outline=p.border_strong, width=SCALE)
        legend_x = x + entries * (size + gap) + px(8)
        put(draw, legend_x, y + size // 2 - line_height(F_NOTE()) // 2, "lowest score first", F_NOTE(), p.text_muted)
        y += size + px(10)
        legend = [("seat allocated", "fill"), ("next in line when a seat is returned or lapses", "steel"), ("waiting", "empty")]
        for label, style in legend:
            box = (x, y + px(3), x + px(10), y + px(13))
            if style == "fill":
                draw.rounded_rectangle(box, radius=px(2), fill=p.accent)
            elif style == "steel":
                draw.rounded_rectangle(box, radius=px(2), fill=p.steel)
            else:
                draw.rounded_rectangle(box, radius=px(2), fill=p.page, outline=p.border_strong, width=SCALE)
            put(draw, x + px(16), y, label, F_NOTE(), p.text_secondary)
            x += px(16) + tl(label, F_NOTE()) + px(24)

    def draw_checks(self, draw) -> None:
        """The five checks of scripts/recompute-draw.ts, each with the PASS it prints."""
        p = self.p
        left, right, top = px(PAD), self.W - px(PAD), self.checks_top
        draw.rounded_rectangle((left, top, right, top + self.checks_height), radius=px(12), fill=p.surface, outline=p.border, width=SCALE)
        x, y = left + px(14), top + px(14)
        put_spaced(draw, x, y, "RECOMPUTE FROM CHAIN DATA, NO KEYS", F_KICK(), p.text_muted)
        y += line_height(F_KICK()) + px(10)
        pill_font = font("mono", 7.5, 700)
        for i, check in enumerate(self.CHECKS):
            cx = x + i * (self.check_w + px(10))
            pill_w = int(tl("PASS", pill_font)) + px(12)
            draw.rounded_rectangle((cx, y, cx + pill_w, y + px(16)), radius=px(8), fill=p.accent)
            bbox = draw.textbbox((0, 0), "PASS", font=pill_font)
            draw.text((cx + pill_w / 2 - (bbox[0] + bbox[2]) / 2, y + px(8) - (bbox[1] + bbox[3]) / 2), "PASS", font=pill_font, fill=p.page)
            ly = y + px(16) + px(8)
            for line in wrap(check, F_NOTE(), self.check_w):
                put(draw, cx, ly, line, F_NOTE(), p.text_secondary)
                ly += line_height(F_NOTE())


def draw_figure(p: Palette) -> Image.Image:
    return DrawFigure(p).render()


# ---------------------------------------------------------------- tree


@dataclass
class Row:
    depth: int
    name: str
    note: str
    band: bool = False

    @property
    def is_dir(self) -> bool:
        return self.name.endswith("/")


TREE = [
    Row(0, "fairseat/", "A pnpm workspace: one contract, four services, one agent, one web app"),
    Row(1, "contracts/", ""),
    Row(2, "drops/", "The drops contract, also the CIS-4 ticket registry. Rust, MPL-2.0", band=True),
    Row(3, "src/lib.rs", "Drops, entries, paged draw, reservations, payments, refunds and CIS-4 in one module; no upgrade entrypoint", band=True),
    Row(3, "tests/integration/", "81 tests in 11 files, plus an ignored 100,000-entry run", band=True),
    Row(3, "SPEC.md", "The specification and its invariant list", band=True),
    Row(3, "NOTES.md", "The JSON interface and the measured energy of each call", band=True),
    Row(3, "verifiable/", "Source archives of versions 1, 2 and 3; verify-build matches the deployed module", band=True),
    Row(2, "credential-registry/", "Concordium's CIS-4 example, unchanged: the Fan Pass registry"),
    Row(1, "packages/core/src/", "Shared TypeScript, imported as @fairseat/core/<module>"),
    Row(2, "v1.ts", "Verify and Access V1, with an awaited context check before the SDK is trusted"),
    Row(2, "agentauth.ts", "Signed agent requests and host-bound seller proofs"),
    Row(2, "x402.ts", "Payment gate, facilitator journal, payments read back from the node"),
    Row(2, "draw.ts", "Entries hash, seed and ranking, shared by the services and the scripts"),
    Row(2, "refunds.ts", "Refunds owed, found from chain data only"),
    Row(1, "services/", "Each in its own container with its own data volume"),
    Row(2, "facilitator/", "x402 facilitator: sponsors fees, journals every hash (7100, internal)"),
    Row(2, "attestor/", "V1 proof, mandate consent and Fan Pass issue (7101)"),
    Row(2, "box-office/", "The seller agent; runs again as the last-call seller (7102, 7104)"),
    Row(2, "draw/", "Holds the draw secrets, reveals after the close, ranks in pages (7103)"),
    Row(1, "agents/fan-agent/", "The fan's agent as an MCP server, with SKILL.md for the host"),
    Row(1, "apps/web/", "Landing page and dashboard; drop pages read the chain in the browser"),
    Row(1, "apps/site/", "Static Agent Cards and credential metadata"),
    Row(1, "tools/web3id-issuer/", "Rust CLI that signs Web3 ID commitments, which the TS SDK cannot"),
    Row(1, "scripts/", ""),
    Row(2, "verify.ts", "pnpm verify: tests, contract build, agents, every draw and payment, no keys"),
    Row(2, "e2e/", "core-flow, edge-paths and last-call on testnet through the MCP agents"),
    Row(2, "recompute-draw.ts", "The five draw checks for any drop"),
    Row(2, "reconcile.ts", "Every ticket against exactly one matching payment"),
    Row(1, "deploy/", "Dockerfile and Compose for the VM, behind Caddy"),
    Row(1, "docs/threat-model.md", "Attacks, answers, the keys each service holds, limits"),
]


class Tree(Figure):
    INDENT, STUB, NAME_GAP, ROW_GAP = 16, 8, 20, 6

    def __init__(self, palette, rows: list[Row]):
        super().__init__(palette, "The repository", "Every file that matters, with what it does. The drops contract is the part to review first.")
        self.rows = rows
        self.card = (px(PAD), self.header_height(), self.W - px(PAD))
        self.left = self.card[0] + px(18)
        self.note_x = max(self.name_x(r.depth) + int(tl(r.name, self.name_font(r))) for r in rows) + px(self.NAME_GAP)
        self.note_w = self.card[2] - px(18) - self.note_x
        self.plan = []
        y = self.card[1] + px(14)
        for row in rows:
            notes = wrap(row.note, F_NOTE(), self.note_w)
            h = max(line_height(F_MONO()), len(notes) * line_height(F_NOTE()))
            self.plan.append((row, y, notes, h))
            y += h + px(self.ROW_GAP)
        self.card_bottom = y - px(self.ROW_GAP) + px(14)
        self.height = self.card_bottom + px(PAD)

    def name_font(self, row: Row):
        return font("mono", 9, 700) if row.is_dir else F_MONO()

    def name_x(self, depth: int) -> int:
        return self.left + px(self.INDENT) * depth + (px(4) if depth else 0)

    def render(self) -> Image.Image:
        p = self.p
        image, draw = self.canvas(self.height)
        self.draw_header(image, draw)
        draw.rounded_rectangle((self.card[0], self.card[1], self.card[2], self.card_bottom), radius=px(12), fill=p.surface, outline=p.border, width=SCALE)
        # Bands first: contiguous highlighted rows share one rounded band.
        run = []
        for entry in self.plan + [(Row(0, "", ""), 0, [], 0)]:
            if entry[0].band:
                run.append(entry)
            elif run:
                top, bottom = run[0][1] - px(4), run[-1][1] + run[-1][3] + px(4)
                draw.rounded_rectangle((self.card[0] + px(8), top, self.card[2] - px(8), bottom), radius=px(6), fill=p.band)
                run = []
        centre = lambda y: y + line_height(F_MONO()) // 2  # noqa: E731
        for i, (row, y, _, _) in enumerate(self.plan):
            if row.depth == 0:
                continue
            parent = next(self.plan[j] for j in range(i - 1, -1, -1) if self.plan[j][0].depth == row.depth - 1)
            xv = self.left + px(self.INDENT) * (row.depth - 1) + px(5)
            draw.line([(xv, centre(parent[1]) + px(8)), (xv, centre(y))], fill=p.border_strong, width=SCALE)
            draw.line([(xv, centre(y)), (self.name_x(row.depth) - px(4), centre(y))], fill=p.border_strong, width=SCALE)
        for row, y, notes, _ in self.plan:
            put(draw, self.name_x(row.depth), y, row.name, self.name_font(row), p.accent_text if row.is_dir else p.text)
            ny = y + (line_height(F_MONO()) - line_height(F_NOTE())) // 2
            for line in notes:
                put(draw, self.note_x, ny, line, F_NOTE(), p.text_secondary)
                ny += line_height(F_NOTE())
        return self.finish(image)


def tree(p: Palette) -> Image.Image:
    return Tree(p, TREE).render()


# ---------------------------------------------------------------- hero


TAGLINE = "Fair ticket drops for fans and their AI agents, without scalpers"
DOORS = 9


def hero(p: Palette) -> Image.Image:
    """Mark and wordmark centred on their ink, the tagline, and a row of doorways with one way in."""
    width, height, inset = px(FIGURE_WIDTH), px(236), px(2)
    word = "Fairseat"
    f_word, f_tag = font("serif", 70), font("sans", 14)
    word_box = PROBE.textbbox((0, 0), word, font=f_word)
    glyphs_ok(word + TAGLINE, f_word)
    glyphs_ok(TAGLINE, f_tag)
    word_ink = word_box[3] - word_box[1]
    # The bare mark's artwork is about 85% of its square; size it so the arch stands a little taller than the word.
    mark = mark_image(round(word_ink * 1.18 / 0.85), p.mark_a, p.mark_b)
    art = mark.getchannel("A").getbbox()
    art_w, art_h = art[2] - art[0], art[3] - art[1]
    tag_box = PROBE.textbbox((0, 0), TAGLINE, font=f_tag)
    door = mark_image(px(22), p.accent, p.steel)
    door_art = door.getchannel("A").getbbox()
    empty = mark_image(px(22), p.border_strong, None)
    door_w, door_h = door_art[2] - door_art[0], door_art[3] - door_art[1]
    gap, tag_gap, row_gap, door_gap = px(22), px(18), px(20), px(12)
    block_h = art_h + tag_gap + (tag_box[3] - tag_box[1]) + row_gap + door_h
    art_y = inset + (height - 2 * inset - block_h) // 2
    block_w = art_w + gap + (word_box[2] - word_box[0])
    art_x = (width - block_w) // 2

    card = (inset, inset, width - inset - 1, height - inset - 1)
    top, bottom = parse_hex(p.surface), parse_hex(p.page)
    gradient = Image.new("RGBA", (width, height))
    g = ImageDraw.Draw(gradient)
    for row in range(height):
        t = row / max(1, height - 1)
        g.line([(0, row), (width, row)], fill=tuple(int(top[c] + (bottom[c] - top[c]) * t) for c in range(3)) + (255,))
    mask = Image.new("L", (width, height), 0)
    ImageDraw.Draw(mask).rounded_rectangle(card, radius=px(22), fill=255)
    image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    image.paste(gradient, (0, 0), mask)
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle(card, radius=px(22), outline=p.border_strong, width=SCALE)

    image.alpha_composite(mark, (art_x - art[0], art_y - art[1]))
    word_x = art_x + art_w + gap - word_box[0]
    word_y = art_y + art_h // 2 - (word_box[1] + word_box[3]) // 2
    draw.text((word_x, word_y), word, font=f_word, fill=p.text)
    tag_y = art_y + art_h + tag_gap - tag_box[1]
    draw.text(((width - (tag_box[2] - tag_box[0])) // 2 - tag_box[0], tag_y), TAGLINE, font=f_tag, fill=p.text_muted)
    row_y = art_y + art_h + tag_gap + (tag_box[3] - tag_box[1]) + row_gap
    row_w = DOORS * door_w + (DOORS - 1) * door_gap
    x = (width - row_w) // 2
    for i in range(DOORS):
        source = door if i == DOORS // 2 else empty
        image.alpha_composite(source, (x - door_art[0], row_y - door_art[1]))
        x += door_w + door_gap
    return image.resize((width // SCALE, height // SCALE), Image.LANCZOS)


# ---------------------------------------------------------------- main


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="report what would change, write nothing")
    args = parser.parse_args()
    for label, path in [("tokens", BASE_CSS), ("logo", LOGO_TSX), *FONTS.items()]:
        if not Path(path).is_file():
            print(f"ERROR: the {label} file is missing at {path}. Run pnpm install first.")
            return 2
    light, dark = palettes()
    problems = audit(dark) + audit(light)
    if problems:
        print("\nContrast below AA, nothing written:\n  " + "\n  ".join(problems))
        return 1
    images = {
        "hero-dark.png": hero(dark),
        "hero-light.png": hero(light),
        "pipeline.png": pipeline(light),
        "handshake.png": handshake(light),
        "draw.png": draw_figure(light),
        "repository.png": repository(light),
        "tree.png": tree(light),
    }
    if MISSING:
        print("\nGlyphs missing from the latin font subsets, nothing written: " + ", ".join(f"{k} {c!r} (U+{ord(c):04X})" for k, c in sorted(MISSING)))
        return 1
    changed = 0
    for name, image in images.items():
        path = OUT / name
        same = path.is_file() and (lambda old: old.size == image.size and old.mode == image.mode and old.tobytes() == image.tobytes())(Image.open(path))
        changed += not same
        print(f"  {'unchanged' if same else 'changed  '}  {name:16} {image.width} x {image.height}")
        if not args.check and not same:
            OUT.mkdir(parents=True, exist_ok=True)
            image.save(path, optimize=True)
    print(f"\n{changed} of {len(images)} images {'would change' if args.check else 'written'}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

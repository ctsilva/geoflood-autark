# Draws the two-architecture diagram for the GeoFlood in Autark deck as a standalone SVG.
import sys
from html import escape

W, H = 1720, 720
COLS = {'gfs': 70, 'autk': 930}          # left edge of each column's boxes
BW, BH, GAP, TOP = 720, 78, 34, 92       # box width, height, vertical gap, first row y
FONT = "'Source Sans Pro', 'Source Sans 3', 'Helvetica Neue', Helvetica, Arial, sans-serif"

STYLE = {
    'neutral': ('#f4f4f6', '#8a8a96', '#212121'),
    'gfs':     ('#fdeedd', '#d9822b', '#5a3205'),   # where GeoFlood Studio does the work
    'autk':    ('#efe3f9', '#57068c', '#3a0560'),   # where Autark does the work
}

# Each row: (gfs box, autk box, label on the arrow into the next row: (gfs, autk))
ROWS = [
    (('Model outputs (GeoTIFF)', 'HEC-RAS 2D · PRIMo · SWE models', 'neutral'),
     ('Model outputs (GeoTIFF)', 'open-data local-inertial model, or any solver', 'neutral'),
     ('', '')),
    (('Preprocessing: apply color maps', 'colors are fixed here', 'gfs'),
     ('Preprocessing: no colors', 'depth · velocity · class kept as numbers', 'autk'),
     ('', '')),
    (('Colored COGs', 'RGB images of each layer', 'neutral'),
     ('One COG per scenario', 'three float bands, NaN where dry', 'neutral'),
     ('', '')),
    (('TiTiler tile server', 'a server process that cuts image tiles', 'gfs'),
     ('Static files', 'S3, GitHub Pages, any web server', 'neutral'),
     ('image tiles', 'HTTP range requests: raw values')),
    (('CesiumJS + React (WebGL)', 'draws the image tiles over the 3D city', 'neutral'),
     ('autk-map (WebGPU)', 'colors the values on the GPU; a click reads them', 'autk'),
     ('', '')),
]
CONTEXT = ('Cesium Ion terrain, imagery and OSM Buildings', 'AWS terrain, Esri imagery, OSM footprints extruded by autk-map')

out = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" font-family="{FONT}">',
       '<defs>',
       '<marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="9" markerHeight="9" orient="auto-start-reverse">'
       '<path d="M0,0 L10,5 L0,10 z" fill="#6d6d6d"/></marker>',
       '</defs>']

def text(x, y, s, size, color, weight='normal', anchor='middle', style='normal'):
    out.append(f'<text x="{x}" y="{y}" font-size="{size}" fill="{color}" font-weight="{weight}" '
               f'text-anchor="{anchor}" font-style="{style}">{escape(s)}</text>')

def box(x, y, title, sub, kind, w=BW, h=BH):
    fill, stroke, ink = STYLE[kind]
    out.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="12" fill="{fill}" stroke="{stroke}" stroke-width="2.5"/>')
    text(x + w / 2, y + 34, title, 29, ink, 'bold')
    text(x + w / 2, y + 63, sub, 22, '#555560')

def arrow(x, y1, y2, label):
    out.append(f'<line x1="{x}" y1="{y1}" x2="{x}" y2="{y2 - 2}" stroke="#6d6d6d" stroke-width="2.5" marker-end="url(#arrow)"/>')
    if label:
        text(x + 14, (y1 + y2) / 2 + 7, label, 21, '#6d6d6d', anchor='start', style='italic')

# Column headings
for key, label, color in (('gfs', 'GeoFlood Studio', '#b5651d'), ('autk', 'GeoFlood in Autark', '#57068c')):
    text(COLS[key] + BW / 2, 52, label, 38, color, 'bold')

# Rows and arrows
for i, (g, a, labels) in enumerate(ROWS):
    y = TOP + i * (BH + GAP)
    box(COLS['gfs'], y, *g)
    box(COLS['autk'], y, *a)
    if i + 1 < len(ROWS):
        for key, lab in zip(('gfs', 'autk'), labels):
            arrow(COLS[key] + BW / 2, y + BH, y + BH + GAP, lab)

# Context layers feeding the last row, as a dashed strip underneath
y = TOP + len(ROWS) * (BH + GAP) - GAP + 26
for key, s in zip(('gfs', 'autk'), CONTEXT):
    x = COLS[key]
    out.append(f'<rect x="{x}" y="{y}" width="{BW}" height="46" rx="10" fill="#ffffff" stroke="#b0b0b8" stroke-width="2" stroke-dasharray="7 6"/>')
    text(x + BW / 2, y + 31, '+ ' + s, 21, '#6d6d6d')
    out.append(f'<line x1="{x + BW / 2}" y1="{y}" x2="{x + BW / 2}" y2="{y - 22}" stroke="#b0b0b8" stroke-width="2" marker-end="url(#arrow)"/>')

# Divider between the columns
out.append(f'<line x1="{W / 2}" y1="20" x2="{W / 2}" y2="{H - 20}" stroke="#e0e0e6" stroke-width="2"/>')
out.append('</svg>')
open(sys.argv[1], 'w').write('\n'.join(out))

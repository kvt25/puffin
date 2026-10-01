"""Write media/icon.png (128x128 PNG) from media/icon-1024.png.

Requires Pillow: python3 -m pip install Pillow
"""
from pathlib import Path

from PIL import Image

root = Path(__file__).resolve().parents[1]
src = root / "media" / "icon-1024.png"
dest = root / "media" / "icon.png"
image = Image.open(src).convert("RGBA")
icon = image.resize((128, 128), Image.Resampling.LANCZOS)
icon.save(dest, "PNG", optimize=True)
print(f"wrote {dest} ({icon.size[0]}x{icon.size[1]})")

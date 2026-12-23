"""
Build one self-contained HTML file from this folder.

Usage:   python tools/build_single_file.py
Output:  Recycling counter.html

It needs internet like the folder version (the AI runs at Groq), and uses
the connection in js/config.js. Don't put a file with a key in it online.
"""
import pathlib

root = pathlib.Path(__file__).resolve().parent.parent
html = (root / "index.html").read_text(encoding="utf-8")

def script(text):
    return "<script>\n" + text.replace("</script", "<\\/script") + "\n</script>"

css = (root / "css/style.css").read_text(encoding="utf-8")
html = html.replace('<link rel="stylesheet" href="css/style.css">', "<style>\n" + css + "</style>")

for src in ["js/learning.js", "js/shared-learning.js", "js/ai-detector.js", "js/config.js", "js/app.js", "js/people-counter.js"]:
    tag = f'<script src="{src}"></script>'
    assert html.count(tag) == 1, tag
    html = html.replace(tag, script((root / src).read_text(encoding="utf-8")))

out = root / "Recycling counter.html"
out.write_text(html, encoding="utf-8")
print(f"Wrote {out.name} ({out.stat().st_size / 1e3:.0f} kB)")

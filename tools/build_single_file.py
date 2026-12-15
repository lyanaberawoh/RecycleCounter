"""
Build one self-contained HTML file from this folder.

The folder version (index.html + css/ + js/ + lib/ + model/) must be served
from a web server. This script copies everything into ONE file, with the
model embedded, so it can be opened by double-clicking and works offline.

Usage:   python tools/build_single_file.py
Output:  Recycling counter.html
"""
import base64, json, pathlib

root = pathlib.Path(__file__).resolve().parent.parent
html = (root / "index.html").read_text(encoding="utf-8")

def script(text):
    # a "</script" inside a library would end the tag early, so escape it
    return "<script>\n" + text.replace("</script", "<\\/script") + "\n</script>"

css = (root / "css/style.css").read_text(encoding="utf-8")
html = html.replace('<link rel="stylesheet" href="css/style.css">', "<style>\n" + css + "</style>")

model = {
    "modelJson": json.loads((root / "model/model.json").read_text()),
    "metadataJson": json.loads((root / "model/metadata.json").read_text()),
    "weightsBase64": base64.b64encode((root / "model/weights.bin").read_bytes()).decode(),
}

for src in ["lib/tf.min.js", "lib/teachablemachine-image.min.js", "js/detector.js", "js/learning.js", "js/ai-detector.js", "js/config.js", "js/app.js"]:
    tag = f'<script src="{src}"></script>'
    assert html.count(tag) == 1, tag
    inline = script((root / src).read_text(encoding="utf-8"))
    if src == "js/detector.js":  # the embedded model goes just before the app code
        inline = "<script>window.EMBEDDED_MODEL = " + json.dumps(model) + ";</script>\n" + inline
    html = html.replace(tag, inline)

out = root / "Recycling counter.html"
out.write_text(html, encoding="utf-8")
print(f"Wrote {out.name} ({out.stat().st_size / 1e6:.1f} MB)")

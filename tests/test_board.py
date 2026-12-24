"""Drives the board in a real browser (Chromium through Playwright) and checks every tool.

    pip install playwright && python -m playwright install chromium
    python tests/test_board.py            # add --shots to save screenshots in tests/shots/

Exits with status 1 if anything fails. CI runs it on every push.
"""
import os
import pathlib
import sys

from playwright.sync_api import sync_playwright

WEB = pathlib.Path(__file__).resolve().parent.parent / "web" / "index.html"
SHOTS = "--shots" in sys.argv
failures = []


def check(name, cond, detail=""):
    print(("ok    " if cond else "FAIL  ") + name + ("" if cond else f"  ({detail})"), flush=True)
    if not cond:
        failures.append(name)


def shot(page, name):
    if SHOTS:
        os.makedirs(WEB.parent.parent / "tests" / "shots", exist_ok=True)
        page.screenshot(path=str(WEB.parent.parent / "tests" / "shots" / f"{name}.png"))


def els(page):
    return page.evaluate("JSON.parse(slate.serialize()).elements")


def stroke(page, pts, steps=6):
    page.mouse.move(*pts[0])
    page.mouse.down()
    for p in pts[1:]:
        page.mouse.move(*p, steps=steps)
    page.mouse.up()


with sync_playwright() as pw:
    browser = pw.chromium.launch()
    ctx = browser.new_context(viewport={"width": 1280, "height": 800}, device_scale_factor=2)
    ctx.grant_permissions(["clipboard-read", "clipboard-write"])
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(WEB.as_uri())
    page.wait_for_function("window.slate")
    page.evaluate("localStorage.clear()")
    page.reload()
    page.wait_for_function("window.slate")

    # pen
    stroke(page, [(300, 300), (360, 260), (420, 330), (480, 280)])
    e = els(page)
    check("pen draws a stroke", len(e) == 1 and e[0]["type"] == "stroke" and len(e[0]["points"]) > 5, e)

    # highlighter with another color
    page.keyboard.press("i")
    page.locator(".swatch").nth(2).click()
    stroke(page, [(300, 380), (500, 380)])
    e = els(page)
    check("highlighter draws see-through ink", e[-1]["tool"] == "marker" and e[-1]["color"] == "#7cc4ff", e[-1])

    # shapes
    page.keyboard.press("r")
    stroke(page, [(600, 250), (760, 360)])
    page.keyboard.press("o")
    page.keyboard.press("f")
    stroke(page, [(800, 250), (940, 360)])
    page.keyboard.press("a")
    stroke(page, [(600, 420), (760, 480)])
    page.keyboard.press("l")
    page.keyboard.down("Shift")
    stroke(page, [(800, 420), (950, 433)])
    page.keyboard.up("Shift")
    e = els(page)
    types = [x["type"] for x in e]
    check("rectangle, ellipse, arrow, line", types[-4:] == ["rect", "ellipse", "arrow", "line"], types)
    check("fill applies to new shapes", e[-3].get("fill") is True, e[-3])
    check("shift keeps a line straight", abs(e[-1]["y2"] - e[-1]["y1"]) < 0.5, e[-1])

    # text and sticky note
    page.keyboard.press("t")
    page.mouse.click(320, 560)
    page.keyboard.type("Hello board")
    page.keyboard.press("Escape")
    page.keyboard.press("n")
    page.mouse.click(700, 600)
    page.keyboard.type("Buy milk and finish the lab report")
    page.locator(".tool[data-tool=pen]").click()  # clicking a button closes the note too
    page.keyboard.press("v")
    e = els(page)
    check("text box", any(x["type"] == "text" and x["text"] == "Hello board" for x in e), [x for x in e if x["type"] == "text"])
    check("sticky note", any(x["type"] == "note" and x["text"] == "Buy milk and finish the lab report" for x in e), [x for x in e if x["type"] == "note"])
    check("keys after a note go to the board", page.evaluate("slate.state().tool") == "select")
    shot(page, "1-drawing")

    # empty text disappears
    n = len(els(page))
    page.keyboard.press("t")
    page.mouse.click(1000, 150)
    page.keyboard.press("Escape")
    check("an empty text box is not kept", len(els(page)) == n, len(els(page)))

    # undo / redo
    page.keyboard.press("Meta+z" if sys.platform == "darwin" else "Control+z")
    check("undo", len(els(page)) == n - 1, len(els(page)))
    page.keyboard.press("Meta+Shift+z" if sys.platform == "darwin" else "Control+Shift+z")
    check("redo", len(els(page)) == n, len(els(page)))

    mod = "Meta" if sys.platform == "darwin" else "Control"

    # select and move the rectangle
    page.keyboard.press("v")
    rect = next(x for x in els(page) if x["type"] == "rect")
    page.mouse.move(600, 300)
    page.mouse.down()
    page.mouse.move(650, 340, steps=5)
    page.mouse.up()
    moved = next(x for x in els(page) if x["id"] == rect["id"])
    check("select and drag moves it", abs(moved["x"] - rect["x"] - 50) < 1 and abs(moved["y"] - rect["y"] - 40) < 1, (rect, moved))

    # scale with the corner handle
    st = page.evaluate("slate.state()")
    check("clicked thing is selected", st["selected"] == [rect["id"]], st)
    b = moved
    hx, hy = b["x"] + b["w"] + 640 + 2 + 4, b["y"] + b["h"] + 400 + 2 + 4  # world -> screen (view starts centered)
    page.mouse.move(hx, hy)
    page.mouse.down()
    page.mouse.move(hx + 80, hy + 55, steps=5)
    page.mouse.up()
    scaled = next(x for x in els(page) if x["id"] == rect["id"])
    check("corner handle resizes", scaled["w"] > b["w"] * 1.2, (b["w"], scaled["w"]))

    # recolor the selection
    page.locator(".swatch").nth(3).click()
    recolored = next(x for x in els(page) if x["id"] == rect["id"])
    check("color applies to the selection", recolored["color"] == "#30a46c", recolored["color"])

    # copy, paste, duplicate, delete
    n = len(els(page))
    page.keyboard.press(f"{mod}+c")
    page.keyboard.press(f"{mod}+v")
    check("copy and paste", len(els(page)) == n + 1, len(els(page)))
    page.keyboard.press(f"{mod}+d")
    check("duplicate", len(els(page)) == n + 2, len(els(page)))
    page.keyboard.press("Backspace")
    check("delete", len(els(page)) == n + 1, len(els(page)))
    page.keyboard.press(f"{mod}+v")  # the pasted copy is selected
    page.keyboard.press(f"{mod}+x")
    check("cut", len(els(page)) == n + 1, len(els(page)))
    page.keyboard.press(f"{mod}+v")
    check("paste after cut", len(els(page)) == n + 2, len(els(page)))

    # select all with a box, then alt-drag to copy
    page.keyboard.press("Escape")
    page.keyboard.press("v")
    page.mouse.move(250, 200)
    page.mouse.down()
    page.mouse.move(520, 420, steps=5)
    page.mouse.up()
    st = page.evaluate("slate.state()")
    picked = [x["type"] + ("/" + x.get("tool", "") if x["type"] == "stroke" else "") for x in els(page) if x["id"] in st["selected"]]
    check("drag a box to select several", {"stroke/pen", "stroke/marker"} <= set(picked) and "note" not in picked, picked)

    # eraser
    n = len(els(page))
    page.keyboard.press("e")
    stroke(page, [(360, 230), (360, 300), (430, 310)])
    check("eraser removes what it touches", len(els(page)) == n - 1, len(els(page)))

    # ink eraser: cut a stroke in two
    page.keyboard.press("p")
    stroke(page, [(150, 700), (550, 700)], steps=20)
    n = len(els(page))
    page.keyboard.press("e")
    page.keyboard.press("e")  # switch to the ink eraser
    check("pressing E again switches to the ink eraser", page.locator(".mode.on").inner_text() == "Ink")
    stroke(page, [(350, 660), (350, 740)])
    e = els(page)
    pieces = [x for x in e[n - 1:] if x["type"] == "stroke"]
    check("ink eraser splits a stroke in two", len(e) == n + 1 and len(pieces) == 2, [len(e), n, len(pieces)])
    check("the gap is where the eraser went", all(max(p[0] for p in x["points"]) < 330 or min(p[0] for p in x["points"]) > 370 for x in pieces),
          [(min(p[0] for p in x["points"]), max(p[0] for p in x["points"])) for x in pieces])
    page.keyboard.press(f"{mod}+z")
    check("undo brings the whole stroke back", len(els(page)) == n, len(els(page)))
    page.keyboard.press("e")  # back to the object eraser

    # table: pick 3 x 4 in the picker, drag it out, type in the cells
    page.keyboard.press("Escape")
    page.locator('.tool[data-tool="table"]').click()
    check("table picker opens", page.locator("#tablePicker").is_visible())
    page.locator('#pickerGrid b[data-r="3"][data-c="4"]').hover()
    check("picker shows the size under the mouse", page.locator("#pickerLabel").inner_text() == "3 × 4")
    page.locator('#pickerGrid b[data-r="3"][data-c="4"]').click()
    check("picker closes after a pick", not page.locator("#tablePicker").is_visible())
    n = len(els(page))
    stroke(page, [(700, 120), (1100, 300)], steps=10)
    page.keyboard.type("Name")
    page.keyboard.press("Tab")
    page.keyboard.type("Score")
    page.keyboard.press("Escape")
    t = [x for x in els(page) if x["type"] == "table"]
    check("table is drawn with the picked size", len(t) == 1 and t[0]["rows"] == 3 and t[0]["cols"] == 4 and abs(t[0]["w"] - 400) < 1, t)
    check("typing fills the cells, Tab moves to the next", t and t[0]["cells"] == {"0,0": "Name", "0,1": "Score"}, t and t[0]["cells"])
    # double-click a cell in row 2 to edit it
    page.mouse.dblclick(760, 200)
    page.keyboard.type("Ann")
    page.keyboard.press("Escape")
    t = [x for x in els(page) if x["type"] == "table"][0]
    check("double-click edits that cell", t["cells"].get("1,0") == "Ann", t["cells"])
    shot(page, "4-table")

    # zoom and pan
    z0 = page.evaluate("slate.state().view.z")
    page.keyboard.press(f"{mod}+=")
    check("zoom in", page.evaluate("slate.state().view.z") > z0)
    page.mouse.move(640, 400)
    page.mouse.wheel(0, 200)
    check("scroll moves the board", page.evaluate("slate.state().view.y") != 0)
    page.keyboard.press(f"{mod}+1")
    shot(page, "2-fit")

    # background
    page.keyboard.press(f"{mod}+'")
    check("background switches", page.locator("#bgBtn").inner_text() == "Grid")

    # save and open again
    data = page.evaluate("slate.serialize()")
    import base64
    b64 = base64.b64encode(data.encode()).decode()
    page.reload()
    page.wait_for_function("window.slate")
    ok = page.evaluate(f"slate.open('{b64}', 'test.slate')")
    check("a saved board opens again", ok and len(els(page)) == len(__import__("json").loads(data)["elements"]))

    # pictures
    png = base64.b64encode(open(WEB.parent / "icon.png", "rb").read()).decode()
    page.evaluate(f"(() => {{ const dt = new DataTransfer(); const b = Uint8Array.from(atob('{png}'), c => c.charCodeAt(0));"
                  "dt.items.add(new File([b], 'x.png', {type: 'image/png'}));"
                  "document.dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt})); })()")
    page.wait_for_function("JSON.parse(slate.serialize()).elements.some(e => e.type === 'image')", timeout=5000)
    check("pasting a picture", True)

    page.keyboard.press(f"{mod}+/")
    check("shortcut guide opens", page.locator("#help").is_visible())
    shot(page, "3-help")
    page.keyboard.press("Escape")

    check("no errors in the page", not errors, errors)
    browser.close()

print()
if failures:
    print(f"{len(failures)} failed: " + ", ".join(failures))
    sys.exit(1)
print("all passed")

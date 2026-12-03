# Slate

A whiteboard app for the Mac. The board goes on forever in every direction, and you can draw, write, add tables, sticky notes and pictures. Boards save themselves, on your Mac or in your Google Drive.

I wanted something like Microsoft Whiteboard that opens fast on my Mac, so I made one.

![Slate](docs/screenshot.png)

## Install

Needs macOS 11 or later (Apple Silicon or Intel).

1. Download `Slate.dmg` from [Releases](../../releases), open it and drag Slate into Applications.
2. The app isn't notarized by Apple, so macOS will block it. Run this once in Terminal:

   ```bash
   xattr -dr com.apple.quarantine /Applications/Slate.app
   ```

3. Open Slate.

To check that the dmg really came from this repo's build: `gh attestation verify Slate.dmg --repo minhhoang2007/slate`.

## Your boards

![The home screen](docs/home.png)

Slate opens on a home screen with all your boards, newest first, with a small picture of each. Click one to open it, or click **New board**. ⇧⌘H brings the home screen back.

There is no Save button to remember. A new board gets its file the moment you draw something, and every change after that is saved a second later.

Pick where new boards go at the top of the home screen:

- **This Mac**: `.slate` files in Documents › Slate.
- **iCloud Drive**: if your Mac uses iCloud Drive, nothing to set up. Boards show up on every Mac signed in with your Apple ID.
- **Google Drive**: click **Sign in with Google**, and the boards in your Drive appear on the home screen on any Mac you sign in on. Slate can only see the files it made, nothing else in your Drive.

A board can be moved to Google Drive later with File › Move to Google Drive. If the internet drops, your changes are kept and sent with the next change.

File › Rename changes a board's name, File › Export as Picture saves the whole board as a PNG. You can open `.slate` files from anywhere with ⌘O or a double-click in Finder.

## Tools

| Tool | Key | Notes |
|---|---|---|
| Select | V | Click, Shift-click or drag a box. Drag the corner square to resize, Option-drag to copy. |
| Hand | H | Or hold Space, or scroll with two fingers. Pinch to zoom. |
| Pen | P | Follows pressure with an Apple Pencil (Sidecar) or a tablet. |
| Highlighter | I | |
| Eraser | E | Two modes, press E again to switch: **Object** removes whole things, **Ink** rubs out only the part of a stroke under it. |
| Line, arrow | L, A | Shift for 45 degree steps. |
| Rectangle, ellipse | R, O | Shift for a square or circle, F to fill. |
| Table | G | Pick the number of rows and columns, then drag it out. Shift keeps the cells square. Type in a cell, Tab moves to the next one, double-click a cell to edit it later. |
| Text | T | Click and type, Esc or click away when done. |
| Sticky note | N | |

Pictures can be pasted, dropped on the board, or added with the picture button. Picking a color or size while something is selected changes it.

Other shortcuts: ⌘Z / ⇧⌘Z undo and redo, ⌘C ⌘X ⌘V (works between boards too), ⌘D duplicate, Delete, ⌘A select all, ⌘= and ⌘- zoom, ⌘0 for 100%, ⌘1 to fit everything, ⌘' to switch between dots, grid and plain. ⌘/ shows them all in the app.

## Build it yourself

```bash
./build.sh           # build and install into /Applications
./build.sh --dist    # build build/Slate.dmg
```

You need Xcode or the Command Line Tools (`xcode-select --install`).

The drawing part is a plain web page in `web/` inside a small Swift app (`macos/`). Opening `web/index.html` in a browser works too; the board is kept in the browser then.

Google sign-in needs the app's Google client ID, which the release build gets from the repository secrets. A build without it works the same, minus the Google button ([docs/google-setup.md](docs/google-setup.md)).

### Tests

`tests/test_board.py` uses Playwright to go through every tool in Chromium. CI runs it on each push and builds the dmg. Pushing a `v*` tag makes a release.

## License

MIT

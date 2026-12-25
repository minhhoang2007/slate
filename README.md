# Slate

Slate is a whiteboard for the Mac with an endless canvas. Draw, write, and add tables, sticky notes and pictures. Boards save themselves, either on your Mac or in Google Drive.

![Slate](docs/screenshot.png)

## Install

You need macOS 11 or later. Download `Slate.dmg` from [Releases](../../releases) and drag Slate into Applications. The app isn't notarized by Apple, so run this once in Terminal before opening it:

```bash
xattr -dr com.apple.quarantine /Applications/Slate.app
```

To verify the download, run `gh attestation verify Slate.dmg --repo minhhoang2007/slate`.

## Build

You need Xcode or the Command Line Tools.

```bash
./build.sh
```

Signing in to Google Drive needs a client ID of your own. The steps are in [docs/google-setup.md](docs/google-setup.md).

## License

MIT

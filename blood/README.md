# Verbal in Blood

First window of the Verbal port to the Blood language (<https://blood-lang.org>).
It opens a Verbal project database (`project.db`), reads the newest transcript,
and shows the project name and the transcript words in a native window.

The project follows the most recent Blood release. There is no version pin.
`scripts/install_blood.sh` installs the latest release and records the exact
version it installed in the install log, so a failure can be traced to a
Blood update.

## Layout

- `main.blood` — the window: entry point, draw, message handling.
- `words.blood` — reads the project name and newest transcript from a Verbal database.
- `words_tests.blood` — tests for the database read, time formatting, and drawing.
- `sample/project.db` — a small sample project (regenerate with `python3 scripts/make_sample_db.py`).
- `scripts/install_blood.sh` — installs the latest Blood release into a directory.

## Requirements

- Linux x86-64: Clang 19+, a Vulkan driver, `wgpu-native` v29, and the
  Wayland/XCB/xkbcommon/FreeType/HarfBuzz/Fontconfig development files.
  See `NOTES.md` for a root-free setup.
- macOS 15+ on Apple Silicon: Xcode Command Line Tools only.

## Build and run (macOS, or a Linux box with the packages above)

```sh
scripts/install_blood.sh "$HOME/.local/blood-current"
export PATH="$HOME/.local/blood-current:$PATH"
blood test
blood build verbal.main -o build/verbal-blood
./build/verbal-blood sample/project.db            # opens the window
```

## Run without a display (Linux or macOS)

```sh
./build/verbal-blood sample/project.db --headless-render build/shot.png --frames 2
```

## Which Blood version ran

`install_blood.sh` prints the version and appends a dated line
(version plus archive SHA-256) to `blood-version.txt` next to the install
directory. The CI workflow prints the same line in its output and summary.

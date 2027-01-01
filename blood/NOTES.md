# Blood for Verbal's outside needs

Verbal today: TypeScript, vinext, React, FFmpeg subprocesses, SQLite
(`project.db`), an ONNX speech model, whisper transcription, Remotion motion
graphics, a browser UI, packaged for macOS. What Blood offers for each, with
evidence, and what is missing. Checked against Blood 0.0.30
(2027-01-01, `blood 0.0.30 (#b47e811c)`).

## Native window (was: browser UI)

Blood has a native UI (`pkg/ui`) with windows, layout, text, controls and
animation on macOS, Linux and Windows. Evidence: this spike's window renders
the sample transcript words, headless PNG in `build/shot.png` (Linux,
wgpu-native Vulkan). Browser hosting exists as `pkg/ui.web` (WASM); the drum
machine on blood-lang.org runs the same app code on web, macOS and Linux.

Missing for Verbal: a browser is not needed after the port; the native UI is
the target. The media spike proves video playback and live preview in the
native window with `v.image` and `Window.upload_image`/`replace_image`
(320x180 at 30 fps, and a 160x90 preview stream); external texture slots exist
for GPU decoding later (`ui.CAP_EXTERNAL_TEX`).

## SQLite (the existing project.db)

Covered. `bsqlite` is a SQLite implementation in Blood; `sql.sqlite` adds a
query layer (`sql.query_as<T>`, `sql.exec`, transactions). Evidence: this
spike reads a real Verbal `project.db` (tables from
`packages/core/src/project-db.ts`) and lists the newest transcript words;
tests cover it. Reading the full Verbal schema and migrating existing project
files is port work, not a missing capability.

## FFmpeg as a subprocess

Spawning processes is covered: `std.sys.Process.run` runs a command and
returns its output (`std.sys.command`, exit status, stdout/stderr). Evidence:
`blood guide std` signature card. There is no first-party FFmpeg binding
(`blood pkg search ffmpeg` finds none), so the port keeps driving the
`ffmpeg`/`ffprobe` binaries as subprocesses, as Verbal does now. The argv-array
safety rule from Verbal (no shell strings) maps directly to `std.sys.command`
argument lists.

Smallest reproduction of one found Blood 0.0.30 behaviour (Linux, 2027-01-01):
`std.sys.run_bytes(std.sys.argv_command(["ls", "/tmp"]), n)` and
`std.sys.Process.run(...)` answer exit code 0 with empty stdout, while
`std.sys.spawn_io(...)` + `std.sys.IoChild.read_stdout_some` streams the same
child's stdout correctly. Any Blood caller that needs a child's bytes should
stream with `spawn_io` for now.

## ONNX speech model and whisper

Partial. Blood's FFI can link prebuilt native libraries (`Ffi.archives` with
pinned URL + SHA-256, `Ffi.links` per target, `extern service` for C symbols).
Evidence: `blood guide ffi`. There is no first-party `onnx` or `whisper`
package (`blood pkg search` finds neither). The port would link `onnxruntime`
or `whisper.cpp` through `Ffi.archives`, or keep the model in a subprocess.
This is the least proven need: no model call has been compiled yet.

## Motion graphics (was: Remotion)

Partial. `pkg/motion` covers springs, easing curves and sequences, and
`pkg/ui` has animation (`ui.Cmds.animate`, transitions, canvas). There is no
Remotion-style "render React to video" system, and no timeline/composition
engine. The Verbal preview pipeline (Remotion compositions rendered to frames,
composited by FFmpeg) needs a Blood replacement built on `pkg/ui` canvas or
an offscreen renderer. The headless PNG render in this spike
(`--headless-render`) is the seed of frame export.

## macOS packaging

Mostly covered. `blood build` emits a single native executable for
`macos-arm64` (docs/targets.md, tested in CI), plus `dylib`/`cdylib`/
`staticlib`. A `.app` bundle is then a folder with `Info.plist` and the exe;
no built-in `.app` bundler was found. Code signing and notarization use the
standard macOS tools outside Blood. The user gets
one binary, with no npm and no compiler.

## Root-free Linux setup

A Linux box without root can still build the window. Put Clang 19, the
`wgpu-native` v29 release, and the X11/Wayland/font development headers into
one private prefix, with a small `BLOOD_CC` wrapper script in `prefix/bin`
that adds `-DUI_LINUX_HAS_WGPU=1 -DUI_LINUX_HAS_TEXT=1`, the prefix
`include/`, and the prefix `lib/` (with symlinks for the system libraries).
Blood accepts `prefix/include` as a toolchain header root because the wrapper
sits in `prefix/bin`; Clang's resource headers must live inside that same
prefix (`-resource-dir prefix`). Runtime Vulkan can be any driver, including
the llvmpipe software rasterizer.

## CI schedule note

The daily cron in `.github/workflows/blood.yml` does not run while the
workflow lives only on the orphan branch `blood-spike-ci`: GitHub Actions
runs scheduled workflows from the default branch only. The schedule stays in
the file for when the workflow reaches the default branch; until then, Blood
updates are caught by the push-triggered runs and by `scripts/install_blood.sh`
always installing the latest release and recording the version.

## Media spike result (2027-01-01, Blood 0.0.30)

Design without new unknowns for the media and studio port tracks:

- **Playback:** one FFmpeg `spawn_io` child streams RGBA rawvideo frames. A
  `Playback` model keeps the stream open across frames, reopens only after a
  seek, and paces frames with a wall-clock ticker; headless runs step one
  frame per paint. Pause/resume and seek re-anchor the clock with no burst.
  Two headless captures 0.5 s apart differ and report 0.500 s and 1.000 s.
- **Audio fallback (recorded for Daniel):** macOS `afplay` plays a temporary
  WAV cut from pre-decoded PCM at the actual source second. It starts on play
  and resume, stops on pause, and restarts on seek. Linux stays video-only.
  miniaudio and CoreAudio FFI were not implemented (`blood pkg search audio`
  lists pure synthesis only). Audible output is not proven on this Linux host.
- **Capture:** argv arrays use v4l2+pulse on Linux and avfoundation on macOS,
  write a private temp file inside a chosen root, stop with `q`, and normalize
  to H.264/AAC stereo 48 kHz MP4. A 3 s fake camera (lavfi testsrc2 plus tone)
  yields a 320x180, 30 fps, 90-frame MP4 that `ffprobe` reads and the playback
  stream opens. Main has a Record/Stop recording button.
- **Preview:** a second FFmpeg child streams 160x90 RGBA frames while
  recording; the window replaces its preview image each pull. Fake preview
  frames differ, and the FakeShell draw shows the preview node. A failed
  preview open leaves recording without preview.

Hardware limits: no camera, microphone, sound device, macOS runner, or 8 GB
host was available. Open checks: audible `afplay`, real v4l2/pulse and
avfoundation capture, live device preview, and the macOS CI rerun.

**Go/no-go:** playback go for video with the `afplay` fallback recorded;
capture and preview go for argv, temp-root, normalize, and model design, with
hardware capture and preview as the open device checks. The two port tracks
can name this design.

## Spike measurements (2027-01-01, Blood 0.0.30)

Host: 12th Gen Intel Core i5-12400F, 12 cores, 31 GB RAM, llvmpipe software Vulkan; not an
8 GB-class runner and no hardware camera or audio device.

- Headless playback, 90 frames: 0.70 s CPU (0.41 user, 0.29 system), 150% CPU over 0.46 s
  wall, about 7.8 ms CPU per frame; GPU submit p50 37 us; peak RSS 322,692 KB (315 MiB).
- Decode latency median: 21.6 ms for 1 frame, 22.1 ms for 5 frames, 22.0 ms to first stream
  frame from spawn.
- Capture start latency (fake camera): first file bytes 14.4 ms after spawn; a 3 s fake
  capture completes in about 63 ms.

## Versioning note

Per owner decision (2027-01-01): the project follows the most recent Blood
release. No pin. `scripts/install_blood.sh` and the CI workflow install the
latest release each time and print and record the version that ran
(`blood-version.txt` locally, step summary in CI), so a failure can be traced
to a Blood update. Tests (`words_tests.blood`) cover the database read, the
JSON word decoding, time formatting and a real draw pass, so a breaking Blood
update fails loudly.

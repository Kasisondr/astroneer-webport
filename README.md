# ASTRONEER webport

Build and play a local, offline WebGPU version of ASTRONEER with the included UEWASM source. You supply your own Windows game installation. This repository contains the toolchain source and launcher. Game files, recompiled game code, audio, saves and SDKs stay on your machine.

## Build and play

The launcher uses Bash, Rust with Cargo, and Emscripten. The development build used Emscripten 7.0.3 on macOS. Use a browser with WebGPU, WebAssembly threads and JSPI. Testing used Chrome.

1. Install Rust and the Emscripten SDK. Set `EMSDK` to your activated SDK directory.
2. Make the Windows x64 runtime DLLs available to the local build. UEWASM looks in `SystemRoot/System32`. On macOS the launcher can also use `.toolchain/win-sdk/System32/` with your own copies of the Visual C++ and Universal CRT runtime DLLs.
3. In this checkout, run the following commands. The game directory must contain `Astro/Binaries/Win64/Astro-Win64-Shipping.exe`.

```bash
./webport tools
./webport build "/path/to/ASTRONEER"
./webport serve
```

Open [the local game](http://127.0.0.1:8080/?cachemb=256&fps=1) and click inside the game to enable sound. Use the same browser profile, host and port to keep access to your saves. The server binds to the loopback address and sends the isolation headers needed for threads. Opening the HTML file directly will not work.

The build can take a long time and needs several gigabytes of disk space. Outputs go under `.webport/build/`. Running `./webport build` with no directory uses `.webport/input/`. Keep the installation outside the checkout or under this ignored directory.

## Rendering and testing

The launcher keeps the existing low scalability preset, medium shadows, auto exposure, tonemapping and game audio. Native mode uses the browser window's physical pixel size at launch, rounded down to multiples of eight with a 3840 × 2160 limit. Reload after resizing. The FPS counter tracks game presents. Press Ctrl+Shift+F to toggle it.

| Command | Purpose |
| --- | --- |
| `./tests/check.sh` | Run synthetic shader and resource tests with a C compiler and Node.js, without game data |
| `./webport test 180` | Smoke-test a local browser build |
| `./webport coverage` | Inspect recompilation coverage |
| `./webport serve 8081` | Serve on another local port |

For a comparable benchmark, load the same saved world, let streaming settle, then measure three 10-second windows with sound enabled. The menu and loading screens have different workloads. Append `&perf=1&frametime=1` to see thread and queue timing in the browser console.

## Source and licensing

This unofficial project is independent of System Era Softworks and Epic Games. The [root licence](LICENSE) applies to the original launcher and project files. The modified [UEWASM source](uewasm/README.md) by T4ctica1 and contributors retains its [AGPLv3 licence](uewasm/LICENSE), including the changes in this fork. [BearSSL](uewasm/runtime/third_party/bearssl/LICENSE.txt) retains its own licence. No game rights are granted by these licences.

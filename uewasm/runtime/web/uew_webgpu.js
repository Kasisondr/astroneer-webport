const UEWG = {
  uewg_init__async: true,
  uewg_init__sig: 'iiipi',
  uewg_init: async function (canvasW, canvasH, ringPtr, ringSize) {
    if (!navigator.gpu) return 0;
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) return 0;
    const want = ["texture-compression-bc", "texture-compression-bc-sliced-3d", "float32-filterable", "float32-blendable", "rg11b10ufloat-renderable", "depth32float-stencil8",
      "depth-clip-control", "indirect-first-instance", "texture-formats-tier1", "texture-formats-tier2", "texture-component-swizzle", "bgra8unorm-storage", "dual-source-blending"];
    // debug: ?gpuprof=1 (or window.uewGpuProfile = 1 before the game starts) times every pass on the GPU and logs the slowest ones
    if (typeof window !== "undefined" && (window.uewGpuProfile || (typeof location !== "undefined" && /[?&]gpuprof=1(&|$)/.test(location.search))))
      want.push("timestamp-query");
    const features = want.filter(f => adapter.features.has(f));
    const L = adapter.limits, req = {};
    for (const k of ["maxSampledTexturesPerShaderStage", "maxSamplersPerShaderStage", "maxStorageBuffersPerShaderStage", "maxStorageTexturesPerShaderStage",
      "maxUniformBuffersPerShaderStage", "maxBindingsPerBindGroup", "maxInterStageShaderVariables", "maxColorAttachmentBytesPerSample", "maxBufferSize",
      "maxStorageBufferBindingSize", "maxDynamicUniformBuffersPerPipelineLayout", "maxComputeWorkgroupStorageSize", "maxComputeInvocationsPerWorkgroup",
      "maxTextureArrayLayers", "maxTextureDimension2D", "maxVertexAttributes", "maxVertexBuffers", "maxComputeWorkgroupSizeX", "maxComputeWorkgroupSizeY",
      "maxComputeWorkgroupSizeZ", "maxComputeWorkgroupsPerDimension", "maxTextureDimension3D", "maxTextureDimension1D", "maxBindGroups"]) if (k in L) req[k] = L[k];
    let device;
    try { device = await adapter.requestDevice({ requiredFeatures: features, requiredLimits: req }); }
    catch (e) { console.log("[webgpu] requestDevice failed: " + e.message); return 0; }
    const canvas = Module.canvas || document.getElementById("canvas");
    const ctx = canvas && canvas.getContext("webgpu");
    if (!ctx) return 0;
    const format = navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({ device, format, alphaMode: "opaque" });
    const g = Module.uewg = {
      device, queue: device.queue, ctx, canvasFormat: format, o: [null], free: [], features: new Set(features), errors: 0,
      ring: device.createBuffer({ size: ringSize, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }),
      ringPtr, enc: null, pass: null, frames: 0, draws: 0, dummies: new Map(),
      frameFences: (Module.uewLowLatency || Module.uewFreeRun) ? [] : null,
    };
    g.errKinds = new Map();
    // debug: ?mainprof=1 — total time the browser main thread spends in each proxied WebGPU call, per 2 s
    if (typeof proxiedFunctionTable !== "undefined" && typeof location !== "undefined" && /[?&]mainprof=1/.test(location.search)) {
      const T = window.uewMainProf = { t: {}, n: {}, t0: performance.now() };
      for (let i = 0; i < proxiedFunctionTable.length; i++) {
        const f = proxiedFunctionTable[i], name = f && f.name;
        if (typeof f !== "function" || !name || !/^_?uewg_/.test(name)) continue;
        proxiedFunctionTable[i] = function (...a) {
          const t0 = performance.now();
          try { return f.apply(this, a); }
          finally { T.t[name] = (T.t[name] || 0) + performance.now() - t0; T.n[name] = (T.n[name] || 0) + 1; }
        };
      }
      setInterval(() => {
        const now = performance.now(), dt = now - T.t0;
        let calls = 0, tot = 0;
        for (const k in T.n) calls += T.n[k];
        for (const k in T.t) tot += T.t[k];
        const nm = k => k.replace(/^_/, "").slice(5);
        const top = Object.entries(T.t).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${nm(k)} ${v.toFixed(0)}`).join(", ");
        const cnt = Object.entries(T.n).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${nm(k)} ${v}`).join(", ");
        console.log(`[mainprof] ${(dt / 1000).toFixed(1)}s: ${tot.toFixed(0)} ms in ${calls} calls (${(tot / dt * 100).toFixed(0)}%), frames ${Module.uewPresents || 0}; top ms: ${top}; top n: ${cnt}`);
        T.t = {}; T.n = {}; T.t0 = now;
      }, 2000);
    }
    // a lost device (driver reset, Windows' GPU watchdog after a ~2 s frame, GPU process crash) leaves the canvas black
    // for good while the game keeps running: say so in the log and on the page instead of failing silently
    device.lost.then(info => {
      if (info.reason === "destroyed") return;
      g.lost = info;
      console.log(`[webgpu] DEVICE LOST (${info.reason}): ${info.message}. The picture stays black until the page is reloaded; ` +
        "see docs/RENDERING.md, 'Black after it was working'.");
      const s = typeof document !== "undefined" && document.getElementById("status");
      if (s) { s.textContent = "The graphics device was lost (GPU reset or driver crash). Reload the page to continue."; s.style.color = "#f88"; }
    });
    device.addEventListener("uncapturederror", e => {
      const m = e.error.message;
      if (g.errors++ < 40) console.log("[webgpu] " + m.split("\n").slice(0, 3).join(" | "));
      const kind = m.split("\n")[0].replace(/\[[^\]]*\]/g, "[]").replace(/\d+/g, "N").slice(0, 140);
      g.errKinds.set(kind, (g.errKinds.get(kind) || 0) + 1);
    });
    // Windows resets a GPU stuck on one batch for ~2 s; the browser then loses the device for good and every draw after
    // it is dropped (sound and game keep going over a blank screen). Reload once to get a new device; saves flush on pagehide
    device.lost.then(info => {
      g.lost = true;
      console.log(`[webgpu] device lost (${info.reason}): ${info.message}`);
      const st = typeof document !== "undefined" && document.getElementById("status");
      let last = 0;
      try { last = +sessionStorage.getItem("uewGpuReload") || 0; } catch (_) {}
      if (Date.now() - last > 300000) {
        try { sessionStorage.setItem("uewGpuReload", Date.now()); } catch (_) {}
        if (st) st.textContent = "The graphics driver reset. Restarting…";
        setTimeout(() => location.reload(), 1500);
      } else if (st) st.textContent = "The graphics driver reset again. Close other GPU-heavy programs, or set the browser to the high-performance GPU, then reload.";
    });
    // queue uploads ride along with the next submission; a loading frame can carry hundreds of MB, more than a slow GPU
    // copies inside the watchdog's window, so they go up in bounded batches
    g.queuedBytes = 0; g.queueLimit = 32 << 20;
    g.queued = (n) => { if ((g.queuedBytes += n) > g.queueLimit) { g.queuedBytes = 0; g.queue.submit([]); } };
    g.add = (x) => { if (g.free.length) { const i = g.free.pop(); g.o[i] = x; return i; } g.o.push(x); return g.o.length - 1; };
    g.encoder = () => g.enc || (g.enc = device.createCommandEncoder());
    // background shader compiles: on unless the page asks for ?syncshaders=1 or the build turned them off
    g.pendingPipes = 0;
    g.pending = new Set();
    // ?skipshaders=1: draws whose pipeline is still compiling are dropped instead of waited for (faster, but an
    // effect drawn only once, like a texture rendered when a screen opens, then stays missing)
    g.skipPending = typeof location !== "undefined" && /[?&]skipshaders=1/.test(location.search);
    // diagnostics: ?nomips=1 skips mip generation; ?miplog=1 lists what is regenerated
    g.noMips = typeof location !== "undefined" && /[?&]nomips=1/.test(location.search);
    g.mipLog = typeof location !== "undefined" && /[?&]miplog=1/.test(location.search);
    g.presLog = typeof location !== "undefined" && /[?&]preslog=1/.test(location.search) ? { d: [], last: 0 } : null;
    g.layerLog = typeof location !== "undefined" && /[?&]layerlog=1/.test(location.search);
    g.noLayered = typeof location !== "undefined" && /[?&]nolayered=1/.test(location.search);
    g.atlasMode = typeof location === "undefined" || !/[?&]noatlas=1(?:&|$)/.test(location.search);
    g.noGs = typeof location !== "undefined" && /[?&]nogs=1/.test(location.search);
    g.gsLog = typeof location !== "undefined" && /[?&]gslog=1/.test(location.search);
    g.ft = typeof location !== "undefined" && /[?&]frametime=1/.test(location.search) ? { n: 0, prod: 0, lat: 0 } : null;
    g.asyncShaders = () => {
      if (g.asyncMode === undefined)
        g.asyncMode = !(typeof location !== "undefined" && /[?&]syncshaders=1/.test(location.search)) && Module.uewAsyncShaders !== false;
      return g.asyncMode;
    };
    if (features.includes("timestamp-query")) {
      // rotating query sets: a frame's slots are never overwritten while its async read is still in flight
      const N = 1024, SLOTS = 4, P = g.prof = { N, SLOTS, slot: 0, qs: [], res: [], busy: new Array(SLOTS).fill(false), n: 0, passes: [], cur: null, shaders: new Map(), shown: new Set() };
      for (let i = 0; i < SLOTS; i++) {
        P.qs.push(device.createQuerySet({ type: "timestamp", count: N * 2 }));
        P.res.push(device.createBuffer({ size: N * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }));
      }
      const wrap = enc => {
        const br = enc.beginRenderPass.bind(enc), bc = enc.beginComputePass.bind(enc);
        const stamp = (kind, d) => {
          if (P.n >= N || P.busy[P.slot]) { P.cur = null; return d; }
          const att = (d && d.colorAttachments && d.colorAttachments.find(a => a)) || (d && d.depthStencilAttachment);
          const v = att && att.view;
          P.cur = { kind, pipes: new Map(), draws: 0, size: v && v.__w ? `${v.__w}x${v.__h}` : "-" };
          P.passes.push(P.cur);
          const tw = { querySet: P.qs[P.slot], beginningOfPassWriteIndex: P.n * 2, endOfPassWriteIndex: P.n * 2 + 1 };
          P.n++;
          return Object.assign({}, d || {}, { timestampWrites: tw });
        };
        enc.beginRenderPass = d => br(stamp("render", d));
        enc.beginComputePass = d => bc(stamp("compute", d));
        return enc;
      };
      g.encoder = () => g.enc || (g.enc = wrap(device.createCommandEncoder()));
      P.frameEnd = () => {
        if (!P.n) return;
        const slot = P.slot;
        g.endPass();
        const n = P.n, passes = P.passes, enc = g.encoder();
        const out = device.createBuffer({ size: n * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        enc.resolveQuerySet(P.qs[slot], 0, n * 2, P.res[slot], 0);
        enc.copyBufferToBuffer(P.res[slot], 0, out, 0, n * 16);
        P.n = 0; P.passes = []; P.busy[slot] = true; P.slot = (slot + 1) % P.SLOTS;
        const frame = g.frames;
        setTimeout(() => out.mapAsync(GPUMapMode.READ).then(() => {
          const t = new BigInt64Array(out.getMappedRange());
          const ms = [], t0n = [];
          let total = 0;
          for (let i = 0; i < n; i++) { const v = Number(t[2 * i + 1] - t[2 * i]) / 1e6; ms.push(v > 0 && v < 1e4 ? v : 0); total += ms[i]; t0n.push(Number(t[2 * i]) / 1e6); }
          const span = n > 1 ? Number(t[2 * n - 1] - t[0]) / 1e6 : total;
          out.unmap(); out.destroy(); P.busy[slot] = false;
          if (total < 12) return;
          const top = ms.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]).slice(0, 5);
          console.log(`[gpuprof] frame ${frame}: ${total.toFixed(1)} ms GPU (span ${span.toFixed(1)} ms) in ${n} passes; slowest: ` + top.map(([v, i]) => {
            const ps = passes[i], pp = [...ps.pipes].sort((a, b) => b[1] - a[1]).slice(0, 3);
            return `#${i} ${ps.kind} ${ps.size} ${v.toFixed(1)} ms ${ps.draws} draws [` + pp.map(([id, c]) => { const pl = g.o[id] || {}; return `pipe ${id} vs ${pl.__vs} ps ${pl.__ps} x${c}`; }).join(", ") + "]";
          }).join(" | "));
          // where the pass time goes: per target size, and what passes with few/no draws cost
          const by = new Map(), z = [0, 0];
          let nd = 0, ns = 0;
          for (let i = 0; i < n; i++) {
            const p = passes[i], k = p.kind + " " + p.size;
            const e = by.get(k) || [0, 0];
            e[0] += ms[i]; e[1]++; by.set(k, e);
            if (p.draws === 0) { z[0] += ms[i]; z[1]++; }
            if (p.draws > 0 && p.draws <= 4) { nd += ms[i]; ns++; }
          }
          // inter-pass gaps: driver barriers between passes, the part pass timestamps don't capture
          const gaps = [];
          for (let i = 1; i < n; i++) {
            const g = t0n[i] - t0n[i - 1] - ms[i - 1];
            if (g > 0.05) gaps.push([g, passes[i - 1], passes[i]]);
          }
          gaps.sort((a, b) => b[0] - a[0]);
          const gs = gaps.slice(0, 5).map(([g, a, b]) => `${g.toFixed(1)}ms ${a.kind[0]}${a.size}->${b.kind[0]}${b.size}`).join(", ");
          const gsum = gaps.reduce((s, x) => s + x[0], 0);
          console.log(`[gpuprof] gaps ${(gsum).toFixed(1)} ms in ${gaps.length}: ${gs}`);
          const agg = [...by].sort((a, b) => b[1][0] - a[1][0]).slice(0, 6)
            .map(([k, e]) => `${k} ${e[0].toFixed(1)}ms/${e[1]}`).join(", ");
          console.log(`[gpuprof] frame ${frame}: targets ${agg}; zero-draw ${z[0].toFixed(1)}ms/${z[1]}, <=4 draws ${nd.toFixed(1)}ms/${ns}`);
          // the pixel shader behind the worst pass, once
          const worst = passes[top[0][1]];
          if (worst) for (const [id] of worst.pipes) {
            const pl = g.o[id] || {}, sh = pl.__ps || pl.__cs;
            if (sh && !P.shown.has(sh) && P.shown.size < 12 && P.shaders.has(sh)) { P.shown.add(sh); console.log(`[gpuprof] shader ${sh}:
${P.shaders.get(sh)}`); break; }
          }
        }, () => { out.destroy(); P.busy[slot] = false; }), 0);
      };
    }
    // Only atlas transfers and geometry expansion preserve the atlas's pairing
    // with the original volume. Invalidate it on other commands or CPU uploads.
    g.atlasEpoch = 1;
    const getEncoder = g.encoder;
    g.encoder = (preservesAtlas) => {
      if (!preservesAtlas) g.atlasEpoch++;
      return getEncoder();
    };
    g.endPass = () => { if (g.pass) { g.pass.end(); g.pass = null; } };
    // a command buffer that runs too long on the GPU trips Windows' GPU watchdog (~2 s), and the browser then loses the
    // device for good. Heavy frames (UE's GPU benchmark: hundreds of passes of long shaders) are split into several
    // submissions; an ordinary frame (~50 passes) stays one.
    g.passesInCb = 0;
    g.passLimit = 64;
    g.passBudget = () => { if (++g.passesInCb > g.passLimit && g.enc) g.flush(0); };
    // only the part of the ring written since the last flush goes up; what is already there stays valid for the frame
    g.ringDone = 0;
    // flushes that do not know the write position (readbacks) read it from the C side: work already recorded may use
    // ring data written since the last upload
    g.flush = (used) => {
      g.endPass();
      if (!used && Module.uewRingUsedPtr) used = HEAPU32[Module.uewRingUsedPtr / 4];
      used = (used + 3) & ~3;
      if (used < g.ringDone) g.ringDone = 0;
      if (used > g.ringDone) g.queue.writeBuffer(g.ring, g.ringDone, HEAPU8, g.ringPtr + g.ringDone, used - g.ringDone);
      g.ringDone = used;
      if (g.enc) { g.stat.submits = (g.stat.submits || 0) + 1; g.queue.submit([g.enc.finish()]); g.enc = null; }
      g.passesInCb = 0; g.queuedBytes = 0;
      g.atlasEpoch++;
    };
    g.dummy = (key) => {
      let x = g.dummies.get(key);
      if (x) return x;
      const [dim, type] = key.split(":");
      if (key === "buf" || key === "sbuf") x = device.createBuffer({ size: 256, usage: GPUBufferUsage.STORAGE });
      else if (key === "stex") x = device.createTexture({ size: [1, 1], format: "r32float", usage: GPUTextureUsage.STORAGE_BINDING }).createView();
      else {
        const fmt = type === "depth" ? "depth32float" : type === "sint" ? "rgba8sint" : type === "uint" ? "rgba8uint" : "rgba8unorm";
        const layers = dim.startsWith("cube") ? 6 : 1;
        const tdim = dim === "1d" ? "1d" : dim === "3d" ? "3d" : "2d";
        x = device.createTexture({ size: [1, 1, layers], dimension: tdim, format: fmt, usage: GPUTextureUsage.TEXTURE_BINDING }).createView({ dimension: dim });
      }
      g.dummies.set(key, x);
      return x;
    };
    g.emptyLayout = device.createBindGroupLayout({ entries: [] });
    g.zeroVB = () => g.zvb || (g.zvb = device.createBuffer({ size: 65536, usage: GPUBufferUsage.VERTEX }));
    // a bad call is logged and skipped rather than stopping the game
    g.fail = (what, e) => g.guard(what, () => { throw e; });
    g.guard = (what, fn) => { try { fn(); } catch (e) { g.skip.threw++; g.skip.last = `${what}: ${e.message} @ ${(e.stack || "").split("\n").slice(1, 3).join(" < ")}`; if (g.errors++ < 40) console.log(`[webgpu] ${what}: ${e.message}`); } };
    g.skip = { nopass: 0, nopipe: 0, threw: 0, last: "" };
    g.hitch = { last: 0, tex: 0, texPx: 0, upBytes: 0, sh: 0, pipe: 0, psh: 0, ppipe: 0, rb: 0, bytes: 0, req: 0, fms: 0, logged: 0 };
    // debug: window.uewCaptureFrame = N reads back every render target of frame N into Module.uewgCaptured
    g.capFrame = (typeof window != "undefined" && window.uewCaptureFrame) | 0;
    g.cap = null;
    g.capEvent = (e) => { if (g.cap && g.cap.events.length < 4000) g.cap.events.push(e); };
    g.capTarget = (att, aspect) => {
      const v = att && att.view, t = v && v.__tex;
      if (!t || g.cap.reads.length >= 400) return null;
      const bpp = { "rgba8unorm": 4, "rgba8unorm-srgb": 4, "bgra8unorm": 4, "bgra8unorm-srgb": 4, "rgb10a2unorm": 4, "rg11b10ufloat": 4, "r32float": 4,
        "rg32float": 8, "rgba32float": 16, "rgba16float": 8, "rg16float": 4, "r16float": 2, "r8unorm": 1, "rg8unorm": 2, "depth32float": 4, "depth32float-stencil8": 4 }[t.format];
      if (!bpp || t.dimension !== "2d") return null;
      const mip = v.__mip || 0, w = Math.max(1, t.width >> mip), h = Math.max(1, t.height >> mip), bpr = (w * bpp + 255) & ~255;
      const buf = device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const src = { texture: t, mipLevel: mip, origin: [0, 0, v.__layer || 0] };
      if (aspect) src.aspect = aspect;
      g.encoder().copyTextureToBuffer(src, { buffer: buf, bytesPerRow: bpr, rowsPerImage: h }, [w, h, 1]);
      const r = { buf, w, h, bpr, fmt: t.format, tex: t.__id, mip, layer: v.__layer || 0 };
      g.cap.reads.push(r);
      return g.cap.reads.length - 1;
    };
    // clears wait for the next pass and become its load operation; anything else runs them first
    g.pendClears = [];
    g.flushClears = () => {
      for (const d of g.pendClears) {
        const colorAttachments = d.color.filter(c => c).map(c => ({ view: c.view, loadOp: "clear", storeOp: "store", clearValue: c.clear, depthSlice: c.slice >= 0 ? c.slice : undefined }));
        let depthStencilAttachment;
        if (d.depth) {
          const z = d.depth;
          depthStencilAttachment = { view: z.view, depthLoadOp: z.dclear !== undefined ? "clear" : "load", depthStoreOp: "store", depthClearValue: z.dclear ?? 1 };
          if (z.stencil) Object.assign(depthStencilAttachment, { stencilLoadOp: z.sclear !== undefined ? "clear" : "load", stencilStoreOp: "store", stencilClearValue: z.sclear ?? 0 });
        }
        if (colorAttachments.length || depthStencilAttachment) g.encoder().beginRenderPass({ colorAttachments, depthStencilAttachment }).end();
      }
      g.pendClears.length = 0;
    };
    g.batchLayered = true;
    g.pendingLayered = [];
    g.layerPairs = 0;
    g.atlasBulk = true;
    g.atlasReuse = !/[?&]noatlasreuse=1(?:&|$)/.test(location.search);
    g.layerAttachments = !/[?&]nolayermrt=1(?:&|$)/.test(location.search);
    // Partial viewports can shift floating-point interpolation by a rounding step on some drivers.
    g.atlasRegions = typeof location !== "undefined" && /[?&]regionaltiles=1(?:&|$)/.test(location.search);
    g.layerRanges = !/[?&]nolayerrange=1(?:&|$)/.test(location.search);
    g.layerDraws = (draws) => {
      const layers = Array.from({ length: draws[0].nl }, () => []);
      for (const draw of draws) {
        const start = g.layerRanges ? draw.firstLayer : 0;
        const end = g.layerRanges ? draw.endLayer : layers.length;
        for (let i = start; i < end; i++) layers[i].push(draw);
      }
      return layers;
    };
    g.layerDrawState = (draw, prev) => {
      const same = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
      return {
        pipeline: !prev || draw.pipe !== prev.pipe,
        groups: [0, 1, 2, 3].filter(k => !prev || draw.groups[k][0] !== prev.groups[k][0] || !same(draw.groups[k][1], prev.groups[k][1])),
        viewport: !prev || !same(draw.viewport, prev.viewport),
        scissor: !prev || !same(draw.scissor, prev.scissor),
        stencil: !prev || draw.stencilRef !== prev.stencilRef,
        blend: !prev || !same(draw.blend, prev.blend),
      };
    };
    g.makeAtlasTransfers = () => {
      const layout = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      ] });
      const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
      const module = device.createShaderModule({ code: `
        struct Params {
          words: u32, height: u32, layers: u32, columns: u32,
          volumePitch: u32, tilePitch: u32, pad0: u32, pad1: u32,
        }
        @group(0) @binding(0) var<storage, read> src: array<u32>;
        @group(0) @binding(1) var<storage, read_write> dst: array<u32>;
        @group(0) @binding(2) var<uniform> p: Params;
        override unpack: bool = false;
        @compute @workgroup_size(8, 4) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
          if (id.x >= p.words || id.y >= p.height || id.z >= p.layers) { return; }
          let volume = (id.z * p.height + id.y) * p.volumePitch + id.x;
          let tile = (id.z / p.columns * p.height + id.y) * p.tilePitch + id.z % p.columns * p.words + id.x;
          if (unpack) { dst[volume] = src[tile]; } else { dst[tile] = src[volume]; }
        }` });
      const pipelines = [false, true].map(unpack => device.createComputePipeline({
        layout: pipelineLayout, compute: { module, entryPoint: "main", constants: { unpack: unpack ? 1 : 0 } },
      }));
      return { layout, pipelines };
    };
    g.copyAtlas = (enc, targets, width, height, layers, cols, rows, unpack) => {
      const atlases = targets.map(target => target.atlas);
      const pitch = bytes => Math.ceil(bytes / 256) * 256;
      const volumeSize = [width, height, layers], tileSize = [width * cols, height * rows, 1];
      const limits = device.limits;
      const maxBytes = Math.min(4 * 1024 * 1024, limits.maxBufferSize, limits.maxStorageBufferBindingSize);
      const useBulk = g.atlasBulk && atlases.every(a => {
        const bytes = a.tex.format === "rgba16float" ? 8 : 4;
        return pitch(width * bytes) * height * layers <= maxBytes && pitch(tileSize[0] * bytes) * tileSize[1] <= maxBytes;
      });
      if (!useBulk) {
        const slice = [width, height, 1];
        for (const a of atlases) for (const [volume, tile] of a.copies)
          enc.copyTextureToTexture(unpack ? tile : volume, unpack ? volume : tile, slice);
        return;
      }
      const { layout, pipelines } = g.atlasTransfers || (g.atlasTransfers = g.makeAtlasTransfers());
      for (const a of atlases) {
        if (!a.transfer) {
          const bytes = a.tex.format === "rgba16float" ? 8 : 4;
          const words = width * bytes / 4;
          const staging = (bytesPerRow, rowsPerImage, depth) => ({
            buffer: device.createBuffer({ size: bytesPerRow * rowsPerImage * depth,
              usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC }),
            bytesPerRow, rowsPerImage,
          });
          const volume = staging(pitch(width * bytes), height, layers);
          const tile = staging(pitch(tileSize[0] * bytes), tileSize[1], 1);
          const params = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM, mappedAtCreation: true });
          new Uint32Array(params.getMappedRange()).set([words, height, layers, cols, volume.bytesPerRow / 4, tile.bytesPerRow / 4]);
          params.unmap();
          const group = (src, dst) => device.createBindGroup({ layout, entries: [src.buffer, dst.buffer, params]
            .map((buffer, binding) => ({ binding, resource: { buffer } })) });
          a.transfer = { volume, tile, groups: [group(volume, tile), group(tile, volume)], x: Math.ceil(words / 8) };
        }
        const { volume, tile } = a.transfer;
        enc.copyTextureToBuffer(unpack ? { texture: a.tex } : a.volume, unpack ? tile : volume, unpack ? tileSize : volumeSize);
      }
      // Only move packed words. The transfer doesn't sample or re-encode the colour format.
      const cp = enc.beginComputePass();
      cp.setPipeline(pipelines[Number(unpack)]);
      for (const { transfer } of atlases) {
        cp.setBindGroup(0, transfer.groups[Number(unpack)]);
        cp.dispatchWorkgroups(transfer.x, Math.ceil(height / 4), layers);
      }
      cp.end();
      for (const a of atlases) {
        const { volume, tile } = a.transfer;
        enc.copyBufferToTexture(unpack ? volume : tile, unpack ? a.volume : { texture: a.tex }, unpack ? volumeSize : tileSize);
      }
    };
    // Each slice starts with its original pixels and keeps the original blend and scissor rules.
    g.drawLayersAtlas = (draws) => {
      const d0 = draws[0], nl = d0.nl, ncol = d0.ncol, attachments = d0.attachments;
      if (window.uewShaderPatch || !ncol || draws.some(d => !d.batchLimit || !d.pipe.__volumeAtlas)) return false;
      const cols = Math.ceil(Math.sqrt(nl)), rows = Math.ceil(nl / cols);
      const targets = [];
      for (let c = 0; c < ncol; c++) {
        const v0 = g.o[attachments[c * 2]];
        const t = v0 && v0.__tex;
        if (!t || t.dimension !== "3d" || v0.__format !== t.format || (t.format !== "rgba16float" && t.format !== "rgb10a2unorm")) return false;
        const w = v0.__w, h = v0.__h, mip = v0.__mip;
        // An even tile origin preserves the alignment of fragment derivative quads.
        if ((w | h) & 1 || nl !== Math.max(1, t.depthOrArrayLayers >> mip) || w * h * nl > 128 * 1024) return false;
        if (targets.some(a => a.t === t || a.w !== w || a.h !== h)) return false;
        for (let L = 0; L < nl; L++) {
          const i = (L * ncol + c) * 2;
          if (g.o[attachments[i]] !== v0 || attachments[i + 1] !== L) return false;
        }
        targets.push({ t, w, h, mip });
      }
      const { w, h } = targets[0], dim = g.device.limits.maxTextureDimension3D;
      if (w * cols > dim || h * rows > dim) return false;
      for (const { viewport: vp, scissor: sc } of draws) {
        const full = vp[0] === 0 && vp[1] === 0 && vp[2] === w && vp[3] === h;
        // Translating an integral viewport preserves its raster grid and stays within its tile.
        if (!full && (!g.atlasRegions || !vp.slice(0, 4).every(Number.isInteger) || vp[0] < 0 || vp[1] < 0 ||
            vp[0] + vp[2] > w || vp[1] + vp[3] > h)) return false;
        if (sc[0] < 0 || sc[1] < 0 || sc[0] + sc[2] > w || sc[1] + sc[3] > h) return false;
      }
      const cache = g.atlases || (g.atlases = new WeakMap());
      const enc = g.encoder(true);
      for (const tg of targets) {
        let per = cache.get(tg.t);
        if (!per) cache.set(tg.t, per = new Map());
        let a = per.get(tg.mip);
        if (!a) {
          const tex = g.device.createTexture({ size: [w * cols, h * rows, 1], dimension: "3d", format: tg.t.format,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST });
          a = { tex, volume: { texture: tg.t, mipLevel: tg.mip }, view: tex.createView(), copies: [] };
          for (let layer = 0; layer < nl; layer++) a.copies.push([
            { texture: tg.t, mipLevel: tg.mip, origin: [0, 0, layer] },
            { texture: tex, origin: [(layer % cols) * w, Math.floor(layer / cols) * h, 0] },
          ]);
          per.set(tg.mip, a);
        }
        tg.atlas = a;
      }
      const inputs = g.atlasReuse ? targets.filter(t => t.atlas.epoch !== g.atlasEpoch) : targets;
      if (inputs.length) g.copyAtlas(enc, inputs, w, h, nl, cols, rows, false);
      const pass = enc.beginRenderPass({ colorAttachments: targets.map(tg => ({ view: tg.atlas.view, depthSlice: 0, loadOp: "load", storeOp: "store" })) });
      const layers = g.layerDraws(draws);
      let prev;
      for (let L = 0; L < nl; L++) {
        const x = L % cols * w, y = Math.floor(L / cols) * h;
        let first = true;
        for (const draw of layers[L]) {
          const state = g.layerDrawState(draw, prev);
          if (state.pipeline) pass.setPipeline(draw.pipe);
          for (const k of state.groups) pass.setBindGroup(k, draw.groups[k][0], draw.groups[k][1]);
          const vp = draw.viewport, sc = draw.scissor;
          if (first || state.viewport) pass.setViewport(x + vp[0], y + vp[1], vp[2], vp[3], vp[4], vp[5]);
          if (first || state.scissor) pass.setScissorRect(x + sc[0], y + sc[1], sc[2], sc[3]);
          if (state.stencil) pass.setStencilReference(draw.stencilRef);
          if (state.blend) pass.setBlendConstant(draw.blend);
          pass.drawIndirect(draw.args, L * 16);
          first = false;
          prev = draw;
        }
      }
      pass.end();
      g.copyAtlas(enc, targets, w, h, nl, cols, rows, true);
      for (const { atlas } of targets) atlas.epoch = g.atlasEpoch;
      g.stat.atlas = (g.stat.atlas || 0) + 1;
      return true;
    };
    // Keep the original raster coordinates for draws that cannot use the atlas.
    // Each slice is a different color attachment. A pipeline writes only to its slice.
    g.checkLayerAttachments = () => {
      if (g.layerAttachmentsSupported !== undefined) return g.layerAttachmentsSupported;
      g.layerAttachmentsSupported = false;
      const tex = device.createTexture({ size: [1, 1, 2], dimension: "3d", format: "rgba16float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT });
      const view = tex.createView();
      const enc = device.createCommandEncoder();
      device.pushErrorScope("validation");
      enc.beginRenderPass({ colorAttachments: [0, 1].map(depthSlice => ({
        view, depthSlice, loadOp: "load", storeOp: "store",
      })) }).end();
      enc.finish();
      device.popErrorScope().then(error => {
        tex.destroy();
        g.layerAttachmentsSupported = !error;
      });
      return false;
    };
    g.layerPipelines = (pipe, slices) => {
      const desc = pipe.__layerDesc;
      if (!desc) return null;
      const cache = pipe.__layerPipelines ||= new Map();
      if (cache.has(slices)) return cache.get(slices);
      const code = desc.fragment.module.__fragmentSource;
      const active = desc.fragment.targets;
      cache.set(slices, null);
      if (!code || !code.includes("struct FOut {") || code.includes("@blend_src")) return null;
      Promise.all(Array.from({ length: slices }, (_, slice) => {
        const source = code.replace(/struct FOut \{[^}]+\}/, fields => fields.replace(/@location\((\d+)\)/g,
          (_, location) => `@location(${slice * active.length + Number(location)})`));
        const module = slice === 0 ? desc.fragment.module : device.createShaderModule({ code: source });
        const targets = Array.from({ length: slices * active.length }, (_, i) => {
          const target = active[i % active.length];
          return Math.floor(i / active.length) === slice ? target : { format: target.format, writeMask: 0 };
        });
        return device.createRenderPipelineAsync({ ...desc, fragment: { ...desc.fragment, module, targets } });
      })).then(pipelines => cache.set(slices, pipelines), () => {});
      return null;
    };
    g.drawLayerAttachments = (draws) => {
      const { attachments, ncol, nl, hasDepth } = draws[0];
      if (hasDepth || !ncol || nl <= 2 || window.uewShaderPatch || draws.some(d => !d.batchLimit || !d.pipe.__layerDesc)) return false;
      const views = [];
      let bytes = 0;
      for (let c = 0; c < ncol; c++) {
        const view = g.o[attachments[c * 2]];
        const tex = view?.__tex;
        if (!tex || tex.dimension !== "3d" || views.some(v => v.__tex === tex)) return false;
        const size = { rgba16float: 8, rgb10a2unorm: 8 }[view.__format];
        if (!size) return false;
        bytes += size;
        for (let layer = 0; layer < nl; layer++) {
          const i = (layer * ncol + c) * 2;
          if (g.o[attachments[i]] !== view || attachments[i + 1] !== layer) return false;
        }
        views.push(view);
      }
      let slices = Math.min(4, Math.floor(device.limits.maxColorAttachments / ncol),
        Math.floor(device.limits.maxColorAttachmentBytesPerSample / bytes), nl);
      while (slices > 1 && nl % slices) slices--;
      if (slices <= 1 || !g.checkLayerAttachments()) return false;
      const pipelines = draws.map(d => g.layerPipelines(d.pipe, slices));
      if (pipelines.some(p => !p)) return false;
      const enc = g.encoder();
      const layers = g.layerDraws(draws);
      const pipelineByDraw = new Map(draws.map((d, i) => [d, pipelines[i]]));
      for (let base = 0; base < nl; base += slices) {
        if (!layers.slice(base, base + slices).some(layer => layer.length)) continue;
        const colorAttachments = Array.from({ length: ncol * slices }, (_, i) => ({
          view: views[i % ncol], depthSlice: base + Math.floor(i / ncol), loadOp: "load", storeOp: "store",
        }));
        const pass = enc.beginRenderPass({ colorAttachments });
        let prev;
        for (let slot = 0; slot < slices; slot++) {
          let first = true;
          for (const d of layers[base + slot]) {
            const state = g.layerDrawState(d, prev);
            if (first || state.pipeline) pass.setPipeline(pipelineByDraw.get(d)[slot]);
            for (const k of state.groups) pass.setBindGroup(k, d.groups[k][0], d.groups[k][1]);
            if (state.viewport) pass.setViewport(...d.viewport);
            if (state.scissor) pass.setScissorRect(...d.scissor);
            if (state.stencil) pass.setStencilReference(d.stencilRef);
            if (state.blend) pass.setBlendConstant(d.blend);
            pass.drawIndirect(d.args, (base + slot) * 16);
            first = false;
            prev = d;
          }
        }
        pass.end();
      }
      g.stat.layerAttachments = (g.stat.layerAttachments || 0) + 1;
      return true;
    };
    g.drawLayers = (draws) => {
      const d0 = draws[0];
      if (g.atlasMode && !d0.hasDepth && d0.nl > 2 && !g.cap && g.drawLayersAtlas(draws)) return;
      if (g.layerAttachments && !g.cap && g.drawLayerAttachments(draws)) return;
      const enc = g.encoder(), { attachments, ncol, hasDepth, stencil, ro, nl } = draws[0];
      const layers = g.layerDraws(draws);
      for (let L = 0; L < nl; L++) {
        if (!layers[L].length) continue;
        let i = L * (ncol * 2 + hasDepth);
        const colorAttachments = [];
        for (let c = 0; c < ncol; c++) {
          const v = attachments[i++], sl = attachments[i++];
          colorAttachments.push(v ? { view: g.o[v], loadOp: "load", storeOp: "store", depthSlice: sl >= 0 ? sl : undefined } : null);
        }
        let depthStencilAttachment;
        if (hasDepth) {
          depthStencilAttachment = { view: g.o[attachments[i++]] };
          if (ro & 1) depthStencilAttachment.depthReadOnly = true; else Object.assign(depthStencilAttachment, { depthLoadOp: "load", depthStoreOp: "store" });
          if (stencil) { if (ro & 2) depthStencilAttachment.stencilReadOnly = true; else Object.assign(depthStencilAttachment, { stencilLoadOp: "load", stencilStoreOp: "store" }); }
        }
        const pass = enc.beginRenderPass({ colorAttachments, depthStencilAttachment });
        let prev;
        for (const draw of layers[L]) {
          const state = g.layerDrawState(draw, prev);
          if (state.pipeline) pass.setPipeline(draw.pipe);
          for (const k of state.groups) pass.setBindGroup(k, draw.groups[k][0], draw.groups[k][1]);
          if (state.viewport) pass.setViewport(...draw.viewport);
          if (state.scissor) pass.setScissorRect(...draw.scissor);
          if (state.stencil) pass.setStencilReference(draw.stencilRef);
          if (state.blend) pass.setBlendConstant(draw.blend);
          pass.drawIndirect(draw.args, L * 16);
          prev = draw;
        }
        pass.end();
      }
    };
    // geometry-shader expansion runs once for all layered draws of a batch, in a single compute pass, instead of
    // opening one compute pass per draw (and breaking the scene pass around each)
    g.expandLayers = (draws) => {
      const enc = g.encoder(draws.every(d => d.batchLimit));
      for (const d of draws) enc.clearBuffer(d.args, 0, d.nl * 16);
      const cp = enc.beginComputePass();
      for (const d of draws) {
        cp.setPipeline(d.cpipe);
        for (let k = 0; k < 4; k++) cp.setBindGroup(k, d.cg[k][0], d.cg[k][1]);
        cp.dispatchWorkgroups(d.wx, d.wy);
        if (d.fixGroup) {
          cp.setPipeline(g.gsFix);
          cp.setBindGroup(0, d.fixGroup);
          cp.dispatchWorkgroups(Math.ceil(d.nl / 64));
        }
      }
      cp.end();
    };
    g.flushLayered = () => {
      const draws = g.pendingLayered;
      if (!draws.length) return;
      g.layerPairs += draws.length - 1;
      if (g.layerLog) {
        const d0 = draws[0];
        try {
          const tex = id => { const v = g.o[id], t = v && v.__tex; return t ? `${t.width}x${t.height}x${t.depthOrArrayLayers} ${t.format}` : (id < 0 ? "none" : "?"); };
          const tgts = [];
          for (let i = 0; i < d0.attachments.length; i += 2) tgts.push(tex(d0.attachments[i]));
          const pipe = d0.pipe || {};
          const key = `${d0.nl}L c${d0.ncol} d${d0.hasDepth ? 1 : 0} ps${pipe.__ps} vs${pipe.__vs} ${tgts.join(",")}`;
          g._layerSeen = g._layerSeen || new Set();
          if (!g._layerSeen.has(key)) {
            g._layerSeen.add(key);
            console.log(`[layerlog] batch ${draws.length} draws x ${d0.nl} layers: ${key}`);
            const src = g.prof && g.prof.shaders.get(pipe.__ps);
            if (src) console.log(`[layerlog] ps${pipe.__ps} head: ${src.slice(0, 700).replace(/\n/g, " | ")}`);
          }
        } catch (e) { /* logging only */ }
      }
      g.guard("gs", () => {
        g.expandLayers(draws);
        if (!g.noLayered) g.drawLayers(draws);
      });
      draws.length = 0;
    };
    g.endPass = (keepClears, keepLayered) => {
      if (g.pass) {
        g.pass.end();
        g.pass = null;
        if (g.cap && g.cap.cur) {
          const c = g.cap.cur;
          g.cap.cur = null;
          c.reads = c.desc.colorAttachments.map(a => a ? g.capTarget(a) : null);
          if (c.desc.depthStencilAttachment) c.reads.push(g.capTarget(c.desc.depthStencilAttachment, "depth-only"));
          delete c.desc;
          g.capEvent(c);
        }
      }
      if (!keepLayered) g.flushLayered();
      if (!keepClears && g.pendClears.length) g.flushClears();
    };
    g.capFinish = async (cap) => {
      const half = (u) => { const e = (u >> 10) & 31, m = u & 1023, s = u & 32768 ? -1 : 1; return e === 0 ? s * m * 5.96e-8 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * Math.pow(2, e - 15); };
      const uf = (v, mb) => { const e = v >> mb, m = v & ((1 << mb) - 1); return e === 0 ? m / (1 << mb) * Math.pow(2, -14) : e === 31 ? Infinity : (1 + m / (1 << mb)) * Math.pow(2, e - 15); };
      const out = [];
      for (const r of cap.reads) {
        await r.buf.mapAsync(GPUMapMode.READ);
        const raw = new Uint8Array(r.buf.getMappedRange().slice(0));
        r.buf.unmap(); r.buf.destroy();
        const dv = new DataView(raw.buffer), px = new Float32Array(r.w * r.h * 4);
        for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
          const o = y * r.bpr, k = (y * r.w + x) * 4;
          let c = [0, 0, 0, 1];
          switch (r.fmt) {
            case "rgba8unorm": case "rgba8unorm-srgb": { const q = o + x * 4; c = [raw[q] / 255, raw[q + 1] / 255, raw[q + 2] / 255, raw[q + 3] / 255]; break; }
            case "bgra8unorm": case "bgra8unorm-srgb": { const q = o + x * 4; c = [raw[q + 2] / 255, raw[q + 1] / 255, raw[q] / 255, raw[q + 3] / 255]; break; }
            case "rgb10a2unorm": { const u = dv.getUint32(o + x * 4, true); c = [(u & 1023) / 1023, ((u >> 10) & 1023) / 1023, ((u >> 20) & 1023) / 1023, (u >>> 30) / 3]; break; }
            case "rg11b10ufloat": { const u = dv.getUint32(o + x * 4, true); c = [uf(u & 2047, 6), uf((u >> 11) & 2047, 6), uf(u >>> 22, 5), 1]; break; }
            case "r32float": case "depth32float": case "depth32float-stencil8": { const f = dv.getFloat32(o + x * 4, true); c = [f, f, f, 1]; break; }
            case "rg32float": c = [dv.getFloat32(o + x * 8, true), dv.getFloat32(o + x * 8 + 4, true), 0, 1]; break;
            case "rgba32float": for (let j = 0; j < 4; j++) c[j] = dv.getFloat32(o + x * 16 + j * 4, true); break;
            case "rgba16float": for (let j = 0; j < 4; j++) c[j] = half(dv.getUint16(o + x * 8 + j * 2, true)); break;
            case "rg16float": c = [half(dv.getUint16(o + x * 4, true)), half(dv.getUint16(o + x * 4 + 2, true)), 0, 1]; break;
            case "r16float": { const f = half(dv.getUint16(o + x * 2, true)); c = [f, f, f, 1]; break; }
            case "r8unorm": { const f = raw[o + x] / 255; c = [f, f, f, 1]; break; }
            case "rg8unorm": c = [raw[o + x * 2] / 255, raw[o + x * 2 + 1] / 255, 0, 1]; break;
          }
          px.set(c, k);
        }
        const mn = [Infinity, Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity, -Infinity], sum = [0, 0, 0, 0];
        let bad = 0, neg = 0, huge = 0;
        const mask = new Uint8Array(r.w * r.h);
        for (let i = 0; i < px.length; i++) {
          const v = px[i], j = i & 3;
          if (!isFinite(v)) { bad++; mask[i >> 2] = 3; continue; }
          if (v < mn[j]) mn[j] = v; if (v > mx[j]) mx[j] = v; sum[j] += v;
          if (j < 3 && v < 0) { neg++; mask[i >> 2] |= 1; }
          if (j < 3 && v > 1000) { huge++; mask[i >> 2] |= 2; }
        }
        let maskPng = null;
        if (neg || huge || bad) {
          const mc = document.createElement("canvas"); mc.width = r.w; mc.height = r.h;
          const m2 = mc.getContext("2d"), mi = m2.createImageData(r.w, r.h);
          for (let i = 0; i < r.w * r.h; i++) { mi.data[i * 4] = mask[i] & 2 ? 255 : 0; mi.data[i * 4 + 2] = mask[i] & 1 ? 255 : 0; mi.data[i * 4 + 1] = mask[i] === 3 ? 255 : 0; mi.data[i * 4 + 3] = 255; }
          m2.putImageData(mi, 0, 0);
          maskPng = mc.toDataURL("image/png");
        }
        const depth = r.fmt.startsWith("depth");
        const cv = document.createElement("canvas"); cv.width = r.w; cv.height = r.h;
        const c2 = cv.getContext("2d"), img = c2.createImageData(r.w, r.h);
        for (let i = 0; i < r.w * r.h; i++) for (let j = 0; j < 4; j++) {
          let v = px[i * 4 + j];
          if (!isFinite(v)) v = j === 0 ? 1 : 0;
          else if (j < 3) v = depth ? (v - mn[0]) / Math.max(1e-9, mx[0] - mn[0]) : v / (1 + Math.max(0, v - 1));
          img.data[i * 4 + j] = j === 3 ? 255 : Math.max(0, Math.min(255, v * 255));
        }
        c2.putImageData(img, 0, 0);
        const n = r.w * r.h;
        // HDR float targets: also an exposure-normalised copy (mean luminance -> 0.18) so dark scene colour is readable
        let hdrPng = null;
        if (/float/.test(r.fmt) && !depth) {
          const lum = (sum[0] + sum[1] + sum[2]) / (3 * n), k = lum > 0 ? 0.18 / lum : 1;
          const img2 = c2.createImageData(r.w, r.h);
          for (let i = 0; i < n; i++) for (let j = 0; j < 4; j++) {
            let v = px[i * 4 + j] * (j < 3 ? k : 1);
            if (!isFinite(v)) v = 0;
            if (j < 3) v = Math.pow(v / (1 + v), 1 / 2.2);
            img2.data[i * 4 + j] = j === 3 ? 255 : Math.max(0, Math.min(255, v * 255));
          }
          const cv2 = document.createElement("canvas"); cv2.width = r.w; cv2.height = r.h;
          cv2.getContext("2d").putImageData(img2, 0, 0);
          hdrPng = cv2.toDataURL("image/png");
        }
        out.push({ fmt: r.fmt, w: r.w, h: r.h, tex: r.tex, mip: r.mip, layer: r.layer, min: mn, max: mx, mean: sum.map(s => s / n), nonfinite: bad, neg, huge, mask: maskPng, hdr: hdrPng, png: cv.toDataURL("image/png") });
      }
      // raw mip 0 of textures asked for by id (compressed ones too), base64
      const raw = {};
      let want = window.uewCaptureTex || [];
      if (want === "auto") {
        want = new Set();
        for (const e of cap.events) if (e.draws && e.draws.length >= 20) for (const r of (e.draws[0].res[3] || []).slice(0, 4)) if (typeof r === "number") want.add(r);
        for (const e of cap.events) for (const d of e.draws || []) for (const grp of d.res || []) for (const r of grp || [])
          if (typeof r === "number" && g.o[r] instanceof GPUTexture && g.o[r].depthOrArrayLayers === 6) want.add(r);
      }
      const items = [];
      for (const id of want) {
        const t = g.o[id];
        if (!(t instanceof GPUTexture)) continue;
        const mips = t.depthOrArrayLayers === 6 ? t.mipLevelCount : 1;
        for (let m = 0; m < mips; m++) items.push([id, m]);
      }
      for (const [id, mip] of items) {
        const t = g.o[id];
        if (!(t instanceof GPUTexture) || t.dimension !== "2d") continue;
        const bc = /^bc/.test(t.format), blk = bc ? (/^bc[14]/.test(t.format) ? 8 : 16) : 0;
        const bpp = { "rgba8unorm": 4, "rgba8unorm-srgb": 4, "bgra8unorm": 4, "rgba16float": 8, "r8unorm": 1, "rg8unorm": 2, "r16float": 2, "rgba32float": 16 }[t.format];
        if (!bc && !bpp) { raw[id] = { fmt: t.format }; continue; }
        const tw = Math.max(1, t.width >> mip), th = Math.max(1, t.height >> mip);
        const bw = bc ? (tw + 3) >> 2 : tw, bh = bc ? (th + 3) >> 2 : th, rowb = bw * (bc ? blk : bpp), bpr = (rowb + 255) & ~255;
        const L = Math.min(t.depthOrArrayLayers, 6);
        const buf = device.createBuffer({ size: bpr * bh * L, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const e = device.createCommandEncoder();
        e.copyTextureToBuffer({ texture: t, mipLevel: mip }, { buffer: buf, bytesPerRow: bpr, rowsPerImage: bh }, [bc ? bw * 4 : tw, bc ? bh * 4 : th, L]);
        g.queue.submit([e.finish()]);
        await buf.mapAsync(GPUMapMode.READ);
        const src = new Uint8Array(buf.getMappedRange()), dst = new Uint8Array(rowb * bh * L);
        for (let y = 0; y < bh * L; y++) dst.set(src.subarray(y * bpr, y * bpr + rowb), y * rowb);
        buf.unmap(); buf.destroy();
        let bin = "";
        for (let i = 0; i < dst.length; i += 32768) bin += String.fromCharCode.apply(null, dst.subarray(i, i + 32768));
        raw[mip ? `${id}m${mip}` : id] = { fmt: t.format, w: tw, h: th * L, data: btoa(bin) };
      }
      // debug: window.uewCaptureBuf dumps the buffers the first depth-only and first multi-target draws read (base64)
      const bufs = {};
      if (window.uewCaptureBuf) {
        const pick = [];
        for (const e of cap.events) for (const d of e.draws || []) {
          const nt = (d.targets || []).length;
          if (!pick.some(p => p.k === "depth") && !nt && d.depth && d.depth.depthWriteEnabled) pick.push({ k: "depth", d });
          if (!pick.some(p => p.k === "base") && nt >= 4) pick.push({ k: "base", d });
        }
        for (const e of cap.events) { const d = (e.draws || []).find(d => d.count === -1); if (d) { pick.push({ k: "indirect", d: { res: [[`b${d.instances}@0+0`]] } }); break; } }
        if (window.uewCaptureBufCount) for (const e of cap.events) for (const d of e.draws || []) if (d.count === window.uewCaptureBufCount) pick.push({ k: "count", d });
        for (const p of pick) for (const v of p.d.vbs || []) if (v[0] > 0) p.d.res.push([`b${v[1]}@0+0`]);
        for (const p of pick) for (const grp of p.d.res || []) for (const r of grp || []) {
          if (typeof r !== "string" || !/^b\d/.test(r) || bufs[r]) continue;
          const m = /^b(\d+)@(\d+)\+(\d+)$/.exec(r), src = g.o[+m[1]];
          if (!(src instanceof GPUBuffer)) continue;
          const off = +m[2], size = Math.min(+m[3] || (src.size - off), 4 << 20) & ~3;
          const buf = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          const e = device.createCommandEncoder();
          e.copyBufferToBuffer(src, off, buf, 0, size);
          g.queue.submit([e.finish()]);
          await buf.mapAsync(GPUMapMode.READ);
          const u = new Uint8Array(buf.getMappedRange());
          let bin = "";
          for (let i = 0; i < u.length; i += 32768) bin += String.fromCharCode.apply(null, u.subarray(i, i + 32768));
          buf.unmap(); buf.destroy();
          bufs[r] = btoa(bin);
        }
      }
      const perDraw = [];
      for (const r of cap.perDraw) {
        await r.buf.mapAsync(GPUMapMode.READ);
        const u = new Uint16Array(r.buf.getMappedRange());
        let neg = 0, huge = 0;
        for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w * 4; x++) {
          if ((x & 3) === 3) continue;
          const v = u[(y * r.bpr >> 1) + x];
          if (v & 0x8000 && v & 0x7FFF) neg++; else if ((v & 0x7FFF) > 0x63D0) huge++;
        }
        r.buf.unmap(); r.buf.destroy();
        perDraw.push({ pass: r.pass, draw: r.draw, ps: r.ps, tex: r.tex, neg, huge });
      }
      const px = [];
      for (const r of cap.px) {
        await r.buf.mapAsync(GPUMapMode.READ);
        const dv = new DataView(r.buf.getMappedRange());
        const h2f = (u) => { const e = (u >> 10) & 31, m = u & 1023, sg = u & 32768 ? -1 : 1; return e === 0 ? sg * m * 5.96e-8 : e === 31 ? NaN : sg * (1 + m / 1024) * Math.pow(2, e - 15); };
        for (const [x, y] of window.uewCapturePixels) {
          if (x >= r.w || y >= r.h) continue;
          const o = y * r.bpr + x * r.bpp;
          const val = r.kind === "z" ? [dv.getFloat32(o, true)] : [0, 2, 4, 6].map(k => +h2f(dv.getUint16(o + k, true)).toPrecision(5));
          px.push({ kind: r.kind, x, y, pass: r.pass, draw: r.draw, ps: r.ps, vs: r.vs, n: r.n, first: r.first, val });
        }
        r.buf.unmap(); r.buf.destroy();
      }
      Module.uewgCaptured = { events: cap.events, images: out, shaders: g.capShaders, raw, perDraw, px, bufs };
      console.log(`[webgpu] captured frame ${g.frames}: ${cap.events.length} events, ${out.length} targets`);
    };
    g.capShaders = {};
    g.stat = { pass: 0, reopen: 0, write: 0, writeBytes: 0, ringCopy: 0, texWrite: 0, bg: 0, draws: 0, mips: 0, mipPasses: 0, clears: 0, clearTargets: 0, mipViews: 0, mipBGs: 0, submits: 0 };
    g.openPass = () => {
      g.passBudget();
      g.stat.pass++;
      // the reopen descriptor always loads; the first opening takes over matching pending clears
      let desc = g.lastPass;
      if (g.pendClears.length) {
        const ca = desc.colorAttachments.map(a => a && { ...a }), za = desc.depthStencilAttachment && { ...desc.depthStencilAttachment };
        for (const pc of g.pendClears) {
          for (const c of pc.color) {
            if (!c) continue;
            const k = ca.findIndex(a => a && a.view === c.view && (a.depthSlice ?? -1) === (c.slice >= 0 ? c.slice : -1));
            if (k >= 0) { ca[k].loadOp = "clear"; ca[k].clearValue = c.clear; c.view = null; }
          }
          if (pc.depth && za && za.view === pc.depth.view && !za.depthReadOnly && !(pc.depth.stencil && pc.depth.sclear !== undefined && za.stencilReadOnly)) {
            if (pc.depth.dclear !== undefined) { za.depthLoadOp = "clear"; za.depthClearValue = pc.depth.dclear; }
            if (pc.depth.sclear !== undefined && za.stencilLoadOp) { za.stencilLoadOp = "clear"; za.stencilClearValue = pc.depth.sclear; }
            pc.depth = null;
          }
          pc.color = pc.color.filter(c => c && c.view);
        }
        g.pendClears = g.pendClears.filter(pc => pc.color.length || pc.depth);
        g.flushClears();
        desc = { colorAttachments: ca, depthStencilAttachment: za };
      }
      g.pass = g.encoder().beginRenderPass(desc);
      if (g.cap) g.cap.cur = { pass: g.cap.events.length, desc, draws: [] };
    };
    const ai = adapter.info || {};
    console.log(`[webgpu] GPU: ${[ai.vendor, ai.architecture, ai.description].filter(x => x).join(" / ") || "not reported"}${ai.isFallbackAdapter ? " (software fallback!)" : ""}; features: ${features.join(" ")}`);
    // integrated GPUs run the same passes several times slower: shorter submissions keep each well inside the watchdog
    if (/intel|integrated/i.test(`${ai.vendor} ${ai.architecture} ${ai.description}`)) {
      g.passLimit = 16;
      g.queueLimit = 8 << 20;
      console.log("[webgpu] this may be the integrated GPU: Windows Settings > System > Display > Graphics, set your browser to High performance");
    }
    // bit 1: 24-bit depth can be stored as 32-bit float (more precise, and readable by copies)
    return 1 | (g.features.has("depth32float-stencil8") ? 2 : 0);
  },

  uewg_max_dynamic_ubo__sig: 'i',
  uewg_max_dynamic_ubo: function () { return Module.uewg.device.limits.maxDynamicUniformBuffersPerPipelineLayout; },
  uewg_max_storage__sig: 'i',
  uewg_max_storage: function () { return Module.uewg.device.limits.maxStorageBuffersPerShaderStage; },

  uewg_has_feature__sig: 'ip',
  uewg_has_feature: function (name) { return Module.uewg.features.has(UTF8ToString(name)) ? 1 : 0; },

  uewg_buffer_create__sig: 'iii',
  uewg_buffer_create: function (size, usage) {
    const g = Module.uewg;
    let u = GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    if (usage & 1) u |= GPUBufferUsage.VERTEX;
    if (usage & 2) u |= GPUBufferUsage.INDEX;
    if (usage & 4) u |= GPUBufferUsage.UNIFORM;
    if (usage & 8) u |= GPUBufferUsage.STORAGE;
    if (usage & 16) u |= GPUBufferUsage.INDIRECT;
    try { return g.add(g.device.createBuffer({ size: Math.max(256, (size + 255) & ~255), usage: u })); }
    catch (e) { console.log("[webgpu] buffer " + e.message); return 0; }
  },

  // typed buffer views read through an expanded copy (one vec4<u32> per element); for buffers the GPU writes, the copy
  // is made on the GPU from the real buffer, so compute results reach later reads
  uewg_expand_typed__sig: 'viiiiii',
  uewg_expand_typed: function (srcId, dstId, first, n, fmt, bpe) {
    const g = Module.uewg, src = g.o[srcId], dst = g.o[dstId];
    if (!src || !dst || !n) return;
    if (!g.expand) {
      const m = g.device.createShaderModule({ code: `struct P { first: u32, n: u32, fmt: u32, bpe: u32 }
@group(0) @binding(0) var<storage, read> src: array<u32>;
@group(0) @binding(1) var<storage, read_write> dst: array<vec4<u32>>;
@group(0) @binding(2) var<uniform> p: P;
fn b8(o: u32) -> u32 { return (src[o >> 2u] >> ((o & 3u) * 8u)) & 0xFFu; }
fn b16(o: u32) -> u32 { return b8(o) | (b8(o + 1u) << 8u); }
fn w32(o: u32) -> u32 { return b16(o) | (b16(o + 2u) << 16u); }
fn fb(x: f32) -> u32 { return bitcast<u32>(x); }
fn h(o: u32) -> u32 { return fb(unpack2x16float(b16(o)).x); }
fn un8(o: u32) -> u32 { return fb(f32(b8(o)) / 255.0); }
fn sn8(o: u32) -> u32 { return fb(max(f32(i32(b8(o) << 24u) >> 24u) / 127.0, -1.0)); }
fn un16(o: u32) -> u32 { return fb(f32(b16(o)) / 65535.0); }
fn sn16(o: u32) -> u32 { return fb(max(f32(i32(b16(o) << 16u) >> 16u) / 32767.0, -1.0)); }
fn si8(o: u32) -> u32 { return bitcast<u32>(i32(b8(o) << 24u) >> 24u); }
fn si16(o: u32) -> u32 { return bitcast<u32>(i32(b16(o) << 16u) >> 16u); }
fn small(v: u32, sh: u32) -> u32 { return fb(unpack2x16float(v << sh).x); }
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = id.x + id.y * 4194240u;
  if (i >= p.n) { return; }
  let o = (p.first + i) * p.bpe;
  var r = vec4<u32>(0u, 0u, 0u, 0x3F800000u);
  switch p.fmt {
    case 2u, 3u, 4u: { r = vec4<u32>(w32(o), w32(o + 4u), w32(o + 8u), w32(o + 12u)); }
    case 6u, 7u, 8u: { r.x = w32(o); r.y = w32(o + 4u); r.z = w32(o + 8u); }
    case 16u, 17u, 18u: { r.x = w32(o); r.y = w32(o + 4u); }
    case 10u: { r = vec4<u32>(h(o), h(o + 2u), h(o + 4u), h(o + 6u)); }
    case 34u: { r.x = h(o); r.y = h(o + 2u); }
    case 54u: { r.x = h(o); }
    case 28u, 29u: { r = vec4<u32>(un8(o), un8(o + 1u), un8(o + 2u), un8(o + 3u)); }
    case 87u: { r = vec4<u32>(un8(o + 2u), un8(o + 1u), un8(o), un8(o + 3u)); }
    case 88u: { r.x = un8(o + 2u); r.y = un8(o + 1u); r.z = un8(o); }
    case 30u: { r = vec4<u32>(b8(o), b8(o + 1u), b8(o + 2u), b8(o + 3u)); }
    case 12u: { r = vec4<u32>(b16(o), b16(o + 2u), b16(o + 4u), b16(o + 6u)); }
    case 36u: { r.x = b16(o); r.y = b16(o + 2u); }
    case 57u: { r.x = b16(o); }
    case 62u: { r.x = b8(o); }
    case 61u: { r.x = un8(o); }
    case 56u: { r.x = un16(o); }
    case 35u: { r.x = un16(o); r.y = un16(o + 2u); }
    case 11u: { r = vec4<u32>(un16(o), un16(o + 2u), un16(o + 4u), un16(o + 6u)); }
    case 31u: { r = vec4<u32>(sn8(o), sn8(o + 1u), sn8(o + 2u), sn8(o + 3u)); }
    case 51u: { r.x = sn8(o); r.y = sn8(o + 1u); }
    case 63u: { r.x = sn8(o); }
    case 13u: { r = vec4<u32>(sn16(o), sn16(o + 2u), sn16(o + 4u), sn16(o + 6u)); }
    case 37u: { r.x = sn16(o); r.y = sn16(o + 2u); }
    case 58u: { r.x = sn16(o); }
    case 49u: { r.x = un8(o); r.y = un8(o + 1u); }
    case 50u: { r.x = b8(o); r.y = b8(o + 1u); }
    case 32u: { r = vec4<u32>(si8(o), si8(o + 1u), si8(o + 2u), si8(o + 3u)); }
    case 52u: { r.x = si8(o); r.y = si8(o + 1u); }
    case 64u: { r.x = si8(o); }
    case 14u: { r = vec4<u32>(si16(o), si16(o + 2u), si16(o + 4u), si16(o + 6u)); }
    case 38u: { r.x = si16(o); r.y = si16(o + 2u); }
    case 59u: { r.x = si16(o); }
    case 24u: { let v = w32(o); r = vec4<u32>(fb(f32(v & 1023u) / 1023.0), fb(f32((v >> 10u) & 1023u) / 1023.0), fb(f32((v >> 20u) & 1023u) / 1023.0), fb(f32(v >> 30u) / 3.0)); }
    case 25u: { let v = w32(o); r = vec4<u32>(v & 1023u, (v >> 10u) & 1023u, (v >> 20u) & 1023u, v >> 30u); }
    case 26u: { let v = w32(o); r.x = small(v & 2047u, 4u); r.y = small((v >> 11u) & 2047u, 4u); r.z = small(v >> 22u, 5u); }
    default: { r.x = w32(o); }
  }
  dst[i] = r;
}` });
      g.expand = g.device.createComputePipeline({ layout: "auto", compute: { module: m, entryPoint: "main" } });
    }
    const ub = g.device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    g.queue.writeBuffer(ub, 0, new Uint32Array([first, n, fmt, bpe]));
    const bg = g.device.createBindGroup({ layout: g.expand.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: src } }, { binding: 1, resource: { buffer: dst } }, { binding: 2, resource: { buffer: ub } }] });
    g.endPass();
    const cp = g.encoder().beginComputePass();
    cp.setPipeline(g.expand);
    cp.setBindGroup(0, bg);
    const groups = Math.ceil(n / 64);
    cp.dispatchWorkgroups(Math.min(groups, 65535), Math.ceil(groups / 65535));
    cp.end();
    (g.expandTmp || (g.expandTmp = [])).push(ub);
  },

  uewg_buffer_write__sig: 'viipi',
  uewg_buffer_write: function (id, offset, ptr, size) {
    const g = Module.uewg, b = g.o[id];
    if (!b) return;
    const n = Math.min((size + 3) & ~3, b.size - offset);
    if (n > 0) {
      g.queue.writeBuffer(b, offset, HEAPU8, ptr, n);
      g.stat.write++; g.stat.writeBytes += n; g.queued(n);
      if (g.stat.by) g.stat.by.set(id, [(g.stat.by.get(id) || [0])[0] + n, b.size, offset]);
    }
  },

  uewg_buffer_copy__sig: 'viiiii',
  uewg_buffer_copy: function (src, srcOff, dst, dstOff, size) {
    const g = Module.uewg, a = g.o[src], b = g.o[dst];
    if (!a || !b) return;
    g.endPass();
    const n = Math.min(size, a.size - srcOff, b.size - dstOff) & ~3;
    if (n > 0) g.encoder().copyBufferToBuffer(a, srcOff, b, dstOff, n);
  },

  uewg_buffer_copy_ring__sig: 'viiiii',
  uewg_buffer_copy_ring: function (ringOff, dst, dstOff, size, ringUsed) {
    const g = Module.uewg, b = g.o[dst];
    if (!b) return;
    g.endPass();
    const n = Math.min(size, b.size - dstOff);
    if (n > 0) { g.encoder().copyBufferToBuffer(g.ring, ringOff, b, dstOff, n); g.stat.ringCopy++; }
  },

  uewg_texture_create__sig: 'ip',
  uewg_texture_create: function (jsonPtr) {
    const g = Module.uewg;
    const d = JSON.parse(UTF8ToString(jsonPtr));
    let usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC;
    if (d.rt) usage |= GPUTextureUsage.RENDER_ATTACHMENT;
    if (d.uav) usage |= GPUTextureUsage.STORAGE_BINDING;
    try {
      const t = g.device.createTexture({ size: [d.w, d.h, d.d], mipLevelCount: d.mips, format: d.format, dimension: d.dim, usage, viewFormats: d.viewFormats || [] });
      g.hitch.tex++; g.hitch.texPx += d.w * d.h * d.d;
      const id = g.add(t);
      if (g.capFrame) t.__id = id;
      return id;
    } catch (e) { console.log("[webgpu] texture " + d.format + ": " + e.message); return 0; }
  },

  uewg_texture_write__sig: 'viiiiiiiipiii',
  uewg_texture_write: function (id, mip, x, y, z, w, h, d, ptr, bpr, rows, size) {
    const g = Module.uewg, t = g.o[id];
    if (!t) return;
    // compressed uploads cover whole blocks, even for mips smaller than one
    if (/^(bc|etc2|eac|astc)/.test(t.format)) { w = (w + 3) & ~3; h = (h + 3) & ~3; }
    g.stat.texWrite++;
    g.hitch.upBytes += bpr * rows * d;
    g.atlasEpoch++;
    try { g.queue.writeTexture({ texture: t, mipLevel: mip, origin: [x, y, z] }, HEAPU8, { offset: ptr, bytesPerRow: bpr, rowsPerImage: rows }, [w, h, d]); g.queued(bpr * rows * d); }
    catch (e) { if (g.errors++ < 40) console.log("[webgpu] upload " + e.message); }
  },

  // an upload ordered with the encoder's commands: the rows are in the ring (bytesPerRow a multiple of 256)
  uewg_texture_copy_ring__sig: 'viiiiiiiiiii',
  uewg_texture_copy_ring: function (ringOff, id, mip, x, y, z, w, h, d, bpr, rows) {
    const g = Module.uewg, t = g.o[id];
    if (!t) return;
    if (/^(bc|etc2|eac|astc)/.test(t.format)) { w = (w + 3) & ~3; h = (h + 3) & ~3; }
    g.endPass();
    g.stat.texWrite++;
    try { g.encoder().copyBufferToTexture({ buffer: g.ring, offset: ringOff, bytesPerRow: bpr, rowsPerImage: rows }, { texture: t, mipLevel: mip, origin: [x, y, z] }, [w, h, d]); }
    catch (e) { if (g.errors++ < 40) console.log("[webgpu] ring upload " + e.message); }
  },

  uewg_view_create__sig: 'ip',
  uewg_view_create: function (jsonPtr) {
    const g = Module.uewg;
    const d = JSON.parse(UTF8ToString(jsonPtr));
    const t = g.o[d.tex];
    if (!t) return 0;
    const desc = { dimension: d.dim, baseMipLevel: d.mip, mipLevelCount: d.mips, baseArrayLayer: d.layer, arrayLayerCount: d.layers, aspect: d.aspect };
    if (d.format) desc.format = d.format;
    if (d.swizzle && g.features.has("texture-component-swizzle")) desc.swizzle = d.swizzle;
    try {
      const v = t.createView(desc);
      v.__w = Math.max(1, t.width >> d.mip); v.__h = Math.max(1, t.height >> d.mip);
      v.__tex = t; v.__mip = d.mip; v.__layer = d.layer;
      v.__format = desc.format || t.format;
      return g.add(v);
    } catch (e) { if (g.errors++ < 40) console.log("[webgpu] view " + e.message); return 0; }
  },

  uewg_sampler_create__sig: 'ip',
  uewg_sampler_create: function (jsonPtr) {
    const g = Module.uewg;
    return g.add(g.device.createSampler(JSON.parse(UTF8ToString(jsonPtr))));
  },

  uewg_shader_create__sig: 'ip',
  uewg_shader_create: function (srcPtr) {
    const g = Module.uewg;
    let code = UTF8ToString(srcPtr);
    // debug: window.uewShaderPatch(code) may return a replacement source
    if (window.uewShaderPatch) code = window.uewShaderPatch(code) || code;
    g.hitch.sh++;
    if (window.uewLogCreates) console.log(`[create] shader ${code.length} chars`);
    const m = g.device.createShaderModule({ code });
    if (code.includes("struct FOut {")) m.__fragmentSource = code;
    if (Module.uewgDebug) console.log("[webgpu] shader " + code);
    m.getCompilationInfo().then(info => {
      for (const x of info.messages) if (x.type === "error" && g.errors++ < 40) console.log(`[webgpu] shader ${x.lineNum}:${x.linePos} ${x.message}`);
    });
    const id = g.add(m);
    if (g.capFrame) g.capShaders[id] = code;
    if (g.prof) g.prof.shaders.set(id, code);
    return id;
  },

  uewg_layout_create__sig: 'ip',
  uewg_layout_create: function (jsonPtr) {
    const g = Module.uewg;
    const groups = JSON.parse(UTF8ToString(jsonPtr));
    const bgls = groups.map(entries => entries.length ? g.device.createBindGroupLayout({ entries }) : g.emptyLayout);
    return g.add({ pl: g.device.createPipelineLayout({ bindGroupLayouts: bgls }), bgls });
  },

  uewg_render_pipeline_create__sig: 'ip',
  uewg_render_pipeline_create: function (jsonPtr) {
    const g = Module.uewg;
    const d = JSON.parse(UTF8ToString(jsonPtr));
    if (Module.uewgDebug) console.log("[webgpu] pipeline " + UTF8ToString(jsonPtr));
    g.hitch.pipe++;
    if (window.uewLogCreates) console.log(`[create] pipeline vs ${d.vs} ps ${d.ps}`);
    const desc = {
      layout: g.o[d.layout].pl,
      vertex: { module: g.o[d.vs], entryPoint: "main", buffers: d.buffers },
      fragment: d.ps ? { module: g.o[d.ps], entryPoint: "main", targets: d.targets } : undefined,
      primitive: d.primitive,
      depthStencil: d.depth,
      multisample: { mask: d.sampleMask >>> 0 },
    };
    const done = p => {
      if (g.capFrame) p.__d = d;
      p.__vs = d.vs; p.__ps = d.ps; p.__volumeAtlas = d.volumeAtlas;
      if (d.volumeAtlas && desc.fragment?.targets?.every(target => target)) p.__layerDesc = desc;
      return p;
    };
    if (g.asyncShaders()) {
      // compiled on the browser's worker threads; draws that need it are skipped until it is ready
      const id = g.add(null);
      g.pendingPipes++;
      g.pending.add(id);
      g.device.createRenderPipelineAsync(desc).then(p => { g.o[id] = done(p); g.pendingPipes--; g.pending.delete(id); Module.uewWake && Module.uewWake(); },
        e => { g.pendingPipes--; g.pending.delete(id); Module.uewWake && Module.uewWake(); if (g.errors++ < 40) console.log("[webgpu] pipeline " + e.message); });
      return id;
    }
    try { return g.add(done(g.device.createRenderPipeline(desc))); }
    catch (e) { if (g.errors++ < 40) console.log("[webgpu] pipeline " + e.message); return 0; }
  },

  // 1 when the pipeline can be used (or failed), 0 while it is still compiling and should be waited for
  uewg_pipe_ready__sig: 'ii',
  uewg_pipe_ready: function (id) { const g = Module.uewg; return g.skipPending || !g.pending.has(id) ? 1 : 0; },

  uewg_compute_pipeline_create__sig: 'iii',
  uewg_compute_pipeline_create: function (layoutId, cs) {
    const g = Module.uewg;
    const desc = { layout: g.o[layoutId].pl, compute: { module: g.o[cs], entryPoint: "main" } };
    const done = p => { p.__cs = cs; p.__ps = cs; return p; };
    if (g.asyncShaders()) {
      const id = g.add(null);
      g.pendingPipes++;
      g.pending.add(id);
      g.device.createComputePipelineAsync(desc).then(p => { g.o[id] = done(p); g.pendingPipes--; g.pending.delete(id); Module.uewWake && Module.uewWake(); },
        e => { g.pendingPipes--; g.pending.delete(id); Module.uewWake && Module.uewWake(); if (g.errors++ < 40) console.log("[webgpu] compute pipeline " + e.message); });
      return id;
    }
    try { return g.add(done(g.device.createComputePipeline(desc))); }
    catch (e) { if (g.errors++ < 40) console.log("[webgpu] compute pipeline " + e.message); return 0; }
  },

  uewg_bindgroup_create__sig: 'iiip',
  uewg_bindgroup_create: function (layoutId, group, jsonPtr) {
    const g = Module.uewg;
    if (window.uewLogCreates > 1) console.log(`[create] bindgroup`);
    g.stat.bg++;
    const layout = layoutId < 0 ? g.emptyLayout : g.o[layoutId].bgls[group];
    const entries = JSON.parse(UTF8ToString(jsonPtr)).map(e => {
      if (e.ring) return { binding: e.b, resource: { buffer: g.ring, offset: e.off || 0, size: e.size } };
      if (e.buf !== undefined) return { binding: e.b, resource: { buffer: g.o[e.buf], offset: e.off || 0, size: e.size } };
      if (e.dummy) { const x = g.dummy(e.dummy); return { binding: e.b, resource: x instanceof GPUBuffer ? { buffer: x } : x }; }
      return { binding: e.b, resource: g.o[e.id] };
    });
    try {
      const bg = g.device.createBindGroup({ layout, entries });
      if (g.capFrame) bg.__sz = JSON.parse(UTF8ToString(jsonPtr)).filter(e => e.ring).map(e => [e.b, e.off || -1, e.size]);
      if (g.capFrame) { const js = JSON.parse(UTF8ToString(jsonPtr));
        bg.__r = entries.map((e, i) => e.resource && e.resource.__tex ? e.resource.__tex.__id : e.resource && e.resource.buffer ? (js[i].buf !== undefined ? `b${js[i].buf}@${js[i].off || 0}+${js[i].size || 0}` : "b") : e.resource instanceof GPUSampler ? "s" : "?"); }
      return g.add(bg);
    }
    catch (e) { if (g.errors++ < 40) console.log("[webgpu] bind group " + e.message); return 0; }
  },

  // the same from a packed entry list (7 ints each: binding, kind, id, offset, size, dim, return type), no JSON
  uewg_bindgroup_bin__sig: 'iiipi',
  uewg_bindgroup_bin: function (layoutId, group, ptr, n) {
    const g = Module.uewg;
    g.stat.bg++;
    const layout = layoutId < 0 ? g.emptyLayout : g.o[layoutId].bgls[group];
    const dims = { 2: "1d", 5: "3d", 6: "cube", 7: "2d-array", 8: "2d-array", 9: "2d-array", 10: "cube-array" };
    const rets = ["float", "sint", "uint", "depth"];
    const dummies = [null, null, null, "buf", "sbuf", "stex"];
    const entries = [];
    for (let i = 0, p = ptr / 4; i < n; i++, p += 7) {
      const b = HEAP32[p], kind = HEAP32[p + 1], id = HEAP32[p + 2];
      if (kind == 0) entries.push({ binding: b, resource: g.o[id] });
      else if (kind == 1) entries.push({ binding: b, resource: { buffer: g.o[id], offset: HEAPU32[p + 3], size: HEAPU32[p + 4] } });
      else if (kind == 6) entries.push({ binding: b, resource: { buffer: g.ring, offset: HEAPU32[p + 3], size: HEAPU32[p + 4] } });
      else if (kind == 7) entries.push({ binding: b, resource: { buffer: g.o[id] } });
      else {
        const x = g.dummy(kind == 2 ? `${dims[HEAP32[p + 5]] || "2d"}:${rets[HEAP32[p + 6]] || "float"}` : dummies[kind]);
        entries.push({ binding: b, resource: x instanceof GPUBuffer ? { buffer: x } : x });
      }
    }
    try {
      const bg = g.device.createBindGroup({ layout, entries });
      if (g.capFrame) bg.__r = entries.map((e, i) => e.resource && e.resource.__tex ? e.resource.__tex.__id : e.resource && e.resource.buffer
        ? (HEAP32[ptr / 4 + 7 * i + 1] == 1 ? `b${HEAP32[ptr / 4 + 7 * i + 2]}@${e.resource.offset}+${e.resource.size}` : "b") : e.resource instanceof GPUSampler ? "s" : "?");
      return g.add(bg);
    }
    catch (e) { if (g.errors++ < 40) console.log("[webgpu] bind group " + e.message); return 0; }
  },

  // like release, but the id is never handed out again (cached bind groups may still name it)
  uewg_retire__sig: 'vi',
  uewg_retire: function (id) {
    const g = Module.uewg, x = g.o[id];
    if (!x) return;
    g.flushLayered();
    if (x instanceof GPUBuffer || x instanceof GPUTexture) x.destroy();
    g.o[id] = null;
    if (g.pst) g.pst.pass = null;
    if (g.rbl && g.rbl.size) for (const k of g.rbl.keys()) if (k.startsWith(id + ":")) g.rbl.delete(k);
  },

  uewg_release__sig: 'vi',
  uewg_release: function (id) {
    const g = Module.uewg, x = g.o[id];
    if (!x) return;
    g.flushLayered();
    if (x instanceof GPUBuffer || x instanceof GPUTexture) x.destroy();
    g.o[id] = null;
    if (g.pst) g.pst.pass = null;
    g.free.push(id);
  },

  uewg_begin_pass__sig: 'vp',
  uewg_begin_pass: function (jsonPtr) {
    const g = Module.uewg;
    g.endPass(true);
    const d = JSON.parse(UTF8ToString(jsonPtr));
    const colorAttachments = d.color.map(c => c ? { view: g.o[c.view], loadOp: "load", storeOp: "store", depthSlice: c.slice >= 0 ? c.slice : undefined } : null);
    let depthStencilAttachment;
    if (d.depth) {
      const z = d.depth;
      depthStencilAttachment = { view: g.o[z.view] };
      if (z.ro & 1) depthStencilAttachment.depthReadOnly = true;
      else Object.assign(depthStencilAttachment, { depthLoadOp: "load", depthStoreOp: "store" });
      if (z.stencil) {
        if (z.ro & 2) depthStencilAttachment.stencilReadOnly = true;
        else Object.assign(depthStencilAttachment, { stencilLoadOp: "load", stencilStoreOp: "store" });
      }
    }
    // binding targets does not draw: open the pass at the first draw, so target changes with nothing to draw cost nothing
    g.lastPass = { colorAttachments, depthStencilAttachment };
  },

  uewg_clear__sig: 'vpi',
  uewg_clear: function (jsonPtr, ringUsed) {
    const g = Module.uewg;
    g.endPass(true);
    const d = JSON.parse(UTF8ToString(jsonPtr));
    g.stat.clears = (g.stat.clears || 0) + 1;
    g.stat.clearTargets = (g.stat.clearTargets || 0) + d.color.length + (d.depth ? 1 : 0);
    g.capEvent({ clear: JSON.parse(JSON.stringify(d)) });
    for (const c of d.color) c.view = g.o[c.view];
    if (d.depth) d.depth.view = g.o[d.depth.view];
    // a later clear of the same target replaces an earlier one
    for (const pc of g.pendClears) {
      pc.color = pc.color.filter(c => !d.color.some(n => n.view === c.view && n.slice === c.slice));
      if (pc.depth && d.depth && pc.depth.view === d.depth.view && d.depth.dclear !== undefined && (d.depth.sclear !== undefined || !pc.depth.stencil)) pc.depth = null;
    }
    g.pendClears = g.pendClears.filter(pc => pc.color.length || pc.depth);
    g.pendClears.push(d);
  },

  // the hottest call (thousands a frame): an inline try instead of a closure per draw
  uewg_draw__sig: 'vp',
  uewg_draw: function (p) { try {
    const g = Module.uewg;
    if (g.pendingLayered.length) g.flushLayered();
    // a copy or dispatch since the last draw ended the pass: carry on with the same targets
    if (!g.pass && g.lastPass) { g.stat.reopen++; g.openPass(); }
    const pass = g.pass;
    if (!pass) { g.skip.nopass++; return; }
    const I = HEAP32, F = HEAPF32, U = HEAPU32;
    let i = p / 4;
    const pipeId = I[i++], pipe = g.o[pipeId];
    if (!pipe) { g.skip.nopipe++; return; }
    // state already set in this pass is not set again
    const offsetStride = 16;
    let st = g.pst;
    if (!st) {
      st = g.pst = { pass: null, pipe: -1, bg: new Int32Array(4), off: new Uint32Array(4 * offsetStride), nd: new Int32Array(4), vb: new Int32Array(48),
        vp: new Float32Array(6), sc: new Int32Array(4), sref: -1, bc: new Float32Array(4), ib: new Int32Array(3) };
    }
    if (st.pass !== pass) {
      st.pass = pass;
      st.pipe = st.sref = -1;
      st.bg.fill(-1);
      st.vb.fill(-2);
      st.vp.fill(NaN);
      st.sc.fill(-1);
      st.bc.fill(NaN);
      st.ib.fill(-2);
    }
    if (st.pipe !== pipeId) { pass.setPipeline(pipe); st.pipe = pipeId; }
    if (g.prof && g.prof.cur) { const c = g.prof.cur; c.draws++; c.pipes.set(pipeId, (c.pipes.get(pipeId) || 0) + 1); }
    const ngroups = I[i++];
    // a group whose object is gone would invalidate the whole frame's commands: drop just this draw
    for (let k = 0, j = i; k < ngroups; k++) {
      if (!g.o[I[j]]) {
        g.skip.nobg = (g.skip.nobg || 0) + 1;
        if ((g.nobgLogged = (g.nobgLogged || 0) + 1) <= 5) console.log(`[webgpu] draw skipped: bind group ${k} (id ${I[j]}) is missing, pipeline ${pipeId}`);
        return;
      }
      j += 2 + I[j + 1];
    }
    for (let k = 0; k < ngroups; k++) {
      const bg = I[i++], ndyn = I[i++];
      const base = k * offsetStride, cacheable = ndyn <= offsetStride;
      let same = cacheable && st.bg[k] === bg && st.nd[k] === ndyn;
      for (let d = 0; d < ndyn && same; d++) if (st.off[base + d] !== U[i + d]) same = false;
      if (!same) {
        // offsets straight from the heap: no array per call
        if (ndyn) pass.setBindGroup(k, g.o[bg], U, i, ndyn);
        else pass.setBindGroup(k, g.o[bg]);
        st.bg[k] = bg; st.nd[k] = ndyn;
        if (cacheable) for (let d = 0; d < ndyn; d++) st.off[base + d] = U[i + d];
      }
      i += ndyn;
    }
    const nvb = I[i++];
    for (let k = 0; k < nvb; k++) {
      const slot = I[i], id = I[i + 1], off = I[i + 2], o = slot * 3;
      if (st.vb[o] !== id || st.vb[o + 1] !== off) { pass.setVertexBuffer(slot, id === -3 ? g.ring : id < 0 ? g.zeroVB() : g.o[id], off); st.vb[o] = id; st.vb[o + 1] = off; }
      i += 3;
    }
    if (st.vp[0] !== F[i] || st.vp[1] !== F[i + 1] || st.vp[2] !== F[i + 2] || st.vp[3] !== F[i + 3] || st.vp[4] !== F[i + 4] || st.vp[5] !== F[i + 5]) {
      pass.setViewport(F[i], F[i + 1], F[i + 2], F[i + 3], F[i + 4], F[i + 5]);
      for (let k = 0; k < 6; k++) st.vp[k] = F[i + k];
    }
    i += 6;
    if (st.sc[0] !== I[i] || st.sc[1] !== I[i + 1] || st.sc[2] !== I[i + 2] || st.sc[3] !== I[i + 3]) {
      pass.setScissorRect(I[i], I[i + 1], I[i + 2], I[i + 3]);
      st.sc[0] = I[i]; st.sc[1] = I[i + 1]; st.sc[2] = I[i + 2]; st.sc[3] = I[i + 3];
    }
    i += 4;
    const sref = I[i] >>> 0;
    if (st.sref !== sref) { pass.setStencilReference(sref); st.sref = sref; }
    i++;
    if (st.bc[0] !== F[i] || st.bc[1] !== F[i + 1] || st.bc[2] !== F[i + 2] || st.bc[3] !== F[i + 3]) {
      pass.setBlendConstant([F[i], F[i + 1], F[i + 2], F[i + 3]]);
      for (let k = 0; k < 4; k++) st.bc[k] = F[i + k];
    }
    i += 4;
    const indexed = I[i++], count = I[i++], instances = I[i++], first = I[i++], baseVertex = I[i++], firstInstance = I[i++];
    // count -1: indirect, with the arguments buffer and offset in place of instances and first
    if (indexed) {
      if (st.ib[0] !== I[i] || st.ib[1] !== I[i + 1] || st.ib[2] !== I[i + 2]) {
        pass.setIndexBuffer(I[i] === -3 ? g.ring : g.o[I[i]], I[i + 1] ? "uint32" : "uint16", I[i + 2]);
        for (let k = 0; k < 3; k++) st.ib[k] = I[i + k];
      }
      if (count === -1) pass.drawIndexedIndirect(g.o[instances], first);
      else pass.drawIndexed(count, instances, first, baseVertex, firstInstance);
      g.stat.draws++;
    } else if (count === -1) pass.drawIndirect(g.o[instances], first);
    else pass.draw(count, instances, first, firstInstance);
    if (g.cap && g.cap.cur && g.cap.cur.draws.length < 3000) {
      const pd = pipe.__d || {};
      const groups = [], cbs = {};
      for (let k = 0, j = p / 4 + 2; k < ngroups; k++) {
        const bg = g.o[I[j]], nd = I[j + 1];
        groups.push(bg && bg.__r);
        // constant buffer contents straight from the ring (first draws of a pass only)
        if (bg && bg.__sz && (g.cap.cur.draws.length < 8 || count === window.uewCaptureBufCount)) {
          let d = 0;
          for (const [b, off, size] of bg.__sz) {
            const o = off >= 0 ? off : U[j + 2 + d++];
            cbs[`${k}:${b}`] = Array.from(HEAPF32.subarray((g.ringPtr + o) / 4, (g.ringPtr + o + size) / 4)).map(x => +x.toPrecision(5));
          }
        }
        j += 2 + nd;
      }
      g.cap.cur.draws.push({ vs: pd.vs, ps: pd.ps, count, instances, indexed, first, baseVertex, topo: pd.primitive && pd.primitive.topology, targets: pd.targets, depth: pd.depth, buffers: pd.buffers, prim: pd.primitive, vp: Array.from(st.vp), sc: Array.from(st.sc), sref, res: groups, cbs, firstInstance, vbs: Array.from({ length: 16 }, (_, k) => [k, st.vb[k * 3], st.vb[k * 3 + 1]]).filter(v => v[1] > 0) });
      // debug: window.uewCapturePixels = [[x, y], ...] samples depth and colour target 0 there after every draw
      if (window.uewCapturePixels && g.cap.px.length < 400) {
        pass.end();
        const enc = g.encoder(), atts = [];
        const z = g.lastPass.depthStencilAttachment, zt = z && z.view.__tex;
        if (zt && zt.format === "depth32float-stencil8") atts.push(["z", zt, "depth-only", 4]);
        const c0 = g.lastPass.colorAttachments[0], ct = c0 && c0.view.__tex;
        if (ct && ct.format === "rgba16float" && ct.dimension === "2d") atts.push(["c", ct, "all", 8]);
        for (const [kind, t, aspect, bpp] of atts) {
          // depth can only be copied whole
          const bpr = (t.width * bpp + 255) & ~255;
          const buf = g.device.createBuffer({ size: bpr * t.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          enc.copyTextureToBuffer({ texture: t, aspect }, { buffer: buf, bytesPerRow: bpr, rowsPerImage: t.height }, [t.width, t.height, 1]);
          g.cap.px.push({ buf, kind, bpr, bpp, w: t.width, h: t.height, pass: g.cap.cur.pass, draw: g.cap.cur.draws.length - 1, ps: pd.ps, vs: pd.vs, n: count, first });
        }
        g.pass = g.encoder().beginRenderPass(g.lastPass);
      }
      // debug: window.uewCapturePerDraw reads colour target 0 back after every draw of the frame
      const a0 = window.uewCapturePerDraw && g.lastPass.colorAttachments[0], t0 = a0 && a0.view.__tex;
      if (t0 && t0.format === "rgba16float" && t0.dimension === "2d" && g.cap.perDraw.length < 200) {
        g.pass.end();
        const w = t0.width, h = t0.height, bpr = (w * 8 + 255) & ~255;
        const buf = g.device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        g.encoder().copyTextureToBuffer({ texture: t0 }, { buffer: buf, bytesPerRow: bpr, rowsPerImage: h }, [w, h, 1]);
        g.cap.perDraw.push({ buf, w, h, bpr, pass: g.cap.cur.pass, draw: g.cap.cur.draws.length - 1, ps: pd.ps, tex: t0.__id });
        g.pass = g.encoder().beginRenderPass(g.lastPass);
      }
    }
    g.draws++;
  } catch (e) { Module.uewg.fail("draw", e); } },

  uewg_dispatch__sig: 'vp',
  uewg_dispatch: function (p) { Module.uewg.guard("dispatch", () => {
    const g = Module.uewg, I = HEAP32;
    let i = p / 4;
    const pipe = g.o[I[i++]];
    const cb = I[i++], ndyn = I[i++];
    const dyn0 = i;
    i += ndyn;
    const res = I[i++], x = I[i++], y = I[i++], z = I[i++];
    if (!pipe) return;
    g.passBudget();
    g.endPass();
    const cp = g.encoder().beginComputePass();
    cp.setPipeline(pipe);
    if (g.prof && g.prof.cur) { g.prof.cur.draws++; g.prof.cur.pipes.set(I[p / 4], 1); }
    cp.setBindGroup(0, g.o[cb], HEAPU32, dyn0, ndyn);
    cp.setBindGroup(1, g.o[res]);
    if (x === -1) cp.dispatchWorkgroupsIndirect(g.o[y], z);
    else cp.dispatchWorkgroups(x, y, z);
    cp.end();
    if (g.cap) g.capEvent({ dispatch: [x, y, z], cs: pipe.__cs, res: g.o[res] && g.o[res].__r });
  }); },

  // Geometry shader emulation buckets triangles and prepares indirect draws for each layer.
  uewg_gs__sig: 'vp',
  uewg_gs: function (p) { Module.uewg.guard("gs", () => {
    const g = Module.uewg, I = HEAP32, F = HEAPF32;
    let i = p / 4;
    const cpipe = g.o[I[i++]], wx = I[i++], wy = I[i++], nl = I[i++], cap = I[i++], args = g.o[I[i++]];
    const inlineArgs = I[i++];
    if (g.noGs) { g.draws++; return; }
    if (g.gsLog) {
      const k = `wx${wx} wy${wy} nl${nl} cap${cap}`;
      g._gsSeen = g._gsSeen || new Set();
      if (!g._gsSeen.has(k)) { g._gsSeen.add(k); console.log(`[gslog] dispatch ${wx}x${wy} (${wx * wy * 64} invocations), ${nl} layers, scratch cap ${cap}, cpipe ${cpipe}`); }
    }
    const groups = () => {
      const r = [];
      for (let k = 0; k < 4; k++) {
        const bg = g.o[I[i++]], nd = I[i++];
        // Both compute and render may run after Wasm has reused the packet.
        r.push([bg, HEAPU32.slice(i, i + nd)]);
        i += nd;
      }
      return r;
    };
    const cg = groups();
    const rpipe = g.o[I[i++]];
    const rg = groups();
    const vp = [F[i], F[i + 1], F[i + 2], F[i + 3], F[i + 4], F[i + 5]]; i += 6;
    const sc = [I[i], I[i + 1], I[i + 2], I[i + 3]]; i += 4;
    const sref = I[i++] >>> 0, bc = [F[i], F[i + 1], F[i + 2], F[i + 3]]; i += 4;
    const ncol = I[i++], hasDepth = I[i++], stencil = I[i++], ro = I[i++];
    const batchLimit = I[i++], slot = I[i++], firstLayer = I[i++], endLayer = I[i++];
    if (!cpipe || !rpipe || !args) { g.skip.nopipe++; return; }
    const attachments = I.slice(i, i + nl * (ncol * 2 + hasDepth));
    const pending = g.pendingLayered;
    const deferDraw = batchLimit > 1 && g.batchLayered && !g.cap && cg.every(x => x[0]) && rg.every(x => x[0]);
    const first = pending[0];
    const append = deferDraw && first && pending.length < Math.min(batchLimit, first.batchLimit) && first.nl === nl && first.ncol === ncol &&
      !pending.some(draw => draw.slot === slot) && attachments.every((id, index) => first.attachments[index] === id);
    g.endPass(false, append);
    let fixGroup;
    if (!inlineArgs && !g.gsFix) {
      const m = g.device.createShaderModule({ code: `@group(0) @binding(0) var<storage, read_write> a: array<u32>; @group(0) @binding(1) var<uniform> q: vec4<u32>;
        @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>) { let l = id.x; if (l >= q.y) { return; }
        a[l * 4u] = min(a[l * 4u], q.x); a[l * 4u + 1u] = 1u; a[l * 4u + 2u] = l * q.x; a[l * 4u + 3u] = 0u; }` });
      g.gsFix = g.device.createComputePipeline({ layout: "auto", compute: { module: m, entryPoint: "main" } });
      g.gsFixLayout = g.gsFix.getBindGroupLayout(0);
      g.gsFixUB = new Map();
      g.gsFixGroups = new WeakMap();
    }
    if (!inlineArgs) {
      const key = cap + ":" + nl;
      let ub = g.gsFixUB.get(key);
      if (!ub) { ub = g.device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }); g.queue.writeBuffer(ub, 0, new Uint32Array([cap, nl, 0, 0])); g.gsFixUB.set(key, ub); }
      let groupsForArgs = g.gsFixGroups.get(args);
      if (!groupsForArgs) g.gsFixGroups.set(args, groupsForArgs = new Map());
      fixGroup = groupsForArgs.get(ub);
      if (!fixGroup) {
        fixGroup = g.device.createBindGroup({ layout: g.gsFixLayout, entries: [{ binding: 0, resource: { buffer: args } }, { binding: 1, resource: { buffer: ub } }] });
        groupsForArgs.set(ub, fixGroup);
      }
    }
    const draw = { cpipe, cg, wx, wy, fixGroup, pipe: rpipe, args, slot, batchLimit, groups: rg, viewport: vp, scissor: sc, stencilRef: sref, blend: bc,
      attachments, nl, ncol, hasDepth, stencil, ro, firstLayer, endLayer };
    if (deferDraw) {
      pending.push(draw);
      if (pending.length === Math.min(batchLimit, pending[0].batchLimit)) g.flushLayered();
    } else {
      g.expandLayers([draw]);
      g.drawLayers([draw]);
    }
    g.capEvent({ gs: nl, cap, inlineArgs: !!inlineArgs });
    g.draws++;
  }); },

  uewg_copy_texture__sig: 'viiiiiiiiiiiiiii',
  uewg_copy_texture: function (src, smip, slayer, sx, sy, sz, dst, dmip, dlayer, dx, dy, dz, w, h, d) {
    const g = Module.uewg;
    g.endPass();
    const isC = t => t && /^(bc|etc2|eac|astc)/.test(t.format);
    if (g.o[src] && g.o[dst] && isC(g.o[src]) !== isC(g.o[dst])) {
      // D3D copies between a block-compressed texture and an uncompressed one of the block's size (one texel per
      // block, e.g. RG32 <-> BC1); WebGPU only copies like formats, so the bytes go through a buffer
      const ct = isC(g.o[src]) ? g.o[src] : g.o[dst], bpu = /^(bc1|bc4)/.test(ct.format) ? 8 : 16;
      const uw = isC(g.o[src]) ? (w + 3) >> 2 : w, uh = isC(g.o[src]) ? (h + 3) >> 2 : h;
      const se = isC(g.o[src]) ? [uw * 4, uh * 4, d] : [uw, uh, d], de = isC(g.o[src]) ? [uw, uh, d] : [uw * 4, uh * 4, d];
      const bytesPerRow = (uw * bpu + 255) & ~255;
      try {
        const buf = g.device.createBuffer({ size: bytesPerRow * uh * d, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
        const enc = g.encoder();
        enc.copyTextureToBuffer({ texture: g.o[src], mipLevel: smip, origin: [sx, sy, sz + slayer] }, { buffer: buf, bytesPerRow, rowsPerImage: uh }, se);
        enc.copyBufferToTexture({ buffer: buf, bytesPerRow, rowsPerImage: uh }, { texture: g.o[dst], mipLevel: dmip, origin: [dx, dy, dz + dlayer] }, de);
      } catch (e) { if (g.errors++ < 40) console.log("[webgpu] copy " + e.message); }
      return;
    }
    if (isC(g.o[src])) { w = (w + 3) & ~3; h = (h + 3) & ~3; }
    try {
      g.encoder().copyTextureToTexture({ texture: g.o[src], mipLevel: smip, origin: [sx, sy, sz + slayer] },
        { texture: g.o[dst], mipLevel: dmip, origin: [dx, dy, dz + dlayer] }, [w, h, d]);
      g.capEvent({ copy: [src, smip, slayer, dst, dmip, dlayer, w, h, d] });
    } catch (e) { if (g.errors++ < 40) console.log("[webgpu] copy " + e.message); }
  },

  uewg_clear_buffer__sig: 'viii',
  uewg_clear_buffer: function (id, off, size) {
    const g = Module.uewg, b = g.o[id];
    if (!b) return;
    g.endPass();
    const n = Math.min(size, b.size - off) & ~3;
    if (n > 0) g.encoder().clearBuffer(b, off, n);
  },

  // GenerateMips: each level drawn from the one above with a linear filter
  uewg_gen_mips__sig: 'vi',
  uewg_gen_mips: function (id) { Module.uewg.guard("mips", () => {
    const g = Module.uewg, t = g.o[id];
    if (g.noMips) return;
    if (!(t instanceof GPUTexture) || t.mipLevelCount < 2 || t.dimension !== "2d" || /^(bc|depth|stencil)|int$/.test(t.format)) return;
    g.endPass();
    if (!g.mipMod) {
      g.mipMod = g.device.createShaderModule({ code: `@group(0) @binding(0) var t: texture_2d<f32>; @group(0) @binding(1) var s: sampler;
        struct V { @builtin(position) p: vec4<f32>, @location(0) uv: vec2<f32> };
        @vertex fn vs(@builtin(vertex_index) i: u32) -> V { let uv = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u)); var o: V; o.p = vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), 0.0, 1.0); o.uv = uv; return o; }
        @fragment fn fs(v: V) -> @location(0) vec4<f32> { return textureSampleLevel(t, s, v.uv, 0.0); }` });
      g.mipSampler = g.device.createSampler({ magFilter: "linear", minFilter: "linear" });
      g.mipPipes = new Map();
    }
    let pipe = g.mipPipes.get(t.format);
    if (!pipe) {
      pipe = g.device.createRenderPipeline({ layout: "auto", vertex: { module: g.mipMod, entryPoint: "vs" }, fragment: { module: g.mipMod, entryPoint: "fs", targets: [{ format: t.format }] } });
      g.mipPipes.set(t.format, pipe);
    }
    // the same textures are regenerated every frame: views and bind groups never change, so build them once
    const bgl = pipe.getBindGroupLayout(0);
    const view = (layer, k) => {
      const key = layer * 4096 + k;
      let v = t.__mipV && t.__mipV.get(key);
      if (!v) {
        v = t.createView({ dimension: "2d", baseMipLevel: k, mipLevelCount: 1, baseArrayLayer: layer, arrayLayerCount: 1 });
        (t.__mipV || (t.__mipV = new Map())).set(key, v);
        g.stat.mipViews = (g.stat.mipViews || 0) + 1;
      }
      return v;
    };
    const group = (layer, m) => {
      const key = layer * 4096 + m;
      let bg = t.__mipB && t.__mipB.get(key);
      if (!bg) {
        bg = g.device.createBindGroup({ layout: bgl, entries: [{ binding: 0, resource: view(layer, m - 1) }, { binding: 1, resource: g.mipSampler }] });
        (t.__mipB || (t.__mipB = new Map())).set(key, bg);
        g.stat.mipBGs = (g.stat.mipBGs || 0) + 1;
      }
      return bg;
    };
    g.stat.mips = (g.stat.mips || 0) + 1;
    if (g.mipLog) {
      const k = `${t.width}x${t.height} m${t.mipLevelCount} ${t.format} a${t.depthOrArrayLayers}`;
      g.mipSizes = g.mipSizes || new Map();
      g.mipSizes.set(k, (g.mipSizes.get(k) || 0) + 1);
    }
    let passes = 0;
    const enc = g.encoder();
    for (let layer = 0; layer < t.depthOrArrayLayers; layer++) for (let m = 1; m < t.mipLevelCount; m++, passes++) {
      const p = enc.beginRenderPass({ colorAttachments: [{ view: view(layer, m), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }] });
      p.setPipeline(pipe);
      p.setBindGroup(0, group(layer, m));
      p.draw(3);
      p.end();
    }
    g.stat.mipPasses = (g.stat.mipPasses || 0) + passes;
  }); },

  uewg_readback__async: true,
  uewg_readback__sig: 'viiiiiiipiiii',
  uewg_readback: async function (kind, id, mip, layer, w, h, d, ptr, pitch, slice, rowbytes, rows) {
    const g = Module.uewg, src = g.o[id];
    if (!src) return;
    g.flush(0);
    const bpr = kind ? (rowbytes + 255) & ~255 : 0, size = kind ? bpr * rows * d : (w + 3) & ~3;
    const tmp = g.device.createBuffer({ size: Math.max(4, size), usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = g.device.createCommandEncoder();
    try {
      if (kind) enc.copyTextureToBuffer({ texture: src, mipLevel: mip, origin: [0, 0, layer] }, { buffer: tmp, bytesPerRow: bpr, rowsPerImage: rows }, [w, h, d]);
      else enc.copyBufferToBuffer(src, 0, tmp, 0, Math.min(size, src.size));
      g.queue.submit([enc.finish()]);
      await tmp.mapAsync(GPUMapMode.READ);
    } catch (e) { if (g.errors++ < 40) console.log("[webgpu] readback " + e.message); tmp.destroy(); return; }
    const data = new Uint8Array(tmp.getMappedRange());
    // the heap may have grown while we waited
    if (!kind) HEAPU8.set(data.subarray(0, w), ptr);
    else for (let z = 0; z < d; z++) for (let y = 0; y < rows; y++)
      HEAPU8.set(data.subarray((z * rows + y) * bpr, (z * rows + y) * bpr + Math.min(rowbytes, pitch)), ptr + z * slice + y * pitch);
    tmp.unmap();
    tmp.destroy();
  },

  // the same copy without suspending: start, poll done, finish (green threads keep running meanwhile)
  uewg_readback_start__sig: 'iiiiiiiipiiii',
  uewg_readback_start: function (kind, id, mip, layer, w, h, d, ptr, pitch, slice, rowbytes, rows) {
    const g = Module.uewg, src = g.o[id];
    if (!src) return 0;
    g.flush(0);
    const bpr = kind ? (rowbytes + 255) & ~255 : 0, size = kind ? bpr * rows * d : (w + 3) & ~3;
    const tmp = g.device.createBuffer({ size: Math.max(4, size), usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = g.device.createCommandEncoder();
    try {
      if (kind) enc.copyTextureToBuffer({ texture: src, mipLevel: mip, origin: [0, 0, layer] }, { buffer: tmp, bytesPerRow: bpr, rowsPerImage: rows }, [w, h, d]);
      else enc.copyBufferToBuffer(src, 0, tmp, 0, Math.min(size, src.size));
      g.queue.submit([enc.finish()]);
    } catch (e) { if (g.errors++ < 40) console.log("[webgpu] readback " + e.message); tmp.destroy(); return 0; }
    g.hitch.rb++;
    const t = { kind, w, d, rows, bpr, rowbytes, ptr, pitch, slice, tmp, done: false, ok: false };
    const t0 = performance.now();
    tmp.mapAsync(GPUMapMode.READ).then(() => {
      t.ok = true; t.done = true;
      Module.uewWake && Module.uewWake();
      const ms = performance.now() - t0;
      if (ms > 50 && (g.rbSlow = (g.rbSlow || 0) + 1) < 60)
        console.log(`[readback] ${kind ? "texture" : "buffer"} ${w}x${h}x${d} (${size} bytes, ${src.format || ""}) took ${ms.toFixed(0)} ms`);
    },
      e => { if (g.errors++ < 40) console.log("[webgpu] readback " + e.message); t.done = true; });
    g.rb = g.rb || new Map();
    g.rbN = (g.rbN || 0) + 1;
    g.rb.set(g.rbN, t);
    return g.rbN;
  },
  // small reads the game repeats (probes, picking): hand back the newest finished copy at once and start the next one,
  // so the render thread never waits on the browser's map latency (2-3 frames). 0 = nothing finished yet: wait as usual.
  uewg_readback_latest__sig: 'iiiiiiiipiiii',
  uewg_readback_latest: function (kind, id, mip, layer, w, h, d, ptr, pitch, slice, rowbytes, rows) {
    const g = Module.uewg, src = g.o[id];
    if (!src || (typeof location !== "undefined" && /[?&]syncreadback=1/.test(location.search))) return 0;
    g.rbl = g.rbl || new Map();
    const k = id + ":" + mip + ":" + layer;
    let e = g.rbl.get(k);
    if (!e) { e = { busy: false, data: null }; g.rbl.set(k, e); }
    let got = 0;
    if (e.data) {
      const bpr = kind ? (rowbytes + 255) & ~255 : 0;
      if (!kind) HEAPU8.set(e.data.subarray(0, w), ptr);
      else for (let z = 0; z < d; z++) for (let y = 0; y < rows; y++)
        HEAPU8.set(e.data.subarray((z * rows + y) * bpr, (z * rows + y) * bpr + Math.min(rowbytes, pitch)), ptr + z * slice + y * pitch);
      got = 1;
    }
    if (!e.busy) {
      g.flush(0);
      const bpr = kind ? (rowbytes + 255) & ~255 : 0, size = kind ? bpr * rows * d : (w + 3) & ~3;
      const tmp = g.device.createBuffer({ size: Math.max(4, size), usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const enc = g.device.createCommandEncoder();
      try {
        if (kind) enc.copyTextureToBuffer({ texture: src, mipLevel: mip, origin: [0, 0, layer] }, { buffer: tmp, bytesPerRow: bpr, rowsPerImage: rows }, [w, h, d]);
        else enc.copyBufferToBuffer(src, 0, tmp, 0, Math.min(size, src.size));
        g.queue.submit([enc.finish()]);
      } catch (err) { tmp.destroy(); return got; }
      e.busy = true;
      tmp.mapAsync(GPUMapMode.READ).then(() => { e.data = new Uint8Array(tmp.getMappedRange()).slice(); tmp.unmap(); tmp.destroy(); e.busy = false; },
        () => { tmp.destroy(); e.busy = false; });
    }
    return got;
  },

  uewg_readback_done__sig: 'ii',
  uewg_readback_done: function (n) { const t = Module.uewg.rb && Module.uewg.rb.get(n); return !t || t.done ? 1 : 0; },
  uewg_readback_finish__sig: 'vi',
  uewg_readback_finish: function (n) {
    const g = Module.uewg, t = g.rb && g.rb.get(n);
    if (!t) return;
    g.rb.delete(n);
    if (t.ok) {
      const data = new Uint8Array(t.tmp.getMappedRange());
      if (!t.kind) HEAPU8.set(data.subarray(0, t.w), t.ptr);
      else for (let z = 0; z < t.d; z++) for (let y = 0; y < t.rows; y++)
        HEAPU8.set(data.subarray((z * t.rows + y) * t.bpr, (z * t.rows + y) * t.bpr + Math.min(t.rowbytes, t.pitch)), t.ptr + z * t.slice + y * t.pitch);
      t.tmp.unmap();
    }
    t.tmp.destroy();
  },

  uewg_copy_buffer__sig: 'viiiii',
  uewg_copy_buffer: function (src, soff, dst, doff, size) {
    const g = Module.uewg, s = g.o[src], d = g.o[dst];
    if (!s || !d) return;
    g.endPass();
    const n = Math.min((size + 3) & ~3, s.size - soff, d.size - doff);
    if (n > 0) g.encoder().copyBufferToBuffer(s, soff, d, doff, n);
  },

  uewg_present__sig: 'viiii',
  uewg_present: function (view, ringUsed, width, height) {
    const g = Module.uewg;
    Module.uewPresents = (Module.uewPresents || 0) + 1;
    // ?preslog=1: distribution of frame intervals; multiples of 16.7 ms mean the game is waiting for vsync,
    // a continuous spread means it is limited by its own work
    if (g.presLog) {
      const p = g.presLog, t = performance.now();
      if (p.last) {
        p.d.push(t - p.last);
        if (p.d.length >= 120) {
          const a = p.d.sort((x, y) => x - y), q = f => a[Math.min(a.length - 1, (a.length * f) | 0)].toFixed(1);
          const b = {}; for (const v of a) { const k = (Math.round(v / 4.2) * 4.2).toFixed(1); b[k] = (b[k] || 0) + 1; }
          console.log(`[preslog] n ${a.length} med ${q(0.5)} p10 ${q(0.1)} p90 ${q(0.9)} min ${a[0].toFixed(1)} max ${a[a.length - 1].toFixed(1)} ms; bins ${Object.entries(b).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, v]) => `${k}:${v}`).join(" ")}`);
          p.d = [];
        }
      }
      p.last = t;
    }
    if (g.prof) g.prof.frameEnd();
    // long frames: what happened in them (new shaders and pipelines, file downloads)
    const now = performance.now(), h = g.hitch, F = Module.uewFiles || {};
    const dt = h.last ? now - h.last : 0, prev = h.avg || dt;
    if (h.last) h.avg = h.avg ? h.avg * 0.9 + dt * 0.1 : dt;
    // a hitch: over 100 ms and well over the recent frames (a slow device's every frame isn't one)
    if (h.last && dt > 100 && dt > 2.5 * prev && g.frames > 60 && h.logged < 300) {
      h.logged++;
      console.log(`[hitch] ${(now - h.last).toFixed(0)} ms frame: ${h.sh + h.psh} new shaders, ${h.pipe + h.ppipe} new pipelines (this frame and the one before), ${h.rb} GPU readbacks, ` +
        `${(((F.fetched || 0) - h.bytes) / 1048576).toFixed(1)} MB in ${(F.requests || 0) - h.req} downloads (${((F.fetchMs || 0) - h.fms).toFixed(0)} ms waiting)`);
    }
    h.last = now; h.psh = h.sh; h.ppipe = h.pipe; h.sh = 0; h.pipe = 0; h.rb = 0; h.bytes = F.fetched || 0; h.req = F.requests || 0; h.fms = F.fetchMs || 0;
    g.endPass();
    const src = g.o[view];
    if (g.cap) g.capEvent({ present: view, tex: src && src.__tex && src.__tex.__id });
    if (src) {
      const nativeSize = width === g.ctx.canvas.width && height === g.ctx.canvas.height;
      const key = nativeSize ? "blitExact" : "blitScaled";
      let blit = g[key];
      if (!blit) {
        const code = `@group(0) @binding(0) var t: texture_2d<f32>;
          @group(0) @binding(1) var s: sampler;
          struct V { @builtin(position) p: vec4<f32>, @location(0) uv: vec2<f32> };
          @vertex fn vs(@builtin(vertex_index) i: u32) -> V { let uv = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u)); var o: V; o.p = vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), 0.0, 1.0); o.uv = uv; return o; }
          @fragment fn fs(v: V) -> @location(0) vec4<f32> { return vec4<f32>(textureSampleLevel(t, s, v.uv, 0.0).rgb, 1.0); }
          @fragment fn exact(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> { return vec4<f32>(textureLoad(t, vec2<i32>(p.xy), 0).rgb, 1.0); }`;
        const m = g.device.createShaderModule({ code });
        const pipeline = g.device.createRenderPipeline({ layout: "auto", vertex: { module: m, entryPoint: "vs" }, fragment: { module: m, entryPoint: nativeSize ? "exact" : "fs", targets: [{ format: g.canvasFormat }] }, primitive: { topology: "triangle-list" } });
        blit = g[key] = { pipeline, layout: pipeline.getBindGroupLayout(0), groups: new WeakMap(),
          sampler: nativeSize ? null : g.device.createSampler({ magFilter: "linear", minFilter: "linear" }) };
      }
      let bg = blit.groups.get(src);
      if (!bg) {
        const entries = [{ binding: 0, resource: src }];
        if (blit.sampler) entries.push({ binding: 1, resource: blit.sampler });
        bg = g.device.createBindGroup({ layout: blit.layout, entries });
        blit.groups.set(src, bg);
      }
      const p = g.encoder().beginRenderPass({ colorAttachments: [{ view: g.ctx.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1] }] });
      p.setPipeline(blit.pipeline);
      p.setBindGroup(0, bg);
      p.draw(3);
      p.end();
    }
    g.flush(ringUsed);
    let submitted;
    const fences = g.frameFences;
    if (fences) {
      submitted = g.queue.onSubmittedWorkDone();
      fences.push(submitted);
      const retire = () => {
        const i = fences.indexOf(submitted);
        if (i >= 0) fences.splice(i, 1);
      };
      submitted.then(retire, retire);
    }
    // ?frametime=1: split the frame period into production (frame request -> present) and GPU latency (submit -> done)
    if (g.ft) {
      const F = g.ft, now = performance.now();
      const q = Module.uewGoQ;
      const t0 = q && q.length ? q.shift() : now;
      const prod = now - t0;
      (submitted || g.queue.onSubmittedWorkDone()).then(() => {
        F.n++; F.prod += prod; F.lat += performance.now() - now;
        if (F.n >= 120) {
          console.log(`[frametime] prod ${(F.prod / F.n).toFixed(1)} ms, submit->done ${(F.lat / F.n).toFixed(1)} ms over ${F.n} frames`);
          F.n = 0; F.prod = 0; F.lat = 0;
        }
      }, () => {});
    }
    if (g.expandTmp && g.expandTmp.length) { const tmp = g.expandTmp; g.expandTmp = []; g.queue.onSubmittedWorkDone().then(() => tmp.forEach(b => b.destroy())); }
    g.lastPass = null;
    // Sample queue latency, reusing the frame's completion fence when available.
    if (g.frames % 30 === 0 && !h.gpuPending && (h.gpuLogged || 0) < 99) {
      const t0 = performance.now(), { tex, texPx, upBytes } = h;
      h.gpuPending = true;
      (submitted || g.queue.onSubmittedWorkDone()).then(() => {
        h.gpuPending = false;
        const ms = performance.now() - t0;
        if (ms > 150) {
          h.gpuLogged = (h.gpuLogged || 0) + 1;
          console.log(`[hitch] GPU took ${ms.toFixed(0)} ms for a frame: ${tex} textures made (${(texPx / 1e6).toFixed(1)} Mpx), ${(upBytes / 1048576).toFixed(1)} MB uploaded`);
        }
      }, () => { h.gpuPending = false; });
    }
    h.tex = h.texPx = h.upBytes = 0;
    g.frames++;
    if (g.capFrame && window.uewCaptureFrame) g.capFrame = window.uewCaptureFrame | 0;
    if (g.cap && g.frames === g.capFrame) { const c = g.cap; g.cap = null; g.capFinish(c); }
    if (g.capFrame && g.frames === g.capFrame - 1) g.cap = { events: [], reads: [], cur: null, perDraw: [], px: [] };
    if (g.frames === 1 || g.frames % 600 === 0) {
      const s = g.skip;
      console.log(`[webgpu] frame ${g.frames} (${g.draws} draws so far; skipped: ${s.nopass} no pass, ${s.nopipe} no pipeline, ${s.threw} threw${s.last ? " — " + s.last : ""})`);
      g.skip = { nopass: 0, nopipe: 0, threw: 0, last: "" };
      const top = [...g.errKinds].sort((a, b) => b[1] - a[1]).slice(0, 6);
      for (const [k, n] of top) console.log(`[webgpu]   ${n} x ${k}`);
      g.errKinds.clear();
      const st = g.stat, f = g.frames === 1 ? 1 : 600;
      if (Module.uewgStats || (typeof window != "undefined" && window.uewStats))
        if (st.by) console.log("[webgpu] biggest writers (id: bytes/frame, buffer size, last offset): " + [...st.by].sort((a, b) => b[1][0] - a[1][0]).slice(0, 5).map(([k, v]) => `${k}: ${(v[0] / f / 1024).toFixed(0)} KiB of ${(v[1] / 1024).toFixed(0)} KiB @${v[2]}`).join(", "));
        console.log(`[webgpu] per frame: ${(st.pass / f).toFixed(1)} passes (${(st.reopen / f).toFixed(1)} reopened), ${(st.write / f).toFixed(1)} buffer writes (${(st.writeBytes / f / 1024).toFixed(0)} KiB), ${(st.ringCopy / f).toFixed(1)} ring copies, ${(st.texWrite / f).toFixed(1)} texture uploads, ${(st.bg / f).toFixed(1)} bind groups made, ${(st.draws / f).toFixed(0)} draws, ${((st.mips || 0) / f).toFixed(1)} mip gens (${((st.mipPasses || 0) / f).toFixed(1)} passes, ${((st.mipViews || 0) / f).toFixed(1)} views, ${((st.mipBGs || 0) / f).toFixed(1)} groups), ${((st.clears || 0) / f).toFixed(1)} clears (${((st.clearTargets || 0) / f).toFixed(1)} targets), ${((st.submits || 0) / f).toFixed(2)} submits`);
      if (g.mipSizes && g.mipSizes.size) {
        console.log("[webgpu] mip targets: " + [...g.mipSizes].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => `${((n / f)).toFixed(1)}/f ${k}`).join(", "));
        g.mipSizes.clear();
      }
      g.stat = { pass: 0, reopen: 0, write: 0, writeBytes: 0, ringCopy: 0, texWrite: 0, bg: 0, draws: 0, mips: 0, mipPasses: 0, clears: 0, clearTargets: 0, mipViews: 0, mipBGs: 0, submits: 0, by: (Module.uewgStats || (typeof window != "undefined" && window.uewStats)) ? new Map() : null };
    }
  },

  // the C side starts the ring over after this one
  uewg_flush__sig: 'vi',
  uewg_flush: function (ringUsed) { Module.uewg.flush(ringUsed); Module.uewg.ringDone = 0; },
  uewg_submit__sig: 'vi',
  uewg_submit: function (ringUsed) { Module.uewg.flush(ringUsed); },
  uewg_ring_used_at__sig: 'vp',
  uewg_ring_used_at: function (p) { Module.uewRingUsedPtr = p; },
  uewg_ring_reset__sig: 'v',
  uewg_ring_reset: function () { Module.uewg.ringDone = 0; },
  // a ticket that resolves to the time the GPU finishes everything submitted so far
  uewg_timestamp__sig: 'i',
  uewg_timestamp: function () {
    const g = Module.uewg;
    const t = g.tsNext = (g.tsNext || 0) + 1;
    (g.ts || (g.ts = new Map())).set(t, -1);
    g.queue.onSubmittedWorkDone().then(() => { g.ts.set(t, performance.now()); Module.uewWake && Module.uewWake(); }, () => g.ts.set(t, performance.now()));
    if (g.ts.size > 4096) for (const k of g.ts.keys()) { if (g.ts.size <= 2048) break; g.ts.delete(k); }
    return t;
  },
  uewg_timestamp_get__sig: 'iip',
  uewg_timestamp_get: function (t, out) {
    const g = Module.uewg, v = g.ts ? g.ts.get(t) : undefined;
    if (v === undefined) { HEAPF64[out / 8] = performance.now(); return 1; }
    if (v < 0) return 0;
    HEAPF64[out / 8] = v;
    return 1;
  },
};
// with real threads the device lives on the page's thread: a call from another core runs there (async ones excepted)
for (const k of Object.keys(UEWG))
  if (k.startsWith("uewg_") && !k.includes("__") && typeof UEWG[k] == "function" && !UEWG[k + "__async"]) UEWG[k + "__proxy"] = "sync";
mergeInto(LibraryManager.library, UEWG);

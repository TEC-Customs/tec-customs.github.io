/**
 * Scroll-linked 3D flythrough for the TEC Customs homepage.
 *
 * The live page (without the top nav) lies on a floor seen from above. The
 * near end is wide at the bottom of the screen. The far end bends up into a
 * wall and narrows toward the top. Native document scrolling moves the page
 * along that sheet. The real header stays a flat bar.
 *
 * The normal flat page is used when:
 *   - the visitor prefers reduced motion
 *   - WebGL is missing, or the context is lost
 *   - the URL contains ?view=2d
 *   - data-saver is on, or the device reports 1 GB of memory or less
 *   - the page cannot be rasterized
 *   - the flythrough cannot hold a usable frame rate
 *   - the visitor presses "Exit 3D view", Escape, or tabs into the page body
 *
 * "View in 3D" brings the effect back after a manual exit. Libraries are
 * loaded from a pinned CDN only when the effect actually starts.
 */
(function () {
  "use strict";

  var THREE_URL = "https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js";
  var CAPTURE_URL = "https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.esm.js";
  var FONT_URL = "https://cdn.jsdelivr.net/npm/three@0.170.0/examples/fonts/helvetiker_bold.typeface.json";
  var STORE_KEY = "tec-fly";

  // s = 0 is the bottom edge (flat, facing the camera).
  // s = 1 is the top (bent back, receding to the vanishing point).
  var ROAD = {
    fov: 40,
    camZ: 7.8,
    flatS: 0.5,
    width: 9
  };

  var root = document.documentElement;
  var reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  var params = new URLSearchParams(location.search);

  var THREE = null;
  var html2canvas = null;
  var renderer = null;
  var scene = null;
  var camera = null;
  var raycaster = null;
  var canvas = null;
  var pageMeshes = [];
  var hitBoxes = [];
  var cssW = 1;
  var cssH = 1;
  var headerH = 0;
  var builtWidth = 0;
  var current = 0;
  var target = 0;
  var raf = 0;
  var running = false;
  var lastFrame = 0;
  var monitorFrom = 0;
  var slowFrames = 0;
  var frameCount = 0;
  var blocked = false;
  var booting = null;
  var generation = 0;
  var hintEl = null;
  var uiEl = null;
  var reenterEl = null;
  var statusEl = null;
  var titleGroup = null;
  var towers = [];
  var spacer = null;
  var fontData = null;
  var sheet = null;
  var view = { far: -0.2, near: 0.2 };
  var scratch = { look: null, ndc: null, dir: null, world: null };

  function reducedMotion() {
    return reducedQuery.matches;
  }

  function webglOK() {
    try {
      var test = document.createElement("canvas");
      return !!(window.WebGLRenderingContext && (test.getContext("webgl2") || test.getContext("webgl")));
    } catch (err) {
      return false;
    }
  }

  function saveDataOn() {
    var conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    return !!(conn && conn.saveData);
  }

  function veryLowMemory() {
    return typeof navigator.deviceMemory === "number" && navigator.deviceMemory <= 1;
  }

  function viewParam() {
    return (params.get("view") || "").toLowerCase();
  }

  function storedPref() {
    try { return sessionStorage.getItem(STORE_KEY); } catch (err) { return null; }
  }

  function storePref(value) {
    try { sessionStorage.setItem(STORE_KEY, value); } catch (err) {}
  }

  function mobileLayout() {
    return window.matchMedia("(max-width: 760px)").matches;
  }

  function canOffer() {
    if (reducedMotion()) return false;
    if (viewParam() === "2d") return false;
    if (!webglOK()) return false;
    if (saveDataOn() || veryLowMemory()) return false;
    return true;
  }

  function injectStyle() {
    if (document.getElementById("fly-style")) return;
    var style = document.createElement("style");
    style.id = "fly-style";
    style.textContent = [
      ".fly-canvas{position:fixed;left:0;top:var(--hh,64px);width:100vw;height:calc(100dvh - var(--hh,64px));z-index:80;display:block;opacity:0;visibility:hidden;pointer-events:none;touch-action:pan-y;}",
      "html.fly-on .fly-canvas{opacity:1;visibility:visible;}",
      "html.fly-on,html.fly-on body{overflow-x:visible;}",
      "html.fly-on header{position:fixed;top:0;left:0;right:0;width:100%;z-index:85;}",
      "html.fly-on main,html.fly-on footer{display:none;}",
      ".fly-spacer{display:none;width:100%;}",
      "html.fly-on .fly-spacer{display:block;}",
      "html.fly-link,html.fly-link body{cursor:pointer;}",
      ".fly-ui{position:fixed;z-index:90;left:16px;bottom:16px;display:none;align-items:center;gap:10px;max-width:calc(100% - 32px);font-family:Inter,system-ui,sans-serif;}",
      "html.fly-on .fly-ui{display:flex;}",
      ".fly-hint{margin:0;color:#ecebe8;background:rgba(11,11,13,.78);border:1px solid rgba(236,235,232,.16);border-radius:999px;padding:8px 12px;font-size:.82rem;backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);transition:opacity .35s ease;}",
      ".fly-hint.is-gone{opacity:0;}",
      ".fly-exit,.fly-reenter button{appearance:none;border-radius:10px;min-height:40px;padding:8px 14px;font:600 .85rem/1.2 Inter,system-ui,sans-serif;cursor:pointer;color:#1a120c;background:#f2a46b;border:1px solid #f2a46b;}",
      ".fly-exit:hover,.fly-reenter button:hover{background:#f6b582;}",
      ".fly-exit:focus-visible,.fly-reenter button:focus-visible{outline:2px solid #6fc3cf;outline-offset:3px;}",
      ".fly-reenter{position:fixed;z-index:90;left:16px;bottom:16px;display:none;}",
      "html.fly-flat .fly-reenter{display:block;}",
      ".fly-status{position:fixed;z-index:90;left:50%;bottom:18px;transform:translateX(-50%);margin:0;background:rgba(11,11,13,.9);color:#ecebe8;border:1px solid rgba(242,164,107,.4);border-radius:999px;padding:8px 14px;font:500 .82rem/1.2 Inter,system-ui,sans-serif;}",
      "@media (prefers-reduced-motion:reduce){.fly-canvas,.fly-hint{transition:none;}}",
      "@media (max-width:560px){.fly-ui{left:10px;right:10px;bottom:10px;flex-wrap:wrap;}.fly-hint{font-size:.78rem;}}",
      "@media print{.fly-canvas,.fly-ui,.fly-reenter,.fly-status{display:none !important;}html.fly-on main,html.fly-on footer{pointer-events:auto !important;}}"
    ].join("");
    document.head.appendChild(style);
  }

  function ensureChrome() {
    injectStyle();
    if (!uiEl) {
      uiEl = document.createElement("div");
      uiEl.className = "fly-ui";
      hintEl = document.createElement("p");
      hintEl.className = "fly-hint";
      hintEl.textContent = "Scroll to fly through the page";
      var exitBtn = document.createElement("button");
      exitBtn.type = "button";
      exitBtn.className = "fly-exit";
      exitBtn.textContent = "Exit 3D view";
      exitBtn.title = "Return to the normal page (Esc)";
      exitBtn.addEventListener("click", function () { exitToFlat(true); });
      uiEl.appendChild(hintEl);
      uiEl.appendChild(exitBtn);
      document.body.insertBefore(uiEl, document.body.firstChild);
    }
    if (!reenterEl) {
      reenterEl = document.createElement("div");
      reenterEl.className = "fly-reenter";
      var again = document.createElement("button");
      again.type = "button";
      again.textContent = "View in 3D";
      again.addEventListener("click", function () { if (!blocked) boot(true); });
      reenterEl.appendChild(again);
      document.body.insertBefore(reenterEl, document.body.firstChild);
    }
  }

  function ensureSpacer() {
    if (spacer) return;
    spacer = document.createElement("div");
    spacer.className = "fly-spacer";
    spacer.setAttribute("aria-hidden", "true");
    document.body.appendChild(spacer);
  }

  function syncSpacer() {
    ensureSpacer();
    var viewH = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
    spacer.style.height = Math.max(viewH, cssH + viewH - (headerH || 0)) + "px";
  }

  function layoutCanvas() {
    if (!canvas) return;
    var vv = window.visualViewport;
    var top = headerH || 64;
    var height = ((vv && vv.height) || window.innerHeight) - top;
    var width = (vv && vv.width) || window.innerWidth;
    canvas.style.top = top + "px";
    canvas.style.height = Math.max(1, height) + "px";
    canvas.style.width = width + "px";
  }

  function showStatus(text) {
    if (!statusEl) {
      statusEl = document.createElement("p");
      statusEl.className = "fly-status";
      statusEl.setAttribute("role", "status");
      document.body.appendChild(statusEl);
    }
    statusEl.textContent = text;
  }

  function hideStatus() {
    if (statusEl) statusEl.remove();
    statusEl = null;
  }

  function isOn() {
    return root.classList.contains("fly-on");
  }

  function setMode(mode) {
    root.classList.toggle("fly-on", mode === "on");
    root.classList.toggle("fly-flat", mode === "flat");
    root.dataset.fly = mode;
  }

  function loadLibraries() {
    if (THREE && html2canvas) return Promise.resolve();
    return Promise.all([
      import(THREE_URL),
      import(CAPTURE_URL)
    ]).then(function (mods) {
      THREE = mods[0];
      html2canvas = mods[1].default || mods[1];
      scratch.look = new THREE.Vector3();
      scratch.ndc = new THREE.Vector2();
      scratch.dir = new THREE.Vector3();
      scratch.world = new THREE.Vector3();
    });
  }

  function warmPage() {
    document.querySelectorAll(".rv").forEach(function (el) {
      el.style.transition = "none";
      el.classList.add("in");
    });
    var imgs = Array.prototype.slice.call(document.images);
    return Promise.all(imgs.map(function (img) {
      if (img.loading === "lazy") img.loading = "eager";
      if (img.decode) return img.decode().catch(function () {});
      if (img.complete) return Promise.resolve();
      return new Promise(function (resolve) {
        img.addEventListener("load", resolve, { once: true });
        img.addEventListener("error", resolve, { once: true });
      });
    })).then(function () {
      if (document.fonts && document.fonts.ready) return document.fonts.ready;
    });
  }

  function captureScale(pageW, pageH, maxTex) {
    var mobile = pageW < 760;
    var scale = mobile ? 1 : Math.min(window.devicePixelRatio || 1, 1.35);
    var maxW = mobile ? 960 : 1500;
    if (pageW * scale > maxW) scale = maxW / pageW;
    var maxCanvasH = Math.min(maxTex, 8192) * 5;
    if (pageH * scale > maxCanvasH) scale = maxCanvasH / pageH;
    return Math.max(0.45, Math.min(scale, 1.5));
  }

  function capturePage(maxTex) {
    var pageW = document.documentElement.clientWidth;
    var header = document.querySelector("header");
    headerH = header ? header.offsetHeight : 0;
    var pageH = Math.max(
      document.documentElement.scrollHeight - headerH,
      document.body.scrollHeight - headerH
    );
    var scale = captureScale(pageW, pageH, maxTex);
    return html2canvas(document.body, {
      backgroundColor: "#0b0b0d",
      scale: scale,
      useCORS: true,
      logging: false,
      width: pageW,
      height: pageH,
      windowWidth: pageW,
      windowHeight: pageH,
      scrollX: 0,
      scrollY: -window.scrollY,
      x: 0,
      y: 0,
      imageTimeout: 8000,
      ignoreElements: function (el) {
        return !!(el.classList && (
          el.classList.contains("fly-ui") ||
          el.classList.contains("fly-reenter") ||
          el.classList.contains("fly-status") ||
          el.classList.contains("fly-canvas")
        ));
      },
      onclone: function (doc) {
        var html = doc.documentElement;
        var body = doc.body;
        html.style.scrollBehavior = "auto";
        html.style.overflow = "visible";
        body.style.overflow = "visible";
        body.style.overflowX = "visible";
        doc.querySelectorAll("header").forEach(function (node) { node.remove(); });
        doc.querySelectorAll(".rv").forEach(function (el) {
          el.classList.add("in");
          el.style.opacity = "1";
          el.style.transform = "none";
          el.style.transition = "none";
        });
        doc.querySelectorAll(".fly-ui,.fly-reenter,.fly-status,.fly-canvas").forEach(function (el) {
          el.remove();
        });
      }
    }).then(function (shot) {
      if (!shot || shot.width < 32 || shot.height < 32) throw new Error("empty capture");
      if (!captureHasDetail(shot)) throw new Error("blank capture");
      return {
        canvas: shot,
        cssW: pageW,
        cssH: shot.height / scale,
        scale: scale
      };
    });
  }

  function captureHasDetail(shot) {
    var ctx = shot.getContext("2d");
    if (!ctx) return false;
    var w = shot.width;
    var h = shot.height;
    var points = [[0.22, 0.08], [0.72, 0.12], [0.5, 0.28], [0.3, 0.5], [0.66, 0.7], [0.5, 0.88]];
    var seen = {};
    var count = 0;
    var i, px, py, data, key;
    for (i = 0; i < points.length; i++) {
      px = Math.min(w - 1, Math.max(0, Math.floor(points[i][0] * w)));
      py = Math.min(h - 1, Math.max(0, Math.floor(points[i][1] * h)));
      data = ctx.getImageData(px, py, 1, 1).data;
      if (data[3] < 8) continue;
      key = data[0] + "," + data[1] + "," + data[2];
      if (!seen[key]) { seen[key] = true; count++; }
    }
    return count >= 2;
  }

  function sliceCanvases(source, maxTex) {
    var slices = [];
    var sliceH = Math.max(64, maxTex);
    if (source.height <= sliceH && source.width <= maxTex) {
      slices.push({ canvas: source, t0: 0, t1: 1, bleedTop: 0, bleedBot: 0 });
      return slices;
    }
    var bleed = 2;
    var y = 0;
    while (y < source.height) {
      var contentH = Math.min(sliceH - bleed * 2, source.height - y);
      var top = Math.max(0, y - bleed);
      var bottom = Math.min(source.height, y + contentH + bleed);
      var piece = document.createElement("canvas");
      piece.width = source.width;
      piece.height = bottom - top;
      piece.getContext("2d").drawImage(source, 0, top, source.width, piece.height, 0, 0, source.width, piece.height);
      slices.push({
        canvas: piece,
        t0: y / source.height,
        t1: (y + contentH) / source.height,
        bleedTop: y - top,
        bleedBot: bottom - (y + contentH)
      });
      y += contentH;
    }
    source.width = 0;
    source.height = 0;
    return slices;
  }

  function makeTexture(image) {
    var tex = new THREE.CanvasTexture(image);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = true;
    tex.needsUpdate = true;
    return tex;
  }

  // s=0 is the near lip. The floor runs away and narrows, then bends up
  // into a vertical wall whose sides stay parallel.
  function surface(s, xn) {
    var zNear = 2.4;
    var zBend = -1.2;
    var flat = 0.62;
    var y = 0;
    var z;
    if (s <= flat) {
      var u = s / flat;
      z = zNear + u * (zBend - zNear);
    } else {
      var k = (s - flat) / (1 - flat);
      var eased = Math.pow(k, 0.65);
      var radius = 5;
      var a = eased * Math.PI * 0.5;
      y = radius * (1 - Math.cos(a));
      z = zBend - radius * Math.sin(a);
    }
    return { x: (xn - 0.5) * ROAD.width, y: y, z: z };
  }

  var arcSamples = null;
  var ARC_N = 256;
  var sheetArc = 1;

  // Distance along the centerline, so a page pixel covers the same length
  // on the floor, the bend, and the wall.
  function rebuildArcTable() {
    arcSamples = new Float64Array(ARC_N + 1);
    var prev = surface(0, 0.5);
    var acc = 0;
    var i, s, p;
    arcSamples[0] = 0;
    for (i = 1; i <= ARC_N; i++) {
      s = i / ARC_N;
      p = surface(s, 0.5);
      acc += Math.hypot(p.x - prev.x, p.y - prev.y, p.z - prev.z);
      arcSamples[i] = acc;
      prev = p;
    }
    sheetArc = acc || 1;
  }

  function surfaceSForArcFrac(u) {
    if (!arcSamples) return Math.min(1, Math.max(0, u));
    var target = Math.min(1, Math.max(0, u)) * sheetArc;
    var lo = 0;
    var hi = ARC_N;
    var mid;
    while (lo < hi) {
      mid = (lo + hi) >> 1;
      if (arcSamples[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return 0;
    var a0 = arcSamples[lo - 1];
    var a1 = arcSamples[lo];
    var t = (target - a0) / Math.max(1e-8, a1 - a0);
    return ((lo - 1) + Math.min(1, Math.max(0, t))) / ARC_N;
  }

  function arcFracForS(s) {
    if (!arcSamples) return Math.min(1, Math.max(0, s));
    var x = Math.min(1, Math.max(0, s)) * ARC_N;
    var i = Math.floor(x);
    if (i >= ARC_N) return 1;
    var t = x - i;
    return (arcSamples[i] + (arcSamples[i + 1] - arcSamples[i]) * t) / sheetArc;
  }

  function fitSheetWidth() {
    if (!camera) return;
    var sample = surface(0.08, 0.5);
    camera.getWorldDirection(scratch.look);
    var depth = scratch.look.x * (sample.x - camera.position.x) +
      scratch.look.y * (sample.y - camera.position.y) +
      scratch.look.z * (sample.z - camera.position.z);
    depth = Math.max(0.35, depth);
    var vFov = camera.fov * Math.PI / 180;
    var hFov = 2 * Math.atan(Math.tan(vFov / 2) * Math.max(0.34, camera.aspect));
    // The near lip fills the screen width. Perspective narrows the rest.
    ROAD.width = 2 * depth * Math.tan(hFov / 2) * 1.08;
  }

  function refillPositions() {
    if (!sheet || !sheet.pos) return;
    var pos = sheet.pos;
    var segS = sheet.segS;
    var segX = sheet.segX;
    var cols = sheet.cols;
    var y, x, p, vi;
    for (y = 0; y <= segS; y++) {
      for (x = 0; x <= segX; x++) {
        p = surface(sheet.rowS[y], x / segX);
        vi = (y * cols + x) * 3;
        pos.array[vi] = p.x;
        pos.array[vi + 1] = p.y;
        pos.array[vi + 2] = p.z;
      }
    }
    pos.needsUpdate = true;
    placeTowers();
    fitTitle();
  }

  function disposeSheet() {
    pageMeshes.forEach(function (mesh) {
      if (mesh.material.map) mesh.material.map.dispose();
      mesh.material.dispose();
      mesh.geometry.dispose();
      scene.remove(mesh);
    });
    pageMeshes = [];
    if (sheet && sheet.deck) {
      scene.remove(sheet.deck);
      sheet.deck.geometry.dispose();
      sheet.deck.material.dispose();
    }
    if (sheet && sheet.rim) {
      scene.remove(sheet.rim);
      sheet.rim.geometry.dispose();
      sheet.rim.material.dispose();
    }
    sheet = null;
  }

  function buildSheet(slices) {
    disposeSheet();
    var segS = mobileLayout() ? 64 : 88;
    var segX = mobileLayout() ? 10 : 16;
    var rows = segS + 1;
    var cols = segX + 1;
    var count = rows * cols;
    var posArr = new Float32Array(count * 3);
    rebuildArcTable();
    var rowS = new Float32Array(rows);
    var i, y, x, s, p, vi;
    for (y = 0; y <= segS; y++) {
      s = surfaceSForArcFrac(y / segS);
      rowS[y] = s;
      for (x = 0; x <= segX; x++) {
        p = surface(s, x / segX);
        vi = (y * cols + x) * 3;
        posArr[vi] = p.x;
        posArr[vi + 1] = p.y;
        posArr[vi + 2] = p.z;
      }
    }
    var posAttr = new THREE.BufferAttribute(posArr, 3);
    var maxIndex = segS * segX * 6;
    var deck = new THREE.BufferGeometry();
    deck.setAttribute("position", posAttr);
    var deckIndex = [];
    for (y = 0; y < segS; y++) {
      for (x = 0; x < segX; x++) {
        var a = y * cols + x;
        deckIndex.push(a, a + 1, a + cols, a + 1, a + cols + 1, a + cols);
      }
    }
    deck.setIndex(deckIndex);
    var deckMesh = new THREE.Mesh(deck, new THREE.MeshBasicMaterial({
      color: 0x14161c,
      side: THREE.DoubleSide,
      toneMapped: false,
      fog: false
    }));
    deckMesh.renderOrder = 1;
    scene.add(deckMesh);
    sheet = { segS: segS, segX: segX, cols: cols, rowS: rowS, pos: posAttr, slices: [], deck: deckMesh };

    slices.forEach(function (slice) {
      var h = slice.canvas.height || 1;
      var geo = new THREE.BufferGeometry();
      geo.setAttribute("position", posAttr);
      geo.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(count * 2), 2));
      var index = new THREE.BufferAttribute(new Uint16Array(maxIndex), 1);
      geo.setIndex(index);
      geo.setDrawRange(0, 0);
      var mat = new THREE.MeshBasicMaterial({
        map: makeTexture(slice.canvas),
        side: THREE.DoubleSide,
        toneMapped: false,
        fog: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1
      });
      var mesh = new THREE.Mesh(geo, mat);
      mesh.userData = {
        t0: slice.t0,
        t1: slice.t1,
        vTop: 1 - (slice.bleedTop || 0) / h,
        vBot: (slice.bleedBot || 0) / h
      };
      mesh.renderOrder = 2;
      scene.add(mesh);
      pageMeshes.push(mesh);
      sheet.slices.push(mesh);
    });

    sheet.rim = null;
  }

  function updateWindow() {
    // The top of the wall is above the screen. 0.70 is the arc fraction
    // that lands on the visible wall, just under the header.
    var uOrigin = 0.7;
    var contentArc = sheetArc * uOrigin;
    var span = 0.12;
    if (ROAD.width && cssW && cssH) {
      span = contentArc * cssW / (cssH * ROAD.width);
    }
    view.span = Math.min(0.9, Math.max(0.04, span));
    view.uOrigin = uOrigin;
    view.anchor = Math.min(1, Math.max(0, current));
    // u=0 is the near lip. At rest, doc 0 sits on the visible wall and the
    // opening of the page runs down the bend onto the near floor.
    var docAt = function (u) {
      return view.span * (uOrigin - u) / uOrigin;
    };
    var shift = view.anchor * (1 - docAt(0.18));
    view.near = docAt(0) + shift;
    view.far = docAt(1) + shift;
    view.sRead = 0;
  }

  function updateSlices() {
    if (!sheet) return;
    var far = view.far;
    var near = view.near;
    var span = near - far || 0.0001;
    var segS = sheet.segS;
    var segX = sheet.segX;
    var cols = sheet.cols;
    sheet.slices.forEach(function (mesh) {
      var data = mesh.userData;
      var uv = mesh.geometry.attributes.uv;
      var index = mesh.geometry.index;
      var arr = index.array;
      var used = 0;
      var y, x, s0, s1, d0, d1, doc, local, vi, a;
      for (y = 0; y <= segS; y++) {
        doc = docAtS(sheet.rowS[y]);
        local = (doc - data.t0) / Math.max(0.0001, data.t1 - data.t0);
        local = Math.min(1, Math.max(0, local));
        var v = data.vTop + (data.vBot - data.vTop) * local;
        for (x = 0; x <= segX; x++) {
          vi = y * cols + x;
          uv.setXY(vi, x / segX, v);
        }
      }
      uv.needsUpdate = true;
      for (y = 0; y < segS; y++) {
        s0 = sheet.rowS[y];
        s1 = sheet.rowS[y + 1];
        d0 = docAtS(s0);
        d1 = docAtS(s1);
        if (Math.max(d0, d1) < data.t0 || Math.min(d0, d1) > data.t1) continue;
        for (x = 0; x < segX; x++) {
          a = y * cols + x;
          arr[used++] = a;
          arr[used++] = a + 1;
          arr[used++] = a + cols;
          arr[used++] = a + 1;
          arr[used++] = a + cols + 1;
          arr[used++] = a + cols;
        }
      }
      index.needsUpdate = true;
      mesh.geometry.setDrawRange(0, used);
    });
  }

  function docAtS(s) {
    var u = arcFracForS(s);
    return view.near - u * (view.near - view.far);
  }

  function sAtDoc(docT) {
    var span = view.near - view.far;
    if (!span) return -1;
    return surfaceSForArcFrac((view.near - docT) / span);
  }

  function addVoid() {
    scene.background = new THREE.Color(0x07080c);
    scene.fog = new THREE.Fog(0x07080c, 16, 40);
    var grid = new THREE.GridHelper(120, 48, 0x4d6874, 0x1b2b33);
    grid.position.y = -0.05;
    fadeGrid(grid, 0.7);
    scene.add(grid);
    var fine = new THREE.GridHelper(120, 160, 0x243840, 0x1a2c34);
    fine.position.y = -0.04;
    fadeGrid(fine, 0.28);
    scene.add(fine);
    addScaffolds();
    scene.add(new THREE.AmbientLight(0xffffff, 0.72));
    var sun = new THREE.DirectionalLight(0xfff4ea, 1.25);
    sun.position.set(-4, 12, 8);
    scene.add(sun);
    var fill = new THREE.DirectionalLight(0x9fd4dc, 0.35);
    fill.position.set(6, 5, -4);
    scene.add(fill);
  }

  function fadeGrid(grid, opacity) {
    var mats = Array.isArray(grid.material) ? grid.material : [grid.material];
    mats.forEach(function (mat) {
      mat.transparent = true;
      mat.opacity = opacity;
      mat.depthWrite = false;
    });
  }

  function addScaffolds() {
    var specs = [
      [-1, 0.12, 4.4, 4],
      [-1, 0.42, 6.4, 5],
      [-1, 0.72, 3.5, 3],
      [1, 0.18, 5.8, 5],
      [1, 0.5, 3.6, 3],
      [1, 0.78, 7.4, 6]
    ];
    specs.forEach(function (spec) {
      towers.push({
        line: addTower(0, 0, spec[2], spec[3]),
        side: spec[0],
        along: spec[1]
      });
    });
    placeTowers();
  }

  function placeTowers() {
    var gap = mobileLayout() ? Math.max(0.42, ROAD.width * 0.18) : Math.max(1.05, ROAD.width * 0.13);
    towers.forEach(function (tower) {
      tower.line.position.set(tower.side * (ROAD.width * 0.5 + gap), 0, 0.4 - tower.along * 14);
    });
  }

  function addTower(x, z, height, floors) {
    var pts = [];
    var i, y, w, c, corners, n;
    function push(ax, ay, az, bx, by, bz) {
      pts.push(ax, ay, az, bx, by, bz);
    }
    for (i = 0; i <= floors; i++) {
      y = (i / floors) * height;
      w = 0.62 * (1 - i / floors * 0.28);
      corners = [[-w, y, -w], [w, y, -w], [w, y, w], [-w, y, w]];
      for (c = 0; c < 4; c++) {
        n = corners[(c + 1) % 4];
        push(corners[c][0], corners[c][1], corners[c][2], n[0], n[1], n[2]);
      }
    }
    w = 0.62;
    var topW = 0.62 * 0.72;
    [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(function (s) {
      push(s[0] * w, 0, s[1] * w, s[0] * topW, height, s[1] * topW);
    });
    for (i = 1; i < floors; i++) {
      y = (i / floors) * height;
      push(-0.2, y, -0.2, 0.2, y, 0.2);
      push(-0.2, y, 0.2, 0.2, y, -0.2);
    }
    var geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    var line = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({
      color: 0x7ec9d2,
      transparent: true,
      opacity: 0.42
    }));
    line.position.set(x, 0, z);
    scene.add(line);
    return line;
  }

  function ensureRenderer() {
    if (renderer) return;
    canvas = document.createElement("canvas");
    canvas.className = "fly-canvas";
    canvas.setAttribute("aria-hidden", "true");
    canvas.addEventListener("webglcontextlost", function (event) {
      event.preventDefault();
      blocked = true;
      exitToFlat(false);
      showStatus("Showing the regular page. 3D isn't available right now.");
      setTimeout(hideStatus, 3200);
    });
    document.body.appendChild(canvas);
    renderer = new THREE.WebGLRenderer({
      canvas: canvas,
      antialias: !mobileLayout(),
      alpha: false,
      powerPreference: mobileLayout() ? "low-power" : "high-performance",
      stencil: false
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.setClearColor(0x07080c, 1);
    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(64, 1, 0.05, 80);
    camera.up.set(0, 1, 0);
    aimCamera();
    raycaster = new THREE.Raycaster();
    addVoid();
    bindCanvas();
    resizeRenderer();
  }

  function resizeRenderer() {
    if (!renderer || !canvas) return;
    layoutCanvas();
    if (isOn()) syncSpacer();
    var w = canvas.clientWidth || window.innerWidth;
    var h = canvas.clientHeight || window.innerHeight;
    if (w < 2 || h < 2) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, mobileLayout() ? 1.25 : 1.75));
    renderer.setSize(w, h, false);
    camera.aspect = Math.max(0.34, w / Math.max(1, h));
    camera.updateProjectionMatrix();
    fitSheetWidth();
    refillPositions();
  }

  function aimCamera() {
    camera.position.set(0, 3.6, 3.4);
    camera.lookAt(0, 0.2, -1.2);
  }

  function maxScroll() {
    return Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
  }

  function progress() {
    return Math.min(1, Math.max(0, window.scrollY / maxScroll()));
  }

  function paint() {
    updateWindow(current);
    updateSlices();
    placeTitle();
    aimCamera();
    renderer.render(scene, camera);
  }

  function renderFrame(now) {
    if (!running) return;
    var raw = lastFrame ? (now - lastFrame) / 1000 : 0.016;
    var dt = Math.min(0.05, raw);
    lastFrame = now;
    if (dt > 0.0001) {
      var k = 1 - Math.exp(-14 * dt);
      current += (target - current) * k;
      if (Math.abs(target - current) < 0.00015) current = target;
    }
    paint();
    if (monitorFrom && now > monitorFrom) {
      frameCount++;
      // Frames longer than a quarter second are main-thread stalls, not a
      // steady sub-20fps render, so they do not count toward the fallback.
      if (raw > 0.05 && raw < 0.25) slowFrames++;
      else if (raw <= 0.05) slowFrames = Math.max(0, slowFrames - 1);
      if (slowFrames > 24) {
        blocked = true;
        exitToFlat(false);
        showStatus("Showing the regular page so it stays smooth on this device.");
        setTimeout(hideStatus, 3600);
        return;
      }
    }
    var sampling = monitorFrom && frameCount < 50;
    if (Math.abs(target - current) > 0.00015 || sampling) {
      raf = requestAnimationFrame(renderFrame);
    } else {
      running = false;
    }
  }

  function kick() {
    if (!renderer || !isOn()) return;
    if (!running) {
      running = true;
      lastFrame = 0;
      raf = requestAnimationFrame(renderFrame);
    }
  }

  function stopLoop() {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }

  function docBox(el) {
    var node = el;
    var sticky = false;
    while (node && node !== document.body) {
      var pos = window.getComputedStyle(node).position;
      if (pos === "sticky" || pos === "fixed") { sticky = true; break; }
      node = node.parentElement;
    }
    if (!sticky) {
      var rect = el.getBoundingClientRect();
      return {
        left: rect.left + window.scrollX,
        top: rect.top + window.scrollY,
        width: rect.width,
        height: rect.height,
        el: el
      };
    }
    var x = 0;
    var y = 0;
    var n = el;
    while (n && n !== document.body && n !== document.documentElement) {
      x += n.offsetLeft || 0;
      y += n.offsetTop || 0;
      n = n.offsetParent;
    }
    return { left: x, top: y, width: el.offsetWidth, height: el.offsetHeight, el: el };
  }

  function measureHits() {
    var liveH = Math.max(1, document.documentElement.scrollHeight - headerH);
    var scaleY = cssH / liveH;
    var nodes = document.querySelectorAll("a[href], button");
    var boxes = [];
    Array.prototype.forEach.call(nodes, function (el) {
      if (el.closest(".fly-ui, .fly-reenter, .fly-status, header")) return;
      var box = docBox(el);
      if (box.width < 2 || box.height < 2) return;
      box.top = (box.top - headerH) * scaleY;
      box.height *= scaleY;
      box.left -= 6;
      box.top -= 6;
      box.width += 12;
      box.height += 12;
      boxes.push(box);
    });
    boxes.sort(function (a, b) { return (a.width * a.height) - (b.width * b.height); });
    hitBoxes = boxes;
  }

  function hitTest(docX, docY) {
    var i, box;
    for (i = 0; i < hitBoxes.length; i++) {
      box = hitBoxes[i];
      if (docX >= box.left && docX <= box.left + box.width && docY >= box.top && docY <= box.top + box.height) {
        return box.el;
      }
    }
    return null;
  }

  function docFromEvent(event) {
    var rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    scratch.ndc.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    );
    raycaster.setFromCamera(scratch.ndc, camera);
    var hits = raycaster.intersectObjects(pageMeshes, false);
    if (!hits.length || !hits[0].uv) return null;
    var hit = hits[0];
    var data = hit.object.userData;
    var vSpan = data.vBot - data.vTop;
    var local = vSpan === 0 ? 0 : (hit.uv.y - data.vTop) / vSpan;
    local = Math.min(1, Math.max(0, local));
    var docT = data.t0 + (data.t1 - data.t0) * local;
    return { docX: hit.uv.x * cssW, docY: docT * cssH, el: null };
  }

  function pickElement(event) {
    var spot = docFromEvent(event);
    if (!spot) return null;
    spot.el = hitTest(spot.docX, spot.docY);
    return spot;
  }

  function activate(el, event) {
    if (!el) return;
    var link = el.closest("a[href]");
    if (link) {
      var href = link.getAttribute("href") || "";
      var newTab = link.target === "_blank" || (event && (event.metaKey || event.ctrlKey || event.button === 1));
      if (newTab) {
        window.open(link.href, "_blank", "noopener,noreferrer");
        return;
      }
      if (href.charAt(0) === "#") {
        var id = decodeURIComponent(href.slice(1));
        var targetEl = document.getElementById(id);
        var docT = 0;
        var bi;
        for (bi = 0; bi < hitBoxes.length; bi++) {
          if (hitBoxes[bi].el === link || (targetEl && (hitBoxes[bi].el === targetEl || targetEl.contains(hitBoxes[bi].el)))) {
            docT = (hitBoxes[bi].top + hitBoxes[bi].height * 0.25) / Math.max(1, cssH);
            break;
          }
        }
        window.scrollTo(0, Math.min(1, Math.max(0, docT)) * maxScroll());
        if (history.pushState) history.pushState(null, "", href);
        return;
      }
      window.location.href = link.href;
      return;
    }
    var button = el.closest("button");
    if (button) button.click();
  }

  function bindCanvas() {
    window.addEventListener("pointermove", function (event) {
      if (!isOn()) return;
      var spot = pickElement(event);
      root.classList.toggle("fly-link", !!(spot && spot.el && spot.el.closest("a[href], button")));
    });
    document.addEventListener("click", function (event) {
      if (!isOn()) return;
      if (event.target.closest && event.target.closest("header, .fly-ui, .fly-reenter, .fly-status")) return;
      var spot = pickElement(event);
      if (spot && spot.el) activate(spot.el, event);
    });
  }

  function onScroll() {
    target = progress();
    if (hintEl) hintEl.classList.toggle("is-gone", window.scrollY > 28);
    kick();
  }

  function projectDoc(docX, docY) {
    if (!camera) return null;
    var docT = docY / cssH;
    var s = sAtDoc(docT);
    if (s < -0.02 || s > 1.02) return null;
    s = Math.min(1, Math.max(0, s));
    var p = surface(s, docX / cssW);
    scratch.world.set(p.x, p.y, p.z);
    scratch.dir.copy(scratch.world).sub(camera.position);
    camera.getWorldDirection(scratch.look);
    if (scratch.dir.dot(scratch.look) <= 0) return null;
    scratch.world.project(camera);
    var rect = canvas.getBoundingClientRect();
    return {
      x: rect.left + (scratch.world.x * 0.5 + 0.5) * rect.width,
      y: rect.top + (-scratch.world.y * 0.5 + 0.5) * rect.height
    };
  }

  function glyphShapes(text, size, data) {
    var scale = size / data.resolution;
    var chars = Array.from(text);
    var shapes = [];
    var offsetX = 0;
    chars.forEach(function (char) {
      var glyph = data.glyphs[char] || data.glyphs["?"];
      if (!glyph) return;
      var path = new THREE.ShapePath();
      if (glyph.o) {
        var outline = glyph.o.split(" ");
        var i = 0;
        var x, y, cpx, cpy, cpx1, cpy1, cpx2, cpy2;
        while (i < outline.length) {
          var action = outline[i++];
          if (action === "m" || action === "l") {
            x = outline[i++] * scale + offsetX;
            y = outline[i++] * scale;
            if (action === "m") path.moveTo(x, y);
            else path.lineTo(x, y);
          } else if (action === "q") {
            cpx = outline[i++] * scale + offsetX;
            cpy = outline[i++] * scale;
            cpx1 = outline[i++] * scale + offsetX;
            cpy1 = outline[i++] * scale;
            path.quadraticCurveTo(cpx1, cpy1, cpx, cpy);
          } else if (action === "b") {
            cpx = outline[i++] * scale + offsetX;
            cpy = outline[i++] * scale;
            cpx1 = outline[i++] * scale + offsetX;
            cpy1 = outline[i++] * scale;
            cpx2 = outline[i++] * scale + offsetX;
            cpy2 = outline[i++] * scale;
            path.bezierCurveTo(cpx1, cpy1, cpx2, cpy2, cpx, cpy);
          }
        }
      }
      path.toShapes(false).forEach(function (shape) { shapes.push(shape); });
      offsetX += glyph.ha * scale;
    });
    return { shapes: shapes, width: offsetX };
  }

  function makeWord(text, color, size) {
    var built = glyphShapes(text, size, fontData);
    if (!built.shapes.length) return null;
    var geo = new THREE.ExtrudeGeometry(built.shapes, {
      depth: 0.28,
      bevelEnabled: true,
      bevelThickness: 0.045,
      bevelSize: 0.035,
      bevelSegments: 2,
      curveSegments: 5
    });
    geo.computeBoundingBox();
    var box = geo.boundingBox;
    geo.translate(-(box.max.x + box.min.x) / 2, -box.min.y, -0.14);
    var mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
      color: color,
      metalness: 0.22,
      roughness: 0.4,
      emissive: color,
      emissiveIntensity: 0.08
    }));
    mesh.userData.width = box.max.x - box.min.x;
    mesh.userData.height = box.max.y - box.min.y;
    mesh.raycast = function () {};
    return mesh;
  }

  function fitTitle() {
    if (!titleGroup || !titleGroup.userData.total) return;
    var scale = (ROAD.width * 0.7) / titleGroup.userData.total;
    titleGroup.scale.setScalar(scale);
    titleGroup.userData.worldH = (titleGroup.userData.cap || 0.7) * scale;
  }

  function buildTitle() {
    if (!fontData || titleGroup || !scene) return;
    var tec = makeWord("TEC", 0xf4f1ec, 1);
    var customs = makeWord("CUSTOMS", 0xf2a46b, 1);
    if (!tec || !customs) return;
    var gap = 0.28;
    var total = tec.userData.width + gap + customs.userData.width;
    tec.position.x = -total / 2 + tec.userData.width / 2;
    customs.position.x = total / 2 - customs.userData.width / 2;
    titleGroup = new THREE.Group();
    titleGroup.add(tec);
    titleGroup.add(customs);
    titleGroup.userData.total = total;
    titleGroup.userData.cap = Math.max(tec.userData.height || 0, customs.userData.height || 0);
    titleGroup.userData.doc = 0;
    fitTitle();
    scene.add(titleGroup);
    placeTitle();
  }

  function placeTitle() {
    if (!titleGroup) return;
    // Just before the hero, on the visible wall, clear of the heading.
    var s = sAtDoc(-0.07 * (view.span || 0.1));
    if (s < -0.02 || s > 1.05) {
      titleGroup.visible = false;
      return;
    }
    titleGroup.visible = true;
    s = Math.min(1, Math.max(0, s));
    var p = surface(s, 0.5);
    titleGroup.position.set(p.x, p.y + 0.04, p.z);
    titleGroup.rotation.set(0, 0, 0);
  }

  function loadTitleFont() {
    if (fontData) return;
    fetch(FONT_URL).then(function (res) {
      if (!res.ok) throw new Error("font");
      return res.json();
    }).then(function (json) {
      fontData = json;
      buildTitle();
      if (isOn()) paint();
    }).catch(function () {});
  }

  function mountShot(shot, maxTex) {
    cssW = shot.cssW;
    cssH = shot.cssH;
    builtWidth = window.innerWidth;
    buildSheet(sliceCanvases(shot.canvas, maxTex));
    loadTitleFont();
  }

  function exposeTestHook() {
    if (!params.has("flytest")) return;
    window.__tecFly = {
      project: projectDoc,
      pick: function (x, y) {
        var spot = pickElement({ clientX: x, clientY: y });
        if (!spot || !spot.el) return null;
        var link = spot.el.closest("a[href], button");
        return {
          docX: spot.docX,
          docY: spot.docY,
          text: (link || spot.el).textContent.trim().slice(0, 80),
          href: link && link.getAttribute("href")
        };
      },
      mode: function () { return root.dataset.fly || "off"; },
      css: function () { return { w: cssW, h: cssH, meshes: pageMeshes.length, header: headerH }; },
      view: function () { return { far: view.far, near: view.near, anchor: view.anchor }; }
    };
  }

  function exitToFlat(manual) {
    if (!isOn() && root.dataset.fly === "flat") return;
    if (manual) {
      storePref("off");
      blocked = false;
    }
    setMode(!renderer || blocked ? "off" : "flat");
    stopLoop();
    if (canvas) canvas.classList.remove("is-link");
  }

  function enter() {
    if (blocked || !renderer) return;
    syncSpacer();
    setMode("on");
    storePref("on");
    target = progress();
    current = target;
    requestAnimationFrame(function () {
      resizeRenderer();
      paint();
      kick();
    });
    if (!monitorFrom) monitorFrom = performance.now() + 2000;
  }

  function hardOff() {
    blocked = true;
    setMode("off");
    stopLoop();
    if (reenterEl) reenterEl.style.display = "none";
  }

  function boot(manual) {
    if (blocked && !manual) return Promise.resolve();
    if (renderer && pageMeshes.length) {
      enter();
      return Promise.resolve();
    }
    if (booting) return booting;
    var token = ++generation;
    booting = warmPage().then(function () {
      return loadLibraries();
    }).then(function () {
      if (token !== generation) return;
      ensureChrome();
      ensureRenderer();
      showStatus("Preparing 3D view…");
      var maxTex = Math.min(renderer.capabilities.maxTextureSize || 4096, 8192);
      return capturePage(maxTex).then(function (shot) {
        if (token !== generation) return;
        mountShot(shot, maxTex);
        measureHits();
        hideStatus();
        target = progress();
        current = target;
        return new Promise(function (resolve) {
          requestAnimationFrame(function () {
            enter();
            exposeTestHook();
            resolve();
          });
        });
      });
    }).catch(function () {
      if (token !== generation) return;
      hideStatus();
      blocked = true;
      setMode("off");
      if (manual) {
        showStatus("Couldn't start the 3D view. The regular page is still here.");
        setTimeout(hideStatus, 3600);
      }
    }).finally(function () {
      booting = null;
    });
    return booting;
  }

  var resizeTimer = 0;
  function onResize() {
    if (!renderer) return;
    resizeRenderer();
    if (isOn()) {
      paint();
      kick();
    }
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(function () {
      if (Math.abs(window.innerWidth - builtWidth) < 80) return;
      if (!isOn() && root.dataset.fly !== "flat") return;
      var wasOn = isOn();
      var y = window.scrollY;
      setMode("off");
      var token = ++generation;
      showStatus("Updating 3D view…");
      capturePage(Math.min(renderer.capabilities.maxTextureSize || 4096, 8192)).then(function (shot) {
        if (token !== generation) return;
        if (titleGroup) {
          scene.remove(titleGroup);
          titleGroup = null;
        }
        mountShot(shot, Math.min(renderer.capabilities.maxTextureSize || 4096, 8192));
        measureHits();
        hideStatus();
        window.scrollTo(0, y);
        if (wasOn) enter();
        else setMode("flat");
      }).catch(function () {
        hideStatus();
        blocked = true;
        setMode("off");
      });
    }, 400);
  }

  function start() {
    if (!document.body) return;
    injectStyle();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize);
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", onResize);
      window.visualViewport.addEventListener("scroll", onResize);
    }
    window.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && isOn()) {
        event.preventDefault();
        exitToFlat(true);
      }
    });
    document.addEventListener("focusin", function (event) {
      if (!isOn()) return;
      if (event.target.closest && event.target.closest(".fly-ui, .fly-reenter, .fly-status, header")) return;
      if (event.target.closest && event.target.closest("main, footer")) exitToFlat(true);
    });
    if (typeof reducedQuery.addEventListener === "function") {
      reducedQuery.addEventListener("change", function () {
        if (reducedMotion()) hardOff();
      });
    }
    if (!canOffer()) {
      root.dataset.fly = "off";
      return;
    }
    document.querySelectorAll("img[loading='lazy']").forEach(function (img) {
      img.loading = "eager";
    });
    ensureChrome();
    if (storedPref() === "off") {
      setMode("flat");
      return;
    }
    var begin = function () { boot(false); };
    if (document.readyState === "complete") begin();
    else window.addEventListener("load", begin, { once: true });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();

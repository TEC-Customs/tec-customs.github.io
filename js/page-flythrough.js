/**
 * Scroll-linked 3D flythrough for the TEC Customs homepage.
 *
 * The live page is rasterized and mapped onto a curved surface (a quarter-pipe
 * in a dark grid void). Scrolling moves the camera forward along that surface;
 * scrolling back reverses it. The original DOM is not replaced: it stays
 * underneath the canvas, keeps its scroll height, and is what screen readers
 * and the no-JS view use.
 *
 * The normal flat page is used when:
 *   - the visitor prefers reduced motion
 *   - WebGL is missing, or the context is lost
 *   - the URL contains ?view=2d
 *   - data-saver is on, or the device reports 1 GB of memory or less
 *   - the page cannot be rasterized
 *   - the flythrough cannot hold a usable frame rate
 *   - the visitor presses "Exit 3D view", Escape, or tabs into the page
 *
 * "View in 3D" brings the effect back after a manual exit. Libraries are
 * loaded from a pinned CDN only when the effect actually starts.
 */
(function () {
  "use strict";

  var THREE_URL = "https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js";
  var CAPTURE_URL = "https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.esm.js";
  var STORE_KEY = "tec-fly";

  // Visual tuning. Distances are derived from the page aspect so text isn't stretched.
  var TUNE = {
    arc: Math.PI * 0.5,
    radius: 12,
    fov: 38,
    hoverFactor: 0.64,
    lead: 0.04,
    lookAhead: 0.1,
    lookLift: 0.22,
    endMargin: 0.03,
    fogNear: 0.8,
    fogFar: 3.2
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
  var rimMesh = null;
  var hitBoxes = [];
  var cssW = 1;
  var cssH = 1;
  var worldWidth = 4;
  var worldHover = 2;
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
  var scratch = {
    look: null,
    ndc: null,
    dir: null
  };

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
    try {
      return sessionStorage.getItem(STORE_KEY);
    } catch (err) {
      return null;
    }
  }

  function storePref(value) {
    try {
      sessionStorage.setItem(STORE_KEY, value);
    } catch (err) {}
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
      ".fly-canvas{position:fixed;inset:0;width:100%;height:100%;height:100dvh;z-index:80;display:block;opacity:0;visibility:hidden;transition:opacity .45s ease;touch-action:pan-y;}",
      "html.fly-on .fly-canvas{opacity:1;visibility:visible;}",
      "html.fly-on header{z-index:1;}",
      "html.fly-on header,html.fly-on main,html.fly-on footer{pointer-events:none;}",
      "html.fly-on [id]{scroll-margin-top:16px;}",
      ".fly-canvas.is-link{cursor:pointer;}",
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
      "@media print{.fly-canvas,.fly-ui,.fly-reenter,.fly-status{display:none !important;}html.fly-on header,html.fly-on main,html.fly-on footer{pointer-events:auto !important;}}"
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
      exitBtn.addEventListener("click", function () {
        exitToFlat(true);
      });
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
      again.addEventListener("click", function () {
        if (!blocked) boot(true);
      });
      reenterEl.appendChild(again);
      document.body.insertBefore(reenterEl, document.body.firstChild);
    }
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
      if (img.decode) {
        return img.decode().catch(function () {});
      }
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
    // Several slices are fine; a single slice taller than the GPU allows is not.
    var maxCanvasH = Math.min(maxTex, 8192) * 5;
    if (pageH * scale > maxCanvasH) scale = maxCanvasH / pageH;
    return Math.max(0.45, Math.min(scale, 1.5));
  }

  function capturePage(maxTex) {
    var pageW = document.documentElement.clientWidth;
    var pageH = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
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
        doc.querySelectorAll("header").forEach(function (header) {
          header.style.position = "relative";
          header.style.backdropFilter = "none";
          header.style.webkitBackdropFilter = "none";
        });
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
      if (!shot || shot.width < 32 || shot.height < 32) {
        throw new Error("empty capture");
      }
      if (!captureHasDetail(shot)) {
        throw new Error("blank capture");
      }
      return {
        canvas: shot,
        cssW: pageW,
        cssH: pageH,
        scale: scale
      };
    });
  }

  function captureHasDetail(shot) {
    var ctx = shot.getContext("2d");
    if (!ctx) return false;
    var w = shot.width;
    var h = shot.height;
    var points = [
      [0.22, 0.06],
      [0.72, 0.08],
      [0.5, 0.22],
      [0.3, 0.45],
      [0.66, 0.62],
      [0.5, 0.84]
    ];
    var seen = {};
    var count = 0;
    for (var i = 0; i < points.length; i++) {
      var px = Math.min(w - 1, Math.max(0, Math.floor(points[i][0] * w)));
      var py = Math.min(h - 1, Math.max(0, Math.floor(points[i][1] * h)));
      var data = ctx.getImageData(px, py, 1, 1).data;
      if (data[3] < 8) continue;
      var key = data[0] + "," + data[1] + "," + data[2];
      if (!seen[key]) {
        seen[key] = true;
        count++;
      }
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
      var ctx = piece.getContext("2d");
      ctx.drawImage(source, 0, top, source.width, piece.height, 0, 0, source.width, piece.height);
      // Geometry t=1 is the top of the page. Source y=0 is that top.
      var t1 = 1 - y / source.height;
      var t0 = 1 - (y + contentH) / source.height;
      slices.push({
        canvas: piece,
        t0: t0,
        t1: t1,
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

  function curveSample(t) {
    // The sheet falls away from the camera. UVs put the top of the page at t=1
    // and the bottom at t=0 so type stays upright along that bend.
    var a = t * TUNE.arc;
    var R = TUNE.radius;
    return {
      y: -R * (1 - Math.cos(a)),
      z: -R * Math.sin(a),
      nx: 0,
      ny: Math.cos(a),
      nz: -Math.sin(a),
      tx: 0,
      ty: -Math.sin(a),
      tz: -Math.cos(a)
    };
  }

  function buildGeometry(t0, t1, width, segY, vTop, vBot) {
    var segX = 4;
    var positions = [];
    var normals = [];
    var uvs = [];
    var indices = [];
    var y, x, ty, tx, t, p, vi, row;
    for (y = 0; y <= segY; y++) {
      ty = y / segY;
      t = t0 + (t1 - t0) * ty;
      p = curveSample(t);
      for (x = 0; x <= segX; x++) {
        tx = x / segX;
        positions.push((tx - 0.5) * width, p.y, p.z);
        normals.push(p.nx, p.ny, p.nz);
        uvs.push(tx, vBot + (vTop - vBot) * ty);
      }
    }
    for (y = 0; y < segY; y++) {
      for (x = 0; x < segX; x++) {
        vi = y * (segX + 1) + x;
        row = segX + 1;
        indices.push(vi, vi + row, vi + 1, vi + 1, vi + row, vi + row + 1);
      }
    }
    var geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    return geo;
  }

  function uvBounds(slice) {
    var h = slice.canvas.height;
    if (!h) return { vTop: 1, vBot: 0 };
    var vTop = 1 - (slice.bleedTop || 0) / h;
    var vBot = (slice.bleedBot || 0) / h;
    return { vTop: vTop, vBot: vBot };
  }

  function disposePage() {
    pageMeshes.forEach(function (mesh) {
      if (mesh.material.map) mesh.material.map.dispose();
      mesh.material.dispose();
      mesh.geometry.dispose();
      scene.remove(mesh);
    });
    pageMeshes = [];
    if (rimMesh) {
      rimMesh.geometry.dispose();
      rimMesh.material.dispose();
      scene.remove(rimMesh);
      rimMesh = null;
    }
  }

  function worldWidthFor(pageW, pageH) {
    var arcLength = TUNE.radius * TUNE.arc;
    return Math.max(1.2, arcLength * (pageW / pageH));
  }

  function hoverFor(width) {
    var vFov = TUNE.fov * Math.PI / 180;
    var hFov = 2 * Math.atan(Math.tan(vFov / 2) * Math.max(0.5, camera.aspect));
    var fit = (width * 0.5) / Math.tan(hFov / 2);
    return fit * TUNE.hoverFactor;
  }

  function mountShot(shot, maxTex) {
    cssW = shot.cssW;
    cssH = shot.cssH;
    worldWidth = worldWidthFor(cssW, cssH);
    worldHover = hoverFor(worldWidth);
    disposePage();

    var rimGeo = buildGeometry(0, 1, worldWidth * 1.012, 96, 1, 0);
    shiftBack(rimGeo, Math.max(0.02, worldWidth * 0.004));
    rimMesh = new THREE.Mesh(rimGeo, new THREE.MeshBasicMaterial({
      color: 0xf2a46b,
      side: THREE.DoubleSide,
      toneMapped: false
    }));
    rimMesh.raycast = function () {};
    scene.add(rimMesh);

    var slices = sliceCanvases(shot.canvas, maxTex);
    slices.forEach(function (slice) {
      var bounds = uvBounds(slice);
      var segY = Math.max(8, Math.round(96 * (slice.t1 - slice.t0)));
      var geo = buildGeometry(slice.t0, slice.t1, worldWidth, segY, bounds.vTop, bounds.vBot);
      var mat = new THREE.MeshBasicMaterial({
        map: makeTexture(slice.canvas),
        side: THREE.DoubleSide,
        toneMapped: false
      });
      var mesh = new THREE.Mesh(geo, mat);
      mesh.userData = {
        t0: slice.t0,
        t1: slice.t1,
        vTop: bounds.vTop,
        vBot: bounds.vBot
      };
      scene.add(mesh);
      pageMeshes.push(mesh);
    });
    builtWidth = window.innerWidth;
  }

  function shiftBack(geo, amount) {
    var pos = geo.attributes.position;
    var nrm = geo.attributes.normal;
    var i;
    for (i = 0; i < pos.count; i++) {
      pos.setXYZ(
        i,
        pos.getX(i) - nrm.getX(i) * amount,
        pos.getY(i) - nrm.getY(i) * amount,
        pos.getZ(i) - nrm.getZ(i) * amount
      );
    }
    pos.needsUpdate = true;
  }

  function addVoid() {
    scene.background = new THREE.Color(0x07080c);
    scene.fog = new THREE.Fog(0x07080c, TUNE.radius * TUNE.fogNear, TUNE.radius * TUNE.fogFar);
    var floor = new THREE.GridHelper(220, 80, 0x3e5160, 0x1b262e);
    floor.position.y = -TUNE.radius - 1.4;
    fadeGrid(floor, 0.75);
    scene.add(floor);
    var wall = new THREE.GridHelper(140, 50, 0x3a4c5a, 0x1a242c);
    wall.rotation.x = Math.PI / 2;
    wall.position.set(0, -TUNE.radius * 0.15, -TUNE.radius * 1.45);
    fadeGrid(wall, 0.45);
    scene.add(wall);
  }

  function fadeGrid(grid, opacity) {
    var mats = Array.isArray(grid.material) ? grid.material : [grid.material];
    mats.forEach(function (mat) {
      mat.transparent = true;
      mat.opacity = opacity;
      mat.depthWrite = false;
    });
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
    camera = new THREE.PerspectiveCamera(TUNE.fov, 1, 0.05, TUNE.radius * 10);
    raycaster = new THREE.Raycaster();
    addVoid();
    bindCanvas();
    resizeRenderer();
  }

  function resizeRenderer() {
    if (!renderer) return;
    var w = window.innerWidth;
    var h = window.innerHeight;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, mobileLayout() ? 1.25 : 1.75));
    renderer.setSize(w, h, false);
    camera.aspect = Math.max(0.4, w / Math.max(1, h));
    camera.updateProjectionMatrix();
    worldHover = hoverFor(worldWidth);
  }

  function maxScroll() {
    return Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
  }

  function progress() {
    return Math.min(1, Math.max(0, window.scrollY / maxScroll()));
  }

  function placeCamera(t) {
    // Geometry t=0 is the bottom of the page and t=1 is the top, so scrolling
    // down walks the camera back toward t=0, down the curve.
    var span = 1 - TUNE.endMargin + TUNE.lead;
    var camT = (1 + TUNE.lead) - t * span;
    var cam = curveSample(camT);
    var look = curveSample(camT - TUNE.lookAhead);
    var hover = worldHover;
    camera.position.set(
      cam.nx * hover,
      cam.y + cam.ny * hover,
      cam.z + cam.nz * hover
    );
    // The sheet is viewed from the side that presents the page rotated 180°,
    // so the camera rolls with it and the type reads upright.
    camera.up.set(0, -1, 0);
    scratch.look.set(
      look.nx * hover * TUNE.lookLift,
      look.y + look.ny * hover * TUNE.lookLift,
      look.z + look.nz * hover * TUNE.lookLift
    );
    camera.lookAt(scratch.look);
    camera.updateMatrixWorld();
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
    placeCamera(current);
    renderer.render(scene, camera);
    if (monitorFrom && now > monitorFrom) {
      frameCount++;
      if (raw > 0.05) slowFrames++;
      else slowFrames = Math.max(0, slowFrames - 1);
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
      if (pos === "sticky" || pos === "fixed") {
        sticky = true;
        break;
      }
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
    var nodes = document.querySelectorAll("a[href], button");
    var boxes = [];
    Array.prototype.forEach.call(nodes, function (el) {
      if (el.closest(".fly-ui, .fly-reenter, .fly-status")) return;
      var box = docBox(el);
      if (box.width < 2 || box.height < 2) return;
      box.left -= 6;
      box.top -= 6;
      box.width += 12;
      box.height += 12;
      boxes.push(box);
    });
    boxes.sort(function (a, b) {
      return (a.width * a.height) - (b.width * b.height);
    });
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
    var x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    var y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    scratch.ndc.set(x, y);
    raycaster.setFromCamera(scratch.ndc, camera);
    var hits = raycaster.intersectObjects(pageMeshes, false);
    if (!hits.length || !hits[0].uv) return null;
    var hit = hits[0];
    var data = hit.object.userData;
    var span = data.vTop - data.vBot;
    var ty = span === 0 ? 0 : (hit.uv.y - data.vBot) / span;
    ty = Math.min(1, Math.max(0, ty));
    var geoT = data.t0 + (data.t1 - data.t0) * ty;
    return {
      docX: hit.uv.x * cssW,
      docY: (1 - geoT) * cssH,
      el: null
    };
  }

  function pickElement(event) {
    var spot = docFromEvent(event);
    if (!spot) return null;
    spot.el = hitTest(spot.docX, spot.docY);
    return spot;
  }

  function activate(el, event) {
    if (!el) return;
    var menu = el.closest(".menu-btn");
    if (menu) {
      exitToFlat(true);
      menu.click();
      return;
    }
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
        if (targetEl) targetEl.scrollIntoView({ behavior: "auto", block: "start" });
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
    canvas.addEventListener("pointermove", function (event) {
      if (!isOn()) return;
      var spot = pickElement(event);
      var link = spot && spot.el && spot.el.closest("a[href], button");
      canvas.classList.toggle("is-link", !!link);
    });
    canvas.addEventListener("click", function (event) {
      if (!isOn()) return;
      var spot = pickElement(event);
      if (spot && spot.el) activate(spot.el, event);
    });
    canvas.addEventListener("auxclick", function (event) {
      if (!isOn() || event.button !== 1) return;
      var spot = pickElement(event);
      if (spot && spot.el) {
        event.preventDefault();
        activate(spot.el, event);
      }
    });
    // A fixed canvas does not reliably scroll the document on touch.
    var touchY = null;
    var velocity = 0;
    var inertia = 0;
    canvas.addEventListener("touchstart", function (event) {
      if (event.touches.length !== 1) return;
      touchY = event.touches[0].clientY;
      velocity = 0;
      if (inertia) cancelAnimationFrame(inertia);
    }, { passive: true });
    canvas.addEventListener("touchmove", function (event) {
      if (touchY == null || event.touches.length !== 1) return;
      var y = event.touches[0].clientY;
      var dy = touchY - y;
      touchY = y;
      velocity = dy;
      window.scrollBy(0, dy);
      event.preventDefault();
    }, { passive: false });
    function coast() {
      velocity *= 0.92;
      if (Math.abs(velocity) < 0.4) return;
      window.scrollBy(0, velocity);
      inertia = requestAnimationFrame(coast);
    }
    canvas.addEventListener("touchend", function () {
      touchY = null;
      if (Math.abs(velocity) > 1.5) inertia = requestAnimationFrame(coast);
    });
    canvas.addEventListener("wheel", function (event) {
      if (!isOn()) return;
      if (event.ctrlKey || event.metaKey) return;
      var dy = event.deltaY;
      if (event.deltaMode === 1) dy *= 16;
      if (event.deltaMode === 2) dy *= window.innerHeight;
      window.scrollBy(0, dy);
      event.preventDefault();
    }, { passive: false });
  }

  function onScroll() {
    target = progress();
    if (hintEl) hintEl.classList.toggle("is-gone", window.scrollY > 28);
    kick();
  }

  function projectDoc(docX, docY) {
    if (!camera) return null;
    var t = 1 - docY / cssH;
    var u = docX / cssW;
    var p = curveSample(t);
    var world = new THREE.Vector3((u - 0.5) * worldWidth, p.y, p.z);
    scratch.dir.copy(world).sub(camera.position);
    camera.getWorldDirection(scratch.look);
    if (scratch.dir.dot(scratch.look) <= 0) return null;
    world.project(camera);
    var rect = canvas.getBoundingClientRect();
    return {
      x: rect.left + (world.x * 0.5 + 0.5) * rect.width,
      y: rect.top + (-world.y * 0.5 + 0.5) * rect.height
    };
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
      css: function () { return { w: cssW, h: cssH, meshes: pageMeshes.length }; }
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
    setMode("on");
    storePref("on");
    target = progress();
    current = target;
    placeCamera(current);
    renderer.render(scene, camera);
    kick();
    if (!monitorFrom) monitorFrom = performance.now() + 1200;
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
        resizeRenderer();
        hideStatus();
        target = progress();
        current = target;
        placeCamera(current);
        renderer.render(scene, camera);
        return new Promise(function (resolve) {
          requestAnimationFrame(function () {
            renderer.render(scene, camera);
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
    // setSize clears the drawing buffer. Paint again immediately, including
    // when the width change is too small to rebuild the page texture.
    if (isOn()) {
      placeCamera(current);
      renderer.render(scene, camera);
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
        mountShot(shot, Math.min(renderer.capabilities.maxTextureSize || 4096, 8192));
        measureHits();
        resizeRenderer();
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
    window.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && isOn()) {
        event.preventDefault();
        exitToFlat(true);
      }
    });
    document.addEventListener("focusin", function (event) {
      if (!isOn()) return;
      if (event.target.closest && event.target.closest(".fly-ui, .fly-reenter, .fly-status")) return;
      if (event.target.closest && event.target.closest("header, main, footer")) exitToFlat(true);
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

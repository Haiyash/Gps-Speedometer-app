/* ==========================================================
   GPS Speedometer – Live Tracker (Pure HTML/CSS/JS PWA)
   Uses real GPS speed only — never generates fake values.
   ========================================================== */
(() => {
  "use strict";

  const STORAGE_KEYS = {
    settings: "gps_speedo_settings_v1",
    trips: "gps_speedo_trips_v1",
    contacts: "gps_speedo_contacts_v1",
    warnings: "gps_speedo_warnings_v1",
    odometer: "gps_speedo_odometer_v1"
  };

  const DEFAULT_SETTINGS = {
    unit: "KMH",
    speedLimitKmh: 60,
    nearLimitPercent: 90,
    warningDelaySec: 10,
    soundEnabled: true,
    voiceEnabled: true,
    smsEnabled: false,
    smsTargetId: null,
    notifyAllContacts: true,
    autoOpenSmsApp: true,
    smsCooldownSec: 180,
    darkTheme: true,
    wakeLockEnabled: true,
    maxAccuracyMeters: 35,
    gmapsKey: "",
    onboardingDone: false,
    aboutIntroSeenV2: false
  };

  const UNITS = {
    KMH: { label: "KM/H", short: "km/h", distUnit: "km", factor: 1, maxScale: 220 },
    MPH: { label: "MPH", short: "mph", distUnit: "mi", factor: 0.621371, maxScale: 140 },
    KNOTS: { label: "KNOTS", short: "kn", distUnit: "NM", factor: 0.539957, maxScale: 120 }
  };

  const VOICE_MESSAGE =
    "Warning! Your vehicle speed has exceeded the selected speed limit. Please slow down safely.";

  // ---- Persistent State ----
  let settings = loadJson(STORAGE_KEYS.settings, DEFAULT_SETTINGS, true);
  let trips = loadJson(STORAGE_KEYS.trips, []);
  let contacts = loadJson(STORAGE_KEYS.contacts, []);
  let warnings = loadJson(STORAGE_KEYS.warnings, []);
  let odometerData = loadJson(STORAGE_KEYS.odometer, { totalMeters: 0, history: [] });

  // ---- Live Runtime State ----
  const state = {
    currentScreen: "screen-splash",
    isDigital: false,
    isHud: false,
    isFullscreen: false,
    watchId: null,
    hasFix: false,
    gpsError: null,
    accuracyMeters: 0,
    altitudeMeters: null,
    latitude: null,
    longitude: null,
    speedKmh: 0,
    gpsHeading: null,
    compassHeading: null,
    currentAddress: "Waiting for GPS location...",
    lastGeocodeMs: 0,
    lastGeocodePos: null,
    lastValidPos: null,
    filteredJumps: 0,

    // Trip
    tripState: "idle", // idle | tracking | paused
    tripStartEpochMs: 0,
    elapsedAccumMs: 0,
    segmentStartMs: 0,
    tripDistanceMeters: 0,
    tripMaxKmh: 0,
    tripSpeedSum: 0,
    tripSpeedSamples: 0,
    tripStartAddress: "",
    tripStartLat: null,
    tripStartLng: null,
    tripWarnings: 0,
    routePoints: [],
    distribution: [0, 0, 0, 0], // 0-79, 80-140, 141-200, 201+ km/h

    // Warnings & Emergency SMS
    warningLevel: "normal", // normal | near | over
    overLimitStartMs: 0,
    overLimitLoggedEpisode: false,
    lastSoundMs: 0,
    lastVoiceMs: 0,
    lastSmsEpochMs: 0,
    emergencyTriggeredEpisode: false,
    emergencyPendingMsg: null,
    smsStatus: "Disabled",

    // Map & Platform APIs
    autoFollowMap: true,
    leafletMap: null,
    leafletMarker: null,
    leafletAccuracyCircle: null,
    leafletPolylineGlow: null,
    leafletPolyline: null,
    googleMap: null,
    googleMarker: null,
    googlePolyline: null,
    googleAccuracyCircle: null,
    usingGoogleMaps: false,
    audioCtx: null,
    wakeLockSentinel: null,
    deferredInstallPrompt: null,
    activeTripDetailId: null,
    aboutOpenedFromLaunch: false
  };

  // ---- Utilities ----
  function $(id) {
    return document.getElementById(id);
  }

  function loadJson(key, fallback, mergeObj = false) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return Array.isArray(fallback) ? [] : { ...fallback };
      const parsed = JSON.parse(raw);
      return mergeObj ? { ...fallback, ...parsed } : parsed;
    } catch {
      return Array.isArray(fallback) ? [] : { ...fallback };
    }
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore storage quota errors gracefully
    }
  }

  function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function cardinal(deg) {
    if (deg == null || Number.isNaN(deg)) return "--";
    const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
    const norm = ((deg % 360) + 360) % 360;
    return dirs[Math.round(norm / 45) % 8];
  }

  function formatDuration(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function formatDurationCompact(ms) {
    const mins = Math.max(0, Math.floor(ms / 60000));
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  }

  function formatDist(meters, unitKey = settings.unit) {
    const u = UNITS[unitKey] || UNITS.KMH;
    const val = (meters / 1000) * u.factor;
    return val < 10 ? val.toFixed(2) : val.toFixed(1);
  }

  function toUnitSpeed(kmh, unitKey = settings.unit) {
    return Math.max(0, kmh * (UNITS[unitKey] || UNITS.KMH).factor);
  }

  function googleMapsUrl(lat, lng) {
    if (lat == null || lng == null) return "Location unavailable";
    return `https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
  }

  function buildEmergencySms(speedKmh, limitKmh, lat, lng, isTest = false) {
    const u = UNITS[settings.unit];
    const dispSpeed = Math.round(toUnitSpeed(speedKmh));
    const dispLimit = Math.round(toUnitSpeed(limitKmh));
    const prefix = isTest ? "[TEST] GPS SPEED & LIVE LOCATION ALERT!" : "GPS SPEED & LIVE LOCATION ALERT!";
    const nowStr = new Date().toLocaleString();
    const heading =
      state.speedKmh > 6 && state.gpsHeading != null
        ? state.gpsHeading
        : state.compassHeading != null
        ? state.compassHeading
        : state.gpsHeading;
    const coordsText = lat != null && lng != null ? `${lat.toFixed(6)}, ${lng.toFixed(6)}` : "Unavailable";
    const addrText =
      state.currentAddress && !state.currentAddress.startsWith("Waiting")
        ? state.currentAddress
        : "Fetching address...";
    const accText = state.hasFix ? `±${Math.round(state.accuracyMeters)}m` : "--";
    const dirText = heading != null ? `${cardinal(heading)} (${Math.round(((heading % 360) + 360) % 360)}°)` : "--";
    const altText = state.altitudeMeters != null ? `${Math.round(state.altitudeMeters)}m` : "--";

    return [
      prefix,
      "",
      "The vehicle speed has exceeded the configured speed limit.",
      "",
      `Current Speed: ${dispSpeed} ${u.label}`,
      `Speed Limit: ${dispLimit} ${u.label}`,
      `Live Location: ${googleMapsUrl(lat, lng)}`,
      `Coordinates: ${coordsText}`,
      `Address: ${addrText}`,
      `Accuracy: ${accText} | Heading: ${dirText} | Altitude: ${altText}`,
      `Time: ${nowStr}`,
      "",
      "Please contact the driver."
    ].join("\n");
  }

  function buildLiveLocationMessage() {
    const u = UNITS[settings.unit];
    const dispSpeed = state.hasFix ? `${Math.round(toUnitSpeed(state.speedKmh))} ${u.label}` : "--";
    const coordsText = state.latitude != null ? `${state.latitude.toFixed(6)}, ${state.longitude.toFixed(6)}` : "Unavailable";
    return [
      "MY LIVE LOCATION (GPS Speedometer)",
      `Speed: ${dispSpeed}`,
      `Live Map: ${googleMapsUrl(state.latitude, state.longitude)}`,
      `Coordinates: ${coordsText}`,
      `Address: ${state.currentAddress}`,
      `Accuracy: ${state.hasFix ? `±${Math.round(state.accuracyMeters)}m` : "--"}`,
      `Updated: ${new Date().toLocaleString()}`
    ].join("\n");
  }

  async function shareLiveLocation(customText = null) {
    if (state.latitude == null || state.longitude == null) {
      showToast("Waiting for a live GPS fix first.");
      return;
    }
    const text = customText || buildLiveLocationMessage();
    if (navigator.share) {
      try {
        await navigator.share({ title: "Live GPS Location", text });
        return;
      } catch {
        // User cancelled or share failed; fall back below only if clipboard unavailable
      }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        showToast("Live location copied! Paste in SMS or WhatsApp.");
        return;
      } catch {}
    }
    const targets = getTargetContacts();
    openSmsApp(targets.map((c) => c.fullNumber), text);
  }

  function syncToastPosition() {
    const nav = $("bottom-nav");
    const t = $("toast");
    if (nav && t) t.classList.toggle("no-nav", nav.classList.contains("hidden"));
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3000);
  }

  function escHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ---- Screen Navigation ----
  const BOTTOM_TABS = new Set([
    "screen-home",
    "screen-map",
    "screen-trips",
    "screen-alerts",
    "screen-settings"
  ]);

  function showScreen(screenId) {
    document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
    const target = $(screenId);
    if (!target) return;
    target.classList.add("active");
    state.currentScreen = screenId;

    const showNav = BOTTOM_TABS.has(screenId) && !state.isFullscreen;
    $("bottom-nav").classList.toggle("hidden", !showNav);
    syncToastPosition();

    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === screenId);
    });

    if (screenId === "screen-map") {
      initMapIfNeeded();
      setTimeout(() => {
        if (state.leafletMap) state.leafletMap.invalidateSize();
      }, 150);
    } else if (screenId === "screen-trips") {
      renderTripsScreen();
    } else if (screenId === "screen-alerts") {
      renderAlertsHub();
    } else if (screenId === "screen-contacts") {
      renderContacts();
    } else if (screenId === "screen-sms-settings") {
      renderSmsSettings();
    } else if (screenId === "screen-odometer") {
      renderOdometerScreen();
    } else if (screenId === "screen-speed-limit") {
      renderSpeedLimitSettings();
    } else if (screenId === "screen-settings") {
      renderSettingsScreen();
    } else if (screenId === "screen-about") {
      const isLaunchAbout = state.aboutOpenedFromLaunch;
      $("btn-about-back").classList.toggle("hidden", isLaunchAbout);
      $("btn-about-lets-go").classList.toggle("hidden", !isLaunchAbout);
    }
  }

  // ---- Theme & Wake Lock ----
  function applyTheme() {
    document.documentElement.setAttribute("data-theme", settings.darkTheme ? "dark" : "light");
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", settings.darkTheme ? "#05070a" : "#f1f5f9");
  }

  async function syncWakeLock() {
    if (!("wakeLock" in navigator)) return;
    try {
      if (settings.wakeLockEnabled) {
        if (!state.wakeLockSentinel) {
          state.wakeLockSentinel = await navigator.wakeLock.request("screen");
          state.wakeLockSentinel.addEventListener("release", () => {
            state.wakeLockSentinel = null;
          });
        }
      } else if (state.wakeLockSentinel) {
        await state.wakeLockSentinel.release();
        state.wakeLockSentinel = null;
      }
    } catch {
      // Ignored if tab not visible or battery saver prevents wake lock
    }
  }

  // ---- SVG Gauge Geometry ----
  const GAUGE_CX = 180;
  const GAUGE_CY = 176;
  const GAUGE_R = 128;
  const START_DEG = 150;
  const SWEEP_DEG = 240;

  function polarToXY(cx, cy, r, deg) {
    const rad = (deg * Math.PI) / 180;
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  }

  function arcPath(cx, cy, r, startDeg, endDeg) {
    const sweep = Math.max(0.01, endDeg - startDeg);
    const start = polarToXY(cx, cy, r, startDeg);
    const end = polarToXY(cx, cy, r, startDeg + sweep);
    const largeArc = sweep > 180 ? 1 : 0;
    return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
  }

  function buildStaticGaugeTicks() {
    // Track arc
    $("gauge-track").setAttribute("d", arcPath(GAUGE_CX, GAUGE_CY, GAUGE_R, START_DEG, START_DEG + SWEEP_DEG));

    // Welcome decorative ticks
    const wTicks = $("welcome-ticks");
    if (wTicks) {
      let html = "";
      for (let i = 0; i <= 10; i++) {
        const deg = 150 + i * 24;
        const p1 = polarToXY(130, 130, 78, deg);
        const p2 = polarToXY(130, 130, 86, deg);
        html += `<line x1="${p1.x.toFixed(1)}" y1="${p1.y.toFixed(1)}" x2="${p2.x.toFixed(1)}" y2="${p2.y.toFixed(1)}" stroke="${i <= 7 ? "#00f0e0" : "#5a7182"}" stroke-width="2.5" stroke-linecap="round"/>`;
      }
      wTicks.innerHTML = html;
    }

    // Compass dial ticks
    const cTicks = $("compass-ticks");
    if (cTicks) {
      let html = "";
      for (let d = 0; d < 360; d += 10) {
        const isMajor = d % 30 === 0;
        const p1 = polarToXY(150, 150, isMajor ? 108 : 114, d - 90);
        const p2 = polarToXY(150, 150, 122, d - 90);
        html += `<line x1="${p1.x.toFixed(1)}" y1="${p1.y.toFixed(1)}" x2="${p2.x.toFixed(1)}" y2="${p2.y.toFixed(1)}" stroke="${d === 0 ? "#ff3b30" : isMajor ? "var(--text)" : "var(--text-dim)"}" stroke-width="${isMajor ? 2.5 : 1.2}" opacity="${isMajor ? 0.9 : 0.45}"/>`;
      }
      cTicks.innerHTML = html;
    }

    rebuildGaugeLabels();
  }

  function rebuildGaugeLabels() {
    const u = UNITS[settings.unit];
    const ticksGroup = $("gauge-ticks");
    const majorCount = 10;
    let html = "";
    for (let i = 0; i <= majorCount; i++) {
      const frac = i / majorCount;
      const deg = START_DEG + frac * SWEEP_DEG;
      const p1 = polarToXY(GAUGE_CX, GAUGE_CY, GAUGE_R - 23, deg);
      const p2 = polarToXY(GAUGE_CX, GAUGE_CY, GAUGE_R - 14, deg);
      const lp = polarToXY(GAUGE_CX, GAUGE_CY, GAUGE_R - 38, deg);
      const val = Math.round(frac * u.maxScale);
      html += `<line x1="${p1.x.toFixed(1)}" y1="${p1.y.toFixed(1)}" x2="${p2.x.toFixed(1)}" y2="${p2.y.toFixed(1)}" stroke="var(--text-dim)" stroke-width="3" stroke-linecap="round"/>`;
      html += `<text x="${lp.x.toFixed(1)}" y="${(lp.y + 4).toFixed(1)}" text-anchor="middle" fill="var(--text-dim)" font-size="11" font-weight="700">${val}</text>`;

      if (i < majorCount) {
        const mDeg = START_DEG + ((i + 0.5) / majorCount) * SWEEP_DEG;
        const m1 = polarToXY(GAUGE_CX, GAUGE_CY, GAUGE_R - 20, mDeg);
        const m2 = polarToXY(GAUGE_CX, GAUGE_CY, GAUGE_R - 14, mDeg);
        html += `<line x1="${m1.x.toFixed(1)}" y1="${m1.y.toFixed(1)}" x2="${m2.x.toFixed(1)}" y2="${m2.y.toFixed(1)}" stroke="var(--text-dim)" stroke-width="1.6" opacity="0.5"/>`;
      }
    }
    ticksGroup.innerHTML = html;

    // Update red limit notch on arc
    const limitDisp = Math.min(u.maxScale, toUnitSpeed(settings.speedLimitKmh));
    const lDeg = START_DEG + (limitDisp / u.maxScale) * SWEEP_DEG;
    const li = polarToXY(GAUGE_CX, GAUGE_CY, GAUGE_R - 14, lDeg);
    const lo = polarToXY(GAUGE_CX, GAUGE_CY, GAUGE_R + 13, lDeg);
    const notch = $("gauge-limit-notch");
    notch.setAttribute("x1", li.x.toFixed(1));
    notch.setAttribute("y1", li.y.toFixed(1));
    notch.setAttribute("x2", lo.x.toFixed(1));
    notch.setAttribute("y2", lo.y.toFixed(1));
  }

  function updateGaugeVisuals() {
    const u = UNITS[settings.unit];
    const dispSpeed = state.hasFix ? toUnitSpeed(state.speedKmh) : 0;
    const frac = Math.min(1, Math.max(0, dispSpeed / u.maxScale));
    const endDeg = START_DEG + frac * SWEEP_DEG;
    const pathD = arcPath(GAUGE_CX, GAUGE_CY, GAUGE_R, START_DEG, Math.max(START_DEG + 0.5, endDeg));

    const color =
      state.warningLevel === "over"
        ? "#ff3b30"
        : state.warningLevel === "near"
        ? "#ff9800"
        : state.hasFix && dispSpeed > 0
        ? "#00e676"
        : settings.darkTheme
        ? "#00f0e0"
        : "#008f86";

    $("gauge-progress").setAttribute("d", pathD);
    $("gauge-progress").setAttribute("stroke", color);
    $("gauge-glow").setAttribute("d", pathD);
    $("gauge-glow").setAttribute("stroke", color);
    $("innerGlowStop").setAttribute("stop-color", color);
    $("gauge-hub-halo").setAttribute("fill", color);
    $("gauge-needle-glow").setAttribute("stroke", color);
    $("gauge-needle").setAttribute("fill", state.warningLevel === "over" ? "#ff3b30" : "#ffffff");

    // Tip dot
    const tip = polarToXY(GAUGE_CX, GAUGE_CY, GAUGE_R, endDeg);
    $("gauge-dot").setAttribute("cx", tip.x.toFixed(1));
    $("gauge-dot").setAttribute("cy", tip.y.toFixed(1));
    $("gauge-dot-halo").setAttribute("cx", tip.x.toFixed(1));
    $("gauge-dot-halo").setAttribute("cy", tip.y.toFixed(1));
    $("gauge-dot-halo").setAttribute("fill", color);

    // Needle rotation: SVG needle points straight up (270deg), so offset by +90deg from polar angle
    const needleDeg = endDeg + 90;
    $("gauge-needle-group").style.transform = `rotate(${needleDeg.toFixed(2)}deg)`;

    const rounded = state.hasFix ? Math.round(dispSpeed) : null;
    $("analog-speed-value").textContent = rounded !== null ? String(rounded) : "--";
    $("analog-speed-value").style.color = color;
    $("analog-unit").textContent = u.short;

    $("digital-speed-value").textContent = rounded !== null ? String(rounded).padStart(2, "0") : "--";
    $("digital-speed-value").style.color = color;
    $("digital-unit").textContent = u.label;
    $("digital-state").textContent = state.hasFix ? "LIVE GPS SPEED" : "WAITING FOR GPS FIX";

    $("dash-container").classList.toggle("dash-container-over", state.warningLevel === "over");
  }

  // ---- Audio (Web Audio API) & Voice (Web Speech API) ----
  function playBeep() {
    if (!settings.soundEnabled) return;
    try {
      if (!state.audioCtx) {
        const AudioCtor = window.AudioContext || window.webkitAudioContext;
        if (AudioCtor) state.audioCtx = new AudioCtor();
      }
      const ctx = state.audioCtx;
      if (!ctx) return;
      if (ctx.state === "suspended") ctx.resume();

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.setValueAtTime(660, ctx.currentTime + 0.14);
      gain.gain.setValueAtTime(0.001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.22, ctx.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.36);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.38);
    } catch {
      // Audio blocked until user interaction
    }
  }

  function speakWarning(text = VOICE_MESSAGE) {
    if (!settings.voiceEnabled || !("speechSynthesis" in window)) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.rate = 1.0;
      utter.pitch = 1.0;
      utter.lang = "en-US";
      window.speechSynthesis.speak(utter);
    } catch {
      // Speech synthesis unavailable
    }
  }

  function testAlertAudio() {
    const prevSound = settings.soundEnabled;
    const prevVoice = settings.voiceEnabled;
    playBeep();
    if (prevVoice) speakWarning(VOICE_MESSAGE);
    if (!prevSound && !prevVoice) {
      showToast("Both Sound and Voice alerts are currently turned off.");
    } else {
      showToast("Playing speed warning alert...");
    }
  }

  // ---- Real GPS Tracking (NO FAKE SPEED) ----
  function startGpsTracking() {
    if (!("geolocation" in navigator)) {
      state.gpsError = "Geolocation is not supported on this browser/device.";
      renderDashboard();
      return;
    }

    if (state.watchId !== null) {
      navigator.geolocation.clearWatch(state.watchId);
    }

    state.gpsError = null;
    state.watchId = navigator.geolocation.watchPosition(
      onGpsPosition,
      onGpsError,
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 }
    );
  }

  function onGpsError(err) {
    state.hasFix = false;
    state.speedKmh = 0;
    if (err.code === 1) {
      state.gpsError = "Location permission denied. Enable GPS access in browser settings.";
    } else if (err.code === 2) {
      state.gpsError = "GPS signal unavailable. Move outdoors or enable Location Services.";
    } else {
      state.gpsError = "GPS timed out waiting for a fix. Retrying...";
    }
    renderDashboard();
    updateMapVisuals();
  }

  function onGpsPosition(pos) {
    const { latitude, longitude, accuracy, altitude, heading, speed } = pos.coords;
    const ts = pos.timestamp || Date.now();
    state.gpsError = null;
    state.accuracyMeters = Number.isFinite(accuracy) ? accuracy : 999;
    state.hasFix = true;

    const reliable = state.accuracyMeters <= settings.maxAccuracyMeters;
    if (!reliable) {
      state.filteredJumps += 1;
      state.latitude = latitude;
      state.longitude = longitude;
      if (settings.smsEnabled && state.warningLevel === "over") {
        state.smsStatus = "Paused (weak GPS)";
      }
      renderDashboard();
      updateMapVisuals();
      return;
    }

    let deltaMeters = 0;
    let computedSpeedMps = speed != null && Number.isFinite(speed) && speed >= 0 ? speed : null;

    if (state.lastValidPos) {
      const dtSec = (ts - state.lastValidPos.ts) / 1000;
      const dist = haversineMeters(
        state.lastValidPos.lat,
        state.lastValidPos.lng,
        latitude,
        longitude
      );
      const impliedKmh = dtSec > 0.2 ? (dist / dtSec) * 3.6 : 0;

      // Filter impossible GPS teleport jumps (> 400 km/h)
      if (dtSec > 0 && impliedKmh > 400) {
        state.filteredJumps += 1;
        return;
      }

      if (computedSpeedMps === null && dtSec > 0.5) {
        computedSpeedMps = dist / dtSec;
      }

      const minMove = Math.min(15, Math.max(3, state.accuracyMeters * 0.45));
      if (dist >= minMove && impliedKmh <= 350) {
        deltaMeters = dist;
      }
    }

    const rawKmh = (computedSpeedMps || 0) * 3.6;
    state.speedKmh = rawKmh < 1.5 ? 0 : rawKmh;
    state.latitude = latitude;
    state.longitude = longitude;
    state.altitudeMeters = altitude != null && Number.isFinite(altitude) ? altitude : null;
    if (heading != null && Number.isFinite(heading)) {
      state.gpsHeading = heading;
    }
    state.lastValidPos = { lat: latitude, lng: longitude, ts };

    // Trip & Odometer accumulation
    if (state.tripState === "tracking") {
      if (state.tripStartLat == null) {
        state.tripStartLat = latitude;
        state.tripStartLng = longitude;
        state.tripStartAddress = state.currentAddress;
      }

      if (deltaMeters > 0) {
        state.tripDistanceMeters += deltaMeters;
        odometerData.totalMeters += deltaMeters;
        saveJson(STORAGE_KEYS.odometer, odometerData);
      }

      state.tripMaxKmh = Math.max(state.tripMaxKmh, state.speedKmh);
      state.tripSpeedSum += state.speedKmh;
      state.tripSpeedSamples += 1;

      const lastPt = state.routePoints[state.routePoints.length - 1];
      if (!lastPt || haversineMeters(lastPt.lat, lastPt.lng, latitude, longitude) >= 8) {
        state.routePoints.push({ lat: latitude, lng: longitude, speedKmh: state.speedKmh, ts });
        if (state.routePoints.length > 1200) {
          state.routePoints = state.routePoints.filter((_, idx) => idx % 2 === 0);
        }
      }
    }

    // Reverse geocoding (throttled to respect public Nominatim usage)
    const now = Date.now();
    const moved = state.lastGeocodePos
      ? haversineMeters(state.lastGeocodePos.lat, state.lastGeocodePos.lng, latitude, longitude)
      : 9999;
    if (now - state.lastGeocodeMs > 20000 || moved > 180) {
      state.lastGeocodeMs = now;
      state.lastGeocodePos = { lat: latitude, lng: longitude };
      reverseGeocode(latitude, longitude);
    }

    evaluateSpeedWarning();
    if (state.emergencyPendingMsg) {
      const refreshed = buildEmergencySms(state.speedKmh, settings.speedLimitKmh, state.latitude, state.longitude, false);
      state.emergencyPendingMsg = refreshed;
      $("emergency-message-body").textContent = refreshed;
    }
    if (state.currentScreen === "screen-sms-settings") {
      renderSmsSettings();
    }
    renderDashboard();
    updateMapVisuals();
  }

  async function reverseGeocode(lat, lng) {
    try {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}`,
        { headers: { Accept: "application/json" } }
      );
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.display_name) {
        state.currentAddress = data.display_name;
        if (state.tripState === "tracking" && !state.tripStartAddress) {
          state.tripStartAddress = data.display_name;
        }
        $("map-address").textContent = data.display_name;
        if (state.emergencyPendingMsg) {
          const refreshed = buildEmergencySms(state.speedKmh, settings.speedLimitKmh, state.latitude, state.longitude, false);
          state.emergencyPendingMsg = refreshed;
          $("emergency-message-body").textContent = refreshed;
        }
        if (state.currentScreen === "screen-sms-settings") {
          renderSmsSettings();
        }
      }
    } catch {
      if (state.latitude != null) {
        state.currentAddress = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
      }
    }
  }

  // ---- Speed Warning & Emergency SMS State Machine ----
  function evaluateSpeedWarning() {
    const limit = settings.speedLimitKmh;
    const nearThreshold = limit * (settings.nearLimitPercent / 100);
    const reliable = state.hasFix && state.accuracyMeters <= settings.maxAccuracyMeters;
    const now = Date.now();

    if (reliable && state.speedKmh > limit) {
      state.warningLevel = "over";
      if (!state.overLimitStartMs) {
        state.overLimitStartMs = now;
        state.overLimitLoggedEpisode = false;
        state.emergencyTriggeredEpisode = false;
        state.tripWarnings += 1;
      }

      if (settings.soundEnabled && now - state.lastSoundMs > 4000) {
        state.lastSoundMs = now;
        playBeep();
      }
      if (settings.voiceEnabled && now - state.lastVoiceMs > 12000) {
        state.lastVoiceMs = now;
        speakWarning(VOICE_MESSAGE);
      }
      if (!state.overLimitLoggedEpisode) {
        state.overLimitLoggedEpisode = true;
        warnings.unshift({
          id: Date.now(),
          ts: now,
          speedKmh: state.speedKmh,
          limitKmh: limit,
          action: "Speed warning triggered"
        });
        warnings = warnings.slice(0, 150);
        saveJson(STORAGE_KEYS.warnings, warnings);
      }
    } else if (reliable && state.speedKmh >= nearThreshold) {
      state.warningLevel = "near";
      resetOverEpisode();
    } else {
      state.warningLevel = "normal";
      resetOverEpisode();
    }
  }

  function resetOverEpisode() {
    state.overLimitStartMs = 0;
    state.emergencyTriggeredEpisode = false;
    state.overLimitLoggedEpisode = false;
    if (!state.emergencyPendingMsg) {
      state.smsStatus = settings.smsEnabled ? (isInCooldown() ? "Cooldown active" : "Ready") : "Disabled";
    }
  }

  function isInCooldown() {
    return state.lastSmsEpochMs > 0 && Date.now() - state.lastSmsEpochMs < settings.smsCooldownSec * 1000;
  }

  function getPrimaryContact() {
    return (
      contacts.find((c) => c.id === settings.smsTargetId) ||
      contacts.find((c) => c.isPrimary) ||
      contacts[0] ||
      null
    );
  }

  function getTargetContacts() {
    const primary = getPrimaryContact();
    if (!primary) return [];
    if (!settings.notifyAllContacts) return [primary];
    const others = contacts.filter((c) => c.id !== primary.id);
    return [primary, ...others];
  }

  function openEmergencyModal(message, shouldAutoOpen = false) {
    state.emergencyPendingMsg = message;
    state.smsStatus = shouldAutoOpen ? "SMS app triggered (confirm send)" : "Awaiting confirmation";
    const targets = getTargetContacts();
    $("emergency-recipient-label").textContent = targets.length
      ? `Recipients (${targets.length}): ${targets.map((c) => `${c.name}${c.isPrimary ? " ★" : ""} (${c.fullNumber})`).join(", ")}`
      : "Recipients: No contact saved (Add one in Emergency Contacts)";

    const btnContainer = $("emergency-contact-buttons");
    btnContainer.innerHTML = targets
      .map(
        (c) => `
        <button class="btn btn-outline btn-sm btn-block" type="button" data-send-single="${c.id}">
          SMS ${escHtml(c.name)}${c.isPrimary ? " (Primary)" : ""} • ${escHtml(c.fullNumber)}
        </button>`
      )
      .join("");
    btnContainer.querySelectorAll("[data-send-single]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const contact = targets.find((c) => c.id === Number(btn.dataset.sendSingle));
        if (!contact) return;
        state.lastSmsEpochMs = Date.now();
        state.smsStatus = `Opened SMS for ${contact.name}`;
        openSmsApp([contact.fullNumber], message);
      });
    });

    $("btn-emergency-send").textContent = targets.length > 1 ? `Send to All (${targets.length})` : "Open SMS App";
    $("emergency-message-body").textContent = message;
    $("modal-emergency").classList.remove("hidden");

    if (shouldAutoOpen && targets.length > 0) {
      state.lastSmsEpochMs = Date.now();
      openSmsApp(targets.map((c) => c.fullNumber), message);
    }
  }

  function cancelEmergency() {
    state.emergencyPendingMsg = null;
    state.emergencyTriggeredEpisode = true;
    state.smsStatus = "Cancelled";
    $("modal-emergency").classList.add("hidden");
    renderDashboard();
  }

  function openSmsApp(phones, body) {
    const list = Array.isArray(phones) ? phones : [phones];
    const cleanPhones = list.map((p) => String(p || "").replace(/\s+/g, "")).filter(Boolean);
    const recipient = cleanPhones.join(",");
    const encoded = encodeURIComponent(body);
    const sep = /iPad|iPhone|iPod/.test(navigator.userAgent) ? "&" : "?";
    window.location.href = `sms:${recipient}${sep}body=${encoded}`;
  }

  // ---- Dashboard Rendering ----
  function renderDashboard() {
    const u = UNITS[settings.unit];

    // Signal badge
    const barsEl = $("signal-bars");
    barsEl.className = "signal-bars";
    let statusTxt = "No GPS";
    let barLevel = 0;
    if (state.gpsError) {
      statusTxt = "GPS Off";
      barLevel = 0;
    } else if (!state.hasFix) {
      statusTxt = "Searching";
      barLevel = 1;
    } else if (state.accuracyMeters <= 10) {
      statusTxt = "Strong";
      barLevel = 4;
    } else if (state.accuracyMeters <= 22) {
      statusTxt = "Good";
      barLevel = 3;
    } else if (state.accuracyMeters <= settings.maxAccuracyMeters) {
      statusTxt = "Weak";
      barLevel = 2;
    } else {
      statusTxt = "Poor";
      barLevel = 1;
    }
    barsEl.classList.add(`s-${barLevel}`);
    $("gps-status-label").textContent = statusTxt;
    $("gps-accuracy-label").textContent = state.hasFix ? `±${Math.round(state.accuracyMeters)}m` : "±--m";

    // GPS error banner
    $("gps-error-banner").classList.toggle("hidden", !state.gpsError);
    if (state.gpsError) $("gps-error-text").textContent = state.gpsError;

    // Unit & limit pills
    $("btn-cycle-unit").textContent = u.label;
    const limitDisp = Math.round(toUnitSpeed(settings.speedLimitKmh));
    const limitPill = $("btn-limit-pill");
    limitPill.textContent = `MAX ${limitDisp}`;
    limitPill.className = `mini-pill ${state.warningLevel === "over" ? "over" : state.warningLevel === "near" ? "near" : ""}`;

    // Warning banners
    const isOver = state.warningLevel === "over";
    $("overspeed-banner").classList.toggle("hidden", !isOver);
    $("nearlimit-banner").classList.toggle("hidden", state.warningLevel !== "near");
    $("nearlimit-text").textContent = `Approaching speed limit (${limitDisp} ${u.label})`;

    if (isOver && settings.smsEnabled && !state.emergencyTriggeredEpisode && !isInCooldown()) {
      const elapsedSec = Math.floor((Date.now() - state.overLimitStartMs) / 1000);
      const remain = Math.max(0, settings.warningDelaySec - elapsedSec);
      $("overspeed-countdown-row").classList.remove("hidden");
      $("overspeed-countdown-text").textContent =
        remain > 0 ? `Emergency SMS alert in ${remain}s` : "Emergency alert ready for confirmation";
    } else {
      $("overspeed-countdown-row").classList.add("hidden");
    }

    // Stat cards
    const avgKmh = state.tripSpeedSamples > 0 ? state.tripSpeedSum / state.tripSpeedSamples : 0;
    $("dash-max-speed").textContent = String(Math.round(toUnitSpeed(state.tripMaxKmh)));
    $("dash-avg-speed").textContent = String(Math.round(toUnitSpeed(avgKmh)));
    $("dash-distance").textContent = formatDist(state.tripDistanceMeters);
    $("dash-dist-unit").textContent = u.distUnit;
    document.querySelectorAll(".unit-short").forEach((el) => (el.textContent = u.short));

    $("dash-altitude").textContent = state.altitudeMeters != null ? Math.round(state.altitudeMeters) : "--";
    const heading =
      state.speedKmh > 6 && state.gpsHeading != null
        ? state.gpsHeading
        : state.compassHeading != null
        ? state.compassHeading
        : state.gpsHeading;
    $("dash-direction").textContent = cardinal(heading);
    $("dash-heading-deg").textContent = heading != null ? `${Math.round(((heading % 360) + 360) % 360)}°` : "--°";
    $("dash-warning-count").textContent = String(state.tripWarnings);

    $("dash-coords").textContent =
      state.latitude != null
        ? `${state.latitude.toFixed(5)}, ${state.longitude.toFixed(5)}`
        : "Lat --, Lng --";

    const stPill = $("dash-warning-state");
    stPill.textContent = isOver ? "OVER LIMIT" : state.warningLevel === "near" ? "NEAR LIMIT" : "NORMAL";
    stPill.className = `state-pill ${state.warningLevel}`;

    // Trip buttons
    $("trip-controls-idle").classList.toggle("hidden", state.tripState !== "idle");
    $("trip-controls-active").classList.toggle("hidden", state.tripState !== "tracking");
    $("trip-controls-paused").classList.toggle("hidden", state.tripState !== "paused");

    updateGaugeVisuals();
  }

  // ---- Map Integration (Leaflet Dark + Optional Google Maps JS API) ----
  function initMapIfNeeded() {
    const wantsGoogle = Boolean(settings.gmapsKey && settings.gmapsKey.trim().length > 10);
    if (wantsGoogle) {
      $("leaflet-map").classList.add("hidden");
      $("google-map").classList.remove("hidden");
      if (!state.googleMap) loadGoogleMapsScript(settings.gmapsKey.trim());
      state.usingGoogleMaps = true;
      return;
    }

    state.usingGoogleMaps = false;
    $("google-map").classList.add("hidden");
    $("leaflet-map").classList.remove("hidden");

    if (state.leafletMap) return;
    if (typeof L === "undefined") {
      if (!$("leaflet-map").querySelector(".map-fallback")) {
        $("leaflet-map").innerHTML =
          '<div class="map-fallback">Map engine could not load. Your speed and location still work. Use the <b>&nbsp;Maps&nbsp;</b> button to open Google Maps.</div>';
      }
      return;
    }
    const center = state.latitude != null ? [state.latitude, state.longitude] : [20.5937, 78.9629];
    const zoom = state.latitude != null ? 16 : 4;

    state.leafletMap = L.map("leaflet-map", { zoomControl: false, attributionControl: false }).setView(center, zoom);
    L.control.attribution({ position: "topleft", prefix: false }).addTo(state.leafletMap);
    L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
      subdomains: "abcd",
      maxZoom: 20,
      attribution: "&copy; OpenStreetMap &copy; CARTO"
    }).addTo(state.leafletMap);

    state.leafletPolylineGlow = L.polyline([], { color: "#00f0e0", weight: 10, opacity: 0.28 }).addTo(state.leafletMap);
    state.leafletPolyline = L.polyline([], { color: "#00f0e0", weight: 4, opacity: 0.95 }).addTo(state.leafletMap);

    updateMapVisuals();
  }

  function loadGoogleMapsScript(apiKey) {
    if (window.google && window.google.maps) {
      initGoogleMap();
      return;
    }
    const existing = document.getElementById("gmaps-sdk-script");
    if (existing) return;
    const script = document.createElement("script");
    script.id = "gmaps-sdk-script";
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}`;
    script.async = true;
    script.onload = initGoogleMap;
    script.onerror = () => {
      showToast("Google Maps key failed to load. Falling back to OpenStreetMap.");
      settings.gmapsKey = "";
      saveJson(STORAGE_KEYS.settings, settings);
      initMapIfNeeded();
    };
    document.head.appendChild(script);
  }

  function initGoogleMap() {
    const center = state.latitude != null ? { lat: state.latitude, lng: state.longitude } : { lat: 20.5937, lng: 78.9629 };
    state.googleMap = new google.maps.Map($("google-map"), {
      center,
      zoom: state.latitude != null ? 16 : 4,
      disableDefaultUI: true,
      styles: [
        { elementType: "geometry", stylers: [{ color: "#0b141d" }] },
        { elementType: "labels.text.fill", stylers: [{ color: "#7ba6ba" }] },
        { featureType: "road", elementType: "geometry", stylers: [{ color: "#1c3a4f" }] },
        { featureType: "water", elementType: "geometry", stylers: [{ color: "#061018" }] }
      ]
    });
    state.googlePolyline = new google.maps.Polyline({
      path: [],
      geodesic: true,
      strokeColor: "#00f0e0",
      strokeOpacity: 0.95,
      strokeWeight: 4,
      map: state.googleMap
    });
    updateMapVisuals();
  }

  function updateMapVisuals() {
    const u = UNITS[settings.unit];
    const dispSpeed = state.hasFix ? Math.round(toUnitSpeed(state.speedKmh)) : 0;
    const heading = state.speedKmh > 6 && state.gpsHeading != null ? state.gpsHeading : state.compassHeading;

    const liveDot = $("map-live-dot");
    const statusDot = $("map-status-dot");
    const isOnline = state.hasFix && !state.gpsError;
    liveDot.className = `live-dot ${isOnline ? "online" : state.gpsError ? "off" : ""}`;
    statusDot.className = `live-dot small ${isOnline ? "online" : state.gpsError ? "off" : ""}`;

    $("map-live-text").textContent = isOnline
      ? `Live • ±${Math.round(state.accuracyMeters)}m`
      : state.gpsError
      ? "GPS Off"
      : "Acquiring GPS...";
    $("map-status-text").textContent = isOnline ? "Online" : "Offline";
    $("map-speed-text").textContent = `${dispSpeed} ${u.short}`;
    $("map-dir-text").textContent = heading != null ? `${cardinal(heading)} ${Math.round(((heading % 360) + 360) % 360)}°` : "--";
    $("map-address").textContent = state.currentAddress;
    $("map-coords").textContent =
      state.latitude != null
        ? `${state.latitude.toFixed(5)}, ${state.longitude.toFixed(5)} • ${state.routePoints.length} pts`
        : `--, -- • ${state.routePoints.length} pts`;

    if (state.latitude == null || state.longitude == null) return;

    // Leaflet update
    if (state.leafletMap && !state.usingGoogleMaps) {
      const pos = [state.latitude, state.longitude];
      if (!state.leafletMarker) {
        const icon = L.divIcon({ className: "", html: '<div class="vehicle-pin"></div>', iconSize: [24, 24], iconAnchor: [12, 12] });
        state.leafletMarker = L.marker(pos, { icon }).addTo(state.leafletMap);
        state.leafletAccuracyCircle = L.circle(pos, {
          radius: Math.max(10, state.accuracyMeters),
          color: "#00f0e0",
          weight: 1,
          fillColor: "#00f0e0",
          fillOpacity: 0.12
        }).addTo(state.leafletMap);
      } else {
        state.leafletMarker.setLatLng(pos);
        state.leafletAccuracyCircle.setLatLng(pos).setRadius(Math.max(10, state.accuracyMeters));
      }
      const latlngs = state.routePoints.map((p) => [p.lat, p.lng]);
      state.leafletPolylineGlow.setLatLngs(latlngs);
      state.leafletPolyline.setLatLngs(latlngs);
      if (state.autoFollowMap) state.leafletMap.setView(pos, Math.max(15, state.leafletMap.getZoom()), { animate: true });
    }

    // Google Maps update
    if (state.googleMap && state.usingGoogleMaps) {
      const pos = { lat: state.latitude, lng: state.longitude };
      if (!state.googleMarker) {
        state.googleMarker = new google.maps.Marker({ position: pos, map: state.googleMap, title: "Your Position" });
        state.googleAccuracyCircle = new google.maps.Circle({
          strokeColor: "#00f0e0",
          strokeOpacity: 0.6,
          strokeWeight: 1,
          fillColor: "#00f0e0",
          fillOpacity: 0.12,
          map: state.googleMap,
          center: pos,
          radius: Math.max(10, state.accuracyMeters)
        });
      } else {
        state.googleMarker.setPosition(pos);
        state.googleAccuracyCircle.setCenter(pos);
        state.googleAccuracyCircle.setRadius(Math.max(10, state.accuracyMeters));
      }
      state.googlePolyline.setPath(state.routePoints.map((p) => ({ lat: p.lat, lng: p.lng })));
      if (state.autoFollowMap) state.googleMap.panTo(pos);
    }
  }

  // ---- Trip Tracking Controls ----
  function startTrip() {
    state.tripState = "tracking";
    state.tripStartEpochMs = Date.now();
    state.elapsedAccumMs = 0;
    state.segmentStartMs = performance.now();
    state.tripDistanceMeters = 0;
    state.tripMaxKmh = state.speedKmh;
    state.tripSpeedSum = state.hasFix ? state.speedKmh : 0;
    state.tripSpeedSamples = state.hasFix ? 1 : 0;
    state.tripStartLat = state.latitude;
    state.tripStartLng = state.longitude;
    state.tripStartAddress = state.currentAddress;
    state.tripWarnings = 0;
    state.distribution = [0, 0, 0, 0];
    state.routePoints = state.latitude != null ? [{ lat: state.latitude, lng: state.longitude, speedKmh: state.speedKmh, ts: Date.now() }] : [];
    showToast("Trip tracking started.");
    renderDashboard();
  }

  function pauseTrip() {
    if (state.tripState !== "tracking") return;
    state.elapsedAccumMs += performance.now() - state.segmentStartMs;
    state.tripState = "paused";
    showToast("Trip paused.");
    renderDashboard();
  }

  function resumeTrip() {
    if (state.tripState !== "paused") return;
    state.segmentStartMs = performance.now();
    state.tripState = "tracking";
    showToast("Trip resumed.");
    renderDashboard();
  }

  function getElapsedMs() {
    if (state.tripState === "tracking") return state.elapsedAccumMs + (performance.now() - state.segmentStartMs);
    return state.elapsedAccumMs;
  }

  function stopAndSaveTrip() {
    if (state.tripState === "idle") return;
    const durationMs = Math.max(1000, getElapsedMs());
    const avgKmh = state.tripSpeedSamples > 0 ? state.tripSpeedSum / state.tripSpeedSamples : 0;
    const newTrip = {
      id: Date.now(),
      startTimeMs: state.tripStartEpochMs || Date.now() - durationMs,
      endTimeMs: Date.now(),
      durationMs,
      distanceMeters: state.tripDistanceMeters,
      maxSpeedKmh: state.tripMaxKmh,
      avgSpeedKmh: avgKmh,
      startAddress: state.tripStartAddress || "Start point",
      endAddress: state.currentAddress || "End point",
      warningCount: state.tripWarnings,
      limitKmh: settings.speedLimitKmh,
      routePoints: state.routePoints.slice(),
      distribution: state.distribution.slice()
    };
    trips.unshift(newTrip);
    saveJson(STORAGE_KEYS.trips, trips);

    if (newTrip.distanceMeters > 0) {
      odometerData.history.unshift({
        ts: Date.now(),
        addedMeters: newTrip.distanceMeters,
        totalMeters: odometerData.totalMeters
      });
      odometerData.history = odometerData.history.slice(0, 50);
      saveJson(STORAGE_KEYS.odometer, odometerData);
    }

    resetTrip(false);
    showToast("Trip saved to history.");
  }

  function resetTrip(notify = true) {
    state.tripState = "idle";
    state.tripStartEpochMs = 0;
    state.elapsedAccumMs = 0;
    state.segmentStartMs = 0;
    state.tripDistanceMeters = 0;
    state.tripMaxKmh = 0;
    state.tripSpeedSum = 0;
    state.tripSpeedSamples = 0;
    state.tripWarnings = 0;
    state.routePoints = [];
    state.distribution = [0, 0, 0, 0];
    $("dash-elapsed-pill").textContent = "00:00:00";
    if (notify) showToast("Current trip reset.");
    renderDashboard();
    updateMapVisuals();
  }

  // ---- Screen Renderers ----
  function renderTripsScreen() {
    const u = UNITS[settings.unit];
    const totalDist = trips.reduce((acc, t) => acc + (t.distanceMeters || 0), 0) + (state.tripState !== "idle" ? state.tripDistanceMeters : 0);
    const totalTime = trips.reduce((acc, t) => acc + (t.durationMs || 0), 0) + (state.tripState !== "idle" ? getElapsedMs() : 0);
    const topKmh = Math.max(state.tripMaxKmh, ...trips.map((t) => t.maxSpeedKmh || 0), 0);
    const avgKmh = trips.length
      ? trips.reduce((a, t) => a + (t.avgSpeedKmh || 0), 0) / trips.length
      : state.tripSpeedSamples > 0
      ? state.tripSpeedSum / state.tripSpeedSamples
      : 0;

    $("trips-subtitle").textContent = `${trips.length} saved journey${trips.length === 1 ? "" : "s"}`;
    $("stats-total-distance").textContent = `${formatDist(totalDist)} ${u.distUnit}`;
    $("stats-total-time").textContent = formatDurationCompact(totalTime);
    $("stats-top-speed").textContent = `${Math.round(toUnitSpeed(topKmh))} ${u.short}`;
    $("stats-avg-speed").textContent = `${Math.round(toUnitSpeed(avgKmh))} ${u.short}`;
    $("trips-odo-preview").textContent = `${formatDist(odometerData.totalMeters)} ${u.distUnit}`;
    $("trips-compass-preview").textContent =
      state.compassHeading != null ? `${Math.round(state.compassHeading)}° ${cardinal(state.compassHeading)}` : "--°";

    // Combined speed distribution bars
    const dist = [0, 1, 2, 3].map(
      (i) => state.distribution[i] + trips.reduce((s, t) => s + ((t.distribution && t.distribution[i]) || 0), 0)
    );
    const maxVal = Math.max(1, ...dist);
    dist.forEach((sec, idx) => {
      const pct = Math.max(4, Math.round((sec / maxVal) * 100));
      $(`bar-${idx}`).style.height = `${pct}%`;
      $(`leg-${idx}`).textContent = sec >= 60 ? `${Math.floor(sec / 60)}m` : `${sec}s`;
    });

    const list = $("trip-history-list");
    if (!trips.length) {
      list.innerHTML = '<div class="empty-state">No saved trips yet. Tap <strong>Start Trip</strong> on the dashboard to record your first journey.</div>';
      return;
    }

    list.innerHTML = trips
      .map(
        (t) => `
      <div class="list-item clickable" data-trip-id="${t.id}">
        <div class="list-item-main">
          <strong>${new Date(t.startTimeMs).toLocaleDateString()} • ${new Date(t.startTimeMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</strong>
          <small>${formatDist(t.distanceMeters)} ${u.distUnit} • ${formatDuration(t.durationMs)} • Max ${Math.round(toUnitSpeed(t.maxSpeedKmh))} ${u.short}</small>
          <small>${escHtml(t.startAddress)}</small>
        </div>
        <span class="chev">›</span>
      </div>`
      )
      .join("");

    list.querySelectorAll("[data-trip-id]").forEach((el) => {
      el.addEventListener("click", () => openTripDetail(Number(el.dataset.tripId)));
    });
  }

  function openTripDetail(id) {
    const trip = trips.find((t) => t.id === id);
    if (!trip) return;
    state.activeTripDetailId = id;
    const u = UNITS[settings.unit];

    const pts = trip.routePoints || [];
    let routeSvg = '<span class="muted small-note">Not enough GPS points recorded for route preview.</span>';
    if (pts.length >= 2) {
      const lats = pts.map((p) => p.lat);
      const lngs = pts.map((p) => p.lng);
      const minLat = Math.min(...lats);
      const maxLat = Math.max(...lats);
      const minLng = Math.min(...lngs);
      const maxLng = Math.max(...lngs);
      const latSpan = Math.max(0.0004, maxLat - minLat);
      const lngSpan = Math.max(0.0004, maxLng - minLng);
      const d = pts
        .map((p, i) => {
          const x = ((p.lng - minLng) / lngSpan) * 280 + 10;
          const y = (1 - (p.lat - minLat) / latSpan) * 120 + 10;
          return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(" ");
      routeSvg = `<svg viewBox="0 0 300 140"><path d="${d}" fill="none" stroke="#00f0e0" stroke-width="8" opacity="0.25" stroke-linecap="round" stroke-linejoin="round"/><path d="${d}" fill="none" stroke="#00f0e0" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }

    $("trip-detail-content").innerHTML = `
      <div class="route-preview-box">${routeSvg}</div>
      <div class="stat-grid-2" style="margin-top:12px;">
        <div class="stat-card"><span class="stat-label">Distance</span><strong>${formatDist(trip.distanceMeters)} ${u.distUnit}</strong></div>
        <div class="stat-card"><span class="stat-label">Duration</span><strong>${formatDuration(trip.durationMs)}</strong></div>
        <div class="stat-card"><span class="stat-label">Max Speed</span><strong>${Math.round(toUnitSpeed(trip.maxSpeedKmh))} ${u.short}</strong></div>
        <div class="stat-card"><span class="stat-label">Avg Speed</span><strong>${Math.round(toUnitSpeed(trip.avgSpeedKmh))} ${u.short}</strong></div>
        <div class="stat-card"><span class="stat-label">Speed Limit</span><strong>${Math.round(toUnitSpeed(trip.limitKmh || 60))} ${u.short}</strong></div>
        <div class="stat-card"><span class="stat-label">Warnings</span><strong>${trip.warningCount || 0} hits</strong></div>
      </div>
      <div class="card" style="margin-top:12px;">
        <strong style="font-size:13px;">Start: ${new Date(trip.startTimeMs).toLocaleString()}</strong>
        <small class="muted">${escHtml(trip.startAddress)}</small>
        <strong style="font-size:13px; margin-top:6px;">End: ${new Date(trip.endTimeMs).toLocaleString()}</strong>
        <small class="muted">${escHtml(trip.endAddress)}</small>
      </div>
    `;
    showScreen("screen-trip-detail");
  }

  function renderAlertsHub() {
    const u = UNITS[settings.unit];
    const card = $("alerts-status-card");
    card.className = `card status-card ${state.warningLevel}`;
    $("alerts-state-title").textContent =
      state.warningLevel === "over" ? "Speed Limit Exceeded" : state.warningLevel === "near" ? "Approaching Limit" : "Normal Speed";
    $("alerts-state-sub").textContent = `Limit: ${Math.round(toUnitSpeed(settings.speedLimitKmh))} ${u.label} • SMS: ${state.smsStatus}`;

    $("hub-limit-sub").textContent = `${settings.speedLimitKmh} KM/H • Sound ${settings.soundEnabled ? "On" : "Off"} • Voice ${settings.voiceEnabled ? "On" : "Off"}`;
    const primary = getPrimaryContact();
    $("hub-contacts-sub").textContent = primary
      ? `Primary: ${primary.name} (${primary.fullNumber}) • ${contacts.length} saved`
      : "No contact added yet";
    $("hub-sms-sub").textContent = settings.smsEnabled
      ? `Enabled • ${settings.warningDelaySec}s delay • User-confirmed`
      : "Disabled • Configure countdown & test SMS";

    const list = $("warning-history-list");
    if (!warnings.length) {
      list.innerHTML = '<div class="empty-state">No speed limit warnings recorded.</div>';
      return;
    }
    list.innerHTML = warnings
      .slice(0, 25)
      .map(
        (w) => `
      <div class="list-item">
        <div class="list-item-main">
          <strong>${Math.round(toUnitSpeed(w.speedKmh))} ${u.label} <small style="display:inline; color:var(--red);">(Limit ${Math.round(toUnitSpeed(w.limitKmh))})</small></strong>
          <small>${escHtml(w.action)} • ${new Date(w.ts).toLocaleString()}</small>
        </div>
      </div>`
      )
      .join("");
  }

  function renderSpeedLimitSettings() {
    $("limit-slider").value = settings.speedLimitKmh;
    $("limit-number-input").value = settings.speedLimitKmh;
    $("limit-slider-val").textContent = settings.speedLimitKmh;
    $("toggle-sound").checked = settings.soundEnabled;
    $("toggle-voice").checked = settings.voiceEnabled;
    $("warning-delay-select").value = String(settings.warningDelaySec);
    document.querySelectorAll("#limit-presets .chip").forEach((c) => {
      c.classList.toggle("active", Number(c.dataset.limit) === settings.speedLimitKmh);
    });
  }

  function renderContacts() {
    const pickerBtn = $("btn-pick-contact");
    const pickerSupported = "contacts" in navigator && "ContactsManager" in window;
    pickerBtn.textContent = pickerSupported ? "Phone Contacts" : "Picker (Mobile)";
    const list = $("contacts-list");
    if (!contacts.length) {
      list.innerHTML = '<div class="empty-state">No emergency contacts added yet. Tap <strong>+ Add Contact</strong> above.</div>';
      return;
    }
    list.innerHTML = contacts
      .map(
        (c) => `
      <div class="list-item ${c.isPrimary ? "primary" : ""}">
        <div class="list-item-main">
          <strong>${escHtml(c.name)} ${c.isPrimary ? '<span class="primary-tag">PRIMARY</span>' : ""}</strong>
          <small class="mono">${escHtml(c.fullNumber)}</small>
        </div>
        <div class="list-item-actions">
          <button class="btn-inline" type="button" data-primary-id="${c.id}" title="Set Primary">${c.isPrimary ? "★" : "☆"}</button>
          <button class="btn-inline" type="button" data-edit-id="${c.id}">Edit</button>
          <button class="btn-inline danger" type="button" data-del-id="${c.id}">Del</button>
        </div>
      </div>`
      )
      .join("");

    list.querySelectorAll("[data-primary-id]").forEach((b) =>
      b.addEventListener("click", () => {
        const id = Number(b.dataset.primaryId);
        contacts = contacts.map((c) => ({ ...c, isPrimary: c.id === id }));
        settings.smsTargetId = id;
        saveJson(STORAGE_KEYS.contacts, contacts);
        saveJson(STORAGE_KEYS.settings, settings);
        renderContacts();
        showToast("Primary emergency contact updated.");
      })
    );
    list.querySelectorAll("[data-edit-id]").forEach((b) =>
      b.addEventListener("click", () => openContactModal(contacts.find((c) => c.id === Number(b.dataset.editId))))
    );
    list.querySelectorAll("[data-del-id]").forEach((b) =>
      b.addEventListener("click", () => {
        const id = Number(b.dataset.delId);
        contacts = contacts.filter((c) => c.id !== id);
        if (contacts.length && !contacts.some((c) => c.isPrimary)) contacts[0].isPrimary = true;
        saveJson(STORAGE_KEYS.contacts, contacts);
        renderContacts();
        showToast("Contact deleted.");
      })
    );
  }

  function openContactModal(existing = null) {
    $("modal-contact-title").textContent = existing ? "Edit Emergency Contact" : "Add Emergency Contact";
    $("contact-edit-id").value = existing ? existing.id : "";
    $("contact-name").value = existing ? existing.name : "";
    $("contact-code").value = existing ? existing.countryCode : "+91";
    $("contact-phone").value = existing ? existing.phoneNumber : "";
    $("contact-primary").checked = existing ? !!existing.isPrimary : contacts.length === 0;
    $("modal-contact").classList.remove("hidden");
  }

  function renderSmsSettings() {
    $("toggle-sms").checked = settings.smsEnabled;
    $("toggle-sms-all").checked = settings.notifyAllContacts;
    $("toggle-sms-auto-open").checked = settings.autoOpenSmsApp;
    $("sms-status-badge").textContent = settings.smsEnabled ? state.smsStatus : "Disabled";
    $("sms-cooldown-select").value = String(settings.smsCooldownSec);
    document.querySelectorAll("#sms-delay-chips .chip").forEach((c) => {
      c.classList.toggle("active", Number(c.dataset.delay) === settings.warningDelaySec);
    });

    const select = $("sms-recipient-select");
    if (!contacts.length) {
      select.innerHTML = '<option value="">No emergency contacts saved</option>';
    } else {
      const target = getPrimaryContact();
      select.innerHTML = contacts
        .map(
          (c) => `<option value="${c.id}" ${target && target.id === c.id ? "selected" : ""}>${escHtml(c.name)} (${escHtml(c.fullNumber)})${c.isPrimary ? " ★" : ""}</option>`
        )
        .join("");
    }

    const sampleSpeed = state.speedKmh > 0 ? state.speedKmh : settings.speedLimitKmh + 25;
    $("sms-preview-box").textContent = buildEmergencySms(sampleSpeed, settings.speedLimitKmh, state.latitude, state.longitude, true);
  }

  function renderOdometerScreen() {
    const totalKm = odometerData.totalMeters / 1000;
    $("odo-km").textContent = totalKm.toFixed(2).padStart(8, "0");
    $("odo-mi").textContent = `${(totalKm * 0.621371).toFixed(2).padStart(8, "0")} mi`;
    $("odo-active-trip").textContent = `${formatDist(state.tripDistanceMeters)} ${UNITS[settings.unit].distUnit}`;
    $("odo-filtered").textContent = `${state.filteredJumps} pts`;

    const list = $("odo-history-list");
    if (!odometerData.history.length) {
      list.innerHTML = '<div class="empty-state">Saved trips will log odometer updates here.</div>';
      return;
    }
    list.innerHTML = odometerData.history
      .map(
        (h) => `
      <div class="list-item">
        <div class="list-item-main">
          <strong>+${(h.addedMeters / 1000).toFixed(2)} km</strong>
          <small>Total: ${(h.totalMeters / 1000).toFixed(2)} km • ${new Date(h.ts).toLocaleString()}</small>
        </div>
      </div>`
      )
      .join("");
  }

  function renderSettingsScreen() {
    $("toggle-theme").checked = settings.darkTheme;
    $("toggle-wakelock").checked = settings.wakeLockEnabled;
    $("toggle-voice-settings").checked = settings.voiceEnabled;
    $("toggle-sound-settings").checked = settings.soundEnabled;
    $("accuracy-filter-range").value = settings.maxAccuracyMeters;
    $("accuracy-filter-val").textContent = settings.maxAccuracyMeters;
    $("gmaps-key-input").value = settings.gmapsKey || "";
    document.querySelectorAll("#unit-chips .chip").forEach((c) => {
      c.classList.toggle("active", c.dataset.unit === settings.unit);
    });
  }

  // ---- Compass Sensor ----
  function initCompass() {
    const handleOrientation = (e) => {
      let heading = null;
      if (typeof e.webkitCompassHeading === "number") {
        heading = e.webkitCompassHeading;
      } else if (typeof e.alpha === "number") {
        heading = (360 - e.alpha) % 360;
      }
      if (heading != null && !Number.isNaN(heading)) {
        state.compassHeading = heading;
        updateCompassUi(heading, "Device orientation sensor active");
      }
    };

    if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
      $("btn-enable-compass").classList.remove("hidden");
      $("btn-enable-compass").addEventListener("click", async () => {
        try {
          const perm = await DeviceOrientationEvent.requestPermission();
          if (perm === "granted") {
            window.addEventListener("deviceorientation", handleOrientation, true);
            $("btn-enable-compass").classList.add("hidden");
          }
        } catch {
          showToast("Compass permission denied.");
        }
      });
    } else if ("DeviceOrientationEvent" in window) {
      window.addEventListener("deviceorientationabsolute", handleOrientation, true);
      window.addEventListener("deviceorientation", handleOrientation, true);
    } else {
      $("compass-sensor-note").textContent = "Orientation sensor not supported. Moving GPS heading will be used when available.";
    }
  }

  function updateCompassUi(headingDeg, note) {
    const norm = ((headingDeg % 360) + 360) % 360;
    $("compass-heading-text").textContent = `${Math.round(norm)}°`;
    $("compass-cardinal-text").textContent = cardinal(norm);
    $("compass-rose").style.transform = `rotate(${(-norm).toFixed(1)}deg)`;
    if (note) $("compass-sensor-note").textContent = note;
  }

  // ---- Battery Indicator ----
  function initBattery() {
    if ("getBattery" in navigator) {
      navigator
        .getBattery()
        .then((bat) => {
          const update = () => {
            $("battery-value").textContent = `${Math.round(bat.level * 100)}%`;
          };
          update();
          bat.addEventListener("levelchange", update);
        })
        .catch(() => ($("battery-badge").style.display = "none"));
    } else {
      $("battery-badge").style.display = "none";
    }
  }

  // ---- 1-Second Ticker (Clock, Elapsed Timer, Distribution, SMS Countdown) ----
  function startTicker() {
    setInterval(() => {
      const now = new Date();
      $("dash-clock").textContent = now.toLocaleTimeString([], { hour12: false });
      $("dash-date").textContent = now.toLocaleDateString([], { day: "2-digit", month: "short", year: "numeric" });

      if (state.tripState === "tracking") {
        $("dash-elapsed-pill").textContent = formatDuration(getElapsedMs());
        const s = state.speedKmh;
        if (s < 80) state.distribution[0] += 1;
        else if (s < 141) state.distribution[1] += 1;
        else if (s < 201) state.distribution[2] += 1;
        else state.distribution[3] += 1;
      }

      // Check GPS heading fallback for compass
      if (state.compassHeading == null && state.gpsHeading != null) {
        updateCompassUi(state.gpsHeading, "Using GPS movement heading");
      }

      // Emergency countdown evaluation
      if (
        state.warningLevel === "over" &&
        state.overLimitStartMs > 0 &&
        settings.smsEnabled &&
        !state.emergencyTriggeredEpisode &&
        !state.emergencyPendingMsg &&
        !isInCooldown()
      ) {
        const elapsedSec = Math.floor((Date.now() - state.overLimitStartMs) / 1000);
        if (elapsedSec >= settings.warningDelaySec) {
          state.emergencyTriggeredEpisode = true;
          const targets = getTargetContacts();
          const msg = buildEmergencySms(state.speedKmh, settings.speedLimitKmh, state.latitude, state.longitude, false);
          const namesLabel = targets.length
            ? targets.map((c) => `${c.name}${c.isPrimary ? " (Primary)" : ""}`).join(", ")
            : "no saved contact";
          warnings.unshift({
            id: Date.now(),
            ts: Date.now(),
            speedKmh: state.speedKmh,
            limitKmh: settings.speedLimitKmh,
            action: settings.autoOpenSmsApp
              ? `Emergency SMS auto-opened for ${namesLabel}`
              : `Emergency SMS prepared for ${namesLabel}`
          });
          saveJson(STORAGE_KEYS.warnings, warnings);
          openEmergencyModal(msg, settings.autoOpenSmsApp);
        }
        renderDashboard();
      }
    }, 1000);
  }

  // ---- Event Wiring ----
  function bindEvents() {
    // Generic navigation buttons
    document.querySelectorAll("[data-nav]").forEach((el) =>
      el.addEventListener("click", () => showScreen(el.dataset.nav))
    );
    document.querySelectorAll("[data-back]").forEach((el) =>
      el.addEventListener("click", () => showScreen(el.dataset.back))
    );
    document.querySelectorAll(".nav-item").forEach((el) =>
      el.addEventListener("click", () => showScreen(el.dataset.tab))
    );

    // Launch About App -> Let's Go button
    $("btn-about-lets-go").addEventListener("click", () => {
      state.aboutOpenedFromLaunch = false;
      settings.onboardingDone = true;
      settings.aboutIntroSeenV2 = true;
      saveJson(STORAGE_KEYS.settings, settings);
      showScreen("screen-home");
      startGpsTracking();
      syncWakeLock();
    });

    // Welcome Get Started
    $("btn-get-started").addEventListener("click", () => {
      settings.onboardingDone = true;
      settings.aboutIntroSeenV2 = true;
      saveJson(STORAGE_KEYS.settings, settings);
      showScreen("screen-home");
      startGpsTracking();
      syncWakeLock();
    });

    // Dashboard controls
    $("btn-retry-gps").addEventListener("click", startGpsTracking);
    $("btn-cycle-unit").addEventListener("click", () => {
      const order = ["KMH", "MPH", "KNOTS"];
      settings.unit = order[(order.indexOf(settings.unit) + 1) % order.length];
      saveJson(STORAGE_KEYS.settings, settings);
      rebuildGaugeLabels();
      renderDashboard();
      updateMapVisuals();
      showToast(`Speed unit: ${UNITS[settings.unit].label}`);
    });

    $("mode-analog").addEventListener("click", () => {
      state.isDigital = false;
      $("analog-gauge-wrap").classList.remove("hidden");
      $("digital-gauge-wrap").classList.add("hidden");
      $("mode-analog").classList.add("active");
      $("mode-digital").classList.remove("active");
    });
    $("mode-digital").addEventListener("click", () => {
      state.isDigital = true;
      $("analog-gauge-wrap").classList.add("hidden");
      $("digital-gauge-wrap").classList.remove("hidden");
      $("mode-digital").classList.add("active");
      $("mode-analog").classList.remove("active");
    });

    const toggleHud = () => {
      state.isHud = !state.isHud;
      $("dash-container").classList.toggle("hud-mirror", state.isHud);
      $("btn-hud").classList.toggle("active", state.isHud);
      $("mode-hud-chip").classList.toggle("active", state.isHud);
      showToast(state.isHud ? "HUD mirror mode enabled" : "HUD mirror mode disabled");
    };
    $("btn-hud").addEventListener("click", toggleHud);
    $("mode-hud-chip").addEventListener("click", toggleHud);

    $("btn-fullscreen").addEventListener("click", () => {
      state.isFullscreen = !state.isFullscreen;
      $("screen-home").classList.toggle("fullscreen-active", state.isFullscreen);
      $("bottom-nav").classList.toggle("hidden", state.isFullscreen);
      syncToastPosition();
      if (state.isFullscreen && document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen().catch(() => {});
      } else if (!state.isFullscreen && document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
    });

    document.addEventListener("fullscreenchange", () => {
      if (!document.fullscreenElement && state.isFullscreen) {
        state.isFullscreen = false;
        $("screen-home").classList.remove("fullscreen-active");
        $("bottom-nav").classList.toggle("hidden", !BOTTOM_TABS.has(state.currentScreen));
        syncToastPosition();
      }
    });

    $("btn-quick-reset").addEventListener("click", () => resetTrip(true));
    $("btn-start-trip").addEventListener("click", startTrip);
    $("btn-pause-trip").addEventListener("click", pauseTrip);
    $("btn-resume-trip").addEventListener("click", resumeTrip);
    $("btn-stop-trip").addEventListener("click", stopAndSaveTrip);
    $("btn-stop-trip-paused").addEventListener("click", stopAndSaveTrip);
    $("btn-cancel-emergency-inline").addEventListener("click", cancelEmergency);

    // Map controls
    $("btn-map-center").addEventListener("click", () => {
      state.autoFollowMap = !state.autoFollowMap;
      $("btn-map-center").classList.toggle("active", state.autoFollowMap);
      showToast(state.autoFollowMap ? "Map auto-follow ON" : "Map auto-follow OFF");
      if (state.autoFollowMap) updateMapVisuals();
    });
    $("btn-share-live-location").addEventListener("click", () => shareLiveLocation());
    $("btn-open-gmaps").addEventListener("click", () => {
      if (state.latitude == null || state.longitude == null) {
        showToast("Waiting for a GPS fix first.");
        return;
      }
      window.open(googleMapsUrl(state.latitude, state.longitude), "_blank", "noopener");
    });

    // Trip details share/delete
    $("btn-share-trip").addEventListener("click", async () => {
      const trip = trips.find((t) => t.id === state.activeTripDetailId);
      if (!trip) return;
      const u = UNITS[settings.unit];
      const text = `GPS Speedometer Trip\nDistance: ${formatDist(trip.distanceMeters)} ${u.distUnit}\nDuration: ${formatDuration(trip.durationMs)}\nMax Speed: ${Math.round(toUnitSpeed(trip.maxSpeedKmh))} ${u.label}\nAvg Speed: ${Math.round(toUnitSpeed(trip.avgSpeedKmh))} ${u.label}`;
      if (navigator.share) {
        try { await navigator.share({ title: "Trip Summary", text }); } catch {}
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(text);
        showToast("Trip summary copied to clipboard.");
      }
    });
    $("btn-delete-trip").addEventListener("click", () => {
      if (!confirm("Delete this saved trip?")) return;
      trips = trips.filter((t) => t.id !== state.activeTripDetailId);
      saveJson(STORAGE_KEYS.trips, trips);
      showScreen("screen-trips");
      showToast("Trip deleted.");
    });

    // Alerts Hub & Speed Limit Settings
    $("btn-test-alert-hub").addEventListener("click", testAlertAudio);
    $("btn-test-voice-limit").addEventListener("click", testAlertAudio);
    $("btn-clear-warnings").addEventListener("click", () => {
      warnings = [];
      saveJson(STORAGE_KEYS.warnings, warnings);
      renderAlertsHub();
      showToast("Warning history cleared.");
    });

    const applyLimit = (val) => {
      const n = Math.min(300, Math.max(10, Number(val) || 60));
      settings.speedLimitKmh = n;
      saveJson(STORAGE_KEYS.settings, settings);
      renderSpeedLimitSettings();
      rebuildGaugeLabels();
      renderDashboard();
    };
    $("limit-slider").addEventListener("input", (e) => {
      $("limit-slider-val").textContent = e.target.value;
      $("limit-number-input").value = e.target.value;
    });
    $("limit-slider").addEventListener("change", (e) => applyLimit(e.target.value));
    $("limit-number-input").addEventListener("change", (e) => applyLimit(e.target.value));
    document.querySelectorAll("#limit-presets .chip").forEach((c) =>
      c.addEventListener("click", () => applyLimit(c.dataset.limit))
    );
    $("toggle-sound").addEventListener("change", (e) => {
      settings.soundEnabled = e.target.checked;
      saveJson(STORAGE_KEYS.settings, settings);
    });
    $("toggle-voice").addEventListener("change", (e) => {
      settings.voiceEnabled = e.target.checked;
      saveJson(STORAGE_KEYS.settings, settings);
    });
    $("warning-delay-select").addEventListener("change", (e) => {
      settings.warningDelaySec = Number(e.target.value);
      saveJson(STORAGE_KEYS.settings, settings);
    });

    // Contacts
    $("btn-add-contact").addEventListener("click", () => openContactModal(null));
    $("btn-pick-contact").addEventListener("click", async () => {
      if (!("contacts" in navigator && "ContactsManager" in window)) {
        showToast("Contact Picker is supported on Android Chrome over HTTPS. Add manually below.");
        openContactModal(null);
        return;
      }
      try {
        const picked = await navigator.contacts.select(["name", "tel"], { multiple: false });
        if (picked && picked[0]) {
          const name = (picked[0].name && picked[0].name[0]) || "Contact";
          const tel = (picked[0].tel && picked[0].tel[0]) || "";
          openContactModal({
            id: 0,
            name,
            countryCode: tel.trim().startsWith("+") ? "" : "+91",
            phoneNumber: tel.replace(/[^\d+]/g, ""),
            isPrimary: contacts.length === 0
          });
        }
      } catch {
        // User cancelled
      }
    });
    $("btn-contact-cancel").addEventListener("click", () => $("modal-contact").classList.add("hidden"));
    $("btn-contact-save").addEventListener("click", () => {
      const name = $("contact-name").value.trim();
      const code = $("contact-code").value.trim();
      const phone = $("contact-phone").value.trim();
      const isPrimary = $("contact-primary").checked;
      if (!name || !phone) {
        showToast("Please enter both name and mobile number.");
        return;
      }
      const editId = Number($("contact-edit-id").value);
      const fullNumber = phone.startsWith("+") ? phone : `${code}${phone}`;
      if (isPrimary) contacts = contacts.map((c) => ({ ...c, isPrimary: false }));

      if (editId) {
        contacts = contacts.map((c) => (c.id === editId ? { id: editId, name, countryCode: code, phoneNumber: phone, fullNumber, isPrimary } : c));
      } else {
        const id = Date.now();
        contacts.push({ id, name, countryCode: code, phoneNumber: phone, fullNumber, isPrimary: isPrimary || contacts.length === 0 });
        if (isPrimary || contacts.length === 1) settings.smsTargetId = id;
      }
      saveJson(STORAGE_KEYS.contacts, contacts);
      saveJson(STORAGE_KEYS.settings, settings);
      $("modal-contact").classList.add("hidden");
      renderContacts();
      showToast("Emergency contact saved.");
    });

    // SMS Settings
    $("toggle-sms").addEventListener("change", (e) => {
      settings.smsEnabled = e.target.checked;
      state.smsStatus = settings.smsEnabled ? "Ready" : "Disabled";
      saveJson(STORAGE_KEYS.settings, settings);
      renderSmsSettings();
    });
    $("toggle-sms-all").addEventListener("change", (e) => {
      settings.notifyAllContacts = e.target.checked;
      saveJson(STORAGE_KEYS.settings, settings);
    });
    $("toggle-sms-auto-open").addEventListener("change", (e) => {
      settings.autoOpenSmsApp = e.target.checked;
      saveJson(STORAGE_KEYS.settings, settings);
    });
    $("sms-recipient-select").addEventListener("change", (e) => {
      settings.smsTargetId = Number(e.target.value) || null;
      saveJson(STORAGE_KEYS.settings, settings);
    });
    document.querySelectorAll("#sms-delay-chips .chip").forEach((c) =>
      c.addEventListener("click", () => {
        settings.warningDelaySec = Number(c.dataset.delay);
        saveJson(STORAGE_KEYS.settings, settings);
        renderSmsSettings();
      })
    );
    $("sms-cooldown-select").addEventListener("change", (e) => {
      settings.smsCooldownSec = Number(e.target.value);
      saveJson(STORAGE_KEYS.settings, settings);
    });
    $("btn-test-sms").addEventListener("click", () => {
      const targets = getTargetContacts();
      if (!targets.length) {
        showToast("Please add an emergency contact first.");
        return;
      }
      const msg = buildEmergencySms(state.speedKmh > 0 ? state.speedKmh : settings.speedLimitKmh + 25, settings.speedLimitKmh, state.latitude, state.longitude, true);
      openSmsApp(targets.map((c) => c.fullNumber), msg);
    });

    // Emergency confirmation modal
    $("btn-emergency-share-live").addEventListener("click", () => {
      shareLiveLocation(state.emergencyPendingMsg || buildLiveLocationMessage());
    });
    $("btn-emergency-cancel").addEventListener("click", cancelEmergency);
    $("btn-emergency-send").addEventListener("click", () => {
      const targets = getTargetContacts();
      const msg = state.emergencyPendingMsg;
      if (!targets.length) {
        cancelEmergency();
        showScreen("screen-contacts");
        showToast("Add an emergency contact first.");
        return;
      }
      state.lastSmsEpochMs = Date.now();
      state.emergencyPendingMsg = null;
      state.smsStatus = `Opened SMS for ${targets.length} contact${targets.length > 1 ? "s" : ""}`;
      $("modal-emergency").classList.add("hidden");
      openSmsApp(targets.map((c) => c.fullNumber), msg);
    });

    // Odometer reset
    $("btn-reset-odo").addEventListener("click", () => {
      if (!confirm("Reset lifetime GPS odometer to 0.00 km?")) return;
      odometerData = { totalMeters: 0, history: [] };
      saveJson(STORAGE_KEYS.odometer, odometerData);
      renderOdometerScreen();
      showToast("Odometer reset.");
    });

    // General Settings
    document.querySelectorAll("#unit-chips .chip").forEach((c) =>
      c.addEventListener("click", () => {
        settings.unit = c.dataset.unit;
        saveJson(STORAGE_KEYS.settings, settings);
        rebuildGaugeLabels();
        renderSettingsScreen();
        renderDashboard();
      })
    );
    $("toggle-theme").addEventListener("change", (e) => {
      settings.darkTheme = e.target.checked;
      saveJson(STORAGE_KEYS.settings, settings);
      applyTheme();
      updateGaugeVisuals();
    });
    $("toggle-wakelock").addEventListener("change", (e) => {
      settings.wakeLockEnabled = e.target.checked;
      saveJson(STORAGE_KEYS.settings, settings);
      syncWakeLock();
    });
    $("toggle-voice-settings").addEventListener("change", (e) => {
      settings.voiceEnabled = e.target.checked;
      saveJson(STORAGE_KEYS.settings, settings);
    });
    $("toggle-sound-settings").addEventListener("change", (e) => {
      settings.soundEnabled = e.target.checked;
      saveJson(STORAGE_KEYS.settings, settings);
    });
    $("accuracy-filter-range").addEventListener("input", (e) => {
      $("accuracy-filter-val").textContent = e.target.value;
    });
    $("accuracy-filter-range").addEventListener("change", (e) => {
      settings.maxAccuracyMeters = Number(e.target.value);
      saveJson(STORAGE_KEYS.settings, settings);
    });
    $("btn-save-gmaps-key").addEventListener("click", () => {
      settings.gmapsKey = $("gmaps-key-input").value.trim();
      saveJson(STORAGE_KEYS.settings, settings);
      state.googleMap = null;
      showToast(settings.gmapsKey ? "Google Maps API key saved." : "Switched back to Leaflet/OpenStreetMap.");
    });
    $("btn-reset-settings").addEventListener("click", () => {
      if (!confirm("Reset all application settings to defaults?")) return;
      settings = { ...DEFAULT_SETTINGS, onboardingDone: true };
      saveJson(STORAGE_KEYS.settings, settings);
      applyTheme();
      rebuildGaugeLabels();
      renderSettingsScreen();
      renderDashboard();
      showToast("Settings reset to defaults.");
    });
    $("btn-clear-all-trips").addEventListener("click", () => {
      if (!confirm("Delete all saved trip history?")) return;
      trips = [];
      saveJson(STORAGE_KEYS.trips, trips);
      showToast("All trip history cleared.");
    });

    // PWA Install prompt (Mobile Android, iOS guide & Laptop Chrome/Edge)
    const isStandalone = () =>
      window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone === true;

    const updateInstallButtons = () => {
      const installed = isStandalone();
      const dashBtn = $("btn-install-dash");
      const aboutBtn = $("btn-install-pwa");
      const settingsBtn = $("btn-install-settings");
      if (dashBtn) dashBtn.classList.toggle("hidden", installed);
      if (aboutBtn) {
        aboutBtn.textContent = installed ? "App Already Installed ✓" : state.deferredInstallPrompt ? "Install App Now" : "Install App on Mobile / Laptop";
      }
      if (settingsBtn) {
        settingsBtn.textContent = installed ? "App Already Installed ✓" : state.deferredInstallPrompt ? "Install App Now" : "Install App";
      }
    };

    const triggerInstallFlow = async () => {
      if (isStandalone()) {
        showToast("GPS Speedometer is already installed on this device!");
        return;
      }
      if (state.deferredInstallPrompt) {
        try {
          state.deferredInstallPrompt.prompt();
          const result = await state.deferredInstallPrompt.userChoice;
          if (result && result.outcome === "accepted") {
            showToast("Installing GPS Speedometer...");
          }
          state.deferredInstallPrompt = null;
          updateInstallButtons();
          return;
        } catch {}
      }
      $("install-https-note").classList.toggle("hidden", location.protocol !== "file:");
      $("btn-install-native-modal").classList.add("hidden");
      $("modal-install").classList.remove("hidden");
    };

    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      updateInstallButtons();
      $("btn-install-native-modal").classList.remove("hidden");
    });

    window.addEventListener("appinstalled", () => {
      state.deferredInstallPrompt = null;
      $("modal-install").classList.add("hidden");
      updateInstallButtons();
      showToast("App installed successfully!");
    });

    $("btn-install-dash").addEventListener("click", triggerInstallFlow);
    $("btn-install-settings").addEventListener("click", triggerInstallFlow);
    $("btn-install-pwa").addEventListener("click", triggerInstallFlow);
    $("btn-install-native-modal").addEventListener("click", triggerInstallFlow);
    $("btn-install-close").addEventListener("click", () => $("modal-install").classList.add("hidden"));
    updateInstallButtons();

    // Unlock Web Audio on first user touch/click so mobile overspeed alerts play reliably
    const unlockAudio = () => {
      try {
        const AudioCtor = window.AudioContext || window.webkitAudioContext;
        if (!state.audioCtx && AudioCtor) state.audioCtx = new AudioCtor();
        if (state.audioCtx && state.audioCtx.state === "suspended") state.audioCtx.resume();
      } catch {}
    };
    window.addEventListener("pointerdown", unlockAudio, { once: true, passive: true });
    window.addEventListener("touchend", unlockAudio, { once: true, passive: true });

    // Re-acquire Wake Lock when returning to the app on mobile
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && settings.wakeLockEnabled) {
        syncWakeLock();
      }
    });

    // Keep Leaflet map sized properly after mobile rotation
    const refreshMapSize = () => {
      if (state.leafletMap && state.currentScreen === "screen-map") {
        setTimeout(() => state.leafletMap.invalidateSize(), 200);
      }
    };
    window.addEventListener("orientationchange", refreshMapSize);
    window.addEventListener("resize", refreshMapSize);
  }

  // ---- Viewport height helper (old Android browsers without dvh) ----
  function setupViewportHeight() {
    const supportsDvh = window.CSS && CSS.supports && CSS.supports("height", "100dvh");
    if (supportsDvh) return;
    const set = () => document.documentElement.style.setProperty("--app-h", window.innerHeight + "px");
    set();
    window.addEventListener("resize", set);
    window.addEventListener("orientationchange", () => setTimeout(set, 250));
  }

  // Run a setup step without letting one failure break the whole UI
  function safe(fn, label) {
    try {
      fn();
    } catch (err) {
      console.error("Init step failed:", label, err);
    }
  }

  // ---- Init ----
  function init() {
    safe(setupViewportHeight, "viewport");
    safe(applyTheme, "theme");
    safe(buildStaticGaugeTicks, "gauge");
    safe(bindEvents, "events");
    safe(initBattery, "battery");
    safe(initCompass, "compass");
    safe(startTicker, "ticker");
    safe(renderDashboard, "dashboard");

    if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }

    // Every app launch: Splash -> About App (with Let's Go) -> Dashboard
    setTimeout(() => {
      state.aboutOpenedFromLaunch = true;
      showScreen("screen-about");
    }, 1500);
  }

  document.addEventListener("DOMContentLoaded", init);
})();

/* 국수 하수처리 GIS+AI — 3패널 프론트
 * 지도: KAKAO_JS_KEY 있으면 카카오맵(지도/스카이뷰 전환), 없으면 Leaflet+OSM/위성
 * 점 객체는 클릭 가능한 오버레이로 렌더, 질의 결과는 지도 하이라이트 */

/* 위성지도 위에서 잘 보이도록 밝은 색 + 흰 테두리 */
const STYLE = {
  pipes: f => ({
    color: { "자연유하추정": "#38bdf8", "압송추정": "#fb923c" }[f.properties.kind] || "#cbd5e1",
    weight: 2.6, opacity: 0.95,
  }),
  manholes: { radius: 3.5, color: "#ffffff", fillColor: "#facc15", fillOpacity: 1, weight: 1 },
  pumpstations: { radius: 9, color: "#ffffff", fillColor: "#22c55e", fillOpacity: 1, weight: 2.5 },
  equipment: { radius: 5.5, color: "#ffffff", fillColor: "#d946ef", fillOpacity: 1, weight: 1.5 },
  facility: f => f.properties.geom === "polygon"
    ? { color: "#fbbf24", fillColor: "#fbbf24", fillOpacity: 0.22, weight: 1.5 }
    : f.properties.geom === "label"
    ? { radius: 4, color: "#0f172a", fillColor: "#f8fafc", fillOpacity: 0.95, weight: 1.5 }
    : { color: "#fde68a", weight: 1, opacity: 0.8 },
  plansheets: { color: "#2dd4bf", fillColor: "#2dd4bf", fillOpacity: 0.12, weight: 2 },
};
const SWATCH = { pipes: "#38bdf8", manholes: "#facc15", pumpstations: "#22c55e", facility: "#fbbf24", equipment: "#d946ef", plansheets: "#2dd4bf" };
const DOT_PX = { manholes: 7, pumpstations: 14, equipment: 11 };  // 카카오 점 크기(px)

let map, cfg, kakaoMode = false;
const leafletLayers = {};
const kakaoObjects = {};
const geojsonCache = {};
let highlightObjs = [];   // 질의 하이라이트 (양쪽 모드 공용 컨테이너)
let kakaoInfo = null;     // 카카오 정보창 (단일 재사용)

// init()은 파일 끝에서 호출 (const 선언 이후)

const T = (k, v) => (window.t ? window.t(k, v) : k);          // UI 문구
const TM = s => (window.term ? window.term(s) : s);            // 데이터 값(라벨·사양 등)
const LANGQ = () => (window.I18N ? I18N.lang : "ko");

async function init() {
  if (window.I18N) await I18N.ready;     // 영문 사전 로드 후 시작
  if (window.BD_STANDALONE) {           // 별도 브라우저 창: 지도 없이 설비동 뷰만
    cfg = await (await fetch("/api/config")).json();
    await openBuildingModal();
    return;
  }
  cfg = await (await fetch("/api/config")).json();
  const layers = await (await fetch("/api/layers")).json();

  if (cfg.kakao_js_key) await initKakao(cfg.kakao_js_key);
  else initLeaflet();

  renderStatus();

  const list = document.getElementById("layer-list");
  for (const ly of layers) {
    const el = document.createElement("label");
    el.className = "layer-item";
    el.innerHTML = `<input type="checkbox" ${ly.default ? "checked" : ""} data-id="${ly.id}">
      <span class="swatch" style="background:${SWATCH[ly.id] || "#999"}"></span><span class="ly-name" data-ko="${ly.name}">${TM(ly.name)}</span>`;
    el.querySelector("input").addEventListener("change", e => toggleLayer(ly, e.target.checked));
    list.appendChild(el);
    if (ly.default) toggleLayer(ly, true);
  }
  document.getElementById("chat-form").addEventListener("submit", onAsk);
  const bi = document.getElementById("btn-interior");
  if (bi) bi.addEventListener("click", () => openBuildingModal());
  renderStats();
  addPlantBadge();
  renderLegend();
}

/* ---------- 상단 통계 (그래프 규모) ---------- */
const _counts = {};
async function renderStats() {
  const box = document.getElementById("tb-stats");
  if (!box || !cfg) return;
  try {
    for (const [k, f] of [["eq", "equipment.geojson"], ["pipes", "pipes.geojson"], ["mh", "manholes.geojson"]])
      if (_counts[k] == null) _counts[k] = (await loadGeojson(f)).features.length;
  } catch (e) {}
  const items = [
    [cfg.triples, T("stat.triples"), "#2563eb"],
    [_counts.eq, T("stat.eq"), "#c026d3"],
    [_counts.pipes, T("stat.pipes"), "#0284c7"],
    [_counts.mh, T("stat.mh"), "#ca8a04"],
    [cfg.drawings, T("stat.dwg"), "#0f766e"],
  ].filter(i => i[0] != null);
  box.innerHTML = items.map(([n, l, c]) =>
    `<div class="tb-stat"><b style="color:${c}">${Number(n).toLocaleString()}</b><span>${l}</span></div>`).join("");
}

/* ---------- 지도 위 설비동 배지: 클릭 한 번으로 내부 상세 ---------- */
let plantBadge = null;
async function addPlantBadge() {
  const c = await equipCentroid();
  if (!c || !map) return;
  const el = document.createElement("button");
  el.type = "button"; el.className = "plant-badge";
  el.innerHTML = `<span class="pb-pulse"></span><span class="pb-text"></span>`;
  el.querySelector(".pb-text").textContent = T("btn.insideBadge");
  el.addEventListener("click", ev => { ev.stopPropagation(); openBuildingModal(); });
  if (kakaoMode) {
    plantBadge = new kakao.maps.CustomOverlay({ position: new kakao.maps.LatLng(c[1], c[0]),
      content: el, yAnchor: 1.6, zIndex: 40 });
    plantBadge.setMap(map);
  } else {
    plantBadge = L.marker([c[1], c[0]], {
      icon: L.divIcon({ className: "plant-badge-icon", html: el, iconSize: null, iconAnchor: [0, 46] }),
      zIndexOffset: 1000, keyboard: false }).addTo(map);
  }
  plantBadge._el = el;
}

/* ---------- 지도 범례 (켜진 레이어만) ---------- */
let legendCtl = null;
function renderLegend() {
  if (kakaoMode || !map) return;
  if (!legendCtl) {
    legendCtl = L.control({ position: "bottomright" });
    legendCtl.onAdd = () => { const d = L.DomUtil.create("div", "map-legend"); return d; };
    legendCtl.addTo(map);
  }
  const d = legendCtl.getContainer();
  const rows = [
    ["line", "#38bdf8", T("lg.gravity")], ["line", "#fb923c", T("lg.force")],
    ["dot", "#d946ef", T("lg.eq")], ["dot", "#22c55e", T("lg.ps")], ["area", "#fbbf24", T("lg.plant")],
  ];
  d.innerHTML = rows.map(([k, c, l]) => `<div><i class="lg-${k}" style="--c:${c}"></i>${l}</div>`).join("");
}

function renderStatus() {
  const el = document.getElementById("map-status");
  if (!el || !cfg) return;
  el.innerHTML =
    `${T("st.map")}: ${kakaoMode ? T("st.kakao") : T("st.osm")}<br>${T("st.graph")}: ${cfg.triples.toLocaleString()} ${T("st.triples")}` +
    `<br>${T("st.llm")}: ${cfg.llm_enabled ? "on" : "off"}`;
}

/* ---------- Leaflet (키 없이 즉시 동작) ---------- */
function initLeaflet() {
  map = L.map("map", { preferCanvas: true, zoomControl: false, maxZoom: 21 })   // 캔버스 렌더 (패닝 성능)
    .setView([cfg.site_center.lat, cfg.site_center.lng], 15);
  L.control.zoom({ position: "bottomleft" }).addTo(map);
  L.control.scale({ position: "bottomleft", imperial: false }).addTo(map);
  const sat = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    { attribution: "Esri World Imagery", maxNativeZoom: 18, maxZoom: 21 }).addTo(map);
  const base = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    { attribution: "&copy; OpenStreetMap", maxNativeZoom: 19, maxZoom: 21 });
  const light = L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png",
    { attribution: "&copy; OpenStreetMap &copy; CARTO", maxNativeZoom: 19, maxZoom: 21, subdomains: "abcd" });
  const labels = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
    { maxNativeZoom: 18, maxZoom: 21, opacity: 0.9 }).addTo(map);
  leafletBase = { sat, base, light, labels };
  relabelLeafletControl();
}
let leafletBase = null, leafletCtl = null;
function relabelLeafletControl() {
  if (!leafletBase) return;
  if (leafletCtl) map.removeControl(leafletCtl);
  leafletCtl = L.control.layers(
    { [T("map.sat")]: leafletBase.sat, [T("map.base")]: leafletBase.base, [T("map.light")]: leafletBase.light },
    { [T("map.labels")]: leafletBase.labels },
    { position: "topright" }).addTo(map);
}

/* ---------- 카카오맵 ---------- */
function initKakao(key) {
  return new Promise(res => {
    const fallback = () => {          // SDK 로드 실패(도메인 미등록 등) → OSM 폴백
      if (map) return;
      console.warn("카카오 SDK 로드 실패 — OSM 폴백 (도메인 등록 확인 필요)");
      initLeaflet(); res();
    };
    const timer = setTimeout(fallback, 7000);
    const s = document.createElement("script");
    s.src = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${key}&autoload=false`;
    s.onerror = () => { clearTimeout(timer); fallback(); };
    s.onload = () => kakao.maps.load(() => {
      clearTimeout(timer);
      map = new kakao.maps.Map(document.getElementById("map"), {
        center: new kakao.maps.LatLng(cfg.site_center.lat, cfg.site_center.lng), level: 4,
      });
      map.addControl(new kakao.maps.MapTypeControl(), kakao.maps.ControlPosition.TOPRIGHT); // 지도|스카이뷰
      map.addControl(new kakao.maps.ZoomControl(), kakao.maps.ControlPosition.RIGHT);
      kakaoInfo = new kakao.maps.CustomOverlay({ yAnchor: 1.4, zIndex: 30 });
      kakao.maps.event.addListener(map, "click", (e) => {
        showKakaoInfo(e.latLng, `${e.latLng.getLat().toFixed(6)}, ${e.latLng.getLng().toFixed(6)}`);
      });
      kakaoMode = true; res();
    });
    document.head.appendChild(s);
  });
}

function showKakaoInfo(latlng, text, button) {
  const div = document.createElement("div");
  div.className = "kk-info";
  div.textContent = text;
  if (button) {
    const b = document.createElement("button");
    b.className = "kk-info-btn";
    b.textContent = button.label;
    b.onclick = ev => { ev.stopPropagation(); button.onClick(); };
    div.appendChild(b);
  }
  kakaoInfo.setContent(div);
  kakaoInfo.setPosition(latlng);
  kakaoInfo.setMap(map);
}

function kakaoDot(lon, lat, st, sizePx, text, zIndex = 10) {
  const div = document.createElement("div");
  div.className = "kk-dot";
  div.style.cssText = `width:${sizePx}px;height:${sizePx}px;background:${st.fillColor};
    border:1.5px solid ${st.color};`;
  if (text) div.title = text;
  const pos = new kakao.maps.LatLng(lat, lon);
  const ov = new kakao.maps.CustomOverlay({ position: pos, content: div, zIndex });
  if (text) div.addEventListener("click", ev => {
    ev.stopPropagation(); showKakaoInfo(pos, typeof text === "function" ? text() : text); });
  if (typeof text === "function") div.title = text();
  return ov;
}

async function loadGeojson(file) {
  if (!geojsonCache[file])
    geojsonCache[file] = await (await fetch(`/static/geojson/${file}`)).json();
  return geojsonCache[file];
}

function featureText(f) {
  const p = f.properties;
  if (p.label) return p.tag ? `${TM(p.label)} (${p.tag})` : TM(p.label);
  return TM(p.name || p.kind || p.block || p.layer || "") || String(f.id || "");
}

async function toggleLayer(ly, on) {
  const gj = await loadGeojson(ly.file);
  if (!kakaoMode) {
    if (on) {
      if (!leafletLayers[ly.id]) {
        const styler = STYLE[ly.id];
        leafletLayers[ly.id] = L.geoJSON(gj, {
          style: typeof styler === "function" ? styler : () => styler,
          pointToLayer: (f, latlng) =>
            L.circleMarker(latlng, typeof styler === "function" ? styler(f) : styler),
          onEachFeature: (f, l) => {
            const t0 = featureText(f);
            if (t0) l.bindPopup(() => featureText(f));      // 열 때마다 현재 언어로
            if (ly.id === "facility") {
              const g = f.geometry;
              const isLabelBldg = g.type === "Point" && /설\s*비\s*동/.test(f.properties.label || "");
              l.on("click", async () => {
                let show = isLabelBldg;
                if (!show && g.type === "Polygon") {
                  const c = await equipCentroid();
                  show = c && polyContains(g.coordinates[0], c);
                }
                if (show) {
                  const el = document.createElement("div");
                  el.textContent = featureText(f) || T("bd.building");
                  const b = document.createElement("button");
                  b.className = "kk-info-btn"; b.textContent = T("btn.inside");
                  b.onclick = () => openBuildingModal();
                  el.appendChild(b);
                  l.bindPopup(el).openPopup();
                }
              });
            }
            if (ly.id === "equipment") l.on("click", () => {
              const key = (f.properties.tag || "").split(" ")[0] || f.properties.label;
              showAssetCard(key);
            });
            if (ly.id === "plansheets") l.on("click", () => {
              const el = document.createElement("div");
              el.textContent = TM(f.properties.title);
              const b = document.createElement("button");
              b.className = "kk-info-btn"; b.textContent = T("btn.openSheet");
              b.onclick = () => openSheetViewer(f);
              el.appendChild(b);
              l.bindPopup(el).openPopup();
            });
          },
        });
      }
      leafletLayers[ly.id].addTo(map);
    } else if (leafletLayers[ly.id]) map.removeLayer(leafletLayers[ly.id]);
  } else {
    if (on) {
      if (!kakaoObjects[ly.id]) kakaoObjects[ly.id] = buildKakao(gj, ly.id);
      kakaoObjects[ly.id].forEach(o => o.setMap(map));
    } else if (kakaoObjects[ly.id]) kakaoObjects[ly.id].forEach(o => o.setMap(null));
  }
}

/* 장비 무게중심 (설비동 판정용) · 점-폴리곤 포함 검사 */
let _eqCentroid = null;
async function equipCentroid() {
  if (_eqCentroid) return _eqCentroid;
  try {
    const gj = await loadGeojson("equipment.geojson");
    const pts = gj.features.map(f => f.geometry.coordinates);
    _eqCentroid = [pts.reduce((s, p) => s + p[0], 0) / pts.length,
                   pts.reduce((s, p) => s + p[1], 0) / pts.length];
  } catch (e) { return null; }
  return _eqCentroid;
}
function polyContains(ring, pt) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) &&
        pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function buildKakao(gj, id) {
  const objs = [];
  const styler = STYLE[id];
  for (const f of gj.features) {
    const st = typeof styler === "function" ? styler(f) : styler;
    const g = f.geometry;
    const toLL = c => new kakao.maps.LatLng(c[1], c[0]);
    const text = featureText(f);
    if (g.type === "LineString") {
      const pl = new kakao.maps.Polyline({
        path: g.coordinates.map(toLL), strokeColor: st.color, strokeWeight: st.weight || 2 });
      kakao.maps.event.addListener(pl, "click", (e) => showKakaoInfo(e.latLng, featureText(f)));
      objs.push(pl);
    } else if (g.type === "Polygon") {
      const pg = new kakao.maps.Polygon({
        path: g.coordinates[0].map(toLL), strokeColor: st.color, strokeWeight: st.weight || 1,
        fillColor: st.fillColor, fillOpacity: st.fillOpacity || 0.5 });
      kakao.maps.event.addListener(pg, "click", async (e) => {
        let btn = null;
        if (id === "facility") {
          const c = await equipCentroid();
          if (c && polyContains(g.coordinates[0], c))
            btn = { label: T("btn.inside"), onClick: openBuildingModal };
        }
        if (id === "plansheets")
          btn = { label: T("btn.openSheet"), onClick: () => openSheetViewer(f) };
        showKakaoInfo(e.latLng, (id === "plansheets" ? TM(f.properties.title) : featureText(f)) || T("map.facility"), btn);
      });
      objs.push(pg);
    } else if (g.type === "Point") {
      const ov = kakaoDot(g.coordinates[0], g.coordinates[1], st,
        DOT_PX[id] || 9, text ? () => featureText(f) : "", id === "equipment" ? 15 : 10);
      if (id === "equipment") {
        const key = (f.properties.tag || "").split(" ")[0] || f.properties.label;
        ov.getContent().addEventListener("click", () => showAssetCard(key));
      }
      if (id === "facility" && /설\s*비\s*동/.test(f.properties.label || "")) {
        // '설 비 동' 라벨 점 클릭 → 상세보기 버튼 (나중에 등록된 리스너가 인포 내용을 덮어씀)
        const pos = new kakao.maps.LatLng(g.coordinates[1], g.coordinates[0]);
        ov.getContent().addEventListener("click", ev => {
          ev.stopPropagation();
          showKakaoInfo(pos, featureText(f), { label: T("btn.inside"), onClick: openBuildingModal });
        });
      }
      objs.push(ov);
    }
  }
  return objs;
}

/* ---------- 질의 결과 지도 하이라이트 ---------- */
function clearHighlights() {
  for (const o of highlightObjs) {
    if (kakaoMode) o.setMap(null); else map.removeLayer(o);
  }
  highlightObjs = [];
}

function drawHighlights(features) {
  clearHighlights();
  const HL = { color: "#d500f9", weight: 4 };
  const pts = [];
  for (const f of features) {
    if (f.kind === "edge") {
      pts.push(f.from, f.to);
      if (kakaoMode) {
        const pl = new kakao.maps.Polyline({
          path: [new kakao.maps.LatLng(f.from[1], f.from[0]), new kakao.maps.LatLng(f.to[1], f.to[0])],
          strokeColor: HL.color, strokeWeight: HL.weight, strokeStyle: "shortdash", zIndex: 20 });
        kakao.maps.event.addListener(pl, "click", (e) => showKakaoInfo(e.latLng, f.label));
        pl.setMap(map); highlightObjs.push(pl);
      } else {
        const l = L.polyline([[f.from[1], f.from[0]], [f.to[1], f.to[0]]],
          { color: HL.color, weight: HL.weight, dashArray: "6 6" }).bindPopup(f.label).addTo(map);
        highlightObjs.push(l);
      }
    } else if (f.kind === "point") {
      pts.push(f.coord);
      if (kakaoMode) {
        const ov = kakaoDot(f.coord[0], f.coord[1],
          { fillColor: "#ffff00", color: "#d500f9" }, 13, f.label, 25);
        ov.setMap(map); highlightObjs.push(ov);
      } else {
        const m = L.circleMarker([f.coord[1], f.coord[0]],
          { radius: 7, color: "#d500f9", fillColor: "#ffff00", fillOpacity: 0.95, weight: 2 })
          .bindPopup(f.label).addTo(map);
        highlightObjs.push(m);
      }
    }
  }
  if (!pts.length) return;
  // 하이라이트 범위로 이동
  if (kakaoMode) {
    const b = new kakao.maps.LatLngBounds();
    pts.forEach(c => b.extend(new kakao.maps.LatLng(c[1], c[0])));
    map.setBounds(b, 80, 80, 80, 80);
  } else if (pts.length === 1 || pts.every(c => c[0] === pts[0][0] && c[1] === pts[0][1])) {
    const ll = [pts[0][1], pts[0][0]];
    const z = Math.min(18, Math.max(map.getZoom(), 17));
    if (map.getZoom() === z) map.panTo(ll, { animate: true });
    else map.setView(ll, z, { animate: true });
  } else {
    map.fitBounds(pts.map(c => [c[1], c[0]]), { padding: [60, 60], maxZoom: 18 });
  }
}

/* ---------- AI 질의 ---------- */
async function ask(q) {
  addMsg("user", q);
  const btn = document.querySelector("#chat-form button");
  btn.disabled = true;
  try {
    const r = await (await fetch("/api/query", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: q, lang: LANGQ() }),
    })).json();
    addBotMsg(r);
    if (r.map && r.map.features && r.map.features.length) drawHighlights(r.map.features);
  } catch (err) {
    addMsg("bot", T("msg.queryFail") + ": " + err);
  }
  btn.disabled = false;
}

function onAsk(e) {
  e.preventDefault();
  const input = document.getElementById("chat-input");
  const q = input.value.trim();
  if (!q) return;
  input.value = "";
  ask(q);
}

/* ---------- 장비 종합 카드 (노드/점 클릭 → AI 패널) ---------- */
async function showAssetCard(key) {
  try {
    const resp = await fetch("/api/asset_card", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, lang: LANGQ() }),
    });
    const c = await resp.json();
    if (!resp.ok) { addMsg("bot", c.error || T("msg.cardFail")); return; }
    renderAssetCard(c);
    if (c.coord) drawHighlights([{ kind: "point", coord: c.coord, label: c.label }]);
  } catch (err) {
    addMsg("bot", T("msg.cardFail") + ": " + err);
  }
}

function renderAssetCard(c) {
  const log = document.getElementById("chat-log");
  const d = buildAssetCardEl(c, q => ask(q));
  log.appendChild(d);
  log.scrollTop = log.scrollHeight;
}

/* 카드 DOM 생성 (채팅·모달 공용). onAsk(q)가 있으면 추천버튼 부착 */
function buildAssetCardEl(c, onAsk) {
  const d = document.createElement("div");
  d.className = "msg bot asset-card";
  const rows = [];
  rows.push(`<div class="ac-head">${c.label}${c.tag ? ` <b>[${c.tag}]</b>` : ""}</div>`);
  if (c.sysl) rows.push(`<div>${T("ac.system")}: ${c.sysl}</div>`);
  if (c.spec) rows.push(`<div>${T("ac.spec")}: ${c.spec}</div>`);
  if (c.qty) rows.push(`<div>${T("ac.qty")}: ${c.qty}</div>`);
  if (c.kw) rows.push(`<div>${T("ac.power")}: ${c.kw} kW</div>`);
  if (c.status) rows.push(`<div>${T("ac.status")}: ${c.status}</div>`);
  const fi = (c.feeds_in || []).map(r => r.al).join(", ");
  const fo = (c.feeds_out || []).map(r => r.bl + (r.m ? `[${r.m}]` : "")).join(", ");
  if (fi) rows.push(`<div>← ${T("ac.in")}: ${fi}</div>`);
  if (fo) rows.push(`<div>→ ${T("ac.out")}: ${fo}</div>`);
  if (c.iso_sheets && c.iso_sheets.length) {
    const sh = c.iso_sheets.map(s => s.no).join(", ");
    rows.push(`<div>${T("ac.iso")}: ${sh}</div>`);
  }
  if (c.pipe_summary) {
    const p = c.pipe_summary;
    const len = p.len ? `${Math.round(+p.len)}m` : "-";
    const wt = p.wt ? `${Math.round(+p.wt)}kg` : "-";
    rows.push(`<div>${T("ac.pipe", { n: p.n, len, wt })}</div>`);
  }
  if (!c.coord) rows.push(`<div class="ac-dim">${T("ac.nocoord")}</div>`);
  d.innerHTML = rows.join("");

  // 추천 질문 버튼 — 클릭 = AI 질의 자동 실행
  if (onAsk) {
    const key = c.tag ? c.tag.split(" ")[0] : c.label;
    const sugg = [
      [T("sg.pipe"), T("sg.pipeQ", { key })],
      [T("sg.down"), T("sg.downQ", { label: c.label })],
      [T("sg.sys"), T("sg.sysQ", { label: c.label })],
    ];
    const bar = document.createElement("div");
    bar.className = "ac-suggest";
    for (const [lbl, q] of sugg) {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = lbl;
      b.onclick = () => onAsk(q);
      bar.appendChild(b);
    }
    d.appendChild(bar);
  }
  return d;
}

function addMsg(cls, text) {
  const log = document.getElementById("chat-log");
  const d = document.createElement("div");
  d.className = "msg " + cls;
  d.textContent = text;
  log.appendChild(d);
  log.scrollTop = log.scrollHeight;
}

function addBotMsg(r) {
  const log = document.getElementById("chat-log");
  const d = document.createElement("div");
  d.className = "msg bot";
  d.textContent = r.answer || JSON.stringify(r);
  if (r.map && r.map.features && r.map.features.length) {
    const c = document.createElement("span");
    c.className = "toggle-sparql";
    c.textContent = T("msg.clearMap");
    c.onclick = () => clearHighlights();
    d.appendChild(document.createElement("br"));
    d.appendChild(c);
  }
  if (r.sparql) {
    const t = document.createElement("span");
    t.className = "toggle-sparql";
    t.textContent = ` ${T("msg.sparql")} (${r.route})`;
    const pre = document.createElement("div");
    pre.className = "sparql";
    pre.textContent = r.sparql;
    t.onclick = () => pre.classList.toggle("open");
    d.appendChild(t); d.appendChild(pre);
  }
  log.appendChild(d);
  log.scrollTop = log.scrollHeight;
}


/* ============ 관계 시각화 (Cytoscape, 3뷰) ============ */
let cy = null, graphData = null, curMode = "flow";
const SYS_COLOR = {
  SYS_PRETREAT: "#5b8def", SYS_BIO: "#2ca25f", SYS_IPR: "#d95f0e",
  SYS_UTILITY: "#8856a7", SYS_DEWATER: "#c51b8a", SYS_DEODOR: "#636363",
};
const sysKey = uri => (uri || "").split("/").pop();

document.querySelectorAll(".view-tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".view-tab").forEach(t => t.classList.remove("active"));
    tab.classList.add("active");
    const v = tab.dataset.view;
    document.getElementById("map").hidden = v !== "map";
    document.getElementById("graph-view").hidden = v !== "graph";
    if (v === "graph") ensureGraph();
    else if (map && map.invalidateSize) setTimeout(() => map.invalidateSize(), 50);
  });
});
document.querySelectorAll(".gc-btn").forEach(b => {
  b.addEventListener("click", () => {
    document.querySelectorAll(".gc-btn").forEach(x => x.classList.remove("active"));
    b.classList.add("active");
    curMode = b.dataset.mode;
    renderGraph();
  });
});

async function ensureGraph() {
  if (!graphData) {
    graphData = await (await fetch("/api/graph")).json();
  }
  if (!cy) renderGraph();
  else setTimeout(() => { cy.resize(); cy.fit(null, 30); }, 30);
}
/* 그래프 요소 사본: 라벨·매체를 현재 언어로 (원본 graphData는 한글 유지) */
function trEls(list) {
  if (LANGQ() !== "en") return list;
  return list.map(e => ({ ...e, data: { ...e.data,
    ...(e.data.label != null ? { label: TM(e.data.label) } : {}),
    ...(e.data.media ? { media: TM(e.data.media) } : {}) } }));
}

function baseStyle() {
  return [
    { selector: "node", style: {
      "label": "data(label)", "font-size": 10, "color": "#223",
      "text-wrap": "wrap", "text-max-width": 90, "text-valign": "bottom",
      "text-margin-y": 3, "width": 22, "height": 22,
      "background-color": "#9db3c6", "border-width": 1, "border-color": "#fff" } },
    { selector: 'node[kind="system"]', style: {
      "shape": "round-rectangle", "width": 130, "height": 34, "font-size": 12,
      "font-weight": "bold", "color": "#fff", "text-valign": "center",
      "text-max-width": 120, "text-margin-y": 0 } },
    { selector: 'node[kind="pumpstation"]', style: {
      "shape": "round-rectangle", "background-color": "#1b5e20", "color": "#fff",
      "width": 110, "height": 28, "font-size": 11, "text-valign": "center", "text-max-width": 100 } },
    { selector: 'node[kind="mcc"]', style: {
      "shape": "diamond", "background-color": "#f9a825", "width": 26, "height": 26 } },
    { selector: "edge", style: {
      "curve-style": "bezier", "target-arrow-shape": "triangle", "width": 1.6,
      "line-color": "#b7c3cf", "target-arrow-color": "#b7c3cf", "arrow-scale": 0.9 } },
    { selector: 'edge[rel="partOf"]', style: {
      "line-color": "#dbe3ea", "target-arrow-shape": "none", "width": 1.2 } },
    { selector: 'edge[rel="feeds"]', style: {
      "label": "data(media)", "font-size": 8, "color": "#8a5a2b",
      "text-rotation": "autorotate", "line-color": "#7d97ad", "target-arrow-color": "#7d97ad" } },
    { selector: 'edge[rel="powers"]', style: {
      "line-color": "#f9a825", "target-arrow-color": "#f9a825", "line-style": "dashed" } },
    { selector: 'edge[rel="contains"]', style: {
      "line-color": "#9e9e9e", "target-arrow-shape": "none" } },
    { selector: ".dim", style: { "opacity": 0.15 } },
    { selector: ".hl", style: { "border-width": 3, "border-color": "#ff6d00" } },
  ];
}

function colorNodes() {
  cy.nodes('[kind="system"]').forEach(n => {
    n.style("background-color", SYS_COLOR[sysKey(n.id())] || "#555");
  });
  cy.nodes('[kind="asset"]').forEach(n => {
    const s = sysKey(n.data("system"));
    n.style("background-color", SYS_COLOR[s] || "#9db3c6");
  });
}

function renderGraph() {
  if (!graphData) return;
  const legend = document.getElementById("gc-legend");
  const sysLegend = graphData.systems.map(s =>
    `<span><i style="background:${SYS_COLOR[sysKey(s.id)]}"></i>${TM(s.label)}</span>`).join("");

  // 모드별 요소 필터
  let els;
  if (curMode === "tree") {
    // 계통 → 장비 (partOf) 계층
    els = graphData.nodes.filter(n => ["system", "asset"].includes(n.data.kind))
      .concat(graphData.edges.filter(e => e.data.rel === "partOf"));
  } else {
    // flow / qty: feeds + 펌프 전원, 계통노드는 제외(위상 흐름 중심)
    const keepRels = ["feeds", "powers", "contains"];
    const edges = graphData.edges.filter(e => keepRels.includes(e.data.rel));
    const usedIds = new Set();
    edges.forEach(e => { usedIds.add(e.data.source); usedIds.add(e.data.target); });
    els = graphData.nodes.filter(n => usedIds.has(n.data.id) || n.data.kind === "pumpstation")
      .concat(edges);
  }

  if (cy) cy.destroy();
  cy = cytoscape({
    container: document.getElementById("cy"),
    elements: trEls(els), style: baseStyle(),
    layout: curMode === "tree"
      ? { name: "dagre", rankDir: "LR", nodeSep: 16, rankSep: 90, edgeSep: 8 }
      : { name: "dagre", rankDir: "LR", nodeSep: 22, rankSep: 70 },
    wheelSensitivity: 0.2,
  });
  colorNodes();

  if (curMode === "qty") {
    // 엣지 굵기·색 = 배관 물량(m), 노드 크기 = 관련 물량
    const qs = cy.edges('[rel="feeds"]').map(e => e.data("pipeQty") || 0);
    const qmax = Math.max(1, ...qs);
    cy.edges('[rel="feeds"]').forEach(e => {
      const q = e.data("pipeQty") || 0;
      const w = 1.5 + (q / qmax) * 9;
      const c = q > 0 ? `hsl(${210 - (q / qmax) * 190}, 75%, 45%)` : "#c8d2db";
      e.style({ "width": w, "line-color": c, "target-arrow-color": c,
        "label": q > 0 ? `${Math.round(q)}m` : "", "font-size": 9, "color": c });
    });
    cy.nodes('[kind="asset"]').forEach(n => {
      const q = n.data("pipeQty") || 0;
      const sz = 20 + Math.sqrt(q) * 2.5;
      n.style({ "width": sz, "height": sz });
    });
    legend.innerHTML = `<span><i style="background:hsl(20,75%,45%)"></i>${T("lg.qtyHigh")}</span>` +
      `<span><i style="background:hsl(210,75%,45%)"></i>${T("lg.qtyLow")}</span>` +
      `　${T("lg.qtyEdge")}`;
  } else if (curMode === "tree") {
    legend.innerHTML = sysLegend + `　<span>${T("lg.tree")}</span>`;
  } else {
    legend.innerHTML = sysLegend +
      `<span><i style="background:#f9a825"></i>${T("lg.mcc")}</span>` +
      `　<span>${T("lg.flow")}</span>`;
  }

  cy.on("tap", "node", evt => {
    const d = evt.target.data();
    cy.elements().removeClass("hl dim");
    const nb = evt.target.closedNeighborhood();
    cy.elements().not(nb).addClass("dim");
    evt.target.addClass("hl");
    let t = `${d.label}`;
    if (d.tag) t += `  [${d.tag}]`;
    if (d.kind === "asset" && d.pipeQty) t += `\n${T("cy.pipeQty")} ≈ ${d.pipeQty} m`;
    if (d.kind === "system") t += `  (${T("cy.system")})`;
    if (d.kind === "pumpstation") t += `  (${T("cy.ps")})`;
    document.getElementById("cy-tip").textContent = t;
    if (d.kind === "asset") showAssetCard(d.id);   // 클릭 = 종합 카드 질의
  });
  cy.on("tap", evt => {
    if (evt.target === cy) { cy.elements().removeClass("hl dim");
      document.getElementById("cy-tip").textContent = T("cy.tip"); }
  });
  setTimeout(() => cy.fit(null, 30), 40);
}

/* ================= 설비동 상세 뷰 (도면 + 리스트 + 관계도) ================= */
const FLOORS = [
  { sheet: "DXF:M-012", short: "fl.upper", label: "fl.upperL" },
  { sheet: "DXF:M-013", short: "fl.mid", label: "fl.midL" },
  { sheet: "DXF:M-014", short: "fl.lower", label: "fl.lowerL" },
];
const bd = { floor: "DXF:M-013", tab: "plan", sel: null, eq: null, fac: null,
             cy: null, proj: null, sysColor: {}, realSvg: {} };

async function ensureGraphData() {
  if (!graphData) graphData = await (await fetch("/api/graph")).json();
  return graphData;
}

async function openBuildingModal() {
  document.getElementById("bd-modal").hidden = false;
  if (!window.BD_STANDALONE) {
    bdMakeWindowDraggable();
    bdAddPopoutButton();
    if (kakaoInfo) kakaoInfo.setMap(null);
  }
  if (!bd.eq) {
    bd.eq = (await loadGeojson("equipment.geojson")).features;
    bd.fac = (await loadGeojson("facility.geojson")).features;
    await ensureGraphData();
    // 계통색: 관계도와 동일 팔레트 재사용
    const PAL = ["#2ca25f", "#5b8def", "#d95f0e", "#c51b8a", "#8856a7", "#636363"];
    graphData.systems.forEach((s, i) => { bd.sysColor[s.id] = PAL[i % PAL.length]; });
    buildProjection();
  }
  bdRenderTabs(); bdRenderList(); bdRenderView(); bdRenderCy(null);
  bdSelect(bd.sel, true);
}
function closeBuildingModal() { document.getElementById("bd-modal").hidden = true; }

/* WGS84 → 건물 로컬 미터 (소규모 영역 등장방형 근사)
   기준: 장비 48종 좌표 bbox — 시설 폴리곤 라벨에 의존하지 않음 */
function buildProjection() {
  const pts = bd.eq.map(f => f.geometry.coordinates);
  let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
  const lat0 = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110540;
  const toM = c => [c[0] * kx, c[1] * ky];
  pts.forEach(p => { const [x, y] = toM(p);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y); });
  const pad = 15;
  bd.proj = { toM, minX: minX - pad, maxX: maxX + pad, minY: minY - pad, maxY: maxY + pad };
}
function inBox(x, y) {
  return x >= bd.proj.minX && x <= bd.proj.maxX && y >= bd.proj.minY && y <= bd.proj.maxY;
}

function bdAssets(floorOnly = true) {
  return bd.eq.filter(f => !floorOnly || f.properties.sheet === bd.floor);
}
function assetSystem(id) {
  const n = graphData.nodes.find(n => n.data.id.endsWith("/" + id));
  return n ? n.data.system : "";
}
function assetUri(id) {
  const n = graphData.nodes.find(n => n.data.id.endsWith("/" + id));
  return n ? n.data.id : null;
}

function bdRenderTabs() {
  const ft = document.getElementById("bd-floors");
  ft.innerHTML = "";
  FLOORS.forEach(fl => {
    const b = document.createElement("button");
    b.textContent = T(fl.short);
    b.className = fl.sheet === bd.floor ? "on" : "";
    b.title = T(fl.label);
    b.onclick = () => { bd.floor = fl.sheet; bdRenderTabs(); bdRenderList(); bdRenderView(); };
    ft.appendChild(b);
  });
  document.querySelectorAll("#bd-viewtabs button").forEach(b => {
    b.classList.toggle("on", b.dataset.tab === bd.tab);
    b.onclick = () => { bd.tab = b.dataset.tab; bdRenderTabs(); bdRenderView(); };
  });
}

function bdRenderList() {
  const box = document.getElementById("bd-list");
  const q = (document.getElementById("bd-search").value || "").trim();
  box.innerHTML = "";
  const ql = q.toLowerCase();
  const items = bdAssets().filter(f =>
    !q || (f.properties.label + f.properties.tag).includes(q) || TM(f.properties.label).toLowerCase().includes(ql));
  document.getElementById("bd-count").textContent =
    T("bd.count", { n: items.length, floor: T(FLOORS.find(f => f.sheet === bd.floor).label) });
  items.forEach(f => {
    const d = document.createElement("div");
    d.className = "bd-item" + (bd.sel === f.id ? " on" : "");
    const c = bd.sysColor[assetSystem(f.id)] || "#999";
    d.innerHTML = `<span class="bd-dot" style="background:${c}"></span>
      <span class="bd-lab">${TM(f.properties.label)}</span>
      <span class="bd-tag">${f.properties.tag || ""}</span>`;
    d.onclick = () => bdSelect(f.id);
    box.appendChild(d);
  });
  if (!items.length) box.innerHTML = `<div class="bd-empty">${T("bd.emptyFloor")}</div>`;
}

/* 중앙 뷰 — plan(배치도) / flow(계통도) */
/* 동시에 여러 번 호출돼도(열기+선택 등) 마지막 호출만 그리도록 순번 가드 — 도면 중복 표시 방지 */
async function bdRenderView() {
  const seq = bd.renderSeq = (bd.renderSeq || 0) + 1;
  const host = document.getElementById("bd-view");
  host.innerHTML = "";
  if (bd.tab === "plan") await bdRenderPlan(host, seq);
  else bdRenderFlow(host);
}

/* 배치도: 실 DXF-SVG(열람) / 약식 평면(마커 인터랙션) 서브 토글 */
async function bdRenderPlan(host, seq) {
  const sheetId = bd.floor.replace("DXF:", "");
  if (!(sheetId in bd.realSvg)) {
    try {
      const [svgR, calR] = await Promise.all([
        fetch(`/static/drawings/${sheetId}.svg`, { method: "HEAD" }),
        fetch(`/static/drawings/${sheetId}.calib.json`)]);
      bd.realSvg[sheetId] = (svgR.ok && calR.ok)
        ? { url: `/static/drawings/${sheetId}.svg`, calib: await calR.json() } : null;
    } catch (e) { bd.realSvg[sheetId] = null; }
  }
  if (seq && seq !== bd.renderSeq) return;      // 더 최근 렌더가 시작됨 → 이 렌더는 버림
  host.innerHTML = "";
  const real = bd.realSvg[sheetId];
  if (!bd.planMode) bd.planMode = real ? "real" : "schem";
  if (!real) bd.planMode = "schem";

  // 서브 토글 + 안내
  const bar = document.createElement("div");
  bar.className = "bd-note";
  if (real) {
    const mk = (mode, lbl) => {
      const b = document.createElement("button");
      b.className = "bd-chip" + (bd.planMode === mode ? " on" : "");
      b.textContent = lbl;
      b.onclick = () => { bd.planMode = mode; bdRenderView(); };
      return b;
    };
    const seg = document.createElement("span"); seg.className = "bd-seg";
    seg.append(mk("real", T("bd.real")), mk("schem", T("bd.schem")));
    const hint = T(bd.planMode === "real" ? "bd.realHint" : "bd.schemHint");
    bar.append(seg, Object.assign(document.createElement("span"),
      { textContent: hint, title: hint, className: "bd-hint" }));
  if (bd.planMode === "real") {
    const inv = document.createElement("button");
    inv.className = "bd-chip" + (bd.lightMode ? " on" : "");
    inv.textContent = T("bd.light");
    inv.onclick = () => { bd.lightMode = !bd.lightMode; bdRenderView(); };
    bar.appendChild(inv);
  }
  } else {
    bar.textContent = T("bd.schemOnly");
  }
  host.appendChild(bar);

  if (real && bd.planMode === "real") {
    bdRenderReal(host, real, sheetId);
    return;
  }
  bdRenderSchematic(host);
}

/* ---- 공용 팬줌: 휠=커서 중심 확대/축소, 좌드래그=패닝 ---- */
function bdPanZoom(host, content, key, opts = {}) {
  const vp = document.createElement("div");
  vp.className = "bd-vp" + (opts.dark ? " dark" : "");
  const inner = document.createElement("div");
  inner.className = "bd-vp-inner";
  inner.appendChild(content);
  vp.appendChild(inner);
  host.appendChild(vp);
  if (!bd.vpStates) bd.vpStates = {};
  const saved = key && bd.vpStates[key];
  let s = saved ? saved.s : 1, tx = saved ? saved.tx : 0, ty = saved ? saved.ty : 0;
  const apply = () => {
    inner.style.transform = `translate(${tx}px,${ty}px) scale(${s})`;
    if (key) bd.vpStates[key] = { s, tx, ty };   // 재렌더 후에도 확대·위치 유지
  };
  /* 화면 맞춤: 도면 전체가 패널 안에 들어오도록 축소·가운데 정렬 */
  const fit = () => {
    const W = vp.clientWidth, H = vp.clientHeight;
    const cw = content.offsetWidth, ch = content.offsetHeight;
    if (!W || !H || !cw || !ch) return false;
    // opts.focus = [x0,y0,x1,y1] (0~1): 도면 전체 대신 이 영역(예: 건물·장비 범위)에 맞춤
    const [fx0, fy0, fx1, fy1] = opts.focus || [0, 0, 1, 1];
    const rw = (fx1 - fx0) * cw, rh = (fy1 - fy0) * ch;
    s = Math.min(W / rw, H / rh) * 0.94;
    tx = (W - rw * s) / 2 - fx0 * cw * s; ty = (H - rh * s) / 2 - fy0 * ch * s;
    vp.pending = false; inner.style.visibility = "";
    apply(); return true;
  };
  vp.fit = fit;
  vp.pending = !saved;
  if (saved) apply();
  else {
    inner.style.visibility = "hidden";      // 맞춤 전 깜빡임 방지
    const tryFit = (n = 0) => {
      if (fit() || n > 200) { inner.style.visibility = ""; return; }
      setTimeout(() => tryFit(n + 1), 50);
    };
    requestAnimationFrame(() => tryFit());
  }
  const zoomAt = (k, mx = vp.clientWidth / 2, my = vp.clientHeight / 2) => {
    const ns = Math.min(12, Math.max(0.05, s * k));
    tx = mx - (mx - tx) * (ns / s); ty = my - (my - ty) * (ns / s); s = ns; apply();
  };
  const tools = document.createElement("div");
  tools.className = "bd-vp-tools";
  [["+", () => zoomAt(1.3), "zoom in"], ["−", () => zoomAt(1 / 1.3), "zoom out"], ["⤢", fit, T("bd.fit")]]
    .forEach(([t, fn, title]) => {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = t; b.title = title; b.setAttribute("aria-label", title);
      b.addEventListener("mousedown", e => e.stopPropagation());
      b.addEventListener("click", e => { e.stopPropagation(); fn(); });
      tools.appendChild(b);
    });
  vp.appendChild(tools);
  vp.addEventListener("wheel", e => {
    e.preventDefault();
    const r = vp.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const k = e.deltaY < 0 ? 1.2 : 1 / 1.2;
    const ns = Math.min(12, Math.max(0.05, s * k));
    tx = mx - (mx - tx) * (ns / s);
    ty = my - (my - ty) * (ns / s);
    s = ns; apply();
  }, { passive: false });
  let drag = null, moved = false;
  vp.addEventListener("mousedown", e => {
    if (e.button !== 0) return;
    drag = { x: e.clientX - tx, y: e.clientY - ty }; moved = false;
    vp.classList.add("grabbing");
  });
  window.addEventListener("mousemove", e => {
    if (!drag) return;
    tx = e.clientX - drag.x; ty = e.clientY - drag.y;
    if (Math.abs(e.movementX) + Math.abs(e.movementY) > 1) moved = true;
    apply();
  });
  window.addEventListener("mouseup", () => { drag = null; vp.classList.remove("grabbing"); });
  // 드래그 직후 발생하는 click은 마커 선택으로 오인되지 않게 흡수
  vp.addEventListener("click", e => { if (moved) { e.stopPropagation(); moved = false; } }, true);
  return vp;
}

/* ---- 선택 장비의 feeds 전/후 관계 (같은 층 좌표 보유분) ---- */
function bdFeedsOfSel() {
  if (!bd.sel) return { uri: null, out: new Set(), inn: new Set() };
  const uri = assetUri(bd.sel);
  const out = new Set(), inn = new Set();
  if (uri) graphData.edges.forEach(e => {
    if (e.data.rel !== "feeds") return;
    if (e.data.source === uri) out.add(e.data.target);
    if (e.data.target === uri) inn.add(e.data.source);
  });
  return { uri, out, inn };
}

/* 약식 평면 (C-002 벡터 + 마커 + 전후관계 화살표) */
function bdRenderSchematic(host) {
  const P = bd.proj;
  const S = 8; // px per meter
  // 건물 정렬 회전: 실좌표라 기울어 보이므로 벽선 지배각도를 구해 수평 정렬
  if (bd.rotCache === undefined) {
    const bins = new Array(90).fill(0);
    bd.fac.forEach(f => {
      const g = f.geometry;
      const lines = g.type === "LineString" ? [g.coordinates]
        : g.type === "Polygon" ? [g.coordinates[0]] : [];
      lines.forEach(cs => {
        for (let i = 1; i < cs.length; i++) {
          const [ax, ay] = P.toM(cs[i - 1]), [bx, by] = P.toM(cs[i]);
          const L = Math.hypot(bx - ax, by - ay);
          if (L < 1) continue;
          let deg = Math.atan2(by - ay, bx - ax) * 180 / Math.PI;
          deg = ((deg % 90) + 90) % 90;          // 직교벽 가정: mod 90
          bins[Math.round(deg) % 90] += L;       // 길이 가중
        }
      });
    });
    bd.rotCache = -bins.indexOf(Math.max(...bins)) * Math.PI / 180;
  }
  const cx0 = (P.minX + P.maxX) / 2, cy0 = (P.minY + P.maxY) / 2;
  const cosR = Math.cos(bd.rotCache), sinR = Math.sin(bd.rotCache);
  const rot = ([x, y]) => [
    cx0 + (x - cx0) * cosR - (y - cy0) * sinR,
    cy0 + (x - cx0) * sinR + (y - cy0) * cosR,
  ];
  // 회전 후 경계 재계산
  let mnX = Infinity, mxX = -Infinity, mnY = Infinity, mxY = -Infinity;
  const eat = ([x, y]) => {
    mnX = Math.min(mnX, x); mxX = Math.max(mxX, x);
    mnY = Math.min(mnY, y); mxY = Math.max(mxY, y);
  };
  bd.fac.forEach(f => {
    const g = f.geometry;
    const cs = g.type === "LineString" ? g.coordinates
      : g.type === "Polygon" ? g.coordinates[0] : [];
    cs.forEach(c => { const p = P.toM(c); if (inBox(p[0], p[1])) eat(rot(p)); });
  });
  if (!isFinite(mnX)) { mnX = P.minX; mxX = P.maxX; mnY = P.minY; mxY = P.maxY; }
  const pad = 4;
  mnX -= pad; mnY -= pad; mxX += pad; mxY += pad;
  const W = mxX - mnX, H = mxY - mnY;
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W * S} ${H * S}`);
  svg.id = "bd-plan-svg";
  const gx = x => (x - mnX) * S;
  const gy = y => (mxY - y) * S;
  const gm = c => { const p = rot(P.toM(c)); return [gx(p[0]), gy(p[1])]; };

  // 화살표 머리 정의
  svg.innerHTML = `<defs>
    <marker id="bd-arr-out" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0,0 L10,5 L0,10 z" fill="#e65100"/></marker>
    <marker id="bd-arr-in" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0,0 L10,5 L0,10 z" fill="#1565c0"/></marker>
  </defs>`;

  // 시설 지오메트리 벡터 도면
  bd.fac.forEach(f => {
    const g = f.geometry;
    const draw = coords => {
      const pts = coords.map(bd.proj.toM).filter(p => inBox(p[0], p[1]));
      if (pts.length < 2) return;
      const pl = document.createElementNS(svgNS, "polyline");
      pl.setAttribute("points", coords.map(gm)
        .map(p => `${p[0]},${p[1]}`).join(" "));
      pl.setAttribute("fill", "none");
      pl.setAttribute("stroke", "#90a4ae");
      pl.setAttribute("stroke-width", "1");
      svg.appendChild(pl);
    };
    if (g.type === "LineString") draw(g.coordinates);
    else if (g.type === "Polygon") draw(g.coordinates[0].concat([g.coordinates[0][0]]));
  });

  // 전후관계 화살표 (마커보다 아래층에 먼저)
  const rel = bdFeedsOfSel();
  const posOf = {};
  bdAssets().forEach(f => {
    const [x, y] = bd.proj.toM(f.geometry.coordinates);
    if (inBox(x, y)) posOf[assetUri(f.id)] = gm(f.geometry.coordinates);
  });
  if (rel.uri && posOf[rel.uri]) {
    const [sx, sy] = posOf[rel.uri];
    const arrow = (toUri, cls) => {
      const p = posOf[toUri]; if (!p) return;
      const ln = document.createElementNS(svgNS, "line");
      const from = cls === "out" ? [sx, sy] : p;
      const to = cls === "out" ? p : [sx, sy];
      ln.setAttribute("x1", from[0]); ln.setAttribute("y1", from[1]);
      ln.setAttribute("x2", to[0]); ln.setAttribute("y2", to[1]);
      ln.setAttribute("stroke", cls === "out" ? "#e65100" : "#1565c0");
      ln.setAttribute("stroke-width", "2.5");
      ln.setAttribute("stroke-dasharray", "6 4");
      ln.setAttribute("marker-end", `url(#bd-arr-${cls})`);
      svg.appendChild(ln);
    };
    rel.out.forEach(u => arrow(u, "out"));
    rel.inn.forEach(u => arrow(u, "in"));
  }

  // 장비 마커 (해당 층)
  bdAssets().forEach(f => {
    const [x, y] = bd.proj.toM(f.geometry.coordinates);
    if (!inBox(x, y)) return;
    const [px, py] = gm(f.geometry.coordinates);
    const uri = assetUri(f.id);
    const isSel = bd.sel === f.id;
    const isOut = rel.out.has(uri), isIn = rel.inn.has(uri);
    const c = document.createElementNS(svgNS, "circle");
    c.setAttribute("cx", px); c.setAttribute("cy", py);
    c.setAttribute("r", isSel ? 9 : (isOut || isIn) ? 8 : 6);
    c.setAttribute("fill", bd.sysColor[assetSystem(f.id)] || "#999");
    c.setAttribute("stroke", isSel ? "#d500f9" : isOut ? "#e65100" : isIn ? "#1565c0" : "#fff");
    c.setAttribute("stroke-width", (isSel || isOut || isIn) ? 3 : 1.5);
    c.classList.add("bd-marker");
    c.addEventListener("click", () => bdSelect(f.id));
    const t = document.createElementNS(svgNS, "title");
    t.textContent = `${TM(f.properties.label)} [${f.properties.tag}]`;
    c.appendChild(t);
    svg.appendChild(c);
    if (isSel || isOut || isIn) {
      const lb = document.createElementNS(svgNS, "text");
      lb.setAttribute("x", px + 11); lb.setAttribute("y", py + 4);
      lb.setAttribute("class", "bd-marker-label" + (isSel ? "" : " nb"));
      lb.textContent = TM(f.properties.label);
      svg.appendChild(lb);
    }
  });
  bdPanZoom(host, svg, `schem-${bd.floor}`);
}

/* 실도면: DXF-SVG 배경 + 로컬좌표 마커 오버레이 (calib 프레임 = localXY 프레임) */
function bdRenderReal(host, real, sheetId) {
  const [x0, y0, x1, y1] = real.calib.extents;
  const wrap = document.createElement("div");
  wrap.className = "bd-real-wrap";
  const img = document.createElement("img");
  img.src = bd.lightMode ? real.url.replace(".svg", "_print.svg") : real.url;
  img.className = "bd-real-img2 native-dark";
  img.style.background = bd.lightMode ? "#fff" : "#000";
  img.draggable = false;
  wrap.appendChild(img);

  const rel = bdFeedsOfSel();
  const pct = f => {
    const l = f.properties.local; if (!l) return null;
    const u = (l[0] - x0) / (x1 - x0), v = (l[1] - y0) / (y1 - y0);
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    return [u * 100, (1 - v) * 100];
  };
  // 전후관계 연결선 (%: SVG 오버레이)
  const lay = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  lay.setAttribute("class", "bd-real-lines");
  const posOf = {};
  bdAssets().forEach(f => { const p = pct(f); if (p) posOf[assetUri(f.id)] = p; });
  if (rel.uri && posOf[rel.uri]) {
    const [sx, sy] = posOf[rel.uri];
    const line = (u, color) => {
      const p = posOf[u]; if (!p) return;
      const ln = document.createElementNS("http://www.w3.org/2000/svg", "line");
      ln.setAttribute("x1", sx + "%"); ln.setAttribute("y1", sy + "%");
      ln.setAttribute("x2", p[0] + "%"); ln.setAttribute("y2", p[1] + "%");
      ln.setAttribute("stroke", color); ln.setAttribute("stroke-width", "2.5");
      ln.setAttribute("stroke-dasharray", "6 4");
      lay.appendChild(ln);
    };
    rel.out.forEach(u => line(u, "#e65100"));
    rel.inn.forEach(u => line(u, "#1565c0"));
  }
  wrap.appendChild(lay);

  // 마커
  bdAssets().forEach(f => {
    const p = pct(f); if (!p) return;
    const uri = assetUri(f.id);
    const isSel = bd.sel === f.id;
    const isOut = rel.out.has(uri), isIn = rel.inn.has(uri);
    const d = document.createElement("div");
    d.className = "bd-real-dot" + (isSel ? " sel" : isOut ? " out" : isIn ? " in" : "");
    d.style.left = p[0] + "%"; d.style.top = p[1] + "%";
    d.style.background = bd.sysColor[assetSystem(f.id)] || "#999";
    d.title = `${TM(f.properties.label)} [${f.properties.tag}]`;
    d.onclick = () => bdSelect(f.id);
    wrap.appendChild(d);
    if (isSel || isOut || isIn) {
      const lb = document.createElement("div");
      lb.className = "bd-real-lbl" + (isSel ? "" : " nb");
      lb.style.left = `calc(${p[0]}% + 10px)`; lb.style.top = p[1] + "%";
      lb.textContent = TM(f.properties.label);
      wrap.appendChild(lb);
    }
  });

  wrap.style.width = "1800px";          // 고정 기준폭 → 화면 맞춤(fit)으로 패널에 꽉 차게
  // 첫 화면은 장비가 놓인 건물 범위로 확대 (도면 여백 제외)
  const ps = bdAssets().map(pct).filter(Boolean);
  let focus = null;
  if (ps.length > 2) {
    const xs = ps.map(p => p[0] / 100), ys = ps.map(p => p[1] / 100);
    const pad = 0.06;
    focus = [Math.max(0, Math.min(...xs) - pad), Math.max(0, Math.min(...ys) - pad * 2),
             Math.min(1, Math.max(...xs) + pad), Math.min(1, Math.max(...ys) + pad * 2)];
  }
  const vp = bdPanZoom(host, wrap, `real-${sheetId}`, { dark: !bd.lightMode, focus });
  img.addEventListener("load", () => { if (vp.pending) vp.fit(); });
}

/* 계통도 탭: [흐름그래프] + 실도면 시트 칩(M-006~011) */
const FLOW_SHEETS = ["M-006", "M-007", "M-008", "M-009", "M-010", "M-011"];
function bdRenderFlow(host) {
  if (!bd.flowSheet) bd.flowSheet = "graph";
  const bar = document.createElement("div");
  bar.className = "bd-note";
  const mk = (key, lbl) => {
    const b = document.createElement("button");
    b.className = "bd-chip" + (bd.flowSheet === key ? " on" : "");
    b.textContent = lbl;
    b.onclick = () => { bd.flowSheet = key; bdRenderView(); };
    return b;
  };
  bar.appendChild(mk("graph", T("bd.flowGraph")));
  FLOW_SHEETS.forEach(s => bar.appendChild(mk(s, s)));
  host.appendChild(bar);

  if (bd.flowSheet !== "graph") {
    const base = `/static/drawings/${bd.flowSheet}.svg`;
    const url = bd.lightMode ? base.replace(".svg", "_print.svg") : base;
    const wrap = document.createElement("div");
    wrap.className = "bd-real-wrap";
    const img = document.createElement("img");
    // 다크=CAD 원색 / 밝게=인쇄 스타일(흰 바탕·검정 선) — 별도 렌더판 로드
    img.src = url; img.className = "bd-real-img2 native-dark";
    img.style.background = bd.lightMode ? "#fff" : "#000";
    img.draggable = false;
    img.onerror = () => {
      host.appendChild(Object.assign(document.createElement("div"),
        { className: "bd-empty", textContent: T("bd.noSvg", { s: bd.flowSheet }) }));
      wrap.remove();
    };
    wrap.style.width = "1800px";
    wrap.appendChild(img);
    bdSheetTagOverlay(wrap, bd.flowSheet);   // 태그 마커 (클릭=선택, 전후관계 표시)
    const inv = document.createElement("button");
    inv.className = "bd-chip" + (bd.lightMode ? " on" : "");
    inv.textContent = T("bd.light");
    inv.onclick = () => { bd.lightMode = !bd.lightMode; bdRenderView(); };
    bar.appendChild(inv);
    bar.appendChild(Object.assign(document.createElement("span"),
      { textContent: T("bd.panHint"), className: "bd-hint" }));
    const a = Object.assign(document.createElement("a"),
      { href: url, target: "_blank", textContent: T("bd.origTab") });
    bar.appendChild(a);
    const vp = bdPanZoom(host, wrap, `sheet-${bd.flowSheet}`, { dark: !bd.lightMode });
    img.addEventListener("load", () => { if (vp.pending) vp.fit(); });
    return;
  }
  bdRenderFlowGraph(host);
}

/* 계통 → 계통도 시트 매핑 (기기목록·계통도 편입 시 확정) */
const SYS_SHEET = {
  SYS_PRETREAT: "M-006", SYS_BIO: "M-007", SYS_IPR: "M-008",
  SYS_UTILITY: "M-008", SYS_DEWATER: "M-010", SYS_DEODOR: "M-011",
};

/* 계통도 태그 오버레이 — sheet_tags.json (합본 DXF TEXT 좌표, calib 정규화) */
let _sheetTags = null;
async function bdSheetTagOverlay(wrap, sheet) {
  if (!_sheetTags) {
    try { _sheetTags = await (await fetch("/static/drawings/sheet_tags.json")).json(); }
    catch (e) { _sheetTags = {}; }
  }
  const items = _sheetTags[sheet] || [];
  if (!items.length) return;
  const rel = bdFeedsOfSel();
  const posOf = {};   // uri → [left%, top%] (동일 id 복수 표기는 첫 위치 사용)
  items.forEach(it => {
    const uri = assetUri(it.id);
    if (uri && !(uri in posOf)) posOf[uri] = [it.u * 100, (1 - it.v) * 100];
  });
  // 전후관계 점선
  const lay = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  lay.setAttribute("class", "bd-real-lines");
  if (rel.uri && posOf[rel.uri]) {
    const [sx, sy] = posOf[rel.uri];
    const line = (u, color) => {
      const p = posOf[u]; if (!p) return;
      const ln = document.createElementNS("http://www.w3.org/2000/svg", "line");
      ln.setAttribute("x1", sx + "%"); ln.setAttribute("y1", sy + "%");
      ln.setAttribute("x2", p[0] + "%"); ln.setAttribute("y2", p[1] + "%");
      ln.setAttribute("stroke", color); ln.setAttribute("stroke-width", "2.5");
      ln.setAttribute("stroke-dasharray", "6 4");
      lay.appendChild(ln);
    };
    rel.out.forEach(u => line(u, "#e65100"));
    rel.inn.forEach(u => line(u, "#1565c0"));
  }
  wrap.appendChild(lay);
  // 마커
  items.forEach(it => {
    const uri = assetUri(it.id);
    const isSel = bd.sel === it.id;
    const isOut = uri && rel.out.has(uri), isIn = uri && rel.inn.has(uri);
    const d = document.createElement("div");
    d.className = "bd-real-dot tagdot" + (isSel ? " sel" : isOut ? " out" : isIn ? " in" : "");
    d.style.left = (it.u * 100) + "%"; d.style.top = ((1 - it.v) * 100) + "%";
    d.style.background = bd.sysColor[sysKey(assetSystem(it.id))] || bd.sysColor[assetSystem(it.id)] || "#999";
    d.title = it.tag;
    d.onclick = () => bdSelect(it.id);
    wrap.appendChild(d);
  });
}

/* 흐름그래프: 건물 내 장비 간 feeds (cytoscape, 좌→우) */
function bdRenderFlowGraph(host) {
  const ids = new Set(bd.eq.map(f => assetUri(f.id)).filter(Boolean));
  const edges = graphData.edges.filter(e =>
    e.data.rel === "feeds" && ids.has(e.data.source) && ids.has(e.data.target));
  // 흐름(feeds)에 참여하는 노드만 표시 — 고립 노드는 첫 줄에 길게 늘어져 초기화면을 망침
  const linked = new Set();
  edges.forEach(e => { linked.add(e.data.source); linked.add(e.data.target); });
  const selUri = bd.sel ? assetUri(bd.sel) : null;
  if (selUri && ids.has(selUri)) linked.add(selUri);
  const nodes = graphData.nodes.filter(n => linked.has(n.data.id));
  const excluded = ids.size - linked.size;
  if (excluded > 0) {
    const note = host.querySelector(".bd-note");
    if (note) note.appendChild(Object.assign(document.createElement("span"),
      { className: "bd-hint", textContent: " " + T("bd.excluded", { n: excluded }) }));
  }
  const div = document.createElement("div");
  div.id = "bd-flow-cy";
  host.appendChild(div);
  const fcy = cytoscape({
    container: div,
    elements: trEls(nodes.concat(edges)),
    style: [
      { selector: "node", style: {
        "background-color": ele => bd.sysColor[ele.data("system")] || "#999",
        "label": "data(label)", "font-size": "9px", "width": 22, "height": 22,
        "text-valign": "bottom", "text-margin-y": 4, "color": "#333",
        "text-wrap": "wrap", "text-max-width": "72px",
        "text-background-color": "#fff", "text-background-opacity": 0.85,
        "text-background-padding": "1px" } },
      { selector: "node.nolbl", style: { "label": "" } },
      { selector: "edge", style: {
        "curve-style": "bezier", "target-arrow-shape": "triangle",
        "line-color": "#8aa4b8", "target-arrow-color": "#8aa4b8", "width": 2,
        "label": "data(media)", "font-size": "8px", "color": "#8a5a2b",
        "text-background-color": "#fff", "text-background-opacity": 0.85 } },
      { selector: "edge.nolbl", style: { "label": "" } },
      { selector: ".hl", style: { "border-width": 4, "border-color": "#d500f9" } },
    ],
    layout: { name: "breadthfirst", directed: true, spacingFactor: 1.35,
              padding: 30, avoidOverlap: true },
  });
  fcy.ready(() => fcy.fit(undefined, 40));   // 초기화면: 전체 흐름이 창에 맞게
  // 라벨은 확대해야 표시 (겹침 방지): 줌 임계 이하에서 숨김
  const LBL_ZOOM = 0.9;
  const syncLabels = () => {
    const off = fcy.zoom() < LBL_ZOOM;
    fcy.nodes().toggleClass("nolbl", off);
    fcy.edges().toggleClass("nolbl", off);
  };
  fcy.on("zoom", syncLabels);
  fcy.ready(syncLabels);
  fcy.on("tap", "node", evt => {
    const id = evt.target.data("id").split("/").pop();
    bdSelect(id);
  });
  bd.flowCy = fcy;
  if (bd.sel) {
    const u = assetUri(bd.sel);
    if (u) {
      const n = fcy.$(`node[id = "${u}"]`);
      n.addClass("hl");
      if (n.length) fcy.animate({ center: { eles: n }, zoom: Math.max(fcy.zoom(), 1.0) }, { duration: 250 });
    }
  }
}

/* 우측: 선택 장비 이웃 서브그래프 */
function bdRenderCy(selId) {
  const div = document.getElementById("bd-cy");
  if (bd.cy) { bd.cy.destroy(); bd.cy = null; }
  div.innerHTML = "";
  if (!selId) {
    div.innerHTML = `<div class="bd-empty">${T("bd.selHint")}</div>`;
    return;
  }
  const uri = assetUri(selId);
  if (!uri) return;
  const keep = new Set([uri]);
  graphData.edges.forEach(e => {
    if (e.data.source === uri) keep.add(e.data.target);
    if (e.data.target === uri) keep.add(e.data.source);
  });
  const nodes = graphData.nodes.filter(n => keep.has(n.data.id));
  const edges = graphData.edges.filter(e =>
    keep.has(e.data.source) && keep.has(e.data.target) &&
    (e.data.source === uri || e.data.target === uri));
  bd.cy = cytoscape({
    container: div,
    elements: trEls(nodes.concat(edges)),
    style: [
      { selector: "node", style: {
        "background-color": ele => ele.data("kind") === "system" ? "#b0bec5"
          : (bd.sysColor[ele.data("system")] || "#999"),
        "shape": ele => ele.data("kind") === "system" ? "round-rectangle" : "ellipse",
        "label": "data(label)", "font-size": "9px", "width": 20, "height": 20,
        "text-valign": "bottom", "text-margin-y": 3, "color": "#333",
        "text-wrap": "wrap", "text-max-width": "80px",
        "text-background-color": "#fff", "text-background-opacity": 0.8,
        "text-background-padding": "1px" } },
      { selector: `node[id = "${uri}"]`, style: {
        "border-width": 4, "border-color": "#d500f9", "width": 30, "height": 30 } },
      { selector: "edge", style: {
        "curve-style": "bezier", "target-arrow-shape": "triangle",
        "line-color": "#aebfcc", "target-arrow-color": "#aebfcc", "width": 1.5 } },
    ],
    layout: { name: "concentric", concentric: n => n.data("id") === uri ? 2 : 1,
              levelWidth: () => 1, minNodeSpacing: 45, padding: 18 },
  });
  bd.cy.on("tap", "node", evt => {
    const d = evt.target.data();
    if (d.kind === "asset") bdSelect(d.id.split("/").pop());
  });
}

/* 선택 동기화: 리스트·도면·관계도·카드 */
async function bdSelect(id, silent) {
  bd.sel = id || null;
  if (id) {
    if (window.BD_STANDALONE && window.opener)
      window.opener.postMessage({ type: "bd-select", id }, location.origin);
    else mapFocusAsset(id);   // 메인 지도에 위치 표시
  }
  // 다른 층의 장비를 선택하면 층 자동 전환
  if (id) {
    const f = bd.eq.find(f => f.id === id);
    if (f && f.properties.sheet !== bd.floor) { bd.floor = f.properties.sheet; bdRenderTabs(); }
    // 계통도 시트 열람 중이면 해당 장비 계통의 시트로 자동 전환
    if (bd.tab === "flow" && bd.flowSheet && bd.flowSheet !== "graph") {
      const sh = SYS_SHEET[sysKey(assetSystem(id))];
      if (sh) bd.flowSheet = sh;
    }
  }
  bdRenderList(); bdRenderView(); bdRenderCy(id);
  const cardBox = document.getElementById("bd-card");
  cardBox.innerHTML = "";
  if (!id) {
    if (!silent) cardBox.innerHTML = `<div class="bd-empty">${T("bd.selectOne")}</div>`;
    return;
  }
  try {
    const resp = await fetch("/api/asset_card", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: assetUri(id) || id, lang: LANGQ() }),
    });
    const c = await resp.json();
    if (resp.ok) {
      cardBox.appendChild(buildAssetCardEl(c, q => bdAsk(q)));
    }
  } catch (e) { /* 카드 실패는 치명 아님 */ }
}

/* bd-modal 내 질의: 모달을 닫지 않고 카드 아래에 답변 표시 */
async function bdAsk(q) {
  const cardBox = document.getElementById("bd-card");
  let box = document.getElementById("bd-answer");
  if (!box) {
    box = document.createElement("div");
    box.id = "bd-answer";
    cardBox.appendChild(box);
  }
  box.textContent = T("msg.asking", { q });
  try {
    const r = await (await fetch("/api/query", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: q, lang: LANGQ() }),
    })).json();
    box.textContent = r.answer || JSON.stringify(r);
  } catch (err) {
    box.textContent = T("msg.queryFail") + ": " + err;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const m = document.getElementById("bd-modal");
  if (!m) return;
  if (window.BD_STANDALONE) {
    document.getElementById("bd-close").onclick = () => window.close();
  } else {
    document.getElementById("bd-close").onclick = closeBuildingModal;
    m.addEventListener("click", e => { if (e.target === m) closeBuildingModal(); });
  }
  document.getElementById("bd-search").addEventListener("input", bdRenderList);
});

/* ---------- 계획평면도 뷰어 (지도 → 상세도면, v7) ----------
 * calib extents(EPSG:5186) = SVG 최종 뷰포트. 도곽 링(WGS84) 3꼭짓점으로
 * WGS84→시트 단위좌표 아핀 역변환을 풀어 마커를 % 위치로 얹는다.
 * 300m 폭에서 TM 투영은 사실상 아핀 → 오차 mm 수준. */
const SV_SOURCES = { equipment: "eq", manholes: "mh", pumpstations: "ps" };
let svSheet = null;   // 현재 열람 중인 도곽 feature
let svZoom = 2;

function svAffine(ring) {
  // ring: [[lon,lat] x0y0, x1y0, x1y1, x0y1, x0y0]
  const [p0, p1, , p3] = ring;
  const ax = p1[0] - p0[0], ay = p1[1] - p0[1];   // u축 (x0→x1)
  const bx = p3[0] - p0[0], by = p3[1] - p0[1];   // v축 (y0→y1)
  const det = ax * by - ay * bx;
  return (lon, lat) => {
    const dx = lon - p0[0], dy = lat - p0[1];
    const u = (dx * by - dy * bx) / det;          // 0..1 (좌→우)
    const v = (ax * dy - ay * dx) / det;          // 0..1 (하→상)
    return [u, v];
  };
}

async function openSheetViewer(feature) {
  svSheet = feature;
  const p = feature.properties;
  document.getElementById("sv-title").textContent = TM(p.title);
  const orig = document.getElementById("sv-orig");
  orig.href = `/static/${p.svg}`;
  const img = document.getElementById("sv-img");
  img.src = `/static/${p.svg}`;
  document.getElementById("sv-modal").hidden = false;
  svApplyZoom();
  img.onload = () => svRenderMarkers();
  if (img.complete) svRenderMarkers();
}

function svApplyZoom() {
  const body = document.getElementById("sv-body");
  document.getElementById("sv-img").style.width = (body.clientWidth * svZoom) + "px";
  svRenderMarkers();
}

async function svRenderMarkers() {
  if (!svSheet) return;
  const ov = document.getElementById("sv-overlay");
  ov.innerHTML = "";
  const toUV = svAffine(svSheet.geometry.coordinates[0]);
  const checks = document.querySelectorAll("#sv-marks input");
  let n = 0;
  for (const chk of checks) {
    if (!chk.checked) continue;
    const src = chk.dataset.src;
    let gj;
    try { gj = await loadGeojson(`${src}.geojson`); } catch (e) { continue; }
    for (const f of gj.features) {
      if (f.geometry.type !== "Point") continue;
      const [lon, lat] = f.geometry.coordinates;
      const [u, v] = toUV(lon, lat);
      if (u < 0 || u > 1 || v < 0 || v > 1) continue;
      const d = document.createElement("div");
      d.className = `sv-dot ${SV_SOURCES[src]}`;
      d.style.left = (u * 100) + "%";
      d.style.top = ((1 - v) * 100) + "%";
      const t = featureText(f);
      d.title = t;
      if (src === "equipment") d.onclick = () => {
        const key = (f.properties.tag || "").split(" ")[0] || f.properties.label;
        document.getElementById("sv-modal").hidden = true;
        showAssetCard(key);
      };
      ov.appendChild(d); n++;
    }
  }
  document.getElementById("sv-status").textContent =
    `${T("sv.markers", { n })} (extents ${svSheet.properties.extents.map(x => Math.round(x).toLocaleString()).join(", ")} · EPSG:5186)`;
}

/* 스크립트가 #sv-modal 마크업보다 먼저 실행되므로 DOM 로드 후 바인딩 */
document.addEventListener("DOMContentLoaded", () => {
  if (!document.getElementById("sv-modal")) return;  // 마크업 없으면 조용히 통과
  document.getElementById("sv-close").onclick = () =>
    document.getElementById("sv-modal").hidden = true;
  document.getElementById("sv-modal").addEventListener("click", e => {
    if (e.target.id === "sv-modal") document.getElementById("sv-modal").hidden = true;
  });
  document.querySelectorAll("#sv-marks input").forEach(c =>
    c.addEventListener("change", svRenderMarkers));
  document.querySelectorAll("#sv-zoom button").forEach(b =>
    b.addEventListener("click", () => {
      svZoom = Number(b.dataset.z);
      document.querySelectorAll("#sv-zoom button").forEach(x => x.classList.toggle("on", x === b));
      svApplyZoom();
    }));
});

/* ---------- 설비동 창: 비모달 이동창 + 선택 시 지도 표시 ---------- */
function bdMakeWindowDraggable() {
  const panel = document.getElementById("bd-panel");
  const head = document.getElementById("bd-head");
  if (!panel || !head || head.dataset.dragready) return;
  head.dataset.dragready = "1";
  head.style.cursor = "move";
  if (bd.winPos) { panel.style.left = bd.winPos.x + "px"; panel.style.top = bd.winPos.y + "px"; }
  let drag = null;
  head.addEventListener("mousedown", e => {
    if (e.target.closest("button, input, a")) return;   // 탭·닫기 버튼은 제외
    const r = panel.getBoundingClientRect();
    panel.style.left = r.left + "px"; panel.style.top = r.top + "px";
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    e.preventDefault();
  });
  window.addEventListener("mousemove", e => {
    if (!drag) return;
    const w = panel.offsetWidth;
    const x = Math.max(-(w - 140), Math.min(window.innerWidth - 140, e.clientX - drag.dx));
    const y = Math.max(-8, Math.min(window.innerHeight - 44, e.clientY - drag.dy));
    panel.style.left = x + "px"; panel.style.top = y + "px";
    bd.winPos = { x, y };
  });
  window.addEventListener("mouseup", () => { drag = null; });
}

/* 선택 장비를 메인 지도에 하이라이트 (drawHighlights 재사용) */
async function mapFocusAsset(id) {
  if (!map || !id) return;
  try {
    // 기존 정보 팝업(부지경계 등) 정리 후 하이라이트
    if (kakaoMode) { try { kakaoInfo.setMap(null); } catch (e) {} }
    else { try { map.closePopup(); } catch (e) {} }
    const gj = await loadGeojson("equipment.geojson");
    const f = gj.features.find(f => f.id === id);
    if (!f || f.geometry.type !== "Point") return;
    drawHighlights([{ kind: "point", coord: f.geometry.coordinates,
                      label: `${TM(f.properties.label)} [${f.properties.tag}]` }]);
  } catch (e) { /* 지도 미초기화 등은 무시 */ }
}


/* ---------- 별도 브라우저 창(팝아웃) ---------- */
function bdAddPopoutButton() {
  const head = document.getElementById("bd-head");
  if (!head || head.querySelector(".bd-popout")) return;
  const b = document.createElement("button");
  b.className = "bd-chip bd-popout";
  b.textContent = T("bd.popout");
  b.title = T("bd.popoutTip");
  b.onclick = () => {
    const w = window.open("/static/detail.html", "gooksu-bd",
      "width=1280,height=860,resizable=yes");
    if (w) closeBuildingModal();
  };
  const close = document.getElementById("bd-close");
  head.insertBefore(b, close || null);
}

// 부모창: 팝아웃에서 온 선택을 지도에 반영
if (!window.BD_STANDALONE) {
  window.addEventListener("message", e => {
    if (e.origin !== location.origin) return;
    if (e.data && e.data.type === "bd-select") mapFocusAsset(e.data.id);
  });
}


/* ---------- 한/EN 전환 시 동적 화면 다시 그리기 ---------- */
document.addEventListener("langchange", () => {
  renderStatus(); renderStats(); renderLegend();
  if (plantBadge && plantBadge._el) plantBadge._el.querySelector(".pb-text").textContent = T("btn.insideBadge");
  document.querySelectorAll(".bd-popout").forEach(b => { b.textContent = T("bd.popout"); b.title = T("bd.popoutTip"); });
  document.querySelectorAll("#layer-list .ly-name").forEach(el => { el.textContent = TM(el.dataset.ko); });
  if (!kakaoMode && map) relabelLeafletControl();
  if (cy && graphData) renderGraph();
  const tip = document.getElementById("cy-tip");
  if (tip && !(cy && cy.$(".hl").length)) tip.textContent = T("cy.tip");
  const bm = document.getElementById("bd-modal");
  if (bm && !bm.hidden && bd.eq) {
    bdRenderTabs(); bdRenderList(); bdRenderView(); bdRenderCy(bd.sel);
    if (bd.sel) bdSelect(bd.sel, true);
  }
  const sm = document.getElementById("sv-modal");
  if (sm && !sm.hidden && svSheet) {
    document.getElementById("sv-title").textContent = TM(svSheet.properties.title);
    svRenderMarkers();
  }
  try { if (kakaoInfo) kakaoInfo.setMap(null); else if (map && map.closePopup) map.closePopup(); } catch (e) {}
});

init();

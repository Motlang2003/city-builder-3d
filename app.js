/* ============================================================
   THÀNH PHỐ 3D — City Builder
   Three.js interactive city-building simulation
   ============================================================ */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

/* ---------------- CONSTANTS & STATE ---------------- */
const GRID = 22, CELL = 4;
const COSTS = { road: 20, house: 120, apartment: 600, tower: 2500, park: 80 };
const POPS  = { house: 5, apartment: 24, tower: 120, park: 0, road: 0 };
const NAMES = { road:'Đường', house:'Nhà', apartment:'Chung cư', tower:'Tháp', park:'Công viên' };

const state = {
  money: 20000,
  tool: 'house',
  nightT: 0, nightTarget: 0,
  cells: new Map(),   // "x,z" -> { type, group }
  pop: 0,
};
const undoStack = [];
const glowMats = [];   // materials that light up at night
const birthing = [];   // scale-in animations

/* ---------------- THREE SETUP ---------------- */
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9ec8ef);
scene.fog = new THREE.Fog(0x9ec8ef, 130, 420);

const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.5, 700);
camera.position.set(46, 42, 52);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.75));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
document.body.appendChild(renderer.domElement);

// PBR environment reflections (generated once — towers & glass reflect like real games)
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 1.0;

// post-processing chain: render → bloom (glow) → output (tonemapping + sRGB)
const composer = new EffectComposer(renderer);
composer.setPixelRatio(Math.min(devicePixelRatio, 1.75));
composer.addPass(new RenderPass(scene, camera));
const bloomPass = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.32, 0.6, 0.85);
composer.addPass(bloomPass);
composer.addPass(new OutputPass());

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxPolarAngle = Math.PI * 0.49;
controls.minDistance = 12;
controls.maxDistance = 190;

const hemi = new THREE.HemisphereLight(0xbfd9ff, 0x3d5a35, 0.95);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xfff1d6, 1.7);
sun.position.set(45, 70, 30);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -60, right: 60, top: 60, bottom: -60, far: 250 });
sun.shadow.camera.updateProjectionMatrix();
scene.add(sun);
scene.add(new THREE.AmbientLight(0xffffff, 0.18));

/* ---------------- ENVIRONMENT: ISLAND, OCEAN, GRASS ---------------- */
// Grass top of the island (also the raycast target for building placement)
const grassGeo = new THREE.CircleGeometry(55, 72);
grassGeo.rotateX(-Math.PI / 2);
{
  // subtle per-vertex grass color variation for a natural look
  const cnt = grassGeo.attributes.position.count;
  const cols = new Float32Array(cnt * 3);
  const c1 = new THREE.Color(0x7aa95e), c2 = new THREE.Color(0x63904f), tc = new THREE.Color();
  for (let i = 0; i < cnt; i++) {
    tc.lerpColors(c1, c2, Math.random());
    cols[i * 3] = tc.r; cols[i * 3 + 1] = tc.g; cols[i * 3 + 2] = tc.b;
  }
  grassGeo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
}
const ground = new THREE.Mesh(grassGeo,
  new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1 }));
ground.receiveShadow = true;
scene.add(ground);

// sandy shoreline
const sand = new THREE.Mesh(new THREE.CircleGeometry(59.5, 64),
  new THREE.MeshStandardMaterial({ color: 0xdcc89c, roughness: 1 }));
sand.rotation.x = -Math.PI / 2;
sand.position.y = -0.03;
sand.receiveShadow = true;
scene.add(sand);

// rocky base of the island
const islandBase = new THREE.Mesh(
  new THREE.CylinderGeometry(60, 67, 2.8, 48),
  new THREE.MeshStandardMaterial({ color: 0x86755e, roughness: 1 })
);
islandBase.position.y = -1.42;
scene.add(islandBase);

// animated ocean — Gerstner waves + fresnel + sun glitter + shore foam
// (the same technique stack used by AAA / VR games)
const waterU = {
  uTime: { value: 0 },
  uNight: { value: 0 },
  uDeep: { value: new THREE.Color(0x1b5a8e) },
  uShallow: { value: new THREE.Color(0x4fa3c7) },
  uSky: { value: new THREE.Color(0xbcd9f2) },
  uSunDir: { value: new THREE.Vector3(0, 1, 0) },
  uSunColor: { value: new THREE.Color(0xfff1d6) },
  uIslandR: { value: 60.0 },
};
const waterMat = new THREE.ShaderMaterial({
  uniforms: waterU,
  vertexShader: `
    uniform float uTime;
    varying vec3 vW;
    varying vec3 vN;
    // classic Gerstner wave: sharp trochoidal crests like real oceans
    vec3 gerstner(vec2 xz, vec2 dir, float steep, float wl, float t,
                  inout vec3 tangent, inout vec3 binormal){
      float k = 6.28318 / wl;
      float c = sqrt(9.8 / k);
      vec2 d = normalize(dir);
      float f = k * (dot(d, xz) - c * t);
      float a = steep / k;
      float sf = sin(f), cf = cos(f);
      tangent   += vec3(-d.x*d.x*steep*sf, d.x*steep*cf, -d.x*d.y*steep*sf);
      binormal  += vec3(-d.x*d.y*steep*sf, d.y*steep*cf, -d.y*d.y*steep*sf);
      return vec3(d.x * a * cf, a * sf, d.y * a * cf);
    }
    void main(){
      vec4 wp = modelMatrix * vec4(position, 1.0);
      vec3 tangent  = vec3(1.0, 0.0, 0.0);
      vec3 binormal = vec3(0.0, 0.0, 1.0);
      vec3 p = wp.xyz;
      p += gerstner(p.xz, vec2( 1.0,  0.3), 0.14, 27.0, uTime, tangent, binormal);
      p += gerstner(p.xz, vec2(-0.6,  1.0), 0.11, 15.0, uTime, tangent, binormal);
      p += gerstner(p.xz, vec2( 0.3, -0.8), 0.14,  8.0, uTime, tangent, binormal);
      p += gerstner(p.xz, vec2(-1.0, -0.4), 0.10,  4.5, uTime, tangent, binormal);
      vN = normalize(cross(binormal, tangent));
      vW = p;
      gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
    }`,
  fragmentShader: `
    uniform float uTime, uNight, uIslandR;
    uniform vec3 uDeep, uShallow, uSky, uSunDir, uSunColor;
    varying vec3 vW;
    varying vec3 vN;
    void main(){
      vec3 V = normalize(cameraPosition - vW);
      vec3 N = normalize(vN);
      // fine ripple detail layered on the Gerstner normals
      float r1 = sin(vW.x * 2.1 + uTime * 2.0) * cos(vW.z * 1.7 - uTime * 1.6);
      float r2 = sin(vW.z * 2.6 - uTime * 1.7) * cos(vW.x * 2.2 + uTime * 1.9);
      N = normalize(N + vec3(r1, 0.0, r2) * 0.09);
      // fresnel: grazing angles reflect the sky, looking down shows deep water
      float fres = pow(1.0 - max(dot(N, V), 0.0), 3.0);
      vec3 base = mix(uDeep, uShallow, 0.35 + 0.28 * r1);
      vec3 col = mix(base, uSky, clamp(fres * 0.9, 0.0, 1.0));
      // sun specular streak + micro glitter
      vec3 H = normalize(uSunDir + V);
      float ndh = max(dot(N, H), 0.0);
      col += uSunColor * pow(ndh, 220.0) * 1.3 * (1.0 - uNight * 0.85);
      col += vec3(1.0, 0.98, 0.9) * pow(ndh, 900.0) * 0.7 * (1.0 - uNight);
      // shallow tint + animated foam ring around the island's shoreline
      float d = length(vW.xz);
      col = mix(col, uShallow, smoothstep(uIslandR + 7.0, uIslandR, d) * 0.4);
      float band = smoothstep(uIslandR + 5.0, uIslandR + 1.5, d) * smoothstep(uIslandR - 2.0, uIslandR + 1.0, d);
      float fn = sin(d * 5.5 - uTime * 2.4) * 0.5 + 0.5;
      float foam = band * (0.4 + 0.6 * fn);
      col = mix(col, vec3(0.94, 0.97, 0.98) * (1.0 - uNight * 0.55), foam * 0.8);
      col *= (1.0 - uNight * 0.6);
      gl_FragColor = vec4(col, 1.0);
    }`,
});
const water = new THREE.Mesh(new THREE.PlaneGeometry(900, 900, 128, 128), waterMat);
water.rotation.x = -Math.PI / 2;
water.position.y = -0.42;
scene.add(water);

/* ---------------- SKY DOME (sun, moon, stars) ---------------- */
const skyU = {
  uTop: { value: new THREE.Color(0x3f7fd0) },
  uHorizon: { value: new THREE.Color(0xbcd9f2) },
  uSunDir: { value: new THREE.Vector3().copy(sun.position).normalize() },
  uSunTint: { value: new THREE.Color(0xfff3c0) },
  uSunI: { value: 1.0 },
  uNight: { value: 0 },
};
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(430, 32, 16),
  new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: skyU,
    vertexShader: `
      varying vec3 vDir;
      void main(){
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      varying vec3 vDir;
      uniform vec3 uTop, uHorizon, uSunTint, uSunDir;
      uniform float uSunI, uNight;
      float hash(vec3 p){ return fract(sin(dot(p, vec3(12.9898,78.233,37.719))) * 43758.5453); }
      void main(){
        float h = max(vDir.y, 0.0);
        vec3 col = mix(uHorizon, uTop, pow(h, 0.55));
        // sun disc + glow
        float s = max(dot(vDir, uSunDir), 0.0);
        col += uSunTint * (pow(s, 400.0) * 1.4 + pow(s, 24.0) * 0.22) * uSunI;
        // moon opposite the sun, appears at night
        float m = max(dot(vDir, -uSunDir), 0.0);
        col += vec3(0.85, 0.9, 1.0) * pow(m, 1200.0) * 1.5 * uNight;
        // twinkling star field
        vec3 sp = floor(vDir * 230.0);
        float st = step(0.9986, hash(sp));
        float tw = 0.55 + 0.45 * sin(hash(sp.zyx) * 43.7);
        col += vec3(st) * tw * uNight * smoothstep(0.02, 0.25, vDir.y);
        gl_FragColor = vec4(col, 1.0);
      }`,
  })
);
scene.add(sky);

/* ---------------- DISTANT HILLS ---------------- */
for (let i = 0; i < 7; i++) {
  const ang = (i / 7) * Math.PI * 2 + rand(-0.35, 0.35);
  const dist = rand(100, 140), r = rand(20, 44);
  const hill = new THREE.Mesh(
    new THREE.SphereGeometry(r, 24, 14),
    mat(pick([0x51704e, 0x49684a, 0x5b7a55]))
  );
  hill.scale.y = rand(0.22, 0.38);
  hill.position.set(Math.cos(ang) * dist, -r * 0.06, Math.sin(ang) * dist);
  scene.add(hill);
}

/* ---------------- DRIFTING CLOUDS ---------------- */
const cloudMat = new THREE.MeshStandardMaterial({
  color: 0xffffff, roughness: 1, transparent: true, opacity: 0.93
});
const clouds = [];
for (let i = 0; i < 9; i++) {
  const g = new THREE.Group();
  const puffs = 3 + Math.floor(rand(0, 3));
  for (let j = 0; j < puffs; j++) {
    const puff = new THREE.Mesh(new THREE.SphereGeometry(rand(2.2, 4.6), 10, 8), cloudMat);
    puff.position.set(j * rand(2.6, 4.2) - puffs * 1.7, rand(-0.5, 0.5), rand(-2, 2));
    puff.scale.y = 0.55;
    g.add(puff);
  }
  g.position.set(rand(-170, 170), rand(48, 80), rand(-170, 170));
  g.userData.speed = rand(0.6, 1.4);
  scene.add(g);
  clouds.push(g);
}

/* ---------------- WILD NATURE: TREES & ROCKS (instanced) ---------------- */
{
  const TREE_N = 130;
  const trunkIM = new THREE.InstancedMesh(
    new THREE.CylinderGeometry(0.09, 0.15, 0.65), mat(0x6b4a32), TREE_N);
  const crownIM = new THREE.InstancedMesh(
    new THREE.IcosahedronGeometry(0.62, 0),
    new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 }), TREE_N);
  const dummy = new THREE.Object3D();
  const cc = new THREE.Color();
  const crownCols = [0x3f7f42, 0x54a052, 0x6ab04c, 0x468b57, 0x2f6b3a];
  for (let i = 0; i < TREE_N; i++) {
    const ang = rand(0, Math.PI * 2);
    const rad = rand(47.5, 57);          // wild ring between beach and buildable grid
    const s = rand(0.8, 1.8);
    dummy.position.set(Math.cos(ang) * rad, 0.3 * s, Math.sin(ang) * rad);
    dummy.scale.setScalar(s);
    dummy.rotation.set(0, rand(0, Math.PI * 2), 0);
    dummy.updateMatrix();
    trunkIM.setMatrixAt(i, dummy.matrix);
    dummy.position.y = (0.75 + rand(0, 0.25)) * s;
    dummy.scale.setScalar(s * rand(0.85, 1.25));
    dummy.updateMatrix();
    crownIM.setMatrixAt(i, dummy.matrix);
    crownIM.setColorAt(i, cc.set(pick(crownCols)).multiplyScalar(rand(0.88, 1.12)));
  }
  trunkIM.castShadow = crownIM.castShadow = true;
  trunkIM.receiveShadow = crownIM.receiveShadow = true;
  scene.add(trunkIM, crownIM);

  const ROCK_N = 28;
  const rockIM = new THREE.InstancedMesh(
    new THREE.DodecahedronGeometry(0.5, 0),
    new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 }), ROCK_N);
  const rockCols = [0x8d8579, 0x7d766c, 0x99917f];
  for (let i = 0; i < ROCK_N; i++) {
    const ang = rand(0, Math.PI * 2), rad = rand(47, 58), s = rand(0.5, 1.6);
    dummy.position.set(Math.cos(ang) * rad, 0.18 * s, Math.sin(ang) * rad);
    dummy.scale.set(s, s * rand(0.6, 0.9), s);
    dummy.rotation.set(rand(0, 0.6), rand(0, Math.PI * 2), rand(0, 0.6));
    dummy.updateMatrix();
    rockIM.setMatrixAt(i, dummy.matrix);
    rockIM.setColorAt(i, cc.set(pick(rockCols)));
  }
  rockIM.castShadow = rockIM.receiveShadow = true;
  scene.add(rockIM);
}

const grid = new THREE.GridHelper(GRID * CELL, GRID, 0x2f4a2a, 0x5e8250);
grid.position.y = 0.02;
grid.material.opacity = 0.3;
grid.material.transparent = true;
scene.add(grid);

/* ---------------- HELPERS ---------------- */
const keyOf = (x, z) => x + ',' + z;
const inBounds = (x, z) => x >= -GRID / 2 && x < GRID / 2 && z >= -GRID / 2 && z < GRID / 2;
const worldPos = (x, z) => ({ wx: x * CELL + CELL / 2, wz: z * CELL + CELL / 2 });
// NOTE: function declarations (hoisted) — the environment section above uses them
function rand(a, b) { return a + Math.random() * (b - a); }
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
const easeOutBack = x => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2); };

function mat(color, opts = {}) {
  return new THREE.MeshStandardMaterial({ color, roughness: 0.85, metalness: 0.04, ...opts });
}
function box(w, h, d, material) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  m.castShadow = true; m.receiveShadow = true;
  return m;
}
function glowMat(color, intensity = 0) {
  const m = new THREE.MeshStandardMaterial({
    color: 0x1c2431, emissive: color, emissiveIntensity: intensity, roughness: 0.5
  });
  m.userData.baseIntensity = intensity;
  glowMats.push(m);
  return m;
}

/* ---------------- BUILDING FACTORIES ---------------- */
const HOUSE_COLORS = [0xe8d8c3, 0xd9e5f6, 0xf6dfd0, 0xddeeda, 0xf2e6fa, 0xe5ead9];

function makeHouse() {
  const g = new THREE.Group();
  const w = rand(1.7, 2.4), h = rand(1.4, 2.1);
  const body = box(w, h, w, mat(pick(HOUSE_COLORS)));
  body.position.y = h / 2;
  g.add(body);

  const roofH = rand(0.9, 1.3);
  const roof = new THREE.Mesh(new THREE.ConeGeometry(w * 0.78, roofH, 4), mat(pick([0x8c4a3c, 0x6b4a3a, 0x4a5d6b, 0x7d5560])));
  roof.rotation.y = Math.PI / 4;
  roof.position.y = h + roofH / 2 - 0.05;
  roof.castShadow = true;
  g.add(roof);

  // door
  const door = box(0.45, 0.8, 0.06, mat(0x5b4636));
  door.position.set(rand(-w * 0.22, w * 0.22), 0.4, w / 2 + 0.02);
  g.add(door);
  // windows (glow at night)
  const wm = glowMat(0xffdf9e);
  for (const sx of [-1, 1]) {
    const win = box(0.38, 0.38, 0.05, wm);
    win.position.set(sx * w * 0.27, h * 0.62, w / 2 + 0.02);
    g.add(win);
    const win2 = box(0.05, 0.38, 0.38, wm);
    win2.position.set(sx * (w / 2 + 0.02), h * 0.62, 0);
    g.add(win2);
  }
  return g;
}

function makeApartment() {
  const g = new THREE.Group();
  const w = rand(2.5, 3.1), h = rand(4.2, 6.8);
  const body = box(w, h, w, mat(pick([0xcfd6de, 0xd8d2c8, 0xbfc8cf, 0xd9cdbb])));
  body.position.y = h / 2;
  g.add(body);

  // floor separation bands
  const bandM = mat(0x2b3442);
  for (let y = 1.15; y < h - 0.3; y += 1.15) {
    const b = box(w + 0.06, 0.14, w + 0.06, bandM);
    b.position.y = y;
    g.add(b);
  }
  // vertical glowing window strips
  const wm = glowMat(pick([0xffd98a, 0xbfe3ff]));
  for (const s of [-1, 1]) {
    const f1 = box(0.34, h * 0.82, 0.07, wm);
    f1.position.set(s * w * 0.22, h / 2, w / 2 + 0.03);
    g.add(f1);
    const f2 = box(0.34, h * 0.82, 0.07, wm);
    f2.position.set(s * w * 0.22, h / 2, -(w / 2 + 0.03));
    g.add(f2);
    const f3 = box(0.07, h * 0.82, 0.34, wm);
    f3.position.set(s * (w / 2 + 0.03), h / 2, 0);
    g.add(f3);
  }
  // rooftop unit
  const top = box(w * 0.4, 0.5, w * 0.4, bandM);
  top.position.y = h + 0.25;
  g.add(top);
  return g;
}

function makeTower() {
  const g = new THREE.Group();
  const w = 3.2, h = rand(9, 14), hw = w / 2;
  const glass = new THREE.MeshStandardMaterial({ color: 0x33475e, metalness: 0.65, roughness: 0.25 });
  const body = box(w, h, w, glass);
  body.position.y = h / 2;
  g.add(body);

  // glowing window columns on all four faces
  const warm = glowMat(0xffd98a), cool = glowMat(0xaad4ff);
  const offs = [-1.0, 0, 1.0];
  for (const off of offs) {
    const m = pick([warm, cool]);
    const fz = box(0.45, h * 0.88, 0.08, m);
    fz.position.set(off, h / 2, hw + 0.04);
    g.add(fz);
    const bz = box(0.45, h * 0.88, 0.08, pick([warm, cool]));
    bz.position.set(off, h / 2, -(hw + 0.04));
    g.add(bz);
    const fx = box(0.08, h * 0.88, 0.45, pick([warm, cool]));
    fx.position.set(hw + 0.04, h / 2, off);
    g.add(fx);
    const bx = box(0.08, h * 0.88, 0.45, pick([warm, cool]));
    bx.position.set(-(hw + 0.04), h / 2, off);
    g.add(bx);
  }
  // crown + antenna + beacon
  const crown = box(w * 0.62, 0.6, w * 0.62, mat(0x222d3a));
  crown.position.y = h + 0.3;
  g.add(crown);
  const antenna = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.06, 1.4), mat(0x8892a0));
  antenna.position.y = h + 1.3;
  antenna.castShadow = true;
  g.add(antenna);
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.13, 10, 10), glowMat(0xff5a5a, 0.6));
  beacon.position.y = h + 2.05;
  g.add(beacon);
  return g;
}

function makePark() {
  const g = new THREE.Group();
  const lawn = box(CELL * 0.94, 0.09, CELL * 0.94, mat(0x5ea54f, { roughness: 1 }));
  lawn.position.y = 0.045;
  lawn.castShadow = false;
  g.add(lawn);
  // small pond
  if (Math.random() < 0.4) {
    const pond = new THREE.Mesh(new THREE.CircleGeometry(rand(0.5, 0.8), 16),
      new THREE.MeshStandardMaterial({ color: 0x4f93c4, roughness: 0.15, metalness: 0.3 }));
    pond.rotation.x = -Math.PI / 2;
    pond.position.set(rand(-0.8, 0.8), 0.1, rand(-0.8, 0.8));
    g.add(pond);
  }
  // trees
  const n = Math.floor(rand(2, 5));
  const trunkM = mat(0x6b4a32);
  for (let i = 0; i < n; i++) {
    const t = new THREE.Group();
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.13, 0.55), trunkM);
    trunk.position.y = 0.28; trunk.castShadow = true;
    t.add(trunk);
    const crown = new THREE.Mesh(new THREE.IcosahedronGeometry(rand(0.42, 0.72), 0),
      mat(pick([0x3f7f42, 0x54a052, 0x6ab04c, 0x468b57])));
    crown.position.y = rand(0.85, 1.05);
    crown.castShadow = true;
    t.add(crown);
    t.position.set(rand(-1.35, 1.35), 0, rand(-1.35, 1.35));
    g.add(t);
  }
  // lamp post (lights up at night)
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.055, 1.5), mat(0x39424e));
  pole.position.set(1.3, 0.75, 1.3); pole.castShadow = true;
  g.add(pole);
  const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.12, 8, 8), glowMat(0xfff3c4, 0));
  bulb.position.set(1.3, 1.55, 1.3);
  g.add(bulb);
  return g;
}

/* ---------------- ROADS ---------------- */
function makeRoad() {
  const g = new THREE.Group();
  const surface = box(CELL, 0.1, CELL, mat(0x3a3f46));
  surface.position.y = 0.05;
  surface.castShadow = false;
  g.add(surface);
  return g;
}
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const roadAt = (x, z) => {
  const c = state.cells.get(keyOf(x, z));
  return !!(c && c.type === 'road');
};
const lineM = new THREE.MeshBasicMaterial({ color: 0xf5f5f0 });

function refreshRoadMarkings(x, z) {
  const c = state.cells.get(keyOf(x, z));
  if (!c || c.type !== 'road') return;
  for (let i = c.group.children.length - 1; i >= 0; i--) {
    if (c.group.children[i].userData.mark) c.group.remove(c.group.children[i]);
  }
  const marks = new THREE.Group();
  marks.userData.mark = true;
  let any = false;
  DIRS.forEach(([dx, dz]) => {
    if (!roadAt(x + dx, z + dz)) return;
    any = true;
    const horiz = dz === 0; // connection along x axis
    const seg = new THREE.Mesh(
      new THREE.BoxGeometry(horiz ? CELL / 2 : 0.22, 0.02, horiz ? 0.22 : CELL / 2), lineM);
    // segment extends from this cell's center toward the connected neighbor
    seg.position.set(dx * CELL / 4, 0.105, dz * CELL / 4);
    marks.add(seg);
  });
  if (!any) {
    const plate = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.02, 1.4), lineM);
    plate.position.y = 0.105;
    marks.add(plate);
  }
  c.group.add(marks);
}
function refreshRoadArea(x, z) {
  refreshRoadMarkings(x, z);
  DIRS.forEach(([dx, dz]) => refreshRoadMarkings(x + dx, z + dz));
}

const FACTORIES = { road: makeRoad, house: makeHouse, apartment: makeApartment, tower: makeTower, park: makePark };

/* ---------------- GHOST PREVIEW ---------------- */
const ghostMat = new THREE.MeshBasicMaterial({ color: 0x34d399, transparent: true, opacity: 0.45, depthWrite: false });
let ghost = null, hoverCell = null;

function rebuildGhost() {
  if (ghost) scene.remove(ghost);
  if (state.tool === 'bulldoze') {
    ghost = new THREE.Mesh(new THREE.BoxGeometry(CELL, 1.6, CELL), ghostMat);
  } else {
    ghost = FACTORIES[state.tool]();
    ghost.traverse(o => {
      if (o.isMesh) { o.material = ghostMat; o.castShadow = false; o.receiveShadow = false; }
    });
  }
  ghost.visible = false;
  scene.add(ghost);
}
function updateGhost() {
  if (!hoverCell || !inBounds(hoverCell.x, hoverCell.z)) { ghost.visible = false; return; }
  ghost.visible = true;
  const { wx, wz } = worldPos(hoverCell.x, hoverCell.z);
  ghost.position.set(wx, 0, wz);
  const occupied = state.cells.has(keyOf(hoverCell.x, hoverCell.z));
  const ok = state.tool === 'bulldoze' ? occupied
    : (!occupied && state.money >= COSTS[state.tool]);
  ghostMat.color.set(ok ? 0x34d399 : 0xf87171);
}

/* ---------------- PLACE / REMOVE ---------------- */
function placeFree(x, z, type) {
  if (!inBounds(x, z) || state.cells.has(keyOf(x, z))) return false;
  const group = FACTORIES[type]();
  const { wx, wz } = worldPos(x, z);
  group.position.set(wx, 0, wz);
  scene.add(group);
  state.cells.set(keyOf(x, z), { type, group });
  birthing.push({ g: group, t: 0 });
  group.scale.setScalar(0.01);
  state.pop += POPS[type];
  if (type === 'road') refreshRoadArea(x, z);
  return true;
}
function tryPlace(cell, quiet = false) {
  if (!cell || !inBounds(cell.x, cell.z)) return;
  const k = keyOf(cell.x, cell.z);
  if (state.cells.has(k)) { if (!quiet) toast('Ô này đã có công trình', 'err'); return; }
  if (state.money < COSTS[state.tool]) {
    if (!quiet) toast('Không đủ ngân sách!', 'err');
    return;
  }
  placeFree(cell.x, cell.z, state.tool);
  state.money -= COSTS[state.tool];
  undoStack.push({ k, cost: COSTS[state.tool], type: state.tool });
  if (undoStack.length > 60) undoStack.shift();
  updateHUD();
}
function removeCell(x, z, refundRate = 0.3) {
  const k = keyOf(x, z);
  const c = state.cells.get(k);
  if (!c) return false;
  state.money += Math.floor(COSTS[c.type] * refundRate);
  state.pop -= POPS[c.type];
  disposeGroup(c.group);
  scene.remove(c.group);
  state.cells.delete(k);
  refreshRoadArea(x, z);
  return true;
}
function disposeGroup(g) {
  g.traverse(o => {
    if (o.isMesh) {
      o.geometry.dispose();
      if (o.material && o.material.dispose && !glowMats.includes(o.material)) o.material.dispose();
    }
  });
}
function undo() {
  const a = undoStack.pop();
  if (!a) { toast('Không có gì để hoàn tác', 'err'); return; }
  const c = state.cells.get(a.k);
  if (c) {
    state.pop -= POPS[c.type];
    disposeGroup(c.group);
    scene.remove(c.group);
    const [x, z] = a.k.split(',').map(Number);
    state.cells.delete(a.k);
    refreshRoadArea(x, z);
  }
  state.money += a.cost;
  updateHUD();
  toast('Đã hoàn tác');
}

/* ---------------- SAVE / LOAD / CLEAR ---------------- */
function saveCity(silent = false) {
  const data = [...state.cells.entries()].map(([k, v]) => ({ k, type: v.type }));
  localStorage.setItem('city-builder-save', JSON.stringify(data));
  if (!silent) toast(`Đã lưu ${data.length} công trình`);
}
function loadCity() {
  const raw = localStorage.getItem('city-builder-save');
  if (!raw) { toast('Chưa có bản lưu nào', 'err'); return; }
  clearCity(true);
  try {
    JSON.parse(raw).forEach(({ k, type }) => {
      const [x, z] = k.split(',').map(Number);
      placeFree(x, z, type);
    });
    updateHUD();
    toast('Đã tải thành phố từ bản lưu');
  } catch { toast('Bản lưu bị lỗi', 'err'); }
}
function clearCity(silent = false) {
  for (const [, c] of state.cells) { disposeGroup(c.group); scene.remove(c.group); }
  state.cells.clear();
  state.pop = 0;
  undoStack.length = 0;
  cars.length = 0;
  updateHUD();
  if (!silent) toast('Đã dọn sạch khu đất');
}

/* ---------------- HUD & TOAST ---------------- */
const $ = id => document.getElementById(id);
const moneyEl = $('money'), popEl = $('population'), countEl = $('building-count');
const fmtMoney = n => '$' + Math.round(n).toLocaleString('en-US');

function updateHUD() {
  moneyEl.textContent = fmtMoney(state.money);
  popEl.textContent = state.pop.toLocaleString('vi-VN');
  countEl.textContent = state.cells.size;
}
function pulseMoney() {
  moneyEl.classList.remove('pulse');
  void moneyEl.offsetWidth;
  moneyEl.classList.add('pulse');
}
function toast(msg, kind = 'ok') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('toast-wrap').appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 320); }, kind === 'err' ? 2200 : 1600);
}

/* ---------------- CARS ---------------- */
const CAR_COLORS = [0xef4444, 0x3b82f6, 0xf59e0b, 0xec4899, 0xe2e8f0, 0x111827, 0x22c55e];
const HEADLIGHT_MAT = glowMat(0xfff2b0, 0.25);   // brighter at night
const TAILLIGHT_MAT = glowMat(0xff5050, 0.2);
const cars = [];

function spawnCar() {
  const roads = [...state.cells.entries()].filter(([, v]) => v.type === 'road');
  if (roads.length < 3) return null;
  const car = new THREE.Group();
  const body = box(0.95, 0.42, 1.9, mat(pick(CAR_COLORS), { roughness: 0.35, metalness: 0.35 }));
  body.position.y = 0.32;
  car.add(body);
  const cabin = box(0.85, 0.36, 0.9, mat(0x1e293b, { roughness: 0.15, metalness: 0.4 }));
  cabin.position.set(0, 0.66, -0.05);
  car.add(cabin);
  for (const sx of [-1, 1]) {
    const head = box(0.22, 0.12, 0.06, HEADLIGHT_MAT);
    head.position.set(sx * 0.32, 0.34, 0.96);
    car.add(head);
    const tail = box(0.2, 0.1, 0.06, TAILLIGHT_MAT);
    tail.position.set(sx * 0.32, 0.34, -0.96);
    car.add(tail);
  }
  scene.add(car);
  return {
    mesh: car,
    from: pick(roads)[0].split(',').map(Number),
    next: null,
    t: 0,
    speed: rand(2.4, 3.6),
    dead: false,
  };
}
function nextRoadFrom(x, z) {
  const opts = DIRS.map(([dx, dz]) => [x + dx, z + dz]).filter(([nx, nz]) => roadAt(nx, nz));
  return opts.length ? pick(opts) : null;
}
function updateCar(car, dt) {
  if (!car.next) {
    const n = nextRoadFrom(car.from[0], car.from[1]);
    if (!n) { car.dead = true; return; }
    car.next = n;
  }
  car.t += dt * car.speed / CELL;
  const a = worldPos(car.from[0], car.from[1]);
  const b = worldPos(car.next[0], car.next[1]);
  const dx = Math.sign(car.next[0] - car.from[0]);
  const dz = Math.sign(car.next[1] - car.from[1]);
  // drive on the right-hand lane
  const laneX = dz * 0.55, laneZ = -dx * 0.55;
  car.mesh.position.set(
    a.wx + (b.wx - a.wx) * Math.min(car.t, 1) + laneX,
    0.02,
    a.wz + (b.wz - a.wz) * Math.min(car.t, 1) + laneZ
  );
  if (dx || dz) car.mesh.rotation.y = Math.atan2(dx, dz);
  if (car.t >= 1) {
    car.from = car.next;
    car.next = null;
    car.t = 0;
    if (!nextRoadFrom(car.from[0], car.from[1])) car.dead = true;
  }
}
function manageCars(dt) {
  let roadCount = 0;
  for (const [, v] of state.cells) if (v.type === 'road') roadCount++;
  const desired = Math.min(14, Math.floor(roadCount / 3));
  while (cars.length < desired) { const c = spawnCar(); if (!c) break; cars.push(c); }
  while (cars.length > desired) { const c = cars.pop(); scene.remove(c.mesh); disposeGroup(c.mesh); }
  for (let i = cars.length - 1; i >= 0; i--) {
    updateCar(cars[i], dt);
    if (cars[i].dead) { scene.remove(cars[i].mesh); disposeGroup(cars[i].mesh); cars.splice(i, 1); }
  }
}

/* ---------------- DAY / NIGHT ---------------- */
const skyTopDay = new THREE.Color(0x3f7fd0), skyTopNight = new THREE.Color(0x050914);
const horDay = new THREE.Color(0xbcd9f2), horNight = new THREE.Color(0x18233d);
const deepDay = new THREE.Color(0x2e6da3), deepNight = new THREE.Color(0x071527);
const shalDay = new THREE.Color(0x5fa8cf), shalNight = new THREE.Color(0x123049);
const cloudDayC = new THREE.Color(0xffffff), cloudNightC = new THREE.Color(0x39445c);
const sunDayCol = new THREE.Color(0xfff1d6), sunNightCol = new THREE.Color(0x8fb0ff);
const tmpColor = new THREE.Color();

function applyNight(t) {
  // sky dome gradient
  tmpColor.lerpColors(skyTopDay, skyTopNight, t);
  skyU.uTop.value.copy(tmpColor);
  tmpColor.lerpColors(horDay, horNight, t);
  skyU.uHorizon.value.copy(tmpColor);
  scene.fog.color.copy(tmpColor);
  skyU.uNight.value = t;                 // stars + moon fade in
  skyU.uSunI.value = 1 - t;              // sun disc fades out
  // ocean
  waterU.uNight.value = t;
  waterU.uDeep.value.lerpColors(deepDay, deepNight, t);
  waterU.uShallow.value.lerpColors(shalDay, shalNight, t);
  waterU.uSky.value.copy(skyU.uHorizon.value);
  // clouds
  cloudMat.color.lerpColors(cloudDayC, cloudNightC, t);
  // lights
  tmpColor.lerpColors(sunDayCol, sunNightCol, t);
  sun.color.copy(tmpColor);
  sun.intensity = 1.7 * (1 - t) + 0.08 * t;
  hemi.intensity = 0.95 * (1 - t) + 0.22 * t;
  for (const m of glowMats) m.emissiveIntensity = m.userData.baseIntensity + t * 1.8;
  // water sun + modern-game post FX
  waterU.uSunDir.value.copy(sun.position).normalize();
  waterU.uSunColor.value.copy(sun.color);
  scene.environmentIntensity = 1.0 - t * 0.78;
  bloomPass.strength = 0.32 + t * 0.3;      // lamps & windows glow more at night
  renderer.toneMappingExposure = 1.0 - t * 0.12;
}
function toggleNight() {
  state.nightTarget = state.nightTarget ? 0 : 1;
  document.getElementById('btn-night').classList.toggle('active', !!state.nightTarget);
  document.getElementById('btn-night').querySelector('b').textContent = state.nightTarget ? 'Ngày' : 'Đêm';
  toast(state.nightTarget ? 'Trời tối dần...' : 'Bình minh lên!');
}

/* ---------------- TOOLBAR ---------------- */
const TOOLS = [
  { id: 'road', label: 'Đường', cost: COSTS.road, icon: '<path d="M7 21 10.5 3h3L17 21"/><path d="M12 7v2.5M12 12.5V15M12 18v3"/>' },
  { id: 'house', label: 'Nhà', cost: COSTS.house, icon: '<path d="m3 10.5 9-7 9 7"/><path d="M5.5 9.5V21h13V9.5"/><path d="M10 21v-5h4v5"/>' },
  { id: 'apartment', label: 'Chung cư', cost: COSTS.apartment, icon: '<rect x="5" y="3" width="14" height="18" rx="1"/><path d="M9 7h2M13 7h2M9 11h2M13 11h2M9 15h2M13 15h2M10 21v-3h4v3"/>' },
  { id: 'tower', label: 'Tháp', cost: COSTS.tower, icon: '<path d="M8 21V7l4-4 4 4v14"/><path d="M4 21h16"/><path d="M11 11h2M11 15h2"/>' },
  { id: 'park', label: 'Công viên', cost: COSTS.park, icon: '<path d="m12 3 4.5 6H14l4 6H6l4-6H7.5z"/><path d="M12 15v6"/>' },
];

function buildToolbar() {
  const wrap = document.getElementById('build-tools');
  TOOLS.forEach((t, i) => {
    const b = document.createElement('button');
    b.className = 'tool' + (t.id === state.tool ? ' active' : '');
    b.dataset.tool = t.id;
    b.title = `${t.label} — $${t.cost} (phím ${i + 1})`;
    b.innerHTML = `<svg viewBox="0 0 24 24">${t.icon}</svg><b>${t.label}</b><i>$${t.cost}</i>`;
    b.addEventListener('click', () => setTool(t.id));
    wrap.appendChild(b);
  });
  const x = document.createElement('button');
  x.className = 'tool';
  x.dataset.tool = 'bulldoze';
  x.title = 'Phá dỡ — hoàn lại 30% (phím 6)';
  x.innerHTML = '<svg viewBox="0 0 24 24"><path d="m5 5 14 14M19 5 5 19"/></svg><b>Phá dỡ</b><i>+30%</i>';
  x.addEventListener('click', () => setTool('bulldoze'));
  wrap.appendChild(x);
}
function setTool(t) {
  state.tool = t;
  document.querySelectorAll('#build-tools .tool').forEach(b =>
    b.classList.toggle('active', b.dataset.tool === t));
  rebuildGhost();
}

/* ---------------- POINTER & KEYBOARD ---------------- */
const raycaster = new THREE.Raycaster();
const pointerNdc = new THREE.Vector2();

function pickGroundCell(e) {
  pointerNdc.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
  raycaster.setFromCamera(pointerNdc, camera);
  const hit = raycaster.intersectObject(ground)[0];
  if (!hit) return null;
  return { x: Math.floor(hit.point.x / CELL), z: Math.floor(hit.point.z / CELL) };
}

let downInfo = null, painting = false, lastPaintKey = null;

renderer.domElement.addEventListener('pointerdown', e => {
  if (e.button !== 0) return;
  downInfo = { x: e.clientX, y: e.clientY, t: performance.now() };
  if (state.tool === 'road' && e.shiftKey) {
    painting = true;
    lastPaintKey = null;
    controls.enableRotate = false;
    hoverCell = pickGroundCell(e);
    tryPlace(hoverCell, true);
    lastPaintKey = hoverCell ? keyOf(hoverCell.x, hoverCell.z) : null;
    updateGhost();
  }
});
window.addEventListener('pointermove', e => {
  hoverCell = pickGroundCell(e);
  updateGhost();
  if (painting && hoverCell) {
    const k = keyOf(hoverCell.x, hoverCell.z);
    if (lastPaintKey !== k) {
      tryPlace(hoverCell, true);
      lastPaintKey = k;
    }
  }
});
window.addEventListener('pointerup', e => {
  if (painting) { painting = false; controls.enableRotate = true; return; }
  if (!downInfo || e.button !== 0) { downInfo = null; return; }
  const dist = Math.hypot(e.clientX - downInfo.x, e.clientY - downInfo.y);
  const dur = performance.now() - downInfo.t;
  downInfo = null;
  if (dist < 6 && dur < 400 && hoverCell) {
    if (state.tool === 'bulldoze') {
      const c = state.cells.get(keyOf(hoverCell.x, hoverCell.z));
      if (c && removeCell(hoverCell.x, hoverCell.z, 0.3)) {
        toast(`Đã phá dỡ ${NAMES[c.type]} — hoàn lại $${Math.floor(COSTS[c.type] * 0.3)}`);
        updateHUD();
        updateGhost();
      }
    } else {
      tryPlace(hoverCell);
      updateGhost();
    }
  }
});
window.addEventListener('contextmenu', e => e.preventDefault());
window.addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  composer.setSize(innerWidth, innerHeight);
});
window.addEventListener('keydown', e => {
  const toolKeys = ['road', 'house', 'apartment', 'tower', 'park'];
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
  switch (e.key.toLowerCase()) {
    case '1': case '2': case '3': case '4': case '5':
      setTool(toolKeys[Number(e.key) - 1]); break;
    case '6': case 'x': setTool('bulldoze'); break;
    case 'd': toggleNight(); break;
  }
});

/* ---------------- BUTTONS ---------------- */
document.getElementById('btn-night').addEventListener('click', toggleNight);
document.getElementById('btn-quality').addEventListener('click', toggleQuality);
document.getElementById('btn-save').addEventListener('click', () => saveCity());
document.getElementById('btn-load').addEventListener('click', loadCity);
document.getElementById('btn-new').addEventListener('click', () => clearCity());
document.getElementById('start-btn').addEventListener('click', () => {
  document.getElementById('intro').classList.add('hide');
  toast('Chọn công cụ ở thanh dưới và bắt tay vào xây!', 'ok');
});

/* ---------------- ECONOMY ---------------- */
setInterval(() => {
  if (state.pop > 0) {
    const income = Math.ceil(state.pop * 1.5);
    state.money += income;
    updateHUD();
    pulseMoney();
  }
}, 3000);

/* ---------------- STARTER TOWN ---------------- */
function seedTown() {
  const r = 0; // town center cell
  for (let i = -8; i <= 8; i++) {
    placeFree(i, r, 'road');       // main avenue (z fixed)
    placeFree(r, i, 'road');       // cross avenue
  }
  for (let i = -4; i <= 4; i += 1) {
    placeFree(i, r - 5, 'road');
    placeFree(r + 5, i, 'road');
  }
  // houses along the main avenue
  for (let i = -7; i <= 7; i += 2) {
    if (Math.random() < 0.75) placeFree(i, r - 1, 'house');
    if (Math.random() < 0.75) placeFree(i, r + 1, 'house');
    if (i % 4 === 1 && Math.random() < 0.6) placeFree(i, r - 2, pick(['house', 'apartment']));
    if (i % 4 === 3 && Math.random() < 0.6) placeFree(i, r + 2, pick(['house', 'park']));
  }
  // a couple of landmarks
  placeFree(r - 3, r + 3, 'apartment');
  placeFree(r + 3, r - 3, 'tower');
  placeFree(-6, 6, 'park');
  placeFree(6, -6, 'apartment');
  // refresh all road markings now that the network exists
  for (const [k, v] of state.cells) {
    if (v.type === 'road') {
      const [x, z] = k.split(',').map(Number);
      refreshRoadMarkings(x, z);
    }
  }
  state.money = 20000; // starter town is a gift
  updateHUD();
}

/* ---------------- MAIN LOOP ---------------- */
const clock = new THREE.Clock();

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);

  controls.update();

  // birth scale-in animations
  for (let i = birthing.length - 1; i >= 0; i--) {
    const b = birthing[i];
    b.t += dt * 3;
    const s = b.t >= 1 ? 1 : Math.max(0.01, easeOutBack(Math.min(b.t, 1)));
    b.g.scale.setScalar(s);
    if (b.t >= 1) birthing.splice(i, 1);
  }

  manageCars(dt);

  // living environment: ocean swells + drifting clouds
  waterU.uTime.value += dt;
  for (const c of clouds) {
    c.position.x += c.userData.speed * dt;
    if (c.position.x > 190) c.position.x = -190;
  }

  // smooth day/night transition
  if (state.nightT !== state.nightTarget) {
    const step = dt * 0.9;
    state.nightT += Math.sign(state.nightTarget - state.nightT) * Math.min(step, Math.abs(state.nightTarget - state.nightT));
    applyNight(state.nightT);
  }

  composer.render();
}

/* ---------------- GRAPHICS QUALITY TOGGLE ---------------- */
let hiQuality = true;
function toggleQuality() {
  hiQuality = !hiQuality;
  bloomPass.enabled = hiQuality;
  const pr = hiQuality ? Math.min(devicePixelRatio, 1.75) : 1;
  renderer.setPixelRatio(pr);
  composer.setPixelRatio(pr);
  composer.setSize(innerWidth, innerHeight);
  const b = document.getElementById('btn-quality');
  b.classList.toggle('active', hiQuality);
  b.querySelector('b').textContent = hiQuality ? 'Cao' : 'Thấp';
  toast(hiQuality ? 'Đồ họa: Cao — bloom, sóng chi tiết' : 'Đồ họa: Thấp — máy mát hơn, pin trâu hơn');
}

/* ---------------- INIT ---------------- */
buildToolbar();
rebuildGhost();
seedTown();
applyNight(0);
animate();



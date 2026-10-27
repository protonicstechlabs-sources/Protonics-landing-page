// The homepage counter in 3D (HeroCounter.astro). Loaded on demand, after first paint; one canvas; it only renders
// while something moves (the switch, a drag), so an idle page costs nothing. Colours come from the theme tokens and
// the scene rebuilds when the theme changes.
import {
  BoxGeometry, CanvasTexture, Color, DirectionalLight, ExtrudeGeometry, Group, HemisphereLight, Mesh, MeshBasicMaterial,
  MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Scene, Shape, SRGBColorSpace, Vector3, WebGLRenderer,
} from 'three';
import type { ExampleNote } from '../lib/examples';

type Tokens = Record<'paper' | 'surface' | 'ink' | 'muted' | 'accent' | 'onAccent' | 'display' | 'body', string>;
const read = (el: HTMLElement): Tokens => {
  const s = getComputedStyle(el);
  const g = (n: string) => s.getPropertyValue(n).trim();
  return { paper: g('--paper'), surface: g('--surface'), ink: g('--ink'), muted: g('--muted'), accent: g('--accent'), onAccent: g('--on-accent'), display: g('--font-display'), body: g('--font') };
};

function roundedBox(w: number, h: number, d: number, r: number) {
  const s = new Shape(); const x = -w / 2, y = -h / 2;
  s.moveTo(x + r, y); s.lineTo(x + w - r, y); s.quadraticCurveTo(x + w, y, x + w, y + r); s.lineTo(x + w, y + h - r);
  s.quadraticCurveTo(x + w, y + h, x + w - r, y + h); s.lineTo(x + r, y + h); s.quadraticCurveTo(x, y + h, x, y + h - r);
  s.lineTo(x, y + r); s.quadraticCurveTo(x, y, x + r, y);
  const g = new ExtrudeGeometry(s, { depth: d, bevelEnabled: true, bevelThickness: d * 0.2, bevelSize: Math.min(r, d) * 0.4, bevelSegments: 2, curveSegments: 8 });
  g.translate(0, 0, -d / 2);
  return g;
}
function wrap(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxW: number, lh: number) {
  let line = '';
  for (const w of text.split(' ')) {
    const t = line ? `${line} ${w}` : w;
    if (ctx.measureText(t).width > maxW && line) { ctx.fillText(line, x, y); y += lh; line = w; } else line = t;
  }
  ctx.fillText(line, x, y);
}
function texture(w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  draw(c.getContext('2d')!);
  const t = new CanvasTexture(c); t.colorSpace = SRGBColorSpace; t.anisotropy = 4;
  return t;
}
const ease = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

export async function mountCounter(host: HTMLElement, all: ExampleNote[]) {
  await document.fonts.ready;
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  host.append(canvas);
  const small = host.clientWidth < 520;
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, small ? 1.25 : 1.75));
  renderer.outputColorSpace = SRGBColorSpace;
  const camera = new PerspectiveCamera(32, 1, 0.1, 100);
  camera.position.set(0, 7.4, small ? 6.6 : 5.0);
  camera.lookAt(0, 0, 0.3);

  let scene = new Scene();
  let rig = new Group();
  let notes: { m: Mesh; before: { p: Vector3; ry: number }; after: Vector3 }[] = [];
  let screenTex: CanvasTexture[] = [];
  let screen: Mesh | null = null;
  const list = small ? all.slice(0, 7) : all;

  const build = () => {
    const v = read(host);
    // A theme change rebuilds everything; free the old scene's GPU memory first.
    scene.traverse((o) => {
      if (!(o instanceof Mesh)) return;
      o.geometry.dispose();
      for (const m of [o.material].flat() as (MeshStandardMaterial | MeshBasicMaterial)[]) { m.map?.dispose(); m.dispose(); }
    });
    screenTex.forEach((x) => x.dispose());
    scene = new Scene();
    scene.add(new HemisphereLight(0xffffff, 0x8a8078, 2.3));
    const key = new DirectionalLight(0xffffff, 2.2); key.position.set(3, 8, 4); scene.add(key);
    rig = new Group(); scene.add(rig);
    const plain = new MeshStandardMaterial({ color: new Color(v.paper), roughness: 0.85 });
    notes = list.map((n, i) => {
      const face = texture(512, 320, (ctx) => {
        ctx.fillStyle = n.forYou ? v.accent : v.paper; ctx.fillRect(0, 0, 512, 320);
        ctx.strokeStyle = v.ink; ctx.lineWidth = 8; ctx.strokeRect(4, 4, 504, 312);
        ctx.fillStyle = n.forYou ? v.onAccent : v.ink; ctx.font = `600 42px ${v.body}`;
        wrap(ctx, n.text, 32, 80, 450, 50);
      });
      const m = new Mesh(new BoxGeometry(1.4, 0.03, 0.88), [plain, plain, new MeshStandardMaterial({ map: face, roughness: 0.85 }), plain, plain, plain]);
      rig.add(m);
      const r = (k: number) => (Math.sin(i * 12.9898 + k) * 43758.5453) % 1; // fixed scatter, same every visit
      const before = { p: new Vector3(r(1) * 2.9, 0.02 + i * 0.012, r(2) * 1.9), ry: r(3) * 1.2 };
      const k = list.slice(0, i).filter((x) => x.forYou === n.forYou).length;
      const after = new Vector3(n.forYou ? 1.75 : -1.75, 0.02 + k * 0.05, n.forYou ? 0.5 : 0.2);
      return { m, before, after };
    });
    const phone = new Mesh(roundedBox(1.3, 2.6, 0.12, 0.2), new MeshStandardMaterial({ color: new Color(v.ink), roughness: 0.35 }));
    phone.rotation.x = -Math.PI / 2; phone.position.set(0, 0.07, 0.3); rig.add(phone);
    const yours = list.filter((n) => n.forYou).length;
    const face = (after: boolean) => texture(512, 1024, (ctx) => {
      ctx.fillStyle = v.paper; ctx.fillRect(0, 0, 512, 1024);
      ctx.fillStyle = v.ink; ctx.font = `600 76px ${v.display}`;
      wrap(ctx, after ? 'All answered' : 'Unanswered messages', 40, 160, 430, 84);
      ctx.fillStyle = after ? v.accent : v.muted; ctx.font = `600 46px ${v.body}`;
      wrap(ctx, after ? `${yours} need you` : 'Waiting since 6 pm', 40, 420, 430, 56);
    });
    screenTex = [face(false), face(true)];
    screen = new Mesh(new PlaneGeometry(1.18, 2.36), new MeshBasicMaterial({ map: screenTex[target] }));
    screen.rotation.x = -Math.PI / 2; screen.position.set(0, 0.2, 0.3); rig.add(screen);
  };

  // State: t runs 0 → 1 (before → after); drag tilts the counter and eases back.
  let t = 0, target = 0, rx = 0, ry = 0, dragging = false, sx = 0, sy = 0, running = false, visible = true;
  const fit = () => {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
  };
  const place = () => {
    const e = ease(t);
    notes.forEach(({ m, before, after }, i) => {
      const d = Math.min(1, Math.max(0, e * 1.6 - i * 0.06));
      m.position.lerpVectors(before.p, after, d);
      m.rotation.y = before.ry * (1 - d);
    });
    rig.rotation.set(rx, ry, 0);
  };
  const frame = () => {
    if (!visible || document.hidden) { running = false; return; }
    const step = 1 / 60 / 1.1;
    t += Math.sign(target - t) * Math.min(Math.abs(target - t), step);
    if (!dragging) { rx *= 0.88; ry *= 0.88; if (Math.abs(rx) < 1e-3) rx = 0; if (Math.abs(ry) < 1e-3) ry = 0; }
    place();
    renderer.render(scene, camera);
    running = t !== target || dragging || rx !== 0 || ry !== 0;
    if (running) requestAnimationFrame(frame);
  };
  const wake = () => { if (!running) { running = true; requestAnimationFrame(frame); } };

  canvas.addEventListener('pointerdown', (e) => { dragging = true; sx = e.clientX; sy = e.clientY; canvas.setPointerCapture(e.pointerId); wake(); });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    ry = Math.max(-0.6, Math.min(0.6, (e.clientX - sx) / 300));
    rx = Math.max(-0.25, Math.min(0.25, (e.clientY - sy) / 600));
  });
  const end = () => { dragging = false; wake(); };
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((n) => canvas.addEventListener(n, end));
  new ResizeObserver(() => { fit(); renderer.render(scene, camera); }).observe(canvas);
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) wake(); }).observe(host);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
  addEventListener('themechange', () => { build(); place(); renderer.render(scene, camera); });

  // The first build and shader compile are the only heavy work: split from the page's own tasks and compiled
  // off the main thread where the browser allows (KHR_parallel_shader_compile).
  await new Promise((r) => setTimeout(r));
  build();
  await new Promise((r) => setTimeout(r));
  fit(); place();
  await renderer.compileAsync(scene, camera);
  renderer.render(scene, camera);
  return {
    set(s: number) {
      target = s;
      if (screen) { const m = screen.material as MeshBasicMaterial; m.map = screenTex[s]; m.needsUpdate = true; }
      wake();
    },
  };
}

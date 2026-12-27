import { useEffect, useRef, useState } from 'react';
import { useMotion } from '../../hooks/useMotion';
import { HorizonArtwork } from './HorizonArtwork';
import { MotionToggle } from './MotionToggle';

// Schwarzschild light paths are integrated once and sampled at disk-plane
// crossings. Appearance (temperature palette/turbulence/exposure) is art-directed.
const fragmentShader = `
precision highp float;
varying vec2 vUv;
uniform float phase;
uniform float aspect;
uniform sampler2D rayTable;
const float PI = 3.141592653589793;
const vec2 TABLE_SIZE = vec2(1024., 512.);

// Manual bilinear interpolation works without float-linear-filter extensions.
float inverseRadius(float b, float phi) {
  float critical = sqrt(27.);
  float coordinate = b < critical
    ? .4 * (1. - sqrt(max(0., 1. - b / critical)))
    : .4 + .6 * sqrt(max(0., (b - critical) / (32. - critical)));
  vec2 index = clamp(vec2(coordinate, phi / (3. * PI)), 0., 1.) * (TABLE_SIZE - 1.);
  vec2 base = floor(index), f = fract(index);
  vec2 uv = (base + .5) / TABLE_SIZE;
  vec2 d = 1. / TABLE_SIZE;
  float a = texture2D(rayTable, uv).r;
  float c = texture2D(rayTable, uv + vec2(0., d.y)).r;
  float e = texture2D(rayTable, uv + vec2(d.x, 0.)).r;
  float g = texture2D(rayTable, uv + d).r;
  return mix(mix(a, e, f.x), mix(c, g, f.x), f.y);
}

vec3 diskLight(float radius, float azimuth, float angularMomentum) {
  // Thin disk outside the Schwarzschild ISCO (6M), smoothly tapering at 18M.
  float edge = smoothstep(6., 6.6, radius) * (1. - smoothstep(15., 18., radius));
  float omega = pow(radius, -1.5);
  // Circular emitter redshift: gravitational + transverse + longitudinal Doppler.
  float shift = sqrt(max(.01, 1. - 3. / radius)) / max(.3, 1. + omega * angularMomentum);
  float temperature = pow(6. / radius, .75) * pow(max(.001, 1. - sqrt(6. / radius)), .25);
  float observedTemperature = temperature * shift;
  vec3 warm = mix(vec3(.62, .11, .018), vec3(1., .49, .14), smoothstep(.13, .32, observedTemperature));
  warm = mix(warm, vec3(1., .89, .64), smoothstep(.32, .53, observedTemperature));
  // Differential orbital motion; integer frequency bands keep the loop seamless.
  float rate = floor(38. * pow(6. / radius, 1.5) + .5);
  float flow = azimuth - phase * rate;
  float bands = .78 + .10 * sin(radius * 6. + sin(flow * 3.) * 1.5)
                        + .05 * sin(radius * 19. - flow * 6.)
                        + .025 * sin(radius * 43. + flow * 11.);
  float brightness = 2.8 * pow(shift, 3.) * pow(7. / radius, 1.6);
  return warm * edge * bands * brightness;
}

void main() {
  vec2 p = (vUv - .5) * vec2(aspect, 1.) * 39.;
  // A steady, nearly edge-on plane: the disk flows, the horizon does not wobble.
  float roll = -.065;
  p = mat2(cos(roll), -sin(roll), sin(roll), cos(roll)) * p;
  float impact = length(p);
  if (impact > 28.) { gl_FragColor = vec4(0.); return; }
  vec2 direction = p / max(impact, .001);
  float inclination = 1.43; // 82 degrees from the disk normal.
  vec3 eye = vec3(0., cos(inclination), sin(inclination));
  vec3 tangent = vec3(direction.x, direction.y * sin(inclination), -direction.y * cos(inclination));
  float firstCrossing = atan(-eye.y, tangent.y) + PI;
  vec3 radiance = vec3(0.);
  float coverage = 0.;
  // Up to three ordered disk intersections: direct, secondary, tertiary images.
  // An opaque foreground disk blocks farther images along the same ray.
  for (int imageIndex = 0; imageIndex < 3; imageIndex++) {
    float phi = firstCrossing + float(imageIndex) * PI;
    float u = inverseRadius(impact, phi);
    float radius = 1. / max(u, .00001);
    if (radius > 6. && radius < 18. && coverage < .99) {
      vec3 position = eye * cos(phi) + tangent * sin(phi);
      float azimuth = atan(position.z, position.x);
      float edge = smoothstep(6., 6.25, radius) * (1. - smoothstep(17.5, 18., radius));
      radiance += (1. - coverage) * diskLight(radius, azimuth, p.x * sin(inclination));
      coverage += (1. - coverage) * edge;
    }
  }
  // Modest optical halo. The photon/lensing arcs themselves come from traced rays.
  float glow = exp(-abs(impact - 5.25) * 2.3) * .075;
  glow *= smoothstep(4.95, 5.2, impact);
  radiance += vec3(1., .47, .15) * glow;
  vec3 color = 1. - exp(-radiance * 1.4);
  color = pow(color, vec3(.82));
  float alpha = clamp(max(max(color.r, color.g), color.b) * 1.8, 0., 1.);
  if (impact < 5.19615) alpha = 1.;
  // The shadow is photon capture, not a painted glowing event-horizon surface.
  gl_FragColor = vec4(color, alpha);
}`;

// The host owns one disposable scene. Rendering is optional and must never
// interfere with registration, including when setup fails halfway through.
function attachScene(element: HTMLDivElement, onFailure: () => void) {
  const resources: Array<() => void> = [];
  let disposed = false;
  let loading = false;
  let visible = false;
  let pageHidden = false;
  let playing = false;
  let update: ((size: DOMRect | null) => void) | undefined;

  function dispose() {
    if (disposed) return;
    disposed = true;
    playing = false;
    for (const release of resources.reverse()) {
      try { release(); } catch { /* Continue releasing independent resources. */ }
    }
    resources.length = 0;
    delete element.dataset.renderer;
    delete element.dataset.playback;
  }

  function fail() {
    if (disposed) return;
    dispose();
    onFailure();
  }

  function activeSize() {
    if (disposed || !visible || pageHidden || document.hidden) return null;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? rect : null;
  }

  async function initialize() {
    loading = true;
    try {
      const [THREE, { animate }, geodesics] = await Promise.all([
        import('three'), import('animejs'), import('./schwarzschild'),
      ]);
      // Visibility, user preferences or the route may change during the import.
      if (!activeSize()) return;
      const renderer = new THREE.WebGLRenderer({
        alpha: true, antialias: false, powerPreference: 'low-power', preserveDrawingBuffer: false,
      });
      resources.push(() => renderer.forceContextLoss(), () => renderer.dispose());
      const canvas = renderer.domElement;
      const lost = (event: Event) => { event.preventDefault(); fail(); };
      canvas.addEventListener('webglcontextlost', lost);
      resources.push(() => canvas.removeEventListener('webglcontextlost', lost));
      canvas.setAttribute('aria-hidden', 'true');
      renderer.setPixelRatio(1);
      // Shader compilation can otherwise fail silently and hide the poster.
      if (renderer.debug) renderer.debug.onShaderError = () => { throw new Error('Scene unavailable'); };
      const lookup = new THREE.DataTexture(geodesics.getRayTable(), geodesics.RAY_TABLE_WIDTH,
        geodesics.RAY_TABLE_HEIGHT, THREE.RedFormat, THREE.FloatType);
      resources.push(() => lookup.dispose());
      lookup.minFilter = THREE.NearestFilter;
      lookup.magFilter = THREE.NearestFilter;
      lookup.generateMipmaps = false;
      lookup.needsUpdate = true;
      const scene = new THREE.Scene();
      const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 2);
      camera.position.z = 1;
      const geometry = new THREE.PlaneGeometry(2, 2);
      resources.push(() => geometry.dispose());
      const material = new THREE.ShaderMaterial({
        uniforms: { phase: { value: 0 }, aspect: { value: 1 }, rayTable: { value: lookup } },
        vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0., 1.); }',
        fragmentShader, transparent: true, depthTest: false, depthWrite: false,
      });
      resources.push(() => material.dispose());
      scene.add(new THREE.Mesh(geometry, material));
      const state = { phase: 0 };
      const render = () => {
        if (disposed || !playing || !visible || pageHidden || document.hidden) return;
        try {
          material.uniforms.phase.value = state.phase;
          renderer.render(scene, camera);
        } catch { fail(); }
      };
      // Anime.js owns the only frame loop. No React updates on frames.
      const animation = animate(state, {
        phase: Math.PI * 2, duration: 120000, ease: 'linear', loop: true,
        frameRate: 30, autoplay: false, onUpdate: render,
      });
      resources.push(() => animation.revert());
      update = size => {
        if (!size) {
          playing = false;
          animation.pause();
          element.dataset.playback = 'paused';
          return;
        }
        const { width, height } = size;
        // Apply DPR once, before capping the physical buffer on both axes.
        const scale = Math.min(window.devicePixelRatio || 1, 1.5, 900 / width, 700 / height);
        renderer.setSize(Math.max(1, Math.floor(width * scale)), Math.max(1, Math.floor(height * scale)), false);
        material.uniforms.aspect.value = width / height;
        playing = true;
        render();
        if (disposed) return;
        if (!canvas.parentNode) {
          element.appendChild(canvas);
          resources.push(() => canvas.remove());
        }
        element.dataset.renderer = 'webgl';
        element.dataset.playback = 'playing';
        animation.resume();
      };
      update(activeSize());
    } catch { fail(); }
    finally { loading = false; }
  }

  function refresh() {
    if (disposed) return;
    try {
      const size = activeSize();
      if (update) update(size);
      else if (size && !loading) void initialize();
    } catch { fail(); }
  }

  try {
    const intersection = new IntersectionObserver(([entry]) => {
      visible = !!entry?.isIntersecting;
      refresh();
    });
    resources.push(() => intersection.disconnect());
    intersection.observe(element);
    const resize = new ResizeObserver(refresh);
    resources.push(() => resize.disconnect());
    resize.observe(element);
    const hide = () => { pageHidden = true; refresh(); };
    const show = () => { pageHidden = false; refresh(); };
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    document.addEventListener('visibilitychange', refresh);
    resources.push(
      () => document.removeEventListener('visibilitychange', refresh),
      () => window.removeEventListener('pageshow', show),
      () => window.removeEventListener('pagehide', hide),
    );
  } catch { fail(); }
  return dispose;
}

export function BlackHoleScene({ className = '' }: { className?: string }) {
  const host = useRef<HTMLDivElement>(null);
  const { paused, reduced, toggle } = useMotion();
  // Opt in per visit. An existing preference for motion never auto-starts WebGL.
  const [requested, setRequested] = useState(false);
  const [failed, setFailed] = useState(false);
  const supported = typeof IntersectionObserver === 'function' && typeof ResizeObserver === 'function';

  useEffect(() => {
    if (!host.current || !supported || !requested || paused || failed) return;
    return attachScene(host.current, () => setFailed(true));
  }, [requested, paused, failed, supported]);

  function changePlayback() {
    if (reduced) return;
    if (paused || requested) toggle();
    setRequested(paused || !requested);
  }

  return <div className={`cz-blackhole-scene ${className}`}>
    <div ref={host} className="cz-blackhole-art" aria-hidden="true">
      <div className="cz-blackhole-fallback"><HorizonArtwork surface="register" /></div>
    </div>
    <div className="cz-scene-controls">
      {failed || !supported ? <span role="status">Still view · WebGL unavailable</span>
        : <MotionToggle requested={requested} paused={paused} reduced={reduced} onToggle={changePlayback} />}
    </div>
  </div>;
}

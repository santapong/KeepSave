import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlackHoleScene } from './BlackHoleScene';

const mocks = vi.hoisted(() => ({
  render: vi.fn(), size: vi.fn(), pixelRatio: vi.fn(), dispose: vi.fn(), release: vi.fn(), materialDispose: vi.fn(), geometryDispose: vi.fn(), textureDispose: vi.fn(),
  pause: vi.fn(), resume: vi.fn(), revert: vi.fn(), animate: vi.fn(), fail: false,
}));
vi.mock('animejs', () => ({ animate: mocks.animate }));
vi.mock('three', () => ({
  WebGLRenderer: class {
    domElement = document.createElement('canvas');
    constructor() { if (mocks.fail) throw new Error('WebGL unavailable'); }
    setPixelRatio = mocks.pixelRatio; setSize = mocks.size;
    render = mocks.render; dispose = mocks.dispose; forceContextLoss = mocks.release;
  },
  DataTexture: class { dispose = mocks.textureDispose; },
  RedFormat: 1028, FloatType: 1015, NearestFilter: 1003,
  Scene: class { add() {} },
  OrthographicCamera: class { position = { z: 0 }; },
  PlaneGeometry: class { dispose = mocks.geometryDispose; },
  ShaderMaterial: class { uniforms = { phase: { value: 0 }, aspect: { value: 1 } }; dispose = mocks.materialDispose; },
  Mesh: class {},
}));
let intersect: (entries: Partial<IntersectionObserverEntry>[]) => void;
let reduce = false;
let resize: () => void;
let width = 600, height = 320;
let hidden = false;
const preference = new EventTarget();
const observerDisconnect = vi.fn();
beforeEach(() => {
  vi.clearAllMocks(); mocks.fail = false; reduce = false;
  hidden = false; width = 600; height = 320;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width, height } as DOMRect));
  localStorage.clear(); delete document.documentElement.dataset.motion;
  mocks.animate.mockReturnValue({ pause: mocks.pause, resume: mocks.resume, revert: mocks.revert });
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('reduced-motion') && reduce,
    addEventListener: preference.addEventListener.bind(preference),
    removeEventListener: preference.removeEventListener.bind(preference),
  }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof intersect) { intersect = callback; }
    observe() {} disconnect = observerDisconnect;
  });
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: typeof resize) { resize = callback; }
    observe() {} disconnect() {}
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); delete document.documentElement.dataset.motion; });
function play() {
  fireEvent.click(screen.getByRole('button', { name: /^(Play|Resume) animation$/ }));
}
function visibilityChange(value: boolean) {
  hidden = value;
  fireEvent(document, new Event('visibilitychange'));
}
async function show() {
  play();
  act(() => intersect([{ isIntersecting: true, boundingClientRect: { width: 600 } as DOMRectReadOnly }]));
  await waitFor(() => expect(document.querySelector('canvas')).not.toBeNull());
}

describe('Black hole resource lifecycle', () => {
  it('loads only when visible, pauses offscreen, and releases GPU resources on unmount', async () => {
    const { unmount } = render(<BlackHoleScene />);
    expect(mocks.animate).not.toHaveBeenCalled();
    await show();
    expect(mocks.animate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ frameRate: 30, autoplay: false }));
    expect(mocks.resume).toHaveBeenCalled();
    act(() => intersect([{ isIntersecting: false, boundingClientRect: { width: 600 } as DOMRectReadOnly }]));
    expect(mocks.pause).toHaveBeenCalled();
    unmount();
    expect(mocks.revert).toHaveBeenCalledTimes(1);
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.geometryDispose).toHaveBeenCalledTimes(1);
    expect(mocks.materialDispose).toHaveBeenCalledTimes(1);
    expect(mocks.textureDispose).toHaveBeenCalledTimes(1);
    expect(observerDisconnect).toHaveBeenCalled();
  });
  it('never initializes WebGL for reduced motion', () => {
    reduce = true;
    render(<BlackHoleScene />);
    expect(screen.getByRole('button', { name: /system preference/i })).toBeDisabled();
    expect(mocks.animate).not.toHaveBeenCalled();
    expect(document.querySelector('canvas')).toBeNull();
  });
  it('persists explicit pause and removes the renderer', async () => {
    render(<BlackHoleScene />); await show();
    fireEvent.click(screen.getByRole('button', { name: 'Pause animation' }));
    expect(document.querySelector('canvas')).toBeNull();
    expect(localStorage.getItem('keepsave_motion')).toBe('off');
    expect(mocks.revert).toHaveBeenCalledTimes(1);
    const resume = screen.getByRole('button', { name: 'Resume animation' });
    expect(resume).not.toHaveAttribute('aria-pressed');
    expect(resume).toBeEnabled();
  });
  it('keeps the fallback usable when WebGL creation fails', async () => {
    mocks.fail = true;
    render(<BlackHoleScene />); play();
    act(() => intersect([{ isIntersecting: true, boundingClientRect: { width: 600 } as DOMRectReadOnly }]));
    expect(await screen.findByText(/WebGL unavailable/)).toBeInTheDocument();
    expect(document.querySelector('canvas')).toBeNull();
  });
  it('stops and disposes a lost WebGL context', async () => {
    render(<BlackHoleScene />); await show();
    fireEvent(document.querySelector('canvas')!, new Event('webglcontextlost', { cancelable: true }));
    expect(await screen.findByText(/WebGL unavailable/)).toBeInTheDocument();
    expect(mocks.revert).toHaveBeenCalledTimes(1);
    expect(document.querySelector('canvas')).toBeNull();
  });
  it('shows a local decorative poster until play is explicitly requested on each visit', async () => {
    localStorage.setItem('keepsave_motion', 'on');
    const { container } = render(<BlackHoleScene />);
    const poster = container.querySelector('.cz-blackhole-fallback img');
    expect(poster).toHaveAttribute('src', '/images/gargantua-horizon.webp');
    expect(poster).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(poster?.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Play animation' })).toHaveAttribute('type', 'button');
    expect(mocks.animate).not.toHaveBeenCalled();
    expect(container.querySelector('canvas')).toBeNull();
    fireEvent.error(poster!);
    expect(container.querySelector('.cz-eh')).not.toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });
  it('does not attempt playback without the visibility and resize observers', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    render(<BlackHoleScene />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText(/Still view/)).toBeInTheDocument();
    expect(mocks.animate).not.toHaveBeenCalled();
  });
  it('bounds the physical pixel buffer and never renders zero areas or hidden documents', async () => {
    vi.stubGlobal('devicePixelRatio', 4);
    width = 2400; height = 1200;
    render(<BlackHoleScene />); await show();
    expect(mocks.pixelRatio).toHaveBeenCalledWith(1);
    expect(mocks.size).toHaveBeenCalledWith(900, 450, false);
    const draw = mocks.animate.mock.calls[0][1].onUpdate;
    visibilityChange(true);
    mocks.render.mockClear();
    act(() => { resize(); draw(); });
    expect(mocks.render).not.toHaveBeenCalled();
    width = 0;
    visibilityChange(false);
    act(() => { resize(); draw(); });
    expect(mocks.render).not.toHaveBeenCalled();
    width = 600; height = 1400;
    act(() => resize());
    expect(mocks.size).toHaveBeenLastCalledWith(300, 700, false);
    expect(mocks.render).toHaveBeenCalled();
    expect(mocks.animate).toHaveBeenCalledTimes(1);
  });
  it('rechecks visibility after asynchronous imports and avoids duplicate renderers', async () => {
    render(<BlackHoleScene />); play();
    await act(async () => {
      intersect([{ isIntersecting: true }]);
      intersect([{ isIntersecting: false }]);
      await vi.dynamicImportSettled();
    });
    expect(mocks.pixelRatio).not.toHaveBeenCalled();
    expect(mocks.animate).not.toHaveBeenCalled();
    act(() => { intersect([{ isIntersecting: true }]); intersect([{ isIntersecting: true }]); });
    await waitFor(() => expect(document.querySelectorAll('canvas')).toHaveLength(1));
    expect(mocks.animate).toHaveBeenCalledTimes(1);
  });
  it('releases partially allocated resources even if animation setup throws', async () => {
    mocks.animate.mockImplementationOnce(() => { throw new Error('initialization failed'); });
    render(<BlackHoleScene />); play();
    act(() => intersect([{ isIntersecting: true }]));
    expect(await screen.findByText(/WebGL unavailable/)).toBeInTheDocument();
    for (const dispose of [mocks.dispose, mocks.release, mocks.textureDispose, mocks.materialDispose, mocks.geometryDispose]) {
      expect(dispose).toHaveBeenCalledTimes(1);
    }
    expect(document.querySelector('canvas')).toBeNull();
  });
  it('restores the poster on a frame error and ignores late callbacks after disposal', async () => {
    render(<BlackHoleScene />); await show();
    const draw = mocks.animate.mock.calls[0][1].onUpdate;
    mocks.render.mockImplementationOnce(() => { throw new Error('context lost'); });
    act(() => { draw(); resize(); draw(); });
    expect(await screen.findByText(/WebGL unavailable/)).toBeInTheDocument();
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-renderer="webgl"]')).toBeNull();
    expect(document.querySelector('.cz-blackhole-fallback img')).not.toBeNull();
  });
  it('honors changes to OS motion settings even during an explicit pause', () => {
    localStorage.setItem('keepsave_motion', 'off');
    render(<BlackHoleScene />);
    expect(screen.getByRole('button', { name: 'Resume animation' })).toBeEnabled();
    reduce = true;
    act(() => { preference.dispatchEvent(new Event('change')); });
    expect(screen.getByRole('button', { name: /system preference/i })).toBeDisabled();
    expect(localStorage.getItem('keepsave_motion')).toBe('off');
  });
  it('syncs cross-tab pauses and releases the scene with storage blocked', async () => {
    render(<BlackHoleScene />); await show();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage blocked'); });
    fireEvent(window, new StorageEvent('storage', { key: 'keepsave_motion', newValue: 'off' }));
    expect(document.documentElement.dataset.motion).toBe('off');
    expect(document.querySelector('canvas')).toBeNull();
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Pause animation' }));
    expect(document.documentElement.dataset.motion).toBe('off');
    expect(document.querySelector('canvas')).toBeNull();
  });
});

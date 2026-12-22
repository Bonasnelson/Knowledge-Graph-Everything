import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';

// The desktop build and the web build differ only in what sits behind the screens.
async function start() {
  const { backend, platform } = __DESKTOP__
    ? { backend: (await import('./backend/desktop.js')).createDesktopBackend(), platform: (await import('./platform/desktop.js')).desktopPlatform }
    : { backend: (await import('./backend/web.js')).createWebBackend(), platform: (await import('./platform/web.js')).webPlatform };
  mount(App, { target: document.getElementById('app')!, props: { backend, platform } });
}
void start();

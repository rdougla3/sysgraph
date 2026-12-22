import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { App } from './App.js';

const themeParam = new URLSearchParams(window.location.search).get('theme');
if (themeParam === 'dark' || themeParam === 'light') {
  document.documentElement.dataset.theme = themeParam;
}

const root = createRoot(document.getElementById('root')!);

async function start() {
  if (import.meta.env.MODE === 'snapshot') {
    document.documentElement.dataset.snapshot = 'true';
    const name = new URLSearchParams(location.search).get('snapshot');
    if (!name || !/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid snapshot');
    const response = await fetch(`./${name}.json`);
    if (!response.ok) throw new Error('Missing snapshot');
    const snapshot = await response.json();
    const tour = new URLSearchParams(location.search).get('tour');
    let showTour = tour === 'start' || tour === 'auto';
    try {
      const key = 'sysgraph-spotlight-tour-v1';
      if (tour === 'auto' && localStorage.getItem(key)) showTour = false;
      if (showTour) localStorage.setItem(key, 'seen');
    } catch { /* Storage is optional for the tour. */ }
    root.render(<App snapshot={snapshot} showTour={showTour} />);
    return;
  }
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start().catch(() => root.render(<p>Unable to load this architecture snapshot.</p>));

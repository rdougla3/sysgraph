import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { App } from './App.js';

const themeParam = new URLSearchParams(window.location.search).get('theme');
if (themeParam === 'dark' || themeParam === 'light') {
  document.documentElement.dataset.theme = themeParam;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

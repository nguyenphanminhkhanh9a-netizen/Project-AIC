import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { OverlayApp } from './OverlayApp';
import './styles/tokens.css';
import './styles/global.css';

const windowRole = new URLSearchParams(window.location.search).get('window');
const isOverlayWindow = windowRole === 'overlay';

if (isOverlayWindow) {
  document.documentElement.classList.add('overlay-mode');
  document.body.classList.add('overlay-mode');
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isOverlayWindow ? <OverlayApp /> : <App />}
  </React.StrictMode>,
);

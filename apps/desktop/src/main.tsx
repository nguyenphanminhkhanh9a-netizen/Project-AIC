import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { OverlayApp } from './OverlayApp';
import { OverlayDismissApp } from './OverlayDismissApp';
import './styles/tokens.css';
import './styles/global.css';
import './styles/blue-hour.css';
import './styles/blue-hour-chat.css';
import './styles/blue-hour-pages.css';
import './styles/blue-hour-settings.css';
import './styles/blue-hour-stage-shell.css';

const windowRole = new URLSearchParams(window.location.search).get('window');
const isOverlayWindow = windowRole === 'overlay';
const isOverlayDismissWindow = windowRole === 'overlay-dismiss';

if (isOverlayWindow || isOverlayDismissWindow) {
  document.documentElement.classList.add('overlay-mode');
  document.body.classList.add('overlay-mode');
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isOverlayDismissWindow ? (
      <OverlayDismissApp />
    ) : isOverlayWindow ? (
      <OverlayApp />
    ) : (
      <App />
    )}
  </React.StrictMode>,
);

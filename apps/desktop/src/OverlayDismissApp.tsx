import React, { useEffect, useState } from 'react';
import { listenOverlayDismissHover } from './lib/tauriBridge';

export const OverlayDismissApp: React.FC = () => {
  const [hovered, setHovered] = useState(false);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listenOverlayDismissHover((nextHovered) => {
      setHovered(nextHovered);
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      unlisten?.();
    };
  }, []);

  return (
    <div
      className="overlay-dismiss-root"
      role="status"
      aria-live="polite"
      aria-label={hovered ? 'Thả để ẩn Sticker Overlay' : 'Kéo xuống đây để ẩn Sticker'}
    >
      <div className={`overlay-dismiss-circle ${hovered ? 'overlay-dismiss-circle--hovered' : ''}`}>
        <span className="overlay-dismiss-x" aria-hidden="true">
          ✕
        </span>
      </div>
      {hovered && <span className="overlay-dismiss-label">Thả để ẩn</span>}
    </div>
  );
};

export default OverlayDismissApp;

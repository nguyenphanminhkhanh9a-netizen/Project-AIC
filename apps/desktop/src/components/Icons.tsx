import React from 'react';

export interface IconProps {
  size?: number;
  className?: string;
}

const baseSvgProps = (size: number, className?: string) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.75,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  className,
  'aria-hidden': true as const,
});

export const IconSpark: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2L12 3z" />
  </svg>
);

export const IconStage: React.FC<IconProps> = ({ size = 18, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <rect x="3" y="4" width="18" height="13" rx="2" />
    <path d="M8 21h8" />
    <path d="M12 17v4" />
  </svg>
);

export const IconMemory: React.FC<IconProps> = ({ size = 18, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <rect x="4" y="3" width="16" height="18" rx="2" />
    <path d="M8 7h8" />
    <path d="M8 11h8" />
    <path d="M8 15h5" />
  </svg>
);

export const IconUser: React.FC<IconProps> = ({ size = 18, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
    <circle cx="12" cy="7" r="4" />
  </svg>
);

export const IconSettings: React.FC<IconProps> = ({ size = 18, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </svg>
);

export const IconSticker: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M15 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9z" />
    <path d="M15 3v4a2 2 0 0 0 2 2h4" />
  </svg>
);

export const IconArrowLeft: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M19 12H5" />
    <path d="m12 19-7-7 7-7" />
  </svg>
);

export const IconArrowRight: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M5 12h14" />
    <path d="m12 5 7 7-7 7" />
  </svg>
);

export const IconCpu: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <rect x="4" y="4" width="16" height="16" rx="2" />
    <rect x="9" y="9" width="6" height="6" />
    <path d="M15 2v2" />
    <path d="M15 20v2" />
    <path d="M2 15h2" />
    <path d="M2 9h2" />
    <path d="M20 15h2" />
    <path d="M20 9h2" />
    <path d="M9 2v2" />
    <path d="M9 20v2" />
  </svg>
);

export const IconMic: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
    <path d="M12 19v3" />
  </svg>
);

export const IconLayers: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <polygon points="12 2 2 7 12 12 22 7 12 2" />
    <polyline points="2 12 12 17 22 12" />
    <polyline points="2 17 12 22 22 17" />
  </svg>
);

export const IconBell: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
    <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
  </svg>
);

export const IconShield: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
  </svg>
);

export const IconCheck: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <polyline points="20 6 9 17 4 12" />
  </svg>
);

export const IconSliders: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <line x1="4" y1="21" x2="4" y2="14" />
    <line x1="4" y1="10" x2="4" y2="3" />
    <line x1="12" y1="21" x2="12" y2="12" />
    <line x1="12" y1="8" x2="12" y2="3" />
    <line x1="20" y1="21" x2="20" y2="16" />
    <line x1="20" y1="12" x2="20" y2="3" />
    <line x1="2" y1="14" x2="6" y2="14" />
    <line x1="10" y1="8" x2="14" y2="8" />
    <line x1="18" y1="16" x2="22" y2="16" />
  </svg>
);

export const IconChevronDown: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <polyline points="6 9 12 15 18 9" />
  </svg>
);

export const IconChevronUp: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <polyline points="18 15 12 9 6 15" />
  </svg>
);

export const IconVolumeOff: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
    <line x1="23" y1="9" x2="17" y2="15" />
    <line x1="17" y1="9" x2="23" y2="15" />
  </svg>
);

export const IconChevronRight: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <polyline points="9 18 15 12 9 6" />
  </svg>
);

export const IconExternalLink: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    <polyline points="15 3 21 3 21 9" />
    <line x1="10" y1="14" x2="21" y2="3" />
  </svg>
);

export const IconRefresh: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <polyline points="23 4 23 10 17 10" />
    <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
  </svg>
);

export const IconTrash: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M3 6h18" />
    <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
    <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
  </svg>
);

export const IconUndo: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M3 7v6h6" />
    <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
  </svg>
);

export const IconPin: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M12 17v5" />
    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
  </svg>
);

export const IconMouseLock: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <rect x="3" y="11" width="18" height="11" rx="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
);

export const IconClock: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <circle cx="12" cy="12" r="10" />
    <polyline points="12 6 12 12 16 14" />
  </svg>
);

export const IconX: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </svg>
);

export const IconAlert: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <circle cx="12" cy="12" r="10" />
    <line x1="12" y1="8" x2="12" y2="12" />
    <line x1="12" y1="16" x2="12.01" y2="16" />
  </svg>
);

export const IconUpload: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="17 8 12 3 7 8" />
    <line x1="12" y1="3" x2="12" y2="15" />
  </svg>
);

export const IconWand: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M15 4V2" />
    <path d="M15 16v-2" />
    <path d="M8 9h2" />
    <path d="M20 9h2" />
    <path d="M17.8 11.8 19 13" />
    <path d="M15 9h.01" />
    <path d="M17.8 6.2 19 5" />
    <path d="m3 21 9-9" />
    <path d="M12.2 6.2 11 5" />
  </svg>
);

export const IconDownload: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);

export const IconSearch: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <circle cx="11" cy="11" r="8" />
    <line x1="21" y1="21" x2="16.65" y2="16.65" />
  </svg>
);

export const IconLock: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
);

export const IconMusicNote: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M9 18V5l12-2v13" />
    <circle cx="6" cy="18" r="3" />
    <circle cx="18" cy="16" r="3" />
  </svg>
);

export const IconPlay: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <polygon points="6 3 20 12 6 21 6 3" />
  </svg>
);

export const IconPause: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <rect x="6" y="4" width="4" height="16" rx="1" />
    <rect x="14" y="4" width="4" height="16" rx="1" />
  </svg>
);

export const IconSkipBack: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <polygon points="19 4 9 12 19 20 19 4" />
    <line x1="5" y1="5" x2="5" y2="19" />
  </svg>
);

export const IconSkipForward: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <polygon points="5 4 15 12 5 20 5 4" />
    <line x1="19" y1="5" x2="19" y2="19" />
  </svg>
);

export const IconStop: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <rect x="5" y="5" width="14" height="14" rx="2" />
  </svg>
);

export const IconVolume: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
    <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
    <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
  </svg>
);

export const IconFolder: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
  </svg>
);

export const IconMenu: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)} strokeWidth={1.9}>
    <line x1="3" y1="6.5" x2="21" y2="6.5" />
    <line x1="3" y1="12" x2="21" y2="12" />
    <line x1="3" y1="17.5" x2="21" y2="17.5" />
  </svg>
);

export const IconMicOff: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <line x1="2" y1="2" x2="22" y2="22" />
    <path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" />
    <path d="M5 10v2a7 7 0 0 0 12 5" />
    <path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" />
    <path d="M9 9v3a3 3 0 0 0 5.12 2.12" />
    <line x1="12" y1="19" x2="12" y2="22" />
  </svg>
);

export const IconKeyboard: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <rect x="2" y="5" width="20" height="14" rx="2" />
    <line x1="6" y1="9" x2="6.01" y2="9" />
    <line x1="10" y1="9" x2="10.01" y2="9" />
    <line x1="14" y1="9" x2="14.01" y2="9" />
    <line x1="18" y1="9" x2="18.01" y2="9" />
    <line x1="6" y1="13" x2="6.01" y2="13" />
    <line x1="18" y1="13" x2="18.01" y2="13" />
    <line x1="8" y1="15" x2="16" y2="15" />
  </svg>
);

export const IconChatBubble: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  </svg>
);

export const IconScene: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className)}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none" opacity="0.25" />
    <path d="M12 3v18" />
  </svg>
);

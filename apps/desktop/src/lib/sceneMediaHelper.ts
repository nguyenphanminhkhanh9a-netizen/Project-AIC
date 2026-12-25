export interface ExtractedVideoPosterMetadata {
  thumbnail: Blob | null;
  width: number | null;
  height: number | null;
  durationS: number | null;
}

const EMPTY_RESULT: ExtractedVideoPosterMetadata = {
  thumbnail: null,
  width: null,
  height: null,
  durationS: null,
};

const POSTER_WIDTH = 640;
const POSTER_HEIGHT = 360;
const EXTRACT_TIMEOUT_MS = 4000;

export async function extractVideoPosterMetadata(
  file: File,
): Promise<ExtractedVideoPosterMetadata> {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return EMPTY_RESULT;
  }

  let objectUrl: string | null = null;
  let video: HTMLVideoElement | null = null;
  let timerId: number | null = null;

  try {
    objectUrl = URL.createObjectURL(file);
    video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.src = objectUrl;

    const result = await new Promise<ExtractedVideoPosterMetadata>((resolve) => {
      let settled = false;
      const finish = (value: ExtractedVideoPosterMetadata) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timerId !== null) {
          window.clearTimeout(timerId);
          timerId = null;
        }
        resolve(value);
      };

      timerId = window.setTimeout(() => finish(EMPTY_RESULT), EXTRACT_TIMEOUT_MS);

      const currentVideo = video!;
      currentVideo.onerror = () => finish(EMPTY_RESULT);

      currentVideo.onloadedmetadata = () => {
        const width =
          Number.isFinite(currentVideo.videoWidth) && currentVideo.videoWidth > 0
            ? currentVideo.videoWidth
            : null;
        const height =
          Number.isFinite(currentVideo.videoHeight) && currentVideo.videoHeight > 0
            ? currentVideo.videoHeight
            : null;
        const durationS =
          Number.isFinite(currentVideo.duration) && currentVideo.duration > 0
            ? currentVideo.duration
            : null;
        const seekTime = durationS ? Math.min(0.25, durationS * 0.2) : 0;

        currentVideo.onseeked = () => {
          try {
            const canvas = document.createElement('canvas');
            canvas.width = POSTER_WIDTH;
            canvas.height = POSTER_HEIGHT;
            const ctx = canvas.getContext('2d');
            if (!ctx || !width || !height) {
              finish({ thumbnail: null, width, height, durationS });
              return;
            }
            // Cover crop 16:9
            const srcRatio = width / height;
            const dstRatio = POSTER_WIDTH / POSTER_HEIGHT;
            let sx = 0;
            let sy = 0;
            let sw = width;
            let sh = height;
            if (srcRatio > dstRatio) {
              sw = height * dstRatio;
              sx = (width - sw) / 2;
            } else {
              sh = width / dstRatio;
              sy = (height - sh) / 2;
            }
            ctx.drawImage(currentVideo, sx, sy, sw, sh, 0, 0, POSTER_WIDTH, POSTER_HEIGHT);
            canvas.toBlob(
              (blob) => {
                finish({
                  thumbnail: blob ?? null,
                  width,
                  height,
                  durationS,
                });
              },
              'image/jpeg',
              0.85,
            );
          } catch {
            finish({ thumbnail: null, width, height, durationS });
          }
        };

        try {
          currentVideo.currentTime = seekTime;
        } catch {
          finish({ thumbnail: null, width, height, durationS });
        }
      };
    });

    return result;
  } catch {
    return EMPTY_RESULT;
  } finally {
    if (timerId !== null) {
      window.clearTimeout(timerId);
    }
    if (video) {
      video.onerror = null;
      video.onloadedmetadata = null;
      video.onseeked = null;
      video.removeAttribute('src');
      try {
        video.load();
      } catch {
        // Ignore in JSDOM
      }
    }
    if (objectUrl && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

const BLUR_PASSES = 3;

/**
 * 在缩小后的封面上重复横向和纵向模糊，保留大色块的位置。
 * @param pixels - 方形封面的像素
 * @returns 模糊后的像素
 */
export const blurArtwork = (pixels: ImageData): ImageData => {
  const { data, width: size } = pixels;
  const radius = Math.round(size / 6);
  const span = radius * 2 + 1;
  const scratch = new Uint8ClampedArray(data.length);

  for (let pass = 0; pass < BLUR_PASSES; pass++) {
    for (const vertical of [false, true]) {
      const source = vertical ? scratch : data;
      const target = vertical ? data : scratch;
      const step = vertical ? size * 4 : 4;
      const lineStep = vertical ? 4 : size * 4;

      for (let line = 0; line < size; line++) {
        for (let channel = 0; channel < 4; channel++) {
          const start = line * lineStep + channel;
          let sum = source[start] * (radius + 1);
          for (let i = 1; i <= radius; i++) sum += source[start + i * step];

          for (let position = 0; position < size; position++) {
            target[start + position * step] = sum / span;
            const next = Math.min(size - 1, position + radius + 1);
            const previous = Math.max(0, position - radius);
            sum += source[start + next * step] - source[start + previous * step];
          }
        }
      }
    }
  }
  return pixels;
};

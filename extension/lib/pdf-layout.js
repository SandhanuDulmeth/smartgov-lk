const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

/** Convert PDF points, including page rotation and crop origin, to displayed page coordinates. */
export function pdfWidgetBox(rect, viewport) {
  if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) return null;
  const [x1, y1] = viewport.convertToViewportPoint(rect[0], rect[1]);
  const [x2, y2] = viewport.convertToViewportPoint(rect[2], rect[3]);
  const [left, right] = [Math.min(x1, x2), Math.max(x1, x2)].map((x) => clamp(x, 0, viewport.width));
  const [top, bottom] = [Math.min(y1, y2), Math.max(y1, y2)].map((y) => clamp(y, 0, viewport.height));
  if (right <= left || bottom <= top) return null;
  return [top / viewport.height, left / viewport.width, bottom / viewport.height, right / viewport.width]
    .map((fraction) => fraction * 1000);
}

function findBorder(raster, expected, start, end, radius, horizontal) {
  const alongSize = horizontal ? raster.width : raster.height;
  const acrossSize = horizontal ? raster.height : raster.width;
  const margin = Math.max(1, Math.round((end - start) * 0.12));
  const from = Math.max(0, start + margin);
  const to = Math.min(alongSize, end - margin);
  if (to - from < 7) return null;

  const first = Math.max(0, expected - radius);
  const last = Math.min(acrossSize - 1, expected + radius);
  let border = null;
  let previousInk = false;
  let runs = 0;
  let strength = 0;
  const stride = horizontal ? 4 : raster.width * 4;
  for (let across = first; across <= last; across++) {
    let dark = 0;
    let i = (horizontal ? across * raster.width + from : from * raster.width + across) * 4;
    for (let along = from; along < to; along++) {
      if (raster.data[i + 3] > 200 && raster.data[i] + raster.data[i + 1] + raster.data[i + 2] < 510) dark++;
      i += stride;
    }
    const ink = dark / (to - from) >= 0.78;
    if (ink && !previousInk) runs++;
    if (runs > 1) return null;
    if (ink && (dark > strength || (dark === strength && Math.abs(across - expected) < Math.abs(border - expected)))) {
      border = across;
      strength = dark;
    }
    previousInk = ink;
  }
  return border;
}

/** Snap a nearby proposal only when four unambiguous printed borders support it. */
export function snapPdfBox(box, raster) {
  const { width, height } = raster;
  const [top, left, bottom, right] = box.map((value, index) => Math.round(value * (index % 2 ? width : height) / 1000));
  if (bottom - top < 10 || right - left < 10) return null;
  const dy = clamp(Math.round((bottom - top) * 0.3), 2, 12);
  const dx = clamp(Math.round((right - left) * 0.2), 2, 18);
  const y1 = findBorder(raster, top, left, right, dy, true);
  const y2 = findBorder(raster, bottom, left, right, dy, true);
  const x1 = findBorder(raster, left, top, bottom, dx, false);
  const x2 = findBorder(raster, right, top, bottom, dx, false);
  if (y1 === null || y2 === null || x1 === null || x2 === null || x2 <= x1 || y2 <= y1) return null;
  return [y1 / height, x1 / width, y2 / height, x2 / width].map((fraction) => fraction * 1000);
}

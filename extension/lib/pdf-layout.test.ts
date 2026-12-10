import test from 'node:test';
import assert from 'node:assert/strict';
import { pdfWidgetBox, snapPdfBox } from './pdf-layout.js';

test('PDF widget bounds stay page-relative with rotation, scale and clipping', () => {
  for (const scale of [1, 2.5]) {
    const viewport = {
      width: 200 * scale,
      height: 100 * scale,
      // 90-degree rotation of a page cropped to [10, 20, 110, 220].
      convertToViewportPoint: (x: number, y: number) => [(y - 20) * scale, (x - 10) * scale],
    };
    assert.deepEqual(pdfWidgetBox([100, 60, 80, 120], viewport), [700, 200, 900, 500]);
    assert.deepEqual(pdfWidgetBox([90, 0, 130, 60], viewport), [800, 0, 1000, 200]);
    assert.equal(pdfWidgetBox([120, 60, 140, 100], viewport), null);
  }
});

test('scanned boxes snap to four matching borders and ambiguous or missing ink stays approximate', () => {
  const width = 500;
  const height = 500;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const raster = { width, height, data };
  const ink = (x: number, y: number) => data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
  const box = [192, 206, 268, 596];
  assert.equal(snapPdfBox(box, raster), null);
  for (let x = 100; x <= 300; x++) { ink(x, 100); ink(x, 130); }
  for (let y = 100; y <= 130; y++) { ink(100, y); ink(300, y); }
  assert.deepEqual(snapPdfBox(box, raster), [200, 200, 260, 600]);
  for (let x = 100; x <= 300; x++) ink(x, 93);
  assert.equal(snapPdfBox(box, raster), null);
});

const MAX_SIDE = 1400;

// 取り込んだ画像を長辺 1400px までの JPEG にそろえる
export async function normalize(blob) {
  const bmp = await createImageBitmap(blob);
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale);
  const h = Math.round(bmp.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  const out = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
  return { blob: out, w, h };
}

// 1×1 の正方形マスに対する画像の配置。z は拡大率、ox/oy はマス幅に対するずらし量
export function place(img, z = img.z, ox = img.ox, oy = img.oy) {
  const s0 = Math.max(1 / img.w, 1 / img.h);
  const dw = img.w * s0 * z;
  const dh = img.h * s0 * z;
  const mx = (dw - 1) / 2;
  const my = (dh - 1) / 2;
  const cx = Math.max(-mx, Math.min(mx, ox));
  const cy = Math.max(-my, Math.min(my, oy));
  return { dx: (1 - dw) / 2 + cx, dy: (1 - dh) / 2 + cy, dw, dh, ox: cx, oy: cy };
}

/** User volume 0–100 → mpv volume with a perceptual curve (PLAN §8.2). */
export function perceptualVolume(user: number): number {
  return Math.round(100 * (Math.min(Math.max(user, 0), 100) / 100) ** 1.6 * 100) / 100;
}

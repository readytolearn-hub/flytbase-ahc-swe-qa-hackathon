import { describe, expect, it } from 'vitest';
import { computeBounds, projectToSvg } from './IncidentPage';

describe('IncidentPage SVG projection', () => {
  const defaultIncident = { lat: 18.5613, lng: 73.697 };
  const drones = [
    { lat: 18.5613, lng: 73.6944 },
    { lat: 18.5613, lng: 73.69582 },
    { lat: 18.5613, lng: 73.69725 },
    { lat: 18.5613, lng: 73.69867 },
  ];
  const size = { width: 360, height: 200, pad: 16 };

  it('projects the four drones plus default incident point to markers at least 20 px apart', () => {
    const bounds = computeBounds([defaultIncident, ...drones]);
    const projectedDrones = drones.map((d) => projectToSvg(d, bounds, size));

    for (let i = 0; i < projectedDrones.length; i++) {
      for (let j = i + 1; j < projectedDrones.length; j++) {
        const dist = Math.hypot(
          projectedDrones[i].x - projectedDrones[j].x,
          projectedDrones[i].y - projectedDrones[j].y,
        );
        expect(dist).toBeGreaterThanOrEqual(20);
      }
    }
  });

  it('ignores invalid points (0,0, NaN, non-finite) when computing bounds', () => {
    const cleanBounds = computeBounds([defaultIncident, ...drones]);
    const dirtyBounds = computeBounds([
      defaultIncident,
      ...drones,
      { lat: 0, lng: 0 },
      { lat: Number.NaN, lng: 73.695 },
      { lat: 18.56, lng: Number.POSITIVE_INFINITY },
    ]);
    expect(dirtyBounds).toEqual(cleanBounds);
  });

  it('clamps all projected markers inside the SVG viewBox', () => {
    const bounds = computeBounds([defaultIncident, ...drones]);
    const extremePoints = [
      ...drones,
      defaultIncident,
      { lat: 89, lng: 179 },
      { lat: -89, lng: -179 },
    ];
    for (const p of extremePoints) {
      const { x, y } = projectToSvg(p, bounds, size);
      expect(x).toBeGreaterThanOrEqual(size.pad);
      expect(x).toBeLessThanOrEqual(size.width - size.pad);
      expect(y).toBeGreaterThanOrEqual(size.pad);
      expect(y).toBeLessThanOrEqual(size.height - size.pad);
    }
  });
});

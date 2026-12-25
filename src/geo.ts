export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** Travel time: 4 min handover/pickup overhead + 2.5 min per km (~24 km/h city average). */
export function travelMinutes(km: number): number {
  return Math.round(4 + km * 2.5);
}

/** Delivery ETA = prep time + distance-based travel time. */
export function etaMinutes(prepMinutes: number, km: number): number {
  return Math.round(prepMinutes) + travelMinutes(km);
}

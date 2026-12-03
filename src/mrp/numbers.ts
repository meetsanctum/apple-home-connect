/** Season and episode numbers, kept only where they are whole numbers in a plausible range. */
const whole = (value: number | undefined, most: number): number | undefined =>
  value !== undefined && Number.isInteger(value) && value >= 0 && value <= most ? value : undefined;

export const seasonOf = (value: number | undefined): number | undefined => whole(value, 10_000);
export const episodeOf = (value: number | undefined): number | undefined => whole(value, 100_000);

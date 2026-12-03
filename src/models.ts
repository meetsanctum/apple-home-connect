/**
 * What a box is, from the model AirPlay announces ("AppleTV14,1"): an Apple TV with tvOS, a
 * HomePod, or something else that speaks AirPlay, such as a Mac.
 */

export type BoxKind = 'tv' | 'homepod';

const names: Record<string, string> = {
  'AppleTV5,3': 'Apple TV HD',
  'AppleTV6,2': 'Apple TV 4K',
  'AppleTV11,1': 'Apple TV 4K (2nd generation)',
  'AppleTV14,1': 'Apple TV 4K (3rd generation)',
  'AudioAccessory1,1': 'HomePod',
  'AudioAccessory1,2': 'HomePod',
  'AudioAccessory5,1': 'HomePod mini',
  'AudioAccessory6,1': 'HomePod (2nd generation)',
};

/** Apple TVs from the Apple TV HD on run tvOS, which has Companion; older ones don't. */
const FIRST_TVOS = 5;

/** What kind of box a model is, or null for one this library doesn't speak to. */
export function kindOf(model: string): BoxKind | null {
  const tv = /^AppleTV(\d+),\d+$/.exec(model);
  if (tv) return Number(tv[1]) >= FIRST_TVOS ? 'tv' : null;
  if (/^AudioAccessory\d+,\d+$/.test(model)) return 'homepod';
  return null;
}

/** The model's name, as Apple sells it. */
export function modelName(model: string): string {
  return names[model] ?? (kindOf(model) === 'homepod' ? 'HomePod' : 'Apple TV');
}

/** Which map the Steam library puts on screen: the full map, a switch between the two, or "My library". */
export type LibraryView = 'full' | 'switching' | 'library';

/** What the one button that leaves the current view reads. */
export const LEAVE_LABEL = { switching: 'Skip animation', library: 'Full map' } as const;

// Remembers in this browser whether cluster names are shown on the map. They
// are on by default; storage can be blocked (private windows, strict privacy
// settings), and then they simply start on at each visit.
const KEY = 'gamemap.regionNames.v1';

export function loadShowRegionNames(): boolean {
  try {
    return window.localStorage.getItem(KEY) !== 'off';
  } catch {
    return true;
  }
}

export function saveShowRegionNames(show: boolean): void {
  try {
    window.localStorage.setItem(KEY, show ? 'on' : 'off');
  } catch {
    // Storage unavailable; nothing to do.
  }
}

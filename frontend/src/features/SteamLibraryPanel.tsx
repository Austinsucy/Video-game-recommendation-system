import Button from '@mui/material/Button';
import FormControlLabel from '@mui/material/FormControlLabel';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import { useState, type FormEvent } from 'react';
import FeaturePanel from './FeaturePanel';
import type { SteamLibraryState } from './useSteamLibrary';

interface SteamLibraryPanelProps {
  steam: SteamLibraryState;
  mapFailed: boolean;
  switching: boolean;
  onSkipTransition: () => void;
  onShowFullMap: () => void;
  onClear: () => void;
  onClose: () => void;
}

export default function SteamLibraryPanel({
  steam,
  mapFailed,
  switching,
  onSkipTransition,
  onShowFullMap,
  onClear,
  onClose,
}: SteamLibraryPanelProps) {
  const [steamId, setSteamId] = useState('');
  const { counts, busy, mapReady } = steam;
  const showing = steam.scene === 'library';

  function submit(event: FormEvent) {
    event.preventDefault();
    if (steamId.trim() && !busy) steam.load(steamId.trim());
  }

  return (
    <FeaturePanel
      title="Steam Library"
      requirement="SI 1"
      status="available"
      summary="Enter your Steam ID to see only the games you own, laid out on their own map. Your Steam game details must be set to public. The site never asks for a password or email."
      onClose={onClose}
    >
      <form className="panel-controls" onSubmit={submit}>
        <TextField
          size="small"
          fullWidth
          label="Steam ID or profile link"
          helperText="Your Steam ID, custom profile name, or profile link. Not a password or email."
          value={steamId}
          onChange={(event) => setSteamId(event.target.value)}
          disabled={busy !== null}
          autoComplete="off"
          slotProps={{ htmlInput: { spellCheck: false, autoCapitalize: 'off' } }}
        />
        <div className="panel-actions">
          <Button
            type="submit"
            variant="contained"
            size="small"
            disableElevation
            disabled={busy !== null || !mapReady || !steamId.trim()}
          >
            Load library
          </Button>
        </div>
      </form>

      <p className="panel-status" role="status">
        {!mapReady && (mapFailed
          ? "The map couldn't load. Reload the page, then try again."
          : 'The map is still loading.')}
        {busy === 'steam' && 'Getting your library from Steam…'}
        {busy === 'layout' && 'Laying out your map…'}
      </p>
      {steam.error && <p className="panel-status" role="alert">{steam.error}</p>}

      {counts && (
        <div className="panel-controls">
          <p className="panel-note">
            {counts.owned.toLocaleString()} games owned, {counts.onMap.toLocaleString()} on the map,{' '}
            {(counts.offMap + counts.notInDataset).toLocaleString()} not on the map.
            {steam.savedCount < counts.onMap &&
              ` Your ${steam.savedCount.toLocaleString()} most played games are shown.`}
          </p>
          <div className="panel-actions">
            {switching ? (
              <Button size="small" onClick={onSkipTransition}>Skip animation</Button>
            ) : showing ? (
              <Button size="small" onClick={onShowFullMap}>Full map</Button>
            ) : (
              <Button size="small" variant="outlined" disabled={busy !== null || !mapReady} onClick={steam.show}>
                Show my library
              </Button>
            )}
            <Button size="small" onClick={onClear}>Clear saved library</Button>
          </div>
          <FormControlLabel
            className="panel-switch"
            label="Highlight my games"
            disabled={showing}
            control={(
              <Switch
                size="small"
                checked={steam.highlight}
                onChange={(event) => steam.setHighlight(event.target.checked)}
              />
            )}
          />
          <p className="planned-note">
            Your library is saved in this browser only. Your Steam ID is not saved.
          </p>
        </div>
      )}
    </FeaturePanel>
  );
}

import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import { FitIcon, LayersIcon, MinusIcon, PlusIcon } from '../icons';

interface MapControlsProps {
  onZoomIn: () => void;
  onZoomOut: () => void;
  onReset: () => void;
  /**
   * The region-names toggle: whether they are on, and what to call to flip
   * them. Null hides the button (no names for this map version).
   */
  regionNames: { on: boolean; onToggle: () => void } | null;
}

export default function MapControls({ onZoomIn, onZoomOut, onReset, regionNames }: MapControlsProps) {
  const controls = [
    { label: 'Zoom in', onClick: onZoomIn, Icon: PlusIcon },
    { label: 'Zoom out', onClick: onZoomOut, Icon: MinusIcon },
    { label: 'Reset view', onClick: onReset, Icon: FitIcon },
  ];
  return (
    <div className="map-controls" role="group" aria-label="Map view">
      {regionNames && (
        <Tooltip title={regionNames.on ? 'Hide cluster names' : 'Show cluster names'} placement="left">
          <IconButton
            size="small"
            aria-label="Cluster names"
            aria-pressed={regionNames.on}
            className={regionNames.on ? 'is-on' : undefined}
            onClick={regionNames.onToggle}
          >
            <LayersIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      )}
      {controls.map(({ label, onClick, Icon }) => (
        <Tooltip key={label} title={label} placement="left">
          <IconButton size="small" aria-label={label} onClick={onClick}>
            <Icon fontSize="small" />
          </IconButton>
        </Tooltip>
      ))}
    </div>
  );
}

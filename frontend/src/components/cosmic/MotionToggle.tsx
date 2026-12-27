import { Pause, Play } from '@/components/icons';

type Props = {
  requested: boolean;
  paused: boolean;
  reduced: boolean;
  onToggle: () => void;
};

export function MotionToggle({ requested, paused, reduced, onToggle }: Props) {
  const playing = requested && !paused;
  const label = reduced ? 'Motion reduced by system preference'
    : playing ? 'Pause animation' : paused ? 'Resume animation' : 'Play animation';
  return (
    <button type="button" className="cz-motion-toggle" onClick={onToggle} disabled={reduced}
      aria-label={label}>
      {playing ? <Pause size={13} /> : <Play size={13} />}
      {reduced ? 'Reduced motion' : label}
    </button>
  );
}

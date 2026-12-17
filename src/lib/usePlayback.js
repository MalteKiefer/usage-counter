import { useEffect, useState } from 'react';

// Index null shows the whole period. Never start advancing real observations automatically.
export function usePlayback(count) {
  const [selected, setSelected] = useState(null);
  const [running, setRunning] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [still, setStill] = useState(false);
  const index = selected != null && selected < count ? selected : null;
  const playing = running && index != null && index < count - 1;
  useEffect(() => {
    if (!playing) return;
    const timer = setTimeout(() => setSelected(index + 1), 1500 / speed);
    return () => clearTimeout(timer);
  }, [index, speed, playing]);
  function choose(i) {
    setRunning(false);
    setSelected(i);
  }
  function toggle() {
    if (playing) {
      setRunning(false);
      setStill(true);
    } else {
      if (index == null || index >= count - 1) setSelected(0);
      setRunning(true);
      setStill(false);
    }
  }
  return {
    index, choose, speed, setSpeed, playing, toggle,
    paused: still || (running && !playing),
    toggleMotion: () => { setRunning(false); setStill(!(still || (running && !playing))); },
    pause: () => { setRunning(false); setStill(true); },
    reset: () => { choose(null); setStill(false); },
  };
}

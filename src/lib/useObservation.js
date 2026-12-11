import { useState } from 'react';
import { nowLocalInput } from './format.js';
import { observationChoices, wallNow } from './time.js';

export function useObservation(timeZone) {
  const initialWall = () => timeZone ? wallNow(timeZone) : nowLocalInput();
  const [wall, setWall] = useState(initialWall);
  const [choice, setChoice] = useState('');
  const candidates = wall && timeZone ? observationChoices(wall, timeZone) : [];
  const gap = Boolean(timeZone && wall && candidates.length === 0);
  const value = timeZone ? (candidates.length === 1 ? candidates[0] : choice) : wall;

  function change(next) {
    setWall(next);
    setChoice('');
  }

  return { wall, value, candidates, choice, setChoice, change, gap, reset: () => change(initialWall()) };
}

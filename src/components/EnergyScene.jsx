import { useEffect, useRef } from 'react';
import { useT } from '../i18n.js';
import { fmt } from '../lib/format.js';
import Icon from './Icon.jsx';

const blue = '#086aff';
const amber = '#ffa304';

// Coordinates are in the 1000 x 500 architectural plan, independent of pixel density.
// Each circuit terminates at the corresponding appliance, manifold or collector.
const circuits = [
  ['pv', blue, 'M324 130 L324 144 Q324 153 315 153 H273 Q261 153 261 166 V205'],
  ['pv', blue, 'M261 251 V310 Q261 320 271 320 H301 Q311 320 311 330 V382 Q311 395 326 395 H342'],
  ['power', blue, 'M103 378 V472 H321 Q331 472 331 462 V439'],
  ['feedin', blue, 'M329 439 V452 Q329 463 318 463 H116 Q111 463 111 456 V375'],
  ['heatpump', blue, 'M315 411 H279'],
  ['solarthermal', amber, 'M593 142 V168 Q593 175 601 175 H607 Q616 175 616 185 V373'],
  ['heat_output', amber, 'M278 437 H583'],
  ['heat', amber, 'M580 413 H546 Q538 413 538 405 V379 Q538 371 528 371 H469 L488 355 H540 L524 364 H500'],
];
const routes = circuits.map(([key, color, d]) => ({ key, color, d }));

const callouts = [
  ['pv', blue, 'M230 35 C253 35 278 70 324 102', 324, 102],
  ['solarthermal', amber, 'M710 35 C680 35 672 70 594 114', 594, 114],
  ['heatpump', blue, 'M115 458 Q178 458 215 410', 215, 410],
  ['heat_output', amber, 'M115 458 Q178 458 215 410', 215, 410],
];

function Traces({ values, speed, paused, markers }) {
  const ref = useRef(null);
  const phase = useRef(0);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const active = routes.filter(({ key }) => values[key] > 0).map((line) => ({
      ...line, path: new Path2D(line.d),
      // A slow circuit should still be distinguishable from a stopped one.
      velocity: Math.min(115, 16 + 10 * Math.sqrt(values[line.key] / values.days)),
    }));
    let frame;
    const leads = callouts.filter(([kind]) => markers.includes(kind))
      .map(([, color, d, x, y]) => ({ color, path: new Path2D(d), x, y }));
    let wide;
    let previous;
    function draw(timestamp) {
      cancelAnimationFrame(frame);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const moving = !paused && !mq.matches && !document.hidden;
      if (moving && previous) phase.current += Math.min(80, timestamp - previous) * speed / 1000;
      previous = timestamp;
      ctx.save();
      ctx.scale(canvas.width / 1000, canvas.height / 500);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (wide) for (const { color, path, x, y } of leads) {
        ctx.lineWidth = 3.5;
        ctx.strokeStyle = '#fff';
        ctx.stroke(path);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.6;
        ctx.stroke(path);
        ctx.beginPath();
        ctx.arc(x, y, 5, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.strokeStyle = '#fff';
        ctx.stroke();
      }
      for (const { path, velocity, color } of active) {
        ctx.shadowBlur = 12;
        ctx.shadowColor = color;
        ctx.strokeStyle = color;
        ctx.lineWidth = 5;
        ctx.setLineDash([]);
        ctx.stroke(path);
        ctx.shadowBlur = 0;
        ctx.strokeStyle = '#ffffffab';
        ctx.lineWidth = 1.7;
        ctx.stroke(path);
        ctx.setLineDash([4, 33]);
        ctx.lineDashOffset = -phase.current * velocity;
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 3.2;
        ctx.stroke(path);
      }
      ctx.restore();
      if (moving && active.length) frame = requestAnimationFrame(draw);
    }
    const redraw = () => draw(performance.now());
    const observer = new ResizeObserver(() => {
      wide = canvas.clientWidth >= 640;
      canvas.width = Math.max(1, Math.round(canvas.clientWidth * Math.min(devicePixelRatio, 2)));
      canvas.height = Math.max(1, Math.round(canvas.width / 2));
      redraw();
    });
    observer.observe(canvas);
    mq.addEventListener('change', redraw);
    document.addEventListener('visibilitychange', redraw);
    return () => {
      observer.disconnect();
      mq.removeEventListener('change', redraw);
      document.removeEventListener('visibilitychange', redraw);
      cancelAnimationFrame(frame);
    };
  }, [values, speed, paused, markers]);
  return <canvas aria-hidden="true" ref={ref} />;
}

export default function EnergyScene({ meters, values, speed = 1, paused = false, onPick }) {
  const t = useT();
  const exists = (kind) => meters.some((meter) => meter.kind === kind);
  const pv = exists('pv');
  const solar = exists('solarthermal');
  const pump = exists('heatpump') || exists('heat_output');
  const markers = onPick ? [pv && 'pv', solar && 'solarthermal', pump && (exists('heatpump') ? 'heatpump' : 'heat_output')].join(',') : '';
  const complete = pv && solar && pump && exists('power');
  const masks = { pv, solar, pump, inverter: pv, grid: exists('power') || exists('feedin') };
  const rotation = 2.4 / Math.max(1, Math.sqrt(values.heatpump / values.days || 0)) / speed;
  function label(name, kind, color, caption) {
    if (!exists(kind)) return null;
    return (
      <button type="button" className={'device ' + name} style={{ '--wire': color }} onClick={() => onPick(kind)}>
        <span>{caption}</span>
        <strong>{values[kind] == null ? '—' : fmt(values[kind], 2) + ' kWh'}
          {kind === 'heatpump' && values[kind] != null && ' ' + t('kind.power')}</strong>
      </button>
    );
  }
  return <div className="energy-scene" role="group" aria-label={t('house.plan')}>
    <div className="energy-model">
      <img alt="" fetchPriority="high" src={complete ? '/scenes/energy.webp' : '/scenes/energy-base.webp'} />
      {!complete && Object.entries(masks).map(([name, visible]) => visible &&
        <img key={name} alt="" className={'install-' + name} src="/scenes/energy.webp" />)}
      <Traces markers={markers} values={values} speed={speed} paused={paused} />
      {pump && values.heatpump > 0 && <span className="pump-rotor" style={{
        animationDuration: rotation + 's', animationPlayState: paused ? 'paused' : 'running',
      }}><Icon name="Fan" size="100%" /></span>}
    </div>
    {onPick && <div className="devices">
      {label('roof', 'pv', blue, t('kind.pv'))}
      {label('collector', 'solarthermal', amber, t('kind.solarthermal'))}
      {label('pump', exists('heatpump') ? 'heatpump' : 'heat_output', exists('heatpump') ? blue : amber, t('flow.pump'))}
      {!pv && exists('power') && label('grid', 'power', blue, t('col.import'))}
      {!pv && !exists('power') && label('grid', 'feedin', blue, t('col.export'))}
    </div>}
  </div>;
}

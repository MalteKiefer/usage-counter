import { useEffect, useRef } from 'react';
import './LegacyScene.css';

// Paths use the native 1254 px coordinates of the scene they overlay. Leave gaps at meters.
const water = '#087aff';
const heat = '#f46718';
const fuel = '#e49d00';

function pipes(plan, rate, houseRate, branches) {
  const paths = [];
  const add = (color, amount, route) => {
    if (amount > 0) paths.push({ color, amount, path: new Path2D(route) });
  };
  if (plan.startsWith('water')) {
    const amounts = branches.map(({ amount }) => amount ?? 0);
    const total = amounts.reduce((sum, amount) => sum + amount, 0);
    const branch = (amount, route) => {
      if (total > 0) add(water, Math.max(0, rate - (houseRate ?? 0)) * amount / total, route);
    };
    const inside = (route) => add(water, houseRate, route);
    const main = (route) => add(water, rate, route);
    if (plan === 'water0') {
      inside('M308 385 H435 Q442 385 442 378 V280 M322 385 V174');
    } else if (plan === 'water1') {
      main('M308 384 H442');
      inside('M322 384 V174 M442 384 V280');
      branch(total, 'M442 384 V392 Q442 399 449 399 H661 Q668 399 668 392 V374 Q668 366 676 366 H702 M786 366 H866 Q873 366 873 359 V284');
    } else if (plan === 'water2') {
      main('M306 385 H440');
      inside('M319 385 V176 M440 385 V286');
      branch(total, 'M440 385 V398 Q440 406 448 406 H619');
      branch(amounts[0], 'M619 406 V378 Q619 369 628 369 H664 M749 369 H858 Q867 369 867 360 V293');
      branch(amounts[1], 'M619 406 V411 Q619 419 627 419 H936 M1023 419 H1148 Q1157 419 1157 410 V293');
    } else {
      main('M308 389 H370');
      inside('M322 389 V178 M370 389 H436 Q442 389 442 383 V285');
      branch(total, 'M370 389 V425 Q370 433 378 433 H660');
      branch(amounts[1] + amounts[2], 'M660 433 H917');
      branch(amounts[2], 'M917 433 H1145 Q1153 433 1153 425 V409 M1153 363 V315');
      branch(amounts[0], 'M660 433 V409 M660 363 V315');
      branch(amounts[1], 'M917 433 V409 M917 363 V315');
    }
  } else if (plan === 'oil') {
    add(fuel, rate, 'M404 460 V449 Q404 441 412 441 H498 Q506 441 506 449 V501 Q506 509 514 509 H783');
    add(heat, rate, 'M816 464 V456 Q816 446 806 446 H527 Q516 446 516 435 V243 Q516 232 505 232 H306 M516 395 Q516 386 507 386 H397');
  } else if (plan === 'lpg') {
    add(fuel, rate, 'M985 304 H944 Q933 304 933 315 V400 Q933 411 922 411 H493 Q484 411 484 402 M293 389 H441');
    add(heat, rate, 'M442 375 H332 Q321 375 321 364 V202 Q321 192 311 192 H204 M321 313 Q321 304 312 304 H244');
  } else if (plan === 'gas') {
    add(fuel, rate, 'M268 445 V414 Q268 403 279 403 H311 M355 403 H518 M1014 375 V415 Q1014 426 1003 426 H569 Q562 426 562 419');
    add(heat, rate, 'M518 391 H426 Q414 391 414 379 V212 Q414 200 402 200 H230 M414 330 Q414 319 403 319 H318');
  } else if (plan === 'pellets') {
    add(fuel, rate, 'M252 445 H481');
    add(heat, rate, 'M495 389 H408 Q398 389 398 379 V206 Q398 196 388 196 H244 M398 331 Q398 322 389 322 H316');
  } else if (plan === 'power') {
    add(fuel, rate, 'M394 454 H470 Q477 454 477 447 V314 M394 459 H761 Q770 459 770 450 V300');
  } else if (plan === 'firewood') {
    add(heat, rate, 'M150 314 Q156 306 150 296 M157 314 Q165 301 156 291 M164 314 Q169 309 164 299');
  }
  return paths;
}

function stockMask(context, plan, fraction) {
  if (!Number.isFinite(fraction)) return;
  const level = Math.max(0, Math.min(1, fraction));
  const wood = plan === 'firewood' || plan === 'pellets';
  let top, bottom;
  context.save();
  context.beginPath();
  if (plan === 'oil' || plan === 'lpg') {
    const [x, y, width, height] = plan === 'oil' ? [330, 467, 157, 58] : [947, 315, 186, 75];
    context.roundRect(x, y, width, height, height / 2);
    top = y;
    bottom = y + height;
  } else if (plan === 'pellets') {
    // The hopper narrows towards the outlet.
    context.moveTo(136, 380);
    context.lineTo(220, 447);
    context.lineTo(305, 380);
    context.lineTo(305, 366);
    context.lineTo(136, 366);
    top = 366;
    bottom = 447;
  } else if (plan === 'firewood') {
    context.rect(695, 274, 58, 69);
    context.rect(762, 282, 59, 61);
    top = 274;
    bottom = 343;
  } else {
    context.restore();
    return;
  }
  context.clip();
  const surface = bottom - level * (bottom - top);
  if (wood) {
    // Keep the drawn timber texture below the measured level.
    context.fillStyle = '#ede7db';
    context.fillRect(0, top, 1254, surface - top);
  }
  context.fillStyle = wood ? '#bf741e44' : '#dc8c13a6';
  context.fillRect(0, surface, 1254, bottom - surface);
  if (level > 0 && level < 1) {
    context.fillStyle = '#ae5800';
    context.fillRect(0, surface, 1254, 2);
  }
  context.restore();
}

// A visual scale per unit keeps small water or wood readings visible.
// Tracers represent relative daily usage, not instantaneous flow.
const scales = { oil: 8, gas: 4, lpg: 8, power: 10, pellets: 15, firewood: 0.04 };
const heights = { oil: 574, lpg: 478, gas: 490, power: 576, firewood: 490, pellets: 516, water3: 490 };

export default function LegacyScene({ plan, fraction, rate, houseRate = rate, branches = [], speed = 1, paused = false }) {
  const canvas = useRef(null);
  const elapsed = useRef(0);

  useEffect(() => {
    const node = canvas.current;
    const context = node.getContext('2d');
    if (!context) return;
    const paths = pipes(plan, rate, houseRate, branches);
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let frame;
    let last;
    const fire = plan === 'firewood';
    function paint() {
      context.clearRect(0, 0, node.width, node.height);
      stockMask(context, plan, fraction);
      context.save();
      context.lineCap = 'round';
      context.setLineDash(fire ? [1, 13] : [6, 62]);
      for (const { path, color, amount } of paths) {
        const flow = Math.sqrt(amount / (scales[plan] ?? 0.3));
        context.lineDashOffset = -elapsed.current * (24 + Math.min(flow, 3) * 55) * (fire ? 0.35 : 1);
        context.lineWidth = fire ? 4 : 7;
        context.strokeStyle = color;
        context.stroke(path);
        context.lineWidth = fire ? 1.5 : 2.5;
        context.strokeStyle = '#fff';
        context.stroke(path);
      }
      context.restore();
    }
    function tick(time) {
      if (last == null || time - last >= 1000 / 40) {
        elapsed.current += Math.min(100, time - (last ?? time)) / 1000 * speed;
        last = time;
        paint();
      }
      frame = requestAnimationFrame(tick);
    }
    function update() {
      cancelAnimationFrame(frame);
      paint();
      if (!paused && !motion.matches && speed > 0 && paths.length) frame = requestAnimationFrame(tick);
    }
    update();
    motion.addEventListener('change', update);
    return () => {
      cancelAnimationFrame(frame);
      motion.removeEventListener('change', update);
    };
  }, [plan, fraction, rate, houseRate, branches, speed, paused]);

  return (
    <div className="legacy-scene">
      <img className="drawing" src={`/scenes/${plan}.webp`} width={1254} height={heights[plan] ?? 488} alt="" fetchPriority="high" />
      <canvas ref={canvas} aria-hidden="true" width={1254} height={heights[plan] ?? 488} />
    </div>
  );
}

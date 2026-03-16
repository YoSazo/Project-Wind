const AIR_DENSITY = 1.225;
const POWER_COEFFICIENT = 0.35;
const WINGSPAN_METERS = 15;
const SWEPT_AREA = Math.PI * (WINGSPAN_METERS / 2) ** 2;
const BATTERY_CAPACITY_KWH = 500;
const TETHER_RETIREMENT_HOURS = 800;
export const BATTERY_BUS_VOLTAGE = 48;
export const TETHER_TRANSMISSION_VOLTAGE = 6000;
export const BRIDLE_CONDUCTORS = 3;
export const SAFE_BRIDLE_CURRENT_AMPS = 70;
const MIN_LIFT_WIND = 6.6;
const RELAUNCH_WIND = 7.4;
const STORM_VARIANCE_TRIGGER = 0.26;
const STORM_VARIANCE_CLEAR = 0.16;
const INITIAL_SIM_TIME = 5.5 * 60 * 60;
const KITE_FLEET = [
  { id: "kite-a", name: "Kite A", formationOffset: 14, windOffset: 0 },
  { id: "kite-b", name: "Kite B", formationOffset: -16, windOffset: 1 },
];

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(t) {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

function easeInOut(t) {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

function hashInt(x, seed) {
  let h = Math.imul(x ^ seed, 0x45d9f3b);
  h ^= h >>> 13;
  h = Math.imul(h, 0x45d9f3b);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

function valueNoise(time, scale, seed) {
  const scaled = time / scale;
  const index = Math.floor(scaled);
  const fraction = scaled - index;
  const start = hashInt(index, seed);
  const end = hashInt(index + 1, seed);
  return lerp(start, end, smoothstep(fraction)) * 2 - 1;
}

function layeredNoise(time, layers) {
  return layers.reduce(
    (accumulator, layer) =>
      accumulator + valueNoise(time, layer.scale, layer.seed) * layer.weight,
    0,
  );
}

function nextSeed(seed) {
  let t = seed + 0x6d2b79f5;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return t ^ (t >>> 14);
}

function takeRandom(state) {
  state.rngSeed = nextSeed(state.rngSeed);
  return (state.rngSeed >>> 0) / 4294967296;
}

function randomBetween(state, min, max) {
  return lerp(min, max, takeRandom(state));
}

function gaussian(value, center, width) {
  return Math.exp(-((value - center) ** 2) / (2 * width ** 2));
}

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function average(values) {
  if (!values.length) {
    return 0;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function formatClock(totalSeconds) {
  const daySeconds = ((Math.floor(totalSeconds) % 86400) + 86400) % 86400;
  const hours = Math.floor(daySeconds / 3600)
    .toString()
    .padStart(2, "0");
  const minutes = Math.floor((daySeconds % 3600) / 60)
    .toString()
    .padStart(2, "0");
  const seconds = Math.floor(daySeconds % 60)
    .toString()
    .padStart(2, "0");
  return `${hours}:${minutes}:${seconds}`;
}

function formatLogClock(totalSeconds) {
  const days = Math.floor(totalSeconds / 86400) + 1;
  return `D${days} ${formatClock(totalSeconds)}`;
}

function summarizeSeries(samples) {
  if (!samples.length) {
    return { mean: 0, min: 0, max: 0, standardDeviation: 0, normalized: 0 };
  }

  const mean = samples.reduce((sum, sample) => sum + sample.value, 0) / samples.length;
  const variance =
    samples.reduce((sum, sample) => sum + (sample.value - mean) ** 2, 0) / samples.length;
  return {
    mean,
    min: Math.min(...samples.map((sample) => sample.value)),
    max: Math.max(...samples.map((sample) => sample.value)),
    standardDeviation: Math.sqrt(variance),
    normalized: Math.sqrt(variance) / Math.max(mean, 0.1),
  };
}

function createKite(config) {
  return {
    ...config,
    altitude: 0,
    targetAltitude: 340 + config.formationOffset,
    angleOfAttackDeg: 18,
    tetherTensionKg: 0,
    currentLoadAmps: 0,
    heatIndex: 0,
    powerKw: 0,
    windSpeed: 0,
    flightHours: 0,
    tetherHoursRemaining: TETHER_RETIREMENT_HOURS,
    stabilityIndex: 1,
  };
}

function appendLog(state, severity, title, message) {
  state.eventLog.unshift({
    id: `${Math.round(state.simTimeSec)}-${state.logCounter}`,
    severity,
    title,
    message,
    timestamp: formatLogClock(state.simTimeSec),
  });
  state.logCounter += 1;
  state.eventLog = state.eventLog.slice(0, 56);
}

function computeOperatingAltitude(state) {
  const loadBias = (state.cityLoadKw - 250) * 0.44;
  const batteryBias = state.batteryKwh < 200 ? 40 : 0;
  const windBias =
    layeredNoise(state.simTimeSec, [
      { scale: 420, seed: 61, weight: 34 },
      { scale: 900, seed: 62, weight: 22 },
    ]) + batteryBias;

  return clamp(330 + loadBias + windBias, 250, 460);
}

function getHarvestTargetAltitudes(state) {
  const baseTarget = computeOperatingAltitude(state);
  return state.kites.map((kite) => clamp(baseTarget + kite.formationOffset, 220, 470));
}

function startLaunch(state, reason) {
  const targetAltitudes = getHarvestTargetAltitudes(state);
  state.launch = {
    active: true,
    startAt: state.simTimeSec,
    duration: 90,
    fromAltitudes: state.kites.map((kite) => kite.altitude),
    toAltitudes: targetAltitudes,
    reason,
  };
  appendLog(
    state,
    "info",
    "Slingshot Launch",
    `${reason}: fleet climbing into the ${Math.round(average(targetAltitudes))} m harvest band over 90 seconds.`,
  );
}

function startAircraftEvent(state, manual = false) {
  const holdSeconds = Math.round(randomBetween(state, manual ? 140 : 120, manual ? 220 : 300));
  state.aircraft = {
    active: true,
    triggeredAt: state.simTimeSec,
    endAt: state.simTimeSec + holdSeconds,
    manual,
    bridgeControlled: false,
  };
  state.launch.active = false;
  appendLog(
    state,
    "warn",
    "ADS-B Proximity",
    `Aircraft corridor flagged. Both kites retracting to a 100 m hold for ${holdSeconds} seconds.`,
  );
}

function activateStorm(state, reason) {
  if (state.storm.active) {
    return;
  }

  state.storm.active = true;
  state.storm.calmSeconds = 0;
  state.launch.active = false;
  appendLog(
    state,
    "critical",
    "Storm Detection",
    `${reason}. Dual-kite storm retraction to 50 m is engaged until variance normalizes.`,
  );
}

function clearStorm(state) {
  if (!state.storm.active) {
    return;
  }

  state.storm.active = false;
  state.storm.calmSeconds = 0;
  appendLog(
    state,
    "info",
    "Storm Clear",
    "Wind variance normalized. Dual slingshot relaunch is starting.",
  );
  startLaunch(state, "Storm clear");
}

function setRegenState(state, active) {
  if (active && !state.regen.active) {
    state.regen.active = true;
    state.launch.active = false;
    appendLog(
      state,
      "warn",
      "Regenerative Descent",
      "Lift margin fell below threshold. Both kites are descending in regenerative mode and feeding the battery.",
    );
    return;
  }

  if (!active && state.regen.active) {
    state.regen.active = false;
    appendLog(
      state,
      "info",
      "Wind Recovery",
      "Lift margin restored. Relaunching both kites into the harvest band.",
    );
    startLaunch(state, "Wind recovery");
  }
}

function spawnGust(state) {
  const buildSeconds = Math.round(randomBetween(state, 30, 60));
  const decaySeconds = Math.round(randomBetween(state, 60, 120));
  const amplitude = randomBetween(state, 1.6, 4.6);
  state.gusts.push({
    id: `${Math.round(state.simTimeSec)}-gust-${state.gusts.length}`,
    startAt: state.simTimeSec,
    peakAt: state.simTimeSec + buildSeconds,
    endAt: state.simTimeSec + buildSeconds + decaySeconds,
    amplitude,
  });
  state.nextGustAt = state.simTimeSec + Math.round(randomBetween(state, 160, 340));
}

function gustContribution(gust, time) {
  if (time <= gust.startAt || time >= gust.endAt) {
    return 0;
  }

  if (time <= gust.peakAt) {
    return gust.amplitude * smoothstep((time - gust.startAt) / (gust.peakAt - gust.startAt));
  }

  return gust.amplitude * (1 - smoothstep((time - gust.peakAt) / (gust.endAt - gust.peakAt)));
}

function spawnLoadSpike(state) {
  const buildSeconds = Math.round(randomBetween(state, 18, 45));
  const decaySeconds = Math.round(randomBetween(state, 70, 190));
  const amplitude = randomBetween(state, 8, 28);
  state.loadSpikes.push({
    id: `${Math.round(state.simTimeSec)}-load-${state.loadSpikes.length}`,
    startAt: state.simTimeSec,
    peakAt: state.simTimeSec + buildSeconds,
    endAt: state.simTimeSec + buildSeconds + decaySeconds,
    amplitude,
  });
  state.nextLoadSpikeAt = state.simTimeSec + Math.round(randomBetween(state, 240, 720));
}

function spikeContribution(spike, time) {
  if (time <= spike.startAt || time >= spike.endAt) {
    return 0;
  }

  if (time <= spike.peakAt) {
    return spike.amplitude * smoothstep((time - spike.startAt) / (spike.peakAt - spike.startAt));
  }

  return spike.amplitude * (1 - smoothstep((time - spike.peakAt) / (spike.endAt - spike.peakAt)));
}

function computeWindProfile(state, altitudeMeters, unitIndex = 0) {
  const clampedAltitude = clamp(altitudeMeters, 0, 500);
  const baseGroundWind = clamp(
    7.5 +
      layeredNoise(state.simTimeSec, [
        { scale: 45, seed: 11, weight: 0.55 },
        { scale: 120, seed: 12, weight: 0.85 },
        { scale: 460, seed: 13, weight: 1.1 },
        { scale: 1400, seed: 14, weight: 0.75 },
      ]),
    3.4,
    11.3,
  );

  const gustSpeed = state.gusts.reduce(
    (sum, gust) => sum + gustContribution(gust, state.simTimeSec),
    0,
  );

  const stormTurbulenceActive =
    state.manualStormUntil > state.simTimeSec || state.squallUntil > state.simTimeSec;
  const stormBoost = stormTurbulenceActive
    ? 2.3 +
      Math.abs(
        layeredNoise(state.simTimeSec, [
          { scale: 7, seed: 21, weight: 1.1 },
          { scale: 16, seed: 22, weight: 0.9 },
          { scale: 31, seed: 23, weight: 0.65 },
        ]),
      )
    : 0;

  const localNoise = layeredNoise(state.simTimeSec + unitIndex * 23, [
    { scale: 58, seed: 81 + unitIndex, weight: 0.12 },
    { scale: 170, seed: 91 + unitIndex, weight: 0.18 },
  ]);

  const shearExponent = 0.14;
  const powerLawFactor = Math.pow((clampedAltitude + 10) / 10, shearExponent);
  const ratioAt500 = Math.pow((500 + 10) / 10, shearExponent);
  const calibration = 1 + (2.5 / ratioAt500 - 1) * Math.pow(clampedAltitude / 500, 1.05);
  const altitudeFactor = powerLawFactor * calibration;
  const speed = clamp(
    (baseGroundWind + gustSpeed + stormBoost + localNoise) * altitudeFactor,
    0.5,
    28,
  );

  const directionNoise =
    layeredNoise(state.simTimeSec, [
      { scale: 120, seed: 31, weight: 6 },
      { scale: 540, seed: 32, weight: 4.5 },
    ]) +
    (stormTurbulenceActive
      ? layeredNoise(state.simTimeSec, [
          { scale: 10, seed: 33, weight: 9 },
          { scale: 24, seed: 34, weight: 7 },
        ])
      : 0);
  const directionDeg = 228 + clamp(directionNoise + (unitIndex === 0 ? -1.5 : 1.5), -15, 15);

  return {
    groundSpeed: baseGroundWind,
    speed,
    directionDeg,
  };
}

function computeCityLoad(state) {
  const hour = (((state.simTimeSec % 86400) + 86400) % 86400) / 3600;
  const baseline = 180;
  const morningPeak = 170 * gaussian(hour, 7, 1.6);
  const eveningPeak = 175 * gaussian(hour, 19, 2);
  const daytimeShoulder = 18 * gaussian(hour, 13, 3.8);
  const noise = layeredNoise(state.simTimeSec, [
    { scale: 90, seed: 71, weight: 3.5 },
    { scale: 300, seed: 72, weight: 6.5 },
    { scale: 1200, seed: 73, weight: 5 },
  ]);
  const spikes = state.loadSpikes.reduce(
    (sum, spike) => sum + spikeContribution(spike, state.simTimeSec),
    0,
  );

  return clamp(baseline + morningPeak + eveningPeak + daytimeShoulder + noise + spikes, 168, 390);
}

function updateStability(state, shortWindowStats) {
  if (shortWindowStats.mean <= 0) {
    return;
  }

  const variation = (shortWindowStats.max - shortWindowStats.min) / Math.max(shortWindowStats.mean, 0.1);
  if (variation > 0.2) {
    const floor = randomBetween(state, 0.44, 0.72);
    const duration = Math.round(randomBetween(state, 8, 12));
    state.stability = {
      active: true,
      floor,
      startedAt: state.simTimeSec,
      endsAt: state.simTimeSec + duration,
      value: Math.min(state.stability.value, floor),
    };
    return;
  }

  if (state.stability.active) {
    const progress =
      (state.simTimeSec - state.stability.startedAt) /
      Math.max(state.stability.endsAt - state.stability.startedAt, 1);
    if (progress >= 1) {
      state.stability = {
        active: false,
        floor: 1,
        startedAt: state.simTimeSec,
        endsAt: state.simTimeSec,
        value: 1,
      };
      return;
    }

    state.stability.value = lerp(state.stability.floor, 1, easeInOut(progress));
  } else {
    state.stability.value = clamp(state.stability.value + 0.02, 0, 1);
  }
}

function updateStormState(state, windStats60) {
  const forcedStorm = state.manualStormUntil > state.simTimeSec || state.bridgeInputs.stormActive;
  const stormyVariance =
    forcedStorm ||
    state.squallUntil > state.simTimeSec ||
    windStats60.normalized > STORM_VARIANCE_TRIGGER;

  if (stormyVariance) {
    activateStorm(
      state,
      forcedStorm
        ? "Manual storm trigger forced a high-variance cell"
        : "60-second wind variance breached the storm envelope",
    );
    state.storm.calmSeconds = 0;
    return;
  }

  if (!state.storm.active) {
    return;
  }

  if (windStats60.normalized < STORM_VARIANCE_CLEAR) {
    state.storm.calmSeconds += 1;
  } else {
    state.storm.calmSeconds = 0;
  }

  if (state.storm.calmSeconds >= 45) {
    clearStorm(state);
  }
}

function updateAltitudeAndMode(state, referenceWind) {
  const desiredTargets = getHarvestTargetAltitudes(state);
  const climbRate = 2.3;
  const retractionRate = 3.8;
  const holdBlend = 0.28;

  if (state.storm.active) {
    state.mode = state.kites.some((kite) => kite.altitude > 52) ? "storm-retract" : "storm-hold";
    state.kites.forEach((kite) => {
      kite.altitude = clamp(kite.altitude - retractionRate, 50, 500);
      kite.targetAltitude = 50;
    });
    return;
  }

  if (state.aircraft.active) {
    state.mode = state.kites.some((kite) => kite.altitude > 102) ? "adsb-retract" : "adsb-hold";
    state.kites.forEach((kite) => {
      kite.targetAltitude = 100;
      if (kite.altitude > 102) {
        kite.altitude = clamp(kite.altitude - retractionRate, 100, 500);
      } else {
        kite.altitude = lerp(kite.altitude, 100, holdBlend);
      }
    });
    return;
  }

  if (state.regen.active) {
    state.mode = "regen";
    state.kites.forEach((kite) => {
      kite.targetAltitude = Math.max(30, kite.altitude - 1.4);
      kite.altitude = clamp(kite.altitude - 1.4, 20, 500);
    });
    return;
  }

  if (state.launch.active) {
    const progress =
      (state.simTimeSec - state.launch.startAt) / Math.max(state.launch.duration, 1);
    if (progress >= 1) {
      state.launch.active = false;
      state.kites.forEach((kite, index) => {
        kite.altitude = state.launch.toAltitudes[index];
        kite.targetAltitude = state.launch.toAltitudes[index];
      });
      state.mode = "normal";
      appendLog(
        state,
        "info",
        "Launch Complete",
        `Both kites settled into the ${Math.round(average(state.launch.toAltitudes))} m power band.`,
      );
      return;
    }

    state.mode = "launch";
    state.kites.forEach((kite, index) => {
      kite.targetAltitude = state.launch.toAltitudes[index];
      kite.altitude = lerp(
        state.launch.fromAltitudes[index],
        state.launch.toAltitudes[index],
        easeInOut(progress),
      );
    });
    return;
  }

  state.mode = referenceWind.speed < MIN_LIFT_WIND ? "standby" : "normal";
  state.kites.forEach((kite, index) => {
    const altitudeDelta = clamp(
      desiredTargets[index] - kite.altitude,
      -climbRate,
      climbRate,
    );
    kite.targetAltitude = desiredTargets[index];
    kite.altitude = clamp(kite.altitude + altitudeDelta, 0, 500);
  });
}

function computeKitePower(state, kite, windProfile, unitIndex) {
  const aoaBase =
    13.5 +
    clamp((11.5 - windProfile.speed) * 0.85, -4.5, 7.5) +
    (1 - state.stability.value) * 9;
  const modeAoAOffset =
    state.mode === "launch"
      ? 5.2
      : state.mode.startsWith("storm")
        ? -3.2
        : state.mode.startsWith("adsb")
          ? -1.8
          : state.mode === "regen"
            ? 3.6
            : 0;

  kite.angleOfAttackDeg = clamp(aoaBase + modeAoAOffset, 4, 28);

  const basePowerKw =
    (0.5 * AIR_DENSITY * SWEPT_AREA * POWER_COEFFICIENT * windProfile.speed ** 3) / 1000;
  let powerScale = 1;

  if (state.mode === "launch") {
    const climbSpan = Math.max(
      state.launch.toAltitudes[unitIndex] - state.launch.fromAltitudes[unitIndex],
      1,
    );
    const launchProgress =
      (kite.altitude - state.launch.fromAltitudes[unitIndex]) / climbSpan;
    powerScale = lerp(0.15, 0.78, clamp(launchProgress, 0, 1));
  } else if (state.mode.startsWith("storm")) {
    powerScale = 0.16;
  } else if (state.mode.startsWith("adsb")) {
    powerScale = 0.24;
  } else if (state.mode === "regen") {
    const descentAirflow = 6 + Math.max(0, kite.altitude / 140) + unitIndex * 0.25;
    return round(
      (0.5 * AIR_DENSITY * SWEPT_AREA * POWER_COEFFICIENT * descentAirflow ** 3) / 1000,
      1,
    );
  } else if (state.mode === "standby") {
    powerScale = 0.1;
  }

  if (state.stability.value < 0.7) {
    const penalty = clamp((0.7 - state.stability.value) / 0.7, 0, 1);
    powerScale *= lerp(0.92, 0.74, penalty);
  }

  return round(basePowerKw * powerScale, 1);
}

function computeTetherState(kite, windProfile, stabilityValue) {
  const aoaRadians = (kite.angleOfAttackDeg * Math.PI) / 180;
  const dynamicPressure = 0.5 * AIR_DENSITY * windProfile.speed ** 2;
  const loadCoefficient =
    0.74 +
    Math.sin(aoaRadians) * 0.48 +
    (kite.altitude / 500) * 0.18 +
    (1 - stabilityValue) * 0.22;
  const tensionNewtons = dynamicPressure * SWEPT_AREA * loadCoefficient;
  kite.tetherTensionKg = round(clamp(tensionNewtons / 9.80665, 120, 4200), 0);

  const currentLoad = (kite.powerKw * 1000) / TETHER_TRANSMISSION_VOLTAGE;
  const perConductorCurrent = currentLoad / BRIDLE_CONDUCTORS;
  kite.currentLoadAmps = round(currentLoad, 1);
  kite.heatIndex = round(
    clamp((perConductorCurrent / SAFE_BRIDLE_CURRENT_AMPS) * 100, 0, 100),
    0,
  );
  kite.stabilityIndex = stabilityValue;
}

function updateBatteryAndGrid(state) {
  const supplyKw = state.fleetPowerKw;
  const loadKw = state.cityLoadKw;
  const netKw = supplyKw - loadKw;
  const availableDischargeKw = state.batteryKwh * 3600;
  let batteryDeltaKw = 0;
  let supportedLoadKw = supplyKw;

  if (netKw >= 0) {
    const remainingCapacityKwEquivalent = (BATTERY_CAPACITY_KWH - state.batteryKwh) * 3600;
    batteryDeltaKw = Math.min(netKw, remainingCapacityKwEquivalent);
    supportedLoadKw = loadKw;
  } else {
    const dischargeKw = Math.min(-netKw, availableDischargeKw);
    batteryDeltaKw = -dischargeKw;
    supportedLoadKw = supplyKw + dischargeKw;
  }

  state.batteryKwh = clamp(state.batteryKwh + batteryDeltaKw / 3600, 0, BATTERY_CAPACITY_KWH);
  state.batterySocPct = round((state.batteryKwh / BATTERY_CAPACITY_KWH) * 100, 1);
  state.netBatteryKw = round(batteryDeltaKw, 1);
  state.supportedLoadKw = round(supportedLoadKw, 1);
  state.surplusKw = round(Math.max(0, supplyKw - loadKw), 1);
  state.shortfallKw = round(Math.max(0, loadKw - supportedLoadKw), 1);
  state.supplyBalance =
    supplyKw > loadKw + 5 ? "surplus" : supplyKw >= loadKw - 5 ? "meeting" : "shortfall";
  state.powerFlowDirection =
    batteryDeltaKw > 1 ? "charging" : batteryDeltaKw < -1 ? "discharging" : "balanced";
}

function updateDualHarvestState(state) {
  const harvestCandidate =
    state.mode === "normal" &&
    state.supplyBalance === "surplus" &&
    state.powerFlowDirection === "charging" &&
    !state.storm.active &&
    !state.aircraft.active &&
    !state.regen.active &&
    !state.launch.active &&
    state.kites.every((kite) => kite.altitude > 280 && kite.powerKw > 120);

  const qualifyingSeconds = harvestCandidate ? state.dualHarvest.qualifyingSeconds + 1 : 0;
  const active = harvestCandidate && qualifyingSeconds >= 45;

  if (active && !state.dualHarvest.active) {
    appendLog(
      state,
      "info",
      "Dual Harvest Lock",
      `Both kites are in steady harvest. District status flipped to surplus and the battery is charging at +${state.netBatteryKw.toFixed(1)} kW.`,
    );
  }

  state.dualHarvest = {
    active,
    enteredAt: active
      ? state.dualHarvest.active
        ? state.dualHarvest.enteredAt
        : state.simTimeSec
      : 0,
    qualifyingSeconds,
  };
}

function pruneHistory(series, maxAgeSeconds, currentTime) {
  return series.filter((sample) => sample.time >= currentTime - maxAgeSeconds);
}

function updateChartHistory(state) {
  state.chartHistory.push({
    time: state.simTimeSec,
    clock: formatClock(state.simTimeSec),
    avgAltitude: round(state.avgAltitude, 1),
    kiteAAltitude: round(state.kites[0].altitude, 1),
    kiteBAltitude: round(state.kites[1].altitude, 1),
    fleetPowerKw: round(state.fleetPowerKw, 1),
    powerKw: round(state.fleetPowerKw, 1),
    cityLoadKw: round(state.cityLoadKw, 1),
    windSpeed: round(state.windSpeedAtAltitude, 1),
  });
  state.chartHistory = pruneHistory(state.chartHistory, 600, state.simTimeSec);
}

function stepSimulation(state) {
  state.simTimeSec += 1;

  if (state.simTimeSec >= state.nextGustAt) {
    spawnGust(state);
  }
  if (state.simTimeSec >= state.nextLoadSpikeAt) {
    spawnLoadSpike(state);
  }
  if (state.simTimeSec >= state.nextSquallAt) {
    state.squallUntil = state.simTimeSec + Math.round(randomBetween(state, 160, 320));
    state.nextSquallAt = state.simTimeSec + Math.round(randomBetween(state, 3600, 6400));
  }
  if (state.simTimeSec >= state.nextAircraftAt && !state.aircraft.active) {
    startAircraftEvent(state);
    state.nextAircraftAt = state.simTimeSec + Math.round(randomBetween(state, 900, 2700));
  }

  state.gusts = state.gusts.filter((gust) => gust.endAt > state.simTimeSec);
  state.loadSpikes = state.loadSpikes.filter((spike) => spike.endAt > state.simTimeSec);

  if (state.aircraft.active && !state.aircraft.bridgeControlled && state.simTimeSec >= state.aircraft.endAt) {
    state.aircraft.active = false;
    appendLog(
      state,
      "info",
      "ADS-B Clear",
      "Aircraft cleared the corridor. Returning both kites to the operating band.",
    );
    startLaunch(state, "Aircraft clear");
  }

  state.cityLoadKw = round(computeCityLoad(state), 1);

  const currentWindProfiles = state.kites.map((kite, index) =>
    computeWindProfile(state, kite.altitude, index),
  );
  const averageWindSpeed = average(currentWindProfiles.map((profile) => profile.speed));

  state.windHistory5.push({ time: state.simTimeSec, value: averageWindSpeed });
  state.windHistory60.push({ time: state.simTimeSec, value: averageWindSpeed });
  state.windHistory5 = pruneHistory(state.windHistory5, 5, state.simTimeSec);
  state.windHistory60 = pruneHistory(state.windHistory60, 60, state.simTimeSec);

  const windStats5 = summarizeSeries(state.windHistory5);
  const windStats60 = summarizeSeries(state.windHistory60);
  updateStability(state, windStats5);
  updateStormState(state, windStats60);

  const regenShouldBeActive =
    !state.storm.active &&
    !state.aircraft.active &&
    !state.launch.active &&
    ((state.regen.active && averageWindSpeed < RELAUNCH_WIND) || averageWindSpeed < MIN_LIFT_WIND);
  setRegenState(state, regenShouldBeActive);

  updateAltitudeAndMode(state, { speed: averageWindSpeed });

  const windProfiles = state.kites.map((kite, index) => computeWindProfile(state, kite.altitude, index));
  state.windSpeedAtAltitude = round(average(windProfiles.map((profile) => profile.speed)), 1);
  state.windSpeedRange = {
    min: round(Math.min(...windProfiles.map((profile) => profile.speed)), 1),
    max: round(Math.max(...windProfiles.map((profile) => profile.speed)), 1),
  };
  state.groundWindSpeed = round(average(windProfiles.map((profile) => profile.groundSpeed)), 1);
  state.windDirectionDeg = round(average(windProfiles.map((profile) => profile.directionDeg)), 0);

  state.kites.forEach((kite, index) => {
    kite.windSpeed = round(windProfiles[index].speed, 1);
    kite.powerKw = computeKitePower(state, kite, windProfiles[index], index);
    computeTetherState(kite, windProfiles[index], state.stability.value);

    if (kite.altitude > 0) {
      kite.flightHours += 1 / 3600;
    }
    kite.tetherHoursRemaining = round(TETHER_RETIREMENT_HOURS - kite.flightHours, 1);
  });

  state.avgAltitude = round(average(state.kites.map((kite) => kite.altitude)), 1);
  state.fleetPowerKw = round(state.kites.reduce((sum, kite) => sum + kite.powerKw, 0), 1);
  state.powerKw = state.fleetPowerKw;
  state.flightHours = round(state.kites.reduce((sum, kite) => sum + kite.flightHours, 0), 2);
  state.tetherHoursRemaining = round(
    Math.min(...state.kites.map((kite) => kite.tetherHoursRemaining)),
    1,
  );

  updateBatteryAndGrid(state);
  updateDualHarvestState(state);
  updateChartHistory(state);
}

function cloneState(previousState) {
  return {
    ...previousState,
    windSpeedRange: { ...previousState.windSpeedRange },
    stability: { ...previousState.stability },
    storm: { ...previousState.storm },
    regen: { ...previousState.regen },
    aircraft: { ...previousState.aircraft },
    bridgeInputs: { ...previousState.bridgeInputs },
    dualHarvest: { ...previousState.dualHarvest },
    launch: {
      ...previousState.launch,
      fromAltitudes: [...previousState.launch.fromAltitudes],
      toAltitudes: [...previousState.launch.toAltitudes],
    },
    kites: previousState.kites.map((kite) => ({ ...kite })),
    gusts: previousState.gusts.map((gust) => ({ ...gust })),
    loadSpikes: previousState.loadSpikes.map((spike) => ({ ...spike })),
    eventLog: previousState.eventLog.map((entry) => ({ ...entry })),
    chartHistory: previousState.chartHistory.map((point) => ({ ...point })),
    windHistory5: previousState.windHistory5.map((point) => ({ ...point })),
    windHistory60: previousState.windHistory60.map((point) => ({ ...point })),
  };
}

export function createInitialSimulationState() {
  const initialState = {
    rngSeed: 8913217,
    simTimeSec: INITIAL_SIM_TIME,
    logCounter: 0,
    mode: "launch",
    cityLoadKw: 0,
    powerKw: 0,
    fleetPowerKw: 0,
    avgAltitude: 0,
    batteryKwh: 295,
    batterySocPct: 59,
    netBatteryKw: 0,
    supportedLoadKw: 0,
    surplusKw: 0,
    shortfallKw: 0,
    supplyBalance: "meeting",
    powerFlowDirection: "balanced",
    windSpeedAtAltitude: 0,
    windSpeedRange: { min: 0, max: 0 },
    groundWindSpeed: 0,
    windDirectionDeg: 228,
    flightHours: 0,
    tetherHoursRemaining: TETHER_RETIREMENT_HOURS,
    nextGustAt: INITIAL_SIM_TIME + 18,
    nextLoadSpikeAt: INITIAL_SIM_TIME + 70,
    nextAircraftAt: INITIAL_SIM_TIME + 1200,
    nextSquallAt: INITIAL_SIM_TIME + 4200,
    manualStormUntil: 0,
    squallUntil: 0,
    gusts: [],
    loadSpikes: [],
    windHistory5: [],
    windHistory60: [],
    chartHistory: [],
    eventLog: [],
    kites: KITE_FLEET.map((config) => createKite(config)),
    storm: {
      active: false,
      calmSeconds: 0,
    },
    aircraft: {
      active: false,
      triggeredAt: 0,
      endAt: 0,
      manual: false,
      bridgeControlled: false,
    },
    bridgeInputs: {
      stormActive: false,
      adsbActive: false,
      nearestAircraftDistance: null,
    },
    regen: {
      active: false,
    },
    dualHarvest: {
      active: false,
      enteredAt: 0,
      qualifyingSeconds: 0,
    },
    stability: {
      active: false,
      floor: 1,
      startedAt: INITIAL_SIM_TIME,
      endsAt: INITIAL_SIM_TIME,
      value: 1,
    },
    launch: {
      active: true,
      startAt: INITIAL_SIM_TIME,
      duration: 90,
      fromAltitudes: [0, 0],
      toAltitudes: [354, 324],
      reason: "System start",
    },
  };

  appendLog(
    initialState,
    "info",
    "Simulation Online",
    "Ground station booted. Twin 15 m prototypes are arming for synchronized launch.",
  );

  return advanceSimulation(initialState, 1);
}

export function advanceSimulation(previousState, secondsToAdvance) {
  const state = cloneState(previousState);
  for (let step = 0; step < secondsToAdvance; step += 1) {
    stepSimulation(state);
  }
  return state;
}

export function triggerManualStorm(previousState) {
  const state = cloneState(previousState);
  if (state.storm.active) {
    state.manualStormUntil = Math.max(state.manualStormUntil, state.simTimeSec + 210);
    appendLog(
      state,
      "critical",
      "Storm Cell Intensified",
      "Manual trigger extended the active storm cell by 210 seconds for both kites.",
    );
    return state;
  }

  state.manualStormUntil = Math.max(state.manualStormUntil, state.simTimeSec + 210);
  activateStorm(state, "Manual storm trigger forced a high-variance cell");
  return state;
}

export function triggerManualAircraft(previousState) {
  const state = cloneState(previousState);
  if (state.aircraft.active) {
    state.aircraft.endAt += 90;
    appendLog(
      state,
      "warn",
      "ADS-B Extension",
      "A second manual proximity trigger extended the fleet hold pattern by 90 seconds.",
    );
    return state;
  }

  startAircraftEvent(state, true);
  return state;
}

export function appendBridgeEvent(previousState, severity, title, message) {
  const state = cloneState(previousState);
  appendLog(state, severity, title, message);
  return state;
}

export function syncBridgeInputs(previousState, inputs) {
  const nextInputs = {
    stormActive: Boolean(inputs.stormActive),
    adsbActive: Boolean(inputs.adsbActive),
    nearestAircraftDistance:
      inputs.nearestAircraftDistance === null || inputs.nearestAircraftDistance === undefined
        ? null
        : inputs.nearestAircraftDistance,
  };

  const currentInputs = previousState.bridgeInputs;
  if (
    currentInputs.stormActive === nextInputs.stormActive &&
    currentInputs.adsbActive === nextInputs.adsbActive &&
    currentInputs.nearestAircraftDistance === nextInputs.nearestAircraftDistance
  ) {
    return previousState;
  }

  const state = cloneState(previousState);
  const previousInputs = state.bridgeInputs;
  state.bridgeInputs = nextInputs;

  if (nextInputs.stormActive && !previousInputs.stormActive) {
    activateStorm(state, "Sensor bridge tension variance exceeded 35% of mean");
  } else if (!nextInputs.stormActive && previousInputs.stormActive && state.storm.active) {
    clearStorm(state);
  }

  if (nextInputs.adsbActive && !previousInputs.adsbActive) {
    state.aircraft = {
      ...state.aircraft,
      active: true,
      triggeredAt: state.simTimeSec,
      endAt: Number.MAX_SAFE_INTEGER,
      manual: false,
      bridgeControlled: true,
    };
    state.launch.active = false;
    appendLog(
      state,
      "warn",
      "ADS-B Proximity",
      `Sensor bridge reported an aircraft inside the protected corridor at ${
        nextInputs.nearestAircraftDistance === null
          ? "unknown"
          : nextInputs.nearestAircraftDistance.toFixed(1)
      } km. Retracting both kites to 100 m.`,
    );
  } else if (!nextInputs.adsbActive && previousInputs.adsbActive && state.aircraft.bridgeControlled) {
    state.aircraft = {
      ...state.aircraft,
      active: false,
      endAt: state.simTimeSec,
      bridgeControlled: false,
    };
    appendLog(
      state,
      "info",
      "ADS-B Clear",
      "Sensor bridge cleared the aircraft corridor. Returning both kites to the operating band.",
    );
    startLaunch(state, "ADS-B clear");
  }

  return state;
}
export function getSimulationSnapshot(state) {
  const activeAlerts = [];

  if (state.dualHarvest.active) {
    activeAlerts.push({
      id: "dual-harvest",
      severity: "good",
      title: "Dual Steady Harvest",
      detail: `District is in surplus and the battery is charging at +${state.netBatteryKw.toFixed(1)} kW.`,
    });
  }

  if (state.storm.active) {
    activeAlerts.push({
      id: "storm",
      severity: "critical",
      title: "Storm Retraction",
      detail:
        state.mode === "storm-hold"
          ? "Both kites are holding at 50 m while 60-second variance settles."
          : "Both kites are descending toward the 50 m storm-safe altitude.",
    });
  }

  if (state.aircraft.active) {
    activeAlerts.push({
      id: "adsb",
      severity: "warn",
      title: "ADS-B Hold",
      detail: `Holding corridor clearance for ${Math.max(
        0,
        Math.round(state.aircraft.endAt - state.simTimeSec),
      )} s at 100 m.`,
    });
  }

  if (state.launch.active) {
    activeAlerts.push({
      id: "launch",
      severity: "info",
      title: "Slingshot Launch",
      detail: `${state.launch.reason}. ${Math.max(
        0,
        Math.round(state.launch.startAt + state.launch.duration - state.simTimeSec),
      )} s to dual harvest altitude.`,
    });
  }

  if (state.regen.active) {
    activeAlerts.push({
      id: "regen",
      severity: "warn",
      title: "Regenerative Descent",
      detail: "Descent airflow from both kites is supplementing battery charge during low-lift conditions.",
    });
  }

  return {
    ...state,
    unitCount: state.kites.length,
    wingspanMeters: WINGSPAN_METERS,
    sweptArea: round(SWEPT_AREA, 1),
    batteryCapacityKwh: BATTERY_CAPACITY_KWH,
    tetherRetirementHours: TETHER_RETIREMENT_HOURS,
    simClock: formatClock(state.simTimeSec),
    districtStatusLabel: state.supplyBalance.toUpperCase(),
    activeAlerts,
  };
}








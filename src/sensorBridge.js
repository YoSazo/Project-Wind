import {
  BRIDLE_CONDUCTORS,
  SAFE_BRIDLE_CURRENT_AMPS,
  TETHER_TRANSMISSION_VOLTAGE,
} from "./simulation.js";

const TETHER_ANGLE_RADIANS = (80 * Math.PI) / 180;
const SIM_BADGE = "SIM";
const LIVE_BADGE = "LIVE";

export const EXPORT_HEADERS = [
  "simClock",
  "tetherTension",
  "groundWind",
  "windAtAltitude",
  "powerOutput",
  "currentLoad",
  "currentPerConductor1",
  "currentPerConductor2",
  "currentPerConductor3",
  "heatIndex",
  "batterySoc",
  "batteryVoltage",
  "batteryDelta",
  "kiteAltitude",
  "tetherPayout",
  "stabilityIndex",
  "angleOfAttack",
  "adsbAlert",
  "nearestAircraftDistance",
];

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function formatCurrent(amps) {
  const magnitude = Math.abs(amps);
  if (magnitude >= 1000) {
    return `${round(magnitude / 1000, 1).toFixed(1)} kA`;
  }
  return `${round(magnitude, 1).toFixed(1)} A`;
}

function average(values) {
  if (!values.length) {
    return 0;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function formatWallClock(seconds) {
  if (!seconds) {
    return "--";
  }

  return new Date(seconds * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function escapeCsv(value) {
  const normalized = value === null || value === undefined ? "" : String(value);
  if (normalized.includes(",") || normalized.includes("\n") || normalized.includes('"')) {
    return `"${normalized.replace(/"/g, '""')}"`;
  }
  return normalized;
}

function buildBatteryVoltageFromSoc(batterySoc) {
  return round(46 + (batterySoc / 100) * 8, 1);
}

function buildBatteryBusCurrent(powerKw, voltage) {
  const safeVoltage = Math.max(Math.abs(voltage), 0.1);
  return round((Math.abs(powerKw) * 1000) / safeVoltage, 1);
}

function buildNearestAircraftDistance(snapshot) {
  if (snapshot.aircraft.active) {
    return round(4.2 - Math.min(1.7, (snapshot.simTimeSec % 90) / 90), 1);
  }

  return round(24 + Math.abs(Math.sin(snapshot.simTimeSec / 600)) * 10, 1);
}

export function buildSimulationSensorValues(snapshot) {
  const kiteAltitude = round(snapshot.avgAltitude, 1);
  const tetherPayout = round(kiteAltitude / Math.sin(TETHER_ANGLE_RADIANS), 1);
  const powerOutput = round(snapshot.fleetPowerKw, 1);
  const currentLoad = round((powerOutput * 1000) / TETHER_TRANSMISSION_VOLTAGE, 1);
  const currentPerConductor = round(currentLoad / BRIDLE_CONDUCTORS, 1);
  const heatIndex = round(
    clamp((currentPerConductor / SAFE_BRIDLE_CURRENT_AMPS) * 100, 0, 100),
    0,
  );
  const tetherTension = round(
    Math.max(...snapshot.kites.map((kite) => kite.tetherTensionKg)),
    1,
  );
  const stabilityIndex = round(snapshot.stability.value, 2);
  const angleOfAttack = round(average(snapshot.kites.map((kite) => kite.angleOfAttackDeg)), 1);
  const nearestAircraftDistance = buildNearestAircraftDistance(snapshot);
  const batteryVoltage = buildBatteryVoltageFromSoc(snapshot.batterySocPct);
  const batteryDelta = round(snapshot.netBatteryKw, 1);
  const batteryBusCurrent = buildBatteryBusCurrent(batteryDelta, batteryVoltage);

  return {
    simClock: snapshot.simClock,
    tetherTension,
    groundWind: round(snapshot.groundWindSpeed, 1),
    windAtAltitude: round(snapshot.windSpeedAtAltitude, 1),
    powerOutput,
    currentLoad,
    currentPerConductor1: currentPerConductor,
    currentPerConductor2: currentPerConductor,
    currentPerConductor3: currentPerConductor,
    heatIndex,
    batterySoc: round(snapshot.batterySocPct, 1),
    batteryVoltage,
    batteryDelta,
    batteryBusCurrent,
    kiteAltitude,
    tetherPayout,
    stabilityIndex,
    angleOfAttack,
    adsbAlert: Boolean(snapshot.aircraft.active),
    nearestAircraftDistance,
    lastPacketTimestamp: null,
  };
}

export function buildHardwareSensorValues(packet) {
  const kiteAltitude = round(packet.tetherPayout * Math.sin(TETHER_ANGLE_RADIANS), 1);
  const windAtAltitude = round(packet.groundWind * Math.pow(Math.max(kiteAltitude, 10) / 10, 0.14), 1);
  const currentPerConductor1 = round(packet.currentConductor1, 1);
  const currentPerConductor2 = round(packet.currentConductor2, 1);
  const currentPerConductor3 = round(packet.currentConductor3, 1);
  const currentLoad = round(
    currentPerConductor1 + currentPerConductor2 + currentPerConductor3,
    1,
  );
  const heatIndex = round(
    clamp(
      (Math.max(currentPerConductor1, currentPerConductor2, currentPerConductor3) /
        SAFE_BRIDLE_CURRENT_AMPS) *
        100,
      0,
      100,
    ),
    0,
  );
  const stabilityIndex = round(clamp(1 - packet.imuAngularVariance / 0.5, 0, 1), 2);
  const batteryDelta = round(packet.batteryDelta, 1);
  const batteryVoltage = round(packet.batteryVoltage, 1);

  return {
    simClock: formatWallClock(packet.timestamp),
    tetherTension: round(packet.tetherTension, 1),
    groundWind: round(packet.groundWind, 1),
    windAtAltitude,
    powerOutput: round(packet.powerOutput, 1),
    currentLoad,
    currentPerConductor1,
    currentPerConductor2,
    currentPerConductor3,
    heatIndex,
    batterySoc: round(packet.batterySoc, 1),
    batteryVoltage,
    batteryDelta,
    batteryBusCurrent: buildBatteryBusCurrent(batteryDelta, batteryVoltage),
    kiteAltitude,
    tetherPayout: round(packet.tetherPayout, 1),
    stabilityIndex,
    angleOfAttack: round(packet.imuPitch, 1),
    adsbAlert: Boolean(packet.adsbAlert),
    nearestAircraftDistance: round(packet.nearestAircraftKm, 1),
    lastPacketTimestamp: packet.timestamp,
  };
}

function buildMirroredKites(snapshot, sensorValues) {
  const splitPower = round(sensorValues.powerOutput / Math.max(snapshot.kites.length, 1), 1);
  const splitCurrent = round(sensorValues.currentLoad / Math.max(snapshot.kites.length, 1), 1);
  const altitudeOffsets = snapshot.kites.length === 2 ? [6, -6] : snapshot.kites.map(() => 0);

  return snapshot.kites.map((kite, index) => ({
    ...kite,
    altitude: round(sensorValues.kiteAltitude + (altitudeOffsets[index] ?? 0), 1),
    targetAltitude: round(sensorValues.kiteAltitude + (altitudeOffsets[index] ?? 0), 1),
    angleOfAttackDeg: sensorValues.angleOfAttack,
    tetherTensionKg: sensorValues.tetherTension,
    currentLoadAmps: splitCurrent,
    heatIndex: sensorValues.heatIndex,
    powerKw: splitPower,
    windSpeed: sensorValues.windAtAltitude,
    stabilityIndex: sensorValues.stabilityIndex,
  }));
}

function deriveGridState(cityLoadKw, sensorValues) {
  const supportedLoadKw = round(sensorValues.powerOutput - sensorValues.batteryDelta, 1);
  const supplyBalance =
    sensorValues.powerOutput > cityLoadKw + 5
      ? "surplus"
      : sensorValues.powerOutput >= cityLoadKw - 5
        ? "meeting"
        : "shortfall";

  return {
    supportedLoadKw,
    surplusKw: round(Math.max(0, sensorValues.powerOutput - cityLoadKw), 1),
    shortfallKw: round(Math.max(0, cityLoadKw - supportedLoadKw), 1),
    supplyBalance,
    powerFlowDirection:
      sensorValues.batteryDelta > 1
        ? "charging"
        : sensorValues.batteryDelta < -1
          ? "discharging"
          : "balanced",
  };
}

export function buildEffectiveSnapshot(simSnapshot, bridgeState, mode) {
  const liveConnected =
    mode === "HARDWARE" && bridgeState.status === "connected" && bridgeState.lastPacket;
  const sensorValues = liveConnected
    ? buildHardwareSensorValues(bridgeState.lastPacket)
    : buildSimulationSensorValues(simSnapshot);

  if (!liveConnected) {
    return {
      snapshot: {
        ...simSnapshot,
        sensorValues,
        bridgeLive: false,
        bridgeMode: mode,
      },
      sensorValues,
      liveConnected: false,
    };
  }

  const gridState = deriveGridState(simSnapshot.cityLoadKw, sensorValues);
  const mirroredKites = buildMirroredKites(simSnapshot, sensorValues);
  const avgAltitude = round(average(mirroredKites.map((kite) => kite.altitude)), 1);

  return {
    snapshot: {
      ...simSnapshot,
      ...gridState,
      activeAlerts: simSnapshot.activeAlerts.filter((alert) => alert.id !== "dual-harvest"),
      dualHarvest: {
        ...simSnapshot.dualHarvest,
        active: false,
      },
      sensorValues,
      bridgeLive: true,
      bridgeMode: mode,
      simClock: sensorValues.simClock,
      groundWindSpeed: sensorValues.groundWind,
      windSpeedAtAltitude: sensorValues.windAtAltitude,
      windSpeedRange: {
        min: sensorValues.windAtAltitude,
        max: sensorValues.windAtAltitude,
      },
      avgAltitude,
      fleetPowerKw: sensorValues.powerOutput,
      powerKw: sensorValues.powerOutput,
      batterySocPct: sensorValues.batterySoc,
      batteryKwh: round((sensorValues.batterySoc / 100) * simSnapshot.batteryCapacityKwh, 1),
      netBatteryKw: sensorValues.batteryDelta,
      districtStatusLabel: gridState.supplyBalance.toUpperCase(),
      kites: mirroredKites,
    },
    sensorValues,
    liveConnected: true,
  };
}

export const SENSOR_DEFINITIONS = [
  {
    key: "tether-load",
    sensorName: "Tether load cell",
    hardwareDescription: "S-beam 200kg load cell + HX711 amplifier",
    formatValue: (values) => `${values.tetherTension.toFixed(1)} kgf`,
  },
  {
    key: "anemometer",
    sensorName: "Ground anemometer",
    hardwareDescription: "Ultrasonic anemometer at ground station",
    formatValue: (values) => `${values.groundWind.toFixed(1)} m/s ground | ${values.windAtAltitude.toFixed(1)} m/s aloft`,
  },
  {
    key: "watt-meter",
    sensorName: "Tether watt meter",
    hardwareDescription: "DC watt meter inline on tether",
    formatValue: (values) => `${values.powerOutput.toFixed(1)} kW | ${formatCurrent(values.currentLoad)} line`,
  },
  {
    key: "current-clamps",
    sensorName: "Bridle current clamps",
    hardwareDescription: "Current clamp meter on each of three bridle conductors",
    formatValue: (values) =>
      `${values.currentPerConductor1.toFixed(1)} / ${values.currentPerConductor2.toFixed(1)} / ${values.currentPerConductor3.toFixed(1)} A | heat ${values.heatIndex.toFixed(0)}`,
  },
  {
    key: "bms",
    sensorName: "Battery telemetry",
    hardwareDescription: "LiFePO4 BMS telemetry via UART",
    formatValue: (values) =>
      `${values.batterySoc.toFixed(1)}% | ${values.batteryVoltage.toFixed(1)} V | ${values.batteryDelta.toFixed(1)} kW | ${formatCurrent(values.batteryBusCurrent)} bus`,
  },
  {
    key: "gps",
    sensorName: "Ground station GPS",
    hardwareDescription: "GPS module with altitude estimate derived from encoder payout",
    formatValue: (values) => `${values.kiteAltitude.toFixed(1)} m estimated altitude`,
  },
  {
    key: "winch-encoder",
    sensorName: "Winch encoder",
    hardwareDescription: "Winch encoder pulse counter for tether payout",
    formatValue: (values) => `${values.tetherPayout.toFixed(1)} m payout | ${values.kiteAltitude.toFixed(1)} m altitude`,
  },
  {
    key: "imu",
    sensorName: "Bridle IMU",
    hardwareDescription: "IMU at bridle confluence point",
    formatValue: (values) => `stability ${values.stabilityIndex.toFixed(2)} | AoA ${values.angleOfAttack.toFixed(1)} deg`,
  },
  {
    key: "adsb",
    sensorName: "ADS-B receiver",
    hardwareDescription: "ADS-B USB receiver",
    formatValue: (values) => `${values.adsbAlert ? "ALERT" : "clear"} | ${values.nearestAircraftDistance.toFixed(1)} km`,
  },
  {
    key: "system-clock",
    sensorName: "Pi system clock",
    hardwareDescription: "Raspberry Pi system clock",
    formatValue: (values) => values.simClock,
  },
];

export function buildSensorRows(mode, bridgeState, simSnapshot, sensorValues) {
  const isLive = mode === "HARDWARE" && bridgeState.status === "connected" && bridgeState.lastPacket;
  const lastUpdated = isLive
    ? formatWallClock(sensorValues.lastPacketTimestamp)
    : simSnapshot.simClock;

  return SENSOR_DEFINITIONS.map((definition) => ({
    ...definition,
    value: definition.formatValue(sensorValues),
    sourceLabel: isLive ? LIVE_BADGE : SIM_BADGE,
    sourceTone: isLive ? "live" : "sim",
    lastUpdated,
  }));
}

export function buildSensorHealth(mode, bridgeState) {
  const totalSensors = SENSOR_DEFINITIONS.length;
  const liveSensors =
    mode === "HARDWARE" && bridgeState.status === "connected" && bridgeState.lastPacket
      ? totalSensors
      : 0;

  return {
    totalSensors,
    liveSensors,
    simFallbackSensors: totalSensors - liveSensors,
    lastFullPacketTimestamp: bridgeState.lastPacket
      ? formatWallClock(bridgeState.lastPacket.timestamp)
      : "--",
  };
}

export function buildExportRow(sensorValues) {
  return {
    simClock: sensorValues.simClock,
    tetherTension: sensorValues.tetherTension,
    groundWind: sensorValues.groundWind,
    windAtAltitude: sensorValues.windAtAltitude,
    powerOutput: sensorValues.powerOutput,
    currentLoad: sensorValues.currentLoad,
    currentPerConductor1: sensorValues.currentPerConductor1,
    currentPerConductor2: sensorValues.currentPerConductor2,
    currentPerConductor3: sensorValues.currentPerConductor3,
    heatIndex: sensorValues.heatIndex,
    batterySoc: sensorValues.batterySoc,
    batteryVoltage: sensorValues.batteryVoltage,
    batteryDelta: sensorValues.batteryDelta,
    kiteAltitude: sensorValues.kiteAltitude,
    tetherPayout: sensorValues.tetherPayout,
    stabilityIndex: sensorValues.stabilityIndex,
    angleOfAttack: sensorValues.angleOfAttack,
    adsbAlert: sensorValues.adsbAlert,
    nearestAircraftDistance: sensorValues.nearestAircraftDistance,
  };
}

export function createCsv(rows) {
  const lines = [EXPORT_HEADERS.join(",")];
  rows.forEach((row) => {
    lines.push(EXPORT_HEADERS.map((header) => escapeCsv(row[header])).join(","));
  });
  return lines.join("\n");
}

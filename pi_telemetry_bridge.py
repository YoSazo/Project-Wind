#!/usr/bin/env python3
from __future__ import annotations

import asyncio
import csv
import json
import logging
import math
import statistics
import time
from collections import OrderedDict, deque
from datetime import datetime
from pathlib import Path
from threading import Lock
from typing import Any, Deque, Dict, Iterable, Optional, Sequence, Set, Tuple

import websockets

try:
    import requests
except Exception:  # pragma: no cover - optional at development time
    requests = None

try:
    import serial
except Exception:  # pragma: no cover - optional at development time
    serial = None

try:
    import RPi.GPIO as GPIO
except Exception:  # pragma: no cover - optional at development time
    GPIO = None

try:
    from smbus2 import SMBus
except Exception:  # pragma: no cover - optional at development time
    SMBus = None

try:
    import spidev
except Exception:  # pragma: no cover - optional at development time
    spidev = None

CONFIG_PATH = Path("/home/pi/housebrain/config.json")
LOG_DIRECTORY = Path("/home/pi/housebrain/logs")
WS_HOST = "0.0.0.0"
WS_PORT = 8765
TETHER_ANGLE_RADIANS = math.radians(80)
CSV_HEADERS = [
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
]
DEFAULT_CONFIG: Dict[str, Any] = {
    "load_cell_calibration_factor": 1.0,
    "load_cell_zero_offset": 0.0,
    "encoder_meters_per_pulse": 0.001,
    "adsb_radius_km": 5.0,
    "adsb_altitude_tolerance_m": 200.0,
    "ground_station_latitude": None,
    "ground_station_longitude": None,
    "ground_station_altitude_m": 0.0,
    "hx711_timeout_s": 0.15,
    "serial_timeout_s": 0.2,
    "bms_timeout_s": 0.25,
    "dump1090_timeout_s": 0.25,
    "ina226_i2c_bus": 1,
    "ina226_shunt_ohms": 0.002,
    "ina226_max_current_amps": 120.0,
    "ina226_config_register": 0x4527,
    "mcp3008_spi_bus": 0,
    "mcp3008_spi_device": 0,
    "mcp3008_max_speed_hz": 1_350_000,
    "acs712_adc_vref": 3.3,
    "acs712_zero_offset_volts": [1.65, 1.65, 1.65],
    "acs712_sensitivity_volts_per_amp": [0.066, 0.066, 0.066],
    "mpu6050_i2c_bus": 1,
}


class SensorReadError(RuntimeError):
    pass


def clamp(value: float, minimum: float, maximum: float) -> float:
    return max(minimum, min(maximum, value))


def round_value(value: float, digits: int = 1) -> float:
    factor = 10 ** digits
    return round(value * factor) / factor


def format_clock(timestamp: int) -> str:
    return datetime.fromtimestamp(timestamp).strftime("%H:%M:%S")


def load_config() -> Dict[str, Any]:
    config = dict(DEFAULT_CONFIG)
    if not CONFIG_PATH.exists():
        logging.warning("Config file missing at %s, using safe defaults.", CONFIG_PATH)
        return config

    try:
        loaded = json.loads(CONFIG_PATH.read_text())
    except Exception as exc:  # pragma: no cover - runtime path on Pi
        logging.warning("Failed to read %s: %s. Using safe defaults.", CONFIG_PATH, exc)
        return config

    if not isinstance(loaded, dict):
        logging.warning("Config file %s is not a JSON object. Using safe defaults.", CONFIG_PATH)
        return config

    config.update(loaded)
    return config


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    radius_km = 6371.0
    lat1_rad = math.radians(lat1)
    lat2_rad = math.radians(lat2)
    delta_lat = math.radians(lat2 - lat1)
    delta_lon = math.radians(lon2 - lon1)
    a = (
        math.sin(delta_lat / 2) ** 2
        + math.cos(lat1_rad) * math.cos(lat2_rad) * math.sin(delta_lon / 2) ** 2
    )
    c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
    return radius_km * c


def signed_word(value: int) -> int:
    return value - 0x10000 if value & 0x8000 else value


def swap_word(value: int) -> int:
    return ((value & 0xFF) << 8) | ((value >> 8) & 0xFF)


class CsvTelemetryLogger:
    def __init__(self, log_directory: Path) -> None:
        self.log_directory = log_directory
        self.log_directory.mkdir(parents=True, exist_ok=True)
        self.current_day: Optional[str] = None
        self.current_path: Optional[Path] = None

    def write(self, row: Dict[str, Any], timestamp: int) -> None:
        day_key = datetime.fromtimestamp(timestamp).strftime("%Y-%m-%d")
        path = self.log_directory / f"telemetry_{day_key}.csv"
        file_exists = path.exists()

        with path.open("a", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=CSV_HEADERS)
            if not file_exists:
                writer.writeheader()
            writer.writerow(row)


class BaseReader:
    name = "sensor"

    def read(self, context: Dict[str, Any]) -> Dict[str, Any]:
        raise NotImplementedError

    def close(self) -> None:
        return None


class HX711Reader(BaseReader):
    name = "hx711"

    def __init__(self, config: Dict[str, Any]) -> None:
        self.dout_pin = 20
        self.clk_pin = 21
        self.calibration_factor = float(config["load_cell_calibration_factor"])
        self.zero_offset = float(config.get("load_cell_zero_offset", 0.0))
        self.timeout_s = float(config.get("hx711_timeout_s", 0.15))
        self._setup_done = False

    def _ensure_setup(self) -> None:
        if self._setup_done:
            return
        if GPIO is None:
            raise SensorReadError("RPi.GPIO module is unavailable")
        GPIO.setwarnings(False)
        GPIO.setmode(GPIO.BCM)
        GPIO.setup(self.dout_pin, GPIO.IN)
        GPIO.setup(self.clk_pin, GPIO.OUT)
        GPIO.output(self.clk_pin, False)
        self._setup_done = True

    def _read_raw(self) -> int:
        self._ensure_setup()
        deadline = time.monotonic() + self.timeout_s
        while GPIO.input(self.dout_pin) == 1:
            if time.monotonic() > deadline:
                raise SensorReadError("HX711 did not become ready before timeout")
            time.sleep(0.001)

        value = 0
        for _ in range(24):
            GPIO.output(self.clk_pin, True)
            value = (value << 1) | GPIO.input(self.dout_pin)
            GPIO.output(self.clk_pin, False)

        GPIO.output(self.clk_pin, True)
        GPIO.output(self.clk_pin, False)

        if value & 0x800000:
            value -= 1 << 24
        return value

    def read(self, context: Dict[str, Any]) -> Dict[str, Any]:
        raw_value = self._read_raw()
        if self.calibration_factor == 0:
            raise SensorReadError("load_cell_calibration_factor cannot be zero")
        tether_tension = (raw_value - self.zero_offset) / self.calibration_factor
        return {"tetherTension": round_value(tether_tension, 1)}


class AnemometerReader(BaseReader):
    name = "anemometer"

    def __init__(self, config: Dict[str, Any]) -> None:
        self.port = "/dev/ttyUSB0"
        self.baudrate = 9600
        self.timeout_s = float(config.get("serial_timeout_s", 0.2))
        self.connection = None

    def _ensure_connection(self):
        if self.connection is not None:
            return self.connection
        if serial is None:
            raise SensorReadError("pyserial is unavailable")
        self.connection = serial.Serial(self.port, self.baudrate, timeout=self.timeout_s)
        return self.connection

    def _parse_sentence(self, sentence: str) -> float:
        cleaned = sentence.strip()
        if not cleaned:
            raise SensorReadError("empty anemometer sentence")
        if cleaned.startswith("$"):
            cleaned = cleaned[1:]
        if "*" in cleaned:
            cleaned = cleaned.split("*", 1)[0]

        parts = cleaned.split(",")
        if len(parts) >= 6 and parts[0].endswith("MWV"):
            speed = float(parts[3])
            unit = parts[4].upper()
            status = parts[5].upper()
            if status != "A":
                raise SensorReadError("anemometer reported invalid status")
            if unit == "M":
                return speed
            if unit == "K":
                return speed / 3.6
            if unit == "N":
                return speed * 0.514444
        raise SensorReadError(f"unsupported anemometer sentence: {sentence.strip()}")

    def read(self, context: Dict[str, Any]) -> Dict[str, Any]:
        connection = self._ensure_connection()
        deadline = time.monotonic() + max(self.timeout_s, 0.2)
        while time.monotonic() < deadline:
            line = connection.readline().decode("ascii", errors="ignore")
            if not line:
                continue
            try:
                ground_wind = self._parse_sentence(line)
                return {"groundWind": round_value(ground_wind, 1)}
            except SensorReadError:
                continue
        raise SensorReadError("no valid anemometer sentence received")

    def close(self) -> None:
        if self.connection is not None:
            self.connection.close()
            self.connection = None


class INA226Reader(BaseReader):
    name = "ina226"
    REG_CONFIG = 0x00
    REG_BUS_VOLTAGE = 0x02
    REG_CURRENT = 0x04
    REG_CALIBRATION = 0x05

    def __init__(self, config: Dict[str, Any]) -> None:
        self.bus_number = int(config.get("ina226_i2c_bus", 1))
        self.address = 0x40
        self.shunt_ohms = float(config.get("ina226_shunt_ohms", 0.002))
        self.max_current = float(config.get("ina226_max_current_amps", 120.0))
        self.config_register = int(config.get("ina226_config_register", 0x4527))
        self.current_lsb = self.max_current / 32768.0
        self.calibration = int(0.00512 / (self.current_lsb * self.shunt_ohms))
        self.bus = None
        self._configured = False

    def _ensure_bus(self):
        if self.bus is not None:
            return self.bus
        if SMBus is None:
            raise SensorReadError("smbus2 is unavailable")
        self.bus = SMBus(self.bus_number)
        return self.bus

    def _ensure_configured(self) -> None:
        if self._configured:
            return
        bus = self._ensure_bus()
        bus.write_word_data(self.address, self.REG_CONFIG, swap_word(self.config_register))
        bus.write_word_data(self.address, self.REG_CALIBRATION, swap_word(self.calibration))
        self._configured = True

    def _read_register(self, register: int) -> int:
        bus = self._ensure_bus()
        raw = bus.read_word_data(self.address, register)
        return swap_word(raw)

    def read(self, context: Dict[str, Any]) -> Dict[str, Any]:
        self._ensure_configured()
        bus_voltage = self._read_register(self.REG_BUS_VOLTAGE) * 0.00125
        current = signed_word(self._read_register(self.REG_CURRENT)) * self.current_lsb
        power_output = abs(bus_voltage * current) / 1000.0
        return {
            "powerOutput": round_value(power_output, 3),
            "batteryVoltage": round_value(bus_voltage, 2),
        }

    def close(self) -> None:
        if self.bus is not None:
            self.bus.close()
            self.bus = None


class ACS712Reader(BaseReader):
    name = "acs712"

    def __init__(self, config: Dict[str, Any]) -> None:
        self.channels = (0, 1, 2)
        self.bus_number = int(config.get("mcp3008_spi_bus", 0))
        self.device_number = int(config.get("mcp3008_spi_device", 0))
        self.max_speed_hz = int(config.get("mcp3008_max_speed_hz", 1_350_000))
        self.vref = float(config.get("acs712_adc_vref", 3.3))
        self.zero_offsets = list(config.get("acs712_zero_offset_volts", [1.65, 1.65, 1.65]))
        self.sensitivities = list(config.get("acs712_sensitivity_volts_per_amp", [0.066, 0.066, 0.066]))
        self.spi = None

    def _ensure_spi(self):
        if self.spi is not None:
            return self.spi
        if spidev is None:
            raise SensorReadError("spidev is unavailable")
        self.spi = spidev.SpiDev()
        self.spi.open(self.bus_number, self.device_number)
        self.spi.max_speed_hz = self.max_speed_hz
        return self.spi

    def _read_channel(self, channel: int) -> int:
        if channel < 0 or channel > 7:
            raise SensorReadError(f"invalid ADC channel {channel}")
        spi = self._ensure_spi()
        response = spi.xfer2([1, (8 + channel) << 4, 0])
        return ((response[1] & 0x03) << 8) | response[2]

    def read(self, context: Dict[str, Any]) -> Dict[str, Any]:
        readings = []
        for index, channel in enumerate(self.channels):
            raw = self._read_channel(channel)
            voltage = (raw * self.vref) / 1023.0
            offset = float(self.zero_offsets[index])
            sensitivity = float(self.sensitivities[index])
            if sensitivity == 0:
                raise SensorReadError("ACS712 sensitivity cannot be zero")
            current = abs((voltage - offset) / sensitivity)
            readings.append(round_value(current, 2))

        return {
            "currentConductor1": readings[0],
            "currentConductor2": readings[1],
            "currentConductor3": readings[2],
        }

    def close(self) -> None:
        if self.spi is not None:
            self.spi.close()
            self.spi = None


class JBDBMSReader(BaseReader):
    name = "bms"
    STATUS_COMMAND = bytes.fromhex("DD A5 03 00 FF FD 77")

    def __init__(self, config: Dict[str, Any]) -> None:
        self.port = "/dev/ttyUSB1"
        self.baudrate = 115200
        self.timeout_s = float(config.get("bms_timeout_s", 0.25))
        self.connection = None

    def _ensure_connection(self):
        if self.connection is not None:
            return self.connection
        if serial is None:
            raise SensorReadError("pyserial is unavailable")
        self.connection = serial.Serial(self.port, self.baudrate, timeout=self.timeout_s)
        return self.connection

    def _read_frame(self) -> bytes:
        connection = self._ensure_connection()
        connection.reset_input_buffer()
        connection.write(self.STATUS_COMMAND)
        connection.flush()
        header = connection.read(4)
        if len(header) != 4:
            raise SensorReadError("BMS header read timed out")
        if header[0] != 0xDD:
            raise SensorReadError("BMS header prefix invalid")
        length = header[3]
        payload = connection.read(length + 3)
        if len(payload) != length + 3:
            raise SensorReadError("BMS payload read timed out")
        frame = header + payload
        if frame[-1] != 0x77:
            raise SensorReadError("BMS frame terminator invalid")
        return frame

    def read(self, context: Dict[str, Any]) -> Dict[str, Any]:
        frame = self._read_frame()
        payload_length = frame[3]
        payload = frame[4 : 4 + payload_length]
        if len(payload) < 20:
            raise SensorReadError("BMS payload too short for SOC parsing")

        total_voltage = int.from_bytes(payload[0:2], byteorder="big") / 100.0
        current_raw = signed_word(int.from_bytes(payload[2:4], byteorder="big"))
        current = current_raw / 100.0
        battery_soc = float(payload[19])
        battery_delta = (total_voltage * current) / 1000.0
        return {
            "batterySoc": round_value(battery_soc, 1),
            "batteryDelta": round_value(battery_delta, 3),
        }

    def close(self) -> None:
        if self.connection is not None:
            self.connection.close()
            self.connection = None


class QuadratureEncoderReader(BaseReader):
    name = "encoder"
    TRANSITIONS = {
        0b0001: 1,
        0b0010: -1,
        0b0100: -1,
        0b0111: 1,
        0b1000: 1,
        0b1011: -1,
        0b1101: -1,
        0b1110: 1,
    }

    def __init__(self, config: Dict[str, Any]) -> None:
        self.pin_a = 17
        self.pin_b = 18
        self.meters_per_pulse = float(config.get("encoder_meters_per_pulse", 0.001))
        self.pulse_count = 0
        self.last_state = 0
        self.lock = Lock()
        self._setup_done = False

    def _ensure_setup(self) -> None:
        if self._setup_done:
            return
        if GPIO is None:
            raise SensorReadError("RPi.GPIO module is unavailable")
        GPIO.setwarnings(False)
        GPIO.setmode(GPIO.BCM)
        GPIO.setup(self.pin_a, GPIO.IN, pull_up_down=GPIO.PUD_UP)
        GPIO.setup(self.pin_b, GPIO.IN, pull_up_down=GPIO.PUD_UP)
        self.last_state = (GPIO.input(self.pin_a) << 1) | GPIO.input(self.pin_b)
        GPIO.add_event_detect(self.pin_a, GPIO.BOTH, callback=self._on_edge)
        GPIO.add_event_detect(self.pin_b, GPIO.BOTH, callback=self._on_edge)
        self._setup_done = True

    def _on_edge(self, channel: int) -> None:
        state = (GPIO.input(self.pin_a) << 1) | GPIO.input(self.pin_b)
        transition = (self.last_state << 2) | state
        delta = self.TRANSITIONS.get(transition, 0)
        with self.lock:
            self.pulse_count += delta
            self.last_state = state

    def read(self, context: Dict[str, Any]) -> Dict[str, Any]:
        self._ensure_setup()
        with self.lock:
            pulses = self.pulse_count
        tether_payout = max(0.0, pulses * self.meters_per_pulse)
        kite_altitude = tether_payout * math.sin(TETHER_ANGLE_RADIANS)
        return {
            "tetherPayout": round_value(tether_payout, 3),
            "kiteAltitude": round_value(kite_altitude, 3),
        }


class MPU6050Reader(BaseReader):
    name = "mpu6050"
    REG_PWR_MGMT_1 = 0x6B
    REG_ACCEL_XOUT_H = 0x3B

    def __init__(self, config: Dict[str, Any]) -> None:
        self.bus_number = int(config.get("mpu6050_i2c_bus", 1))
        self.address = 0x68
        self.bus = None
        self._configured = False
        self.angular_samples: Deque[Tuple[float, float]] = deque()

    def _ensure_bus(self):
        if self.bus is not None:
            return self.bus
        if SMBus is None:
            raise SensorReadError("smbus2 is unavailable")
        self.bus = SMBus(self.bus_number)
        return self.bus

    def _ensure_configured(self) -> None:
        if self._configured:
            return
        bus = self._ensure_bus()
        bus.write_byte_data(self.address, self.REG_PWR_MGMT_1, 0)
        self._configured = True

    def _read_word(self, register: int) -> int:
        bus = self._ensure_bus()
        high = bus.read_byte_data(self.address, register)
        low = bus.read_byte_data(self.address, register + 1)
        return signed_word((high << 8) | low)

    def read(self, context: Dict[str, Any]) -> Dict[str, Any]:
        self._ensure_configured()
        accel_x = self._read_word(0x3B) / 16384.0
        accel_y = self._read_word(0x3D) / 16384.0
        accel_z = self._read_word(0x3F) / 16384.0
        gyro_x = self._read_word(0x43) / 131.0
        gyro_y = self._read_word(0x45) / 131.0
        gyro_z = self._read_word(0x47) / 131.0

        pitch = math.degrees(math.atan2(accel_x, math.sqrt(accel_y ** 2 + accel_z ** 2)))
        roll = math.degrees(math.atan2(accel_y, accel_z if accel_z else 1e-6))
        angular_speed = math.sqrt(gyro_x ** 2 + gyro_y ** 2 + gyro_z ** 2)
        now = time.time()
        self.angular_samples.append((now, angular_speed))
        while self.angular_samples and now - self.angular_samples[0][0] > 5.0:
            self.angular_samples.popleft()

        values = [sample for _, sample in self.angular_samples]
        variance = statistics.pvariance(values) if len(values) > 1 else 0.0
        stability_index = max(0.0, 1.0 - (variance / 0.5))
        return {
            "imuPitch": round_value(pitch, 2),
            "imuRoll": round_value(roll, 2),
            "imuAngularVariance": round_value(variance, 4),
            "stabilityIndex": round_value(stability_index, 4),
        }

    def close(self) -> None:
        if self.bus is not None:
            self.bus.close()
            self.bus = None


class Dump1090Reader(BaseReader):
    name = "dump1090"

    def __init__(self, config: Dict[str, Any]) -> None:
        self.url = "http://localhost:8080/data/aircraft.json"
        self.timeout_s = float(config.get("dump1090_timeout_s", 0.25))
        self.radius_km = float(config.get("adsb_radius_km", 5.0))
        self.altitude_tolerance_m = float(config.get("adsb_altitude_tolerance_m", 200.0))
        self.home_lat = config.get("ground_station_latitude")
        self.home_lon = config.get("ground_station_longitude")
        self.home_alt_m = float(config.get("ground_station_altitude_m", 0.0))

    def _aircraft_altitude_m(self, aircraft: Dict[str, Any]) -> Optional[float]:
        altitude = aircraft.get("alt_geom")
        if altitude in (None, "ground"):
            altitude = aircraft.get("alt_baro")
        if altitude in (None, "ground"):
            return None
        try:
            return float(altitude) * 0.3048
        except (TypeError, ValueError):
            return None

    def read(self, context: Dict[str, Any]) -> Dict[str, Any]:
        if requests is None:
            raise SensorReadError("requests module is unavailable")
        if self.home_lat is None or self.home_lon is None:
            raise SensorReadError("ground_station_latitude and ground_station_longitude must be set in config.json")

        response = requests.get(self.url, timeout=self.timeout_s)
        response.raise_for_status()
        payload = response.json()
        aircraft_list = payload.get("aircraft", [])
        kite_altitude = float(context.get("kiteAltitude", 0.0))
        kite_absolute_altitude = self.home_alt_m + kite_altitude

        nearest_any: Optional[float] = None
        nearest_alert: Optional[float] = None
        for aircraft in aircraft_list:
            lat = aircraft.get("lat")
            lon = aircraft.get("lon")
            if lat is None or lon is None:
                continue

            distance_km = haversine_km(float(self.home_lat), float(self.home_lon), float(lat), float(lon))
            nearest_any = distance_km if nearest_any is None else min(nearest_any, distance_km)
            altitude_m = self._aircraft_altitude_m(aircraft)
            if altitude_m is None:
                continue
            if (
                distance_km <= self.radius_km
                and abs(altitude_m - kite_absolute_altitude) <= self.altitude_tolerance_m
            ):
                nearest_alert = distance_km if nearest_alert is None else min(nearest_alert, distance_km)

        nearest_aircraft_km = nearest_any if nearest_any is not None else 999.0
        adsb_alert = nearest_alert is not None
        return {
            "adsbAlert": adsb_alert,
            "nearestAircraftKm": round_value(nearest_alert if adsb_alert else nearest_aircraft_km, 2),
        }


class TelemetryBroadcaster:
    def __init__(self) -> None:
        self.clients: Set[Any] = set()
        self.last_message: Optional[str] = None

    async def handler(self, websocket) -> None:
        self.clients.add(websocket)
        if self.last_message is not None:
            await websocket.send(self.last_message)
        try:
            async for _ in websocket:
                pass
        finally:
            self.clients.discard(websocket)

    async def broadcast(self, message: str) -> None:
        self.last_message = message
        if not self.clients:
            return
        stale = []
        for client in list(self.clients):
            try:
                await client.send(message)
            except Exception:
                stale.append(client)
        for client in stale:
            self.clients.discard(client)


class PiTelemetryBridge:
    def __init__(self, config: Dict[str, Any]) -> None:
        self.config = config
        self.logger = CsvTelemetryLogger(Path(config.get("log_directory", LOG_DIRECTORY)))
        self.error_counts: Dict[str, int] = OrderedDict()
        self.last_known: Dict[str, Dict[str, Any]] = {
            "hx711": {"tetherTension": 0.0},
            "anemometer": {"groundWind": 0.0},
            "ina226": {"powerOutput": 0.0, "batteryVoltage": 0.0},
            "acs712": {
                "currentConductor1": 0.0,
                "currentConductor2": 0.0,
                "currentConductor3": 0.0,
            },
            "bms": {"batterySoc": 0.0, "batteryDelta": 0.0},
            "encoder": {"tetherPayout": 0.0, "kiteAltitude": 0.0},
            "mpu6050": {
                "imuPitch": 0.0,
                "imuRoll": 0.0,
                "imuAngularVariance": 0.0,
                "stabilityIndex": 1.0,
            },
            "dump1090": {"adsbAlert": False, "nearestAircraftKm": 999.0},
        }
        self.readers = OrderedDict(
            [
                ("hx711", HX711Reader(config)),
                ("anemometer", AnemometerReader(config)),
                ("ina226", INA226Reader(config)),
                ("acs712", ACS712Reader(config)),
                ("bms", JBDBMSReader(config)),
                ("encoder", QuadratureEncoderReader(config)),
                ("mpu6050", MPU6050Reader(config)),
                ("dump1090", Dump1090Reader(config)),
            ]
        )
        for name in self.readers:
            self.error_counts[name] = 0

    def close(self) -> None:
        for reader in self.readers.values():
            try:
                reader.close()
            except Exception:
                continue
        if GPIO is not None:
            try:
                GPIO.cleanup()
            except Exception:
                pass

    def _read_reader(self, name: str, context: Dict[str, Any]) -> Dict[str, Any]:
        reader = self.readers[name]
        try:
            values = reader.read(context)
            self.last_known[name] = values
            return values
        except Exception as exc:
            self.error_counts[name] += 1
            logging.warning("%s read failed (%s). Using last known good values.", name, exc)
            return dict(self.last_known[name])

    def startup_health_report(self) -> None:
        print("Sensor health check:")
        context: Dict[str, Any] = {}
        for name in self.readers:
            reader = self.readers[name]
            try:
                values = reader.read(context)
                self.last_known[name] = values
                context.update(values)
                summary = ", ".join(f"{key}={value}" for key, value in values.items())
                print(f"  [OK]   {name:<10} {summary}")
            except Exception as exc:
                print(f"  [WARN] {name:<10} {exc}")
        print("Starting 1Hz broadcast loop.")

    def build_packet(self, timestamp: int) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        context: Dict[str, Any] = {}
        context.update(self._read_reader("hx711", context))
        context.update(self._read_reader("anemometer", context))
        context.update(self._read_reader("ina226", context))
        context.update(self._read_reader("acs712", context))
        context.update(self._read_reader("bms", context))
        context.update(self._read_reader("encoder", context))
        context.update(self._read_reader("mpu6050", context))
        context.update(self._read_reader("dump1090", context))

        packet = {
            "timestamp": timestamp,
            "tetherTension": round_value(float(context["tetherTension"]), 1),
            "groundWind": round_value(float(context["groundWind"]), 1),
            "powerOutput": round_value(float(context["powerOutput"]), 3),
            "currentConductor1": round_value(float(context["currentConductor1"]), 2),
            "currentConductor2": round_value(float(context["currentConductor2"]), 2),
            "currentConductor3": round_value(float(context["currentConductor3"]), 2),
            "batterySoc": round_value(float(context["batterySoc"]), 1),
            "batteryVoltage": round_value(float(context["batteryVoltage"]), 2),
            "batteryDelta": round_value(float(context["batteryDelta"]), 3),
            "tetherPayout": round_value(float(context["tetherPayout"]), 3),
            "imuPitch": round_value(float(context["imuPitch"]), 2),
            "imuRoll": round_value(float(context["imuRoll"]), 2),
            "imuAngularVariance": round_value(float(context["imuAngularVariance"]), 4),
            "adsbAlert": bool(context["adsbAlert"]),
            "nearestAircraftKm": round_value(float(context["nearestAircraftKm"]), 2),
        }

        wind_at_altitude = packet["groundWind"] * math.pow(max(context["kiteAltitude"], 10.0) / 10.0, 0.14)
        current_load = (
            packet["currentConductor1"] + packet["currentConductor2"] + packet["currentConductor3"]
        )
        max_current = max(
            packet["currentConductor1"],
            packet["currentConductor2"],
            packet["currentConductor3"],
        )
        heat_index = clamp((max_current / 70.0) * 100.0, 0.0, 100.0)
        csv_row = {
            "simClock": format_clock(timestamp),
            "tetherTension": packet["tetherTension"],
            "groundWind": packet["groundWind"],
            "windAtAltitude": round_value(wind_at_altitude, 1),
            "powerOutput": packet["powerOutput"],
            "currentLoad": round_value(current_load, 1),
            "currentPerConductor1": packet["currentConductor1"],
            "currentPerConductor2": packet["currentConductor2"],
            "currentPerConductor3": packet["currentConductor3"],
            "heatIndex": round_value(heat_index, 0),
            "batterySoc": packet["batterySoc"],
            "batteryVoltage": packet["batteryVoltage"],
            "batteryDelta": packet["batteryDelta"],
            "kiteAltitude": round_value(float(context["kiteAltitude"]), 1),
            "tetherPayout": packet["tetherPayout"],
            "stabilityIndex": round_value(float(context["stabilityIndex"]), 2),
            "angleOfAttack": packet["imuPitch"],
            "adsbAlert": packet["adsbAlert"],
            "nearestAircraftDistance": packet["nearestAircraftKm"],
        }
        return packet, csv_row

    async def run(self, broadcaster: TelemetryBroadcaster) -> None:
        next_tick = math.ceil(time.time())
        while True:
            sleep_for = next_tick - time.time()
            if sleep_for > 0:
                await asyncio.sleep(sleep_for)
            timestamp = int(time.time())
            packet, csv_row = self.build_packet(timestamp)
            message = json.dumps(packet, separators=(",", ":"))
            await broadcaster.broadcast(message)
            self.logger.write(csv_row, timestamp)
            next_tick += 1
            while next_tick <= time.time():
                next_tick += 1


async def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
    )
    config = load_config()
    bridge = PiTelemetryBridge(config)
    bridge.startup_health_report()
    broadcaster = TelemetryBroadcaster()

    try:
        async with websockets.serve(broadcaster.handler, WS_HOST, WS_PORT, ping_interval=20, ping_timeout=20):
            logging.info("Telemetry bridge serving on ws://%s:%s", WS_HOST, WS_PORT)
            await bridge.run(broadcaster)
    finally:
        bridge.close()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass



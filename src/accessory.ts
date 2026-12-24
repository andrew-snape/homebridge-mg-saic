/**
 * A single MG4 exposed as one HomeKit accessory with several services.
 *
 * Field mapping is taken from a live capture against the primary MG4 (see
 * the "Confirmed field mapping" section of mg-saic-homebridge-brief.md):
 *
 *   lockStatus                        1 = locked, 0 = unlocked
 *   driverDoor / passengerDoor /
 *   rearLeftDoor / rearRightDoor      0 = closed, non-zero = open
 *   bootStatus / bonnetStatus         0 = closed, non-zero = open
 *   remoteClimateStatus               0 = off, 2 = heat, 3 = cool, 4 = fan only
 *   bmsPackSOCDsp                     tenths of a percent (680 -> 68.0%)
 *   bmsChrgSts                        1, 3, 10, 12 = charging, anything else = not (see CHARGING_CODES)
 *   ccuOnbdChrgrPlugOn                0 = unplugged, 1 = plugged in
 *
 * Tyre pressure, odometer and trip data are deliberately left out, per the
 * brief: they exist in the API but have no sensible HomeKit home.
 *
 * LockMechanism is writable: setting it in HomeKit sends a real lock/unlock
 * command via /vehicle/control. Confirmed working against a real MG4,
 * unlocking actually opens the doors.
 *
 * interiorTemperature and exteriorTemperature drive two TemperatureSensor
 * services. The API has occasionally been seen to return -128 for fields
 * it can't report (see tyre pressure fields in a live capture), so both
 * readers treat implausible values as a fault rather than trusting them.
 *
 * Heated seats, rear defrost, front defrost and cabin pre-conditioning are writable
 * Switches, same as LockMechanism. Heated seats/rear defrost are confirmed
 * working against real hardware; pre-conditioning is wired to
 * /vehicle/control (rvcReqType "6"), confirmed working in 0.9.4. Note it asks
 * for a fixed 22C with the compressor off, which on an MG4 means heat - see
 * docs/API.md before changing the fan/temperature values.
 * Heated seats/rear defrost are off by default (enableHeatedSeats/
 * enableRearDefrost default to false) until tested. Seat heat is labelled by
 * physical side (left/right) rather than driver/passenger, since the status
 * API uses positional field names
 * (frontLeftSeatHeatLevel) while the reference client's own naming is
 * functional (driver/passenger) - conflating the two would risk labelling
 * the wrong seat depending on market.
 *
 * Front defrost (enableFrontDefrost, off by default, not yet confirmed against real
 * hardware) reuses the same rvcReqType "6" climate command as pre-conditioning, but with
 * fan speed 5 instead of the usual 2 - the exact combination the fan-speed comment above
 * warns not to use for ordinary heat/cool, confirmed instead as the dedicated defrost
 * trigger by townsmcp/mg-saic-ha's own reference client. Its On/Off state is tracked
 * locally rather than read back from the car (see setFrontDefrost), since the car has no
 * confirmed status field for it and auto-cancels after roughly 10 minutes on its own.
 *
 * Pre-conditioning is exposed as two separate HeaterCooler services, "Cabin Heat"
 * and "Cabin Cool", rather than one tile with a mode toggle. Each is locked to a
 * single TargetHeaterCoolerState (HEAT or COOL respectively, via validValues) and
 * carries its own remembered target temperature (_heatTargetTemp/_coolTargetTemp,
 * 17-33 °C) and its own threshold-temperature characteristic. Turning Heat's
 * Active on sends startClimate with the compressor off, and immediately mirrors
 * Active=INACTIVE onto the Cool tile, since the car only has one underlying
 * climate system - the two tiles can't both be running at once.
 * CurrentHeaterCoolerState per tile is derived from remoteClimateStatus
 * (2=HEATING for the Heat tile, 3=COOLING for the Cool tile, anything else reads
 * as INACTIVE on both). If the target temperature is changed on a tile that's
 * currently active, startClimate is re-sent immediately with the new index so
 * the car adjusts. Two separate tiles (rather than one with a mode icon) make
 * each side independently addressable from Siri and HomeKit Automations, e.g.
 * "turn on Cabin Heat" or a 7am/2pm scheduled switch.
 *
 * Cabin Cool's Active toggle is disabled (setCoolActive rejects turning it on):
 * a real MG4 test confirmed sending the compressor flag (see docs/API.md) does
 * not cool the car, it runs the PTC heater at maximum instead - both
 * remoteClimateStatus and the iSmart app agreed. See TESTING.md for the
 * comparison against townsmcp/mg-saic-ha's MG4 profile, which rules out fan
 * speed as the cause but doesn't explain the reversal either. Turning Cool off
 * still works, in case a genuinely cooling car (remoteClimateStatus 3 from some
 * other trigger) needs to be stopped from HomeKit.
 *
 * Window open/close was tried and confirmed NOT to work: the car
 * consistently rejects the command with "Request failed. Please check the
 * vehicle status and try again." regardless of lock state, door-open state,
 * or being freshly started. There's no HomeKit switch for it. The
 * low-level request is still in saic-client.ts (controlWindow/WINDOW_ID)
 * in case a future firmware update or a different vehicle behaves
 * differently, but nothing in this accessory calls it. See CHANGELOG.md.
 *
 * Locking the car while it isn't already known to be plugged in triggers a short
 * burst of extra polls (see detectLockEngaged/startLockRefreshSequence), so a
 * plug-in right after arriving home is caught within a few minutes instead of
 * waiting out the charging-skip streak above or the full configured poll interval.
 * Ported from mg-saic-ha's lock-engaged post-shutdown refresh sequence.
 */

import type { API, PlatformAccessory, Service, Characteristic, CharacteristicValue } from 'homebridge';
import { SaicClient, SaicError } from './saic-client.js';

// Door field→service-index mapping, used in both setupContactSensors and pushStatusCharacteristics.
const DOOR_FIELDS: [string, string][] = [
  ['Driver door',      'driverDoor'],
  ['Passenger door',   'passengerDoor'],
  ['Rear left door',   'rearLeftDoor'],
  ['Rear right door',  'rearRightDoor'],
  ['Boot',             'bootStatus'],
  ['Bonnet',           'bonnetStatus'],
];

// bmsChrgSts values that mean power is actually going into the battery. The others are not
// charging: 0 unplugged, 2 finished, 4 fault, 5 connecting, 7 plugged in, 8 stopped,
// 9 scheduled, 11/13/14 vehicle-to-load. Same set as mg-saic-client's own is-charging test.
const CHARGING_CODES = new Set([1, 3, 10, 12]);

// How long a HomeKit write waits for the car before answering. HAP-NodeJS warns at 3s and
// reports "No Response" at 9s, while a real command takes around 16s.
const HOMEKIT_REPLY_MS = 2_500;

type ControlKey = 'lock' | 'heat' | 'cool' | 'heatTemp' | 'coolTemp' | 'leftSeat' | 'rightSeat' | 'rearDefrost' | 'frontDefrost';

export interface AccessoryOpts {
  vin: string;
  log: { info(m: string): void; warn(m: string): void; debug(m: string): void };
  api: API;
  enablePreconditioning: boolean;
  enableDoorSensors: boolean;
  enableTemperatureSensors: boolean;
  enableHeatedSeats: boolean;
  enableRearDefrost: boolean;
  enableFrontDefrost: boolean;
}

// Loosely typed shapes returned by the SAIC API endpoints.
type StatusData    = Record<string, unknown>;
type ChargingData  = Record<string, unknown>;
type BasicStatus   = Record<string, unknown>;
type ChrgMgmtData  = Record<string, unknown>;

export class MgSaicAccessory {
  private accessory: PlatformAccessory;
  private client: SaicClient;
  vin: string;
  private log: AccessoryOpts['log'];
  private api: API;
  private Service: typeof Service;
  private Characteristic: typeof Characteristic;

  private enablePreconditioning: boolean;
  private enableDoorSensors: boolean;
  private enableTemperatureSensors: boolean;
  private enableHeatedSeats: boolean;
  private enableRearDefrost: boolean;
  private enableFrontDefrost: boolean;

  private batteryService!: Service;
  private lockService!: Service;
  private outletService!: Service;
  private heatService?: Service;
  private coolService?: Service;
  private contactServices?: Service[];
  private interiorTempService?: Service;
  private exteriorTempService?: Service;
  private leftSeatHeatService?: Service;
  private rightSeatHeatService?: Service;
  private rearDefrostService?: Service;
  private frontDefrostService?: Service;

  private _lastStatus:  StatusData   | null = null;
  private _lastCharging: ChargingData | null = null;
  // Consecutive poll cycles in which the charging query has been skipped because the
  // last successful reading showed the charger unplugged. A real Homebridge log showed
  // /vehicle/charging/mgmtData timing out after a full 60s on every single poll cycle for
  // over 90 minutes straight while /vehicle/status kept succeeding, i.e. the car was awake
  // and reachable, it just had nothing plugged in to report on. Skipping the doomed query
  // saves that 60s, but it's rechecked every CHARGING_RECHECK_CYCLES cycles in case a cable
  // gets plugged in while we're not looking.
  private _chargingSkipStreak = 0;
  private static readonly CHARGING_RECHECK_CYCLES = 4;
  // Last observed lockStatus, used to detect the unlocked -> locked transition that
  // kicks off the rapid refresh sequence below. Undefined until the first successful
  // poll, so we never fire on startup before we actually know the previous state.
  private _prevLockStatus?: number;
  private _lockRefreshTimer?: NodeJS.Timeout;
  // Delays (ms) between each extra poll once the lock-triggered rapid refresh sequence
  // starts, mirroring mg-saic-ha's post-shutdown refresh sequence: 1, 3, 7, 15, 25
  // minutes cumulative. Exits early as soon as a plug-in is seen.
  private static readonly LOCK_REFRESH_SEQUENCE_MS = [60_000, 120_000, 240_000, 480_000, 600_000];
  // Odometer at the last successful charging reading. If it has moved, the car has been
  // driven and the battery level is out of date, whatever the skip streak says.
  private _mileageAtCharging?: number;
  // What HomeKit has asked for but the car hasn't confirmed yet, so a poll in the meantime
  // doesn't flip the tile back. The id lets a newer request replace an older one.
  private _pending = new Map<ControlKey, { value: unknown; id: number }>();
  private _requestId = 0;
  // Counts commands the car accepted, so a poll that began before one can be ignored.
  private _commandsAccepted = 0;
  // Stable cache for the last known-good temperature values; named explicitly
  // to avoid hidden-class churn from dynamic property assignment.
  private _lastInteriorTemperature: number | null = null;
  private _lastExteriorTemperature: number | null = null;
  // User-chosen target temperature in °C (17-33) for each pre-conditioning tile.
  // Persists across on/off toggles so turning a tile back on reuses its last-set
  // temperature rather than resetting to 22 °C. Kept separate per tile since Heat
  // and Cool are now independent HeaterCooler services rather than one shared mode.
  private _heatTargetTemp = 22;
  private _coolTargetTemp = 22;
  // Tracks only what HomeKit last commanded for front defrost, not a value read back from
  // the car - see setFrontDefrost for why.
  private _frontDefrostActive = false;

  constructor(accessory: PlatformAccessory, client: SaicClient, {
    vin, log, api, enablePreconditioning, enableDoorSensors, enableTemperatureSensors,
    enableHeatedSeats, enableRearDefrost, enableFrontDefrost,
  }: AccessoryOpts) {
    this.accessory   = accessory;
    this.client      = client;
    this.vin         = vin;
    this.log         = log;
    this.api         = api;
    this.Service         = api.hap.Service;
    this.Characteristic  = api.hap.Characteristic;

    this.enablePreconditioning    = enablePreconditioning;
    this.enableDoorSensors        = enableDoorSensors;
    this.enableTemperatureSensors = enableTemperatureSensors;
    this.enableHeatedSeats        = enableHeatedSeats;
    this.enableRearDefrost        = enableRearDefrost;
    this.enableFrontDefrost       = enableFrontDefrost;

    this.setupInfoService();
    this.setupBatteryService();
    this.setupLockService();
    this.setupOutletService();
    if (this.enablePreconditioning)    this.setupPreconditioningHeaterCoolers();
    if (this.enableDoorSensors)        this.setupContactSensors();
    if (this.enableTemperatureSensors) this.setupTemperatureSensors();
    if (this.enableHeatedSeats)        this.setupHeatedSeatSwitches();
    if (this.enableRearDefrost)        this.setupRearDefrostSwitch();
    if (this.enableFrontDefrost)       this.setupFrontDefrostSwitch();
    this.logExposedServices();
  }

  /**
   * Says which switches and sensors this run actually put into HomeKit, and which
   * were left out because they're off in config. Every optional service here is
   * behind an enable* flag, and until this existed there was no way to tell from a
   * log whether a missing tile in the Home app meant "disabled in config" or
   * "something went wrong" - the startup log looked identical either way.
   */
  logExposedServices(): void {
    const exposed: string[] = ['Battery', 'Lock', 'Charging outlet'];
    const disabled: string[] = [];
    const record = (on: boolean, label: string): void => {
      (on ? exposed : disabled).push(label);
    };
    record(this.enablePreconditioning,    'Pre-conditioning (Cabin Heat / Cabin Cool)');
    record(this.enableDoorSensors,        'Door sensors');
    record(this.enableTemperatureSensors, 'Temperature sensors');
    record(this.enableHeatedSeats,        'Heated seats');
    record(this.enableRearDefrost,        'Rear defrost');
    record(this.enableFrontDefrost,       'Front defrost');

    this.log.info(`HomeKit services exposed: ${exposed.join(', ')}.`);
    if (disabled.length) {
      this.log.info(`Not exposed, disabled in config: ${disabled.join(', ')}.`);
    }
  }

  setupInfoService(): void {
    const info = this.accessory.getService(this.Service.AccessoryInformation)
      ?? this.accessory.addService(this.Service.AccessoryInformation);
    info
      .setCharacteristic(this.Characteristic.Manufacturer, 'MG')
      .setCharacteristic(this.Characteristic.Model, 'MG4')
      .setCharacteristic(this.Characteristic.SerialNumber, this.vin || 'unknown-vin');
  }

  setupBatteryService(): void {
    this.batteryService = this.accessory.getService(this.Service.Battery)
      ?? this.accessory.addService(this.Service.Battery);

    this.batteryService.getCharacteristic(this.Characteristic.BatteryLevel)
      .onGet(() => this.knownSoc() ?? this.lastShownSoc());

    this.batteryService.getCharacteristic(this.Characteristic.ChargingState)
      .onGet(() => this.readChargingState());

    this.batteryService.getCharacteristic(this.Characteristic.StatusLowBattery)
      .onGet(() => this.readLowBattery());
  }

  setupLockService(): void {
    this.lockService = this.accessory.getService(this.Service.LockMechanism)
      ?? this.accessory.addService(this.Service.LockMechanism);

    this.lockService.getCharacteristic(this.Characteristic.LockCurrentState)
      .onGet(() => this.readLockState());

    this.lockService.getCharacteristic(this.Characteristic.LockTargetState)
      .onGet(() => this.shownLockTarget())
      .onSet((value) => this.sendControl('lock', value, () => this.setLockTarget(value)));
  }

  setupOutletService(): void {
    this.outletService = this.accessory.getService(this.Service.Outlet)
      ?? this.accessory.addService(this.Service.Outlet);

    this.outletService.getCharacteristic(this.Characteristic.On)
      .onGet(() => this.readPluggedIn());

    this.outletService.getCharacteristic(this.Characteristic.OutletInUse)
      .onGet(() => this.readCharging());
  }

  setupPreconditioningHeaterCoolers(): void {
    // "Cabin Heat" — locked to TargetHeaterCoolerState.HEAT. Active on sends
    // startClimate with the compressor off (PTC resistive heater).
    this.heatService = this.accessory.getService('Cabin Heat')
      ?? this.accessory.addService(this.Service.HeaterCooler, 'Cabin Heat', 'preconditionHeat');

    this.heatService.getCharacteristic(this.Characteristic.Active)
      .onGet(() => this.shownActive('heat', this.readHeatActive()))
      .onSet((value) => {
        const on = value === this.Characteristic.Active.ACTIVE;
        return this.sendControl('heat', on, () => this.setHeatActive(on));
      });

    this.heatService.getCharacteristic(this.Characteristic.CurrentHeaterCoolerState)
      .onGet(() => (this.readHeatActive()
        ? this.Characteristic.CurrentHeaterCoolerState.HEATING
        : this.Characteristic.CurrentHeaterCoolerState.INACTIVE));

    // Only one valid value: this tile never offers a mode switch, it IS the heat mode.
    this.heatService.getCharacteristic(this.Characteristic.TargetHeaterCoolerState)
      .setProps({ validValues: [this.Characteristic.TargetHeaterCoolerState.HEAT] })
      .onGet(() => this.Characteristic.TargetHeaterCoolerState.HEAT)
      .onSet(() => { /* no-op: HEAT is the only valid value on this tile */ });

    this.heatService.getCharacteristic(this.Characteristic.CurrentTemperature)
      .setProps({ minValue: -50, maxValue: 80 })
      .onGet(() => this.readInteriorTempForClimate());

    this.heatService.getCharacteristic(this.Characteristic.HeatingThresholdTemperature)
      .setProps({ minValue: 17, maxValue: 33, minStep: 1 })
      .onGet(() => this._heatTargetTemp)
      .onSet((value) => this.sendControl('heatTemp', value, () => this.setHeatTemperature(value as number)));

    // "Cabin Cool" — locked to TargetHeaterCoolerState.COOL. Turning Active on
    // is disabled; see setCoolActive and TESTING.md for why.
    this.coolService = this.accessory.getService('Cabin Cool')
      ?? this.accessory.addService(this.Service.HeaterCooler, 'Cabin Cool', 'preconditionCool');

    this.coolService.getCharacteristic(this.Characteristic.Active)
      .onGet(() => this.shownActive('cool', this.readCoolActive()))
      .onSet((value) => {
        const on = value === this.Characteristic.Active.ACTIVE;
        return this.sendControl('cool', on, () => this.setCoolActive(on));
      });

    this.coolService.getCharacteristic(this.Characteristic.CurrentHeaterCoolerState)
      .onGet(() => (this.readCoolActive()
        ? this.Characteristic.CurrentHeaterCoolerState.COOLING
        : this.Characteristic.CurrentHeaterCoolerState.INACTIVE));

    this.coolService.getCharacteristic(this.Characteristic.TargetHeaterCoolerState)
      .setProps({ validValues: [this.Characteristic.TargetHeaterCoolerState.COOL] })
      .onGet(() => this.Characteristic.TargetHeaterCoolerState.COOL)
      .onSet(() => { /* no-op: COOL is the only valid value on this tile */ });

    this.coolService.getCharacteristic(this.Characteristic.CurrentTemperature)
      .setProps({ minValue: -50, maxValue: 80 })
      .onGet(() => this.readInteriorTempForClimate());

    this.coolService.getCharacteristic(this.Characteristic.CoolingThresholdTemperature)
      .setProps({ minValue: 17, maxValue: 33, minStep: 1 })
      .onGet(() => this._coolTargetTemp)
      .onSet((value) => this.sendControl('coolTemp', value, () => this.setCoolTemperature(value as number)));
  }

  setupContactSensors(): void {
    this.contactServices = DOOR_FIELDS.map(([name, field]) => {
      const subtype = field;
      const service = this.accessory.getService(name)
        ?? this.accessory.addService(this.Service.ContactSensor, name, subtype);
      service.getCharacteristic(this.Characteristic.ContactSensorState)
        .onGet(() => this.readContactState(field));
      return service;
    });
  }

  setupTemperatureSensors(): void {
    this.interiorTempService = this.accessory.getService('Interior temperature')
      ?? this.accessory.addService(this.Service.TemperatureSensor, 'Interior temperature', 'interiorTemperature');
    this.interiorTempService.getCharacteristic(this.Characteristic.CurrentTemperature)
      .setProps({ minValue: -50, maxValue: 80 })
      .onGet(() => this.readTemperature('interiorTemperature'));
    this.interiorTempService.getCharacteristic(this.Characteristic.StatusFault)
      .onGet(() => this.readTemperatureFault('interiorTemperature'));

    this.exteriorTempService = this.accessory.getService('Exterior temperature')
      ?? this.accessory.addService(this.Service.TemperatureSensor, 'Exterior temperature', 'exteriorTemperature');
    this.exteriorTempService.getCharacteristic(this.Characteristic.CurrentTemperature)
      .setProps({ minValue: -50, maxValue: 80 })
      .onGet(() => this.readTemperature('exteriorTemperature'));
    this.exteriorTempService.getCharacteristic(this.Characteristic.StatusFault)
      .onGet(() => this.readTemperatureFault('exteriorTemperature'));
  }

  setupHeatedSeatSwitches(): void {
    this.leftSeatHeatService = this.accessory.getService('Left seat heat')
      ?? this.accessory.addService(this.Service.Switch, 'Left seat heat', 'leftSeatHeat');
    this.leftSeatHeatService.getCharacteristic(this.Characteristic.On)
      .onGet(() => this.shownOn('leftSeat', this.readSeatHeat('frontLeftSeatHeatLevel')))
      .onSet((value) => this.sendControl('leftSeat', value, () => this.setSeatHeat('left', value as boolean)));

    this.rightSeatHeatService = this.accessory.getService('Right seat heat')
      ?? this.accessory.addService(this.Service.Switch, 'Right seat heat', 'rightSeatHeat');
    this.rightSeatHeatService.getCharacteristic(this.Characteristic.On)
      .onGet(() => this.shownOn('rightSeat', this.readSeatHeat('frontRightSeatHeatLevel')))
      .onSet((value) => this.sendControl('rightSeat', value, () => this.setSeatHeat('right', value as boolean)));
  }

  setupRearDefrostSwitch(): void {
    this.rearDefrostService = this.accessory.getService('Rear window defrost')
      ?? this.accessory.addService(this.Service.Switch, 'Rear window defrost', 'rearDefrost');
    this.rearDefrostService.getCharacteristic(this.Characteristic.On)
      .onGet(() => this.shownOn('rearDefrost', this.readRearDefrost()))
      .onSet((value) => this.sendControl('rearDefrost', value, () => this.setRearDefrost(value as boolean)));
  }

  setupFrontDefrostSwitch(): void {
    this.frontDefrostService = this.accessory.getService('Front window defrost')
      ?? this.accessory.addService(this.Service.Switch, 'Front window defrost', 'frontDefrost');
    this.frontDefrostService.getCharacteristic(this.Characteristic.On)
      .onGet(() => this.shownOn('frontDefrost', this._frontDefrostActive))
      .onSet((value) => this.sendControl('frontDefrost', value, () => this.setFrontDefrost(value as boolean)));
  }

  // ------------------------------------------------------------- data reads

  private basicStatus(): BasicStatus | undefined {
    return (this._lastStatus as { basicVehicleStatus?: BasicStatus } | null)?.basicVehicleStatus;
  }

  private chrgMgmtData(): ChrgMgmtData | undefined {
    return (this._lastCharging as { chrgMgmtData?: ChrgMgmtData } | null)?.chrgMgmtData;
  }

  /**
   * Battery level, or null when nothing has reported one yet. Falls back to the whole-percent
   * copy in the ordinary status (extendedData1, per mg-saic-ha's battery-electric handling;
   * not yet seen in a capture from this project's own car) if there's no charging reading.
   */
  knownSoc(): number | null {
    const soc = this.chrgMgmtData()?.['bmsPackSOCDsp'];
    if (typeof soc === 'number' && soc !== -128) return Math.max(0, Math.min(100, soc / 10));
    const basic = this.basicStatus()?.['extendedData1'];
    return typeof basic === 'number' && basic > 0 && basic <= 100 ? basic : null;
  }

  readSoc(): number {
    return this.knownSoc() ?? 0;
  }

  /** The level HomeKit showed last, which Homebridge restores from its cache after a restart. */
  private lastShownSoc(): number {
    const value = this.batteryService.getCharacteristic(this.Characteristic.BatteryLevel).value;
    return typeof value === 'number' ? value : 0;
  }

  /** An unknown level is not a low one. */
  readLowBattery(): CharacteristicValue {
    const soc = this.knownSoc();
    return soc !== null && soc <= 20
      ? this.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
      : this.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL;
  }

  readChargingState(): CharacteristicValue {
    return this.readCharging()
      ? this.Characteristic.ChargingState.CHARGING
      : this.Characteristic.ChargingState.NOT_CHARGING;
  }

  readPluggedIn(): boolean {
    return Boolean(this.chrgMgmtData()?.['ccuOnbdChrgrPlugOn']);
  }

  readCharging(): boolean {
    return CHARGING_CODES.has(this.chrgMgmtData()?.['bmsChrgSts'] as number);
  }

  readLockState(): CharacteristicValue {
    const locked = this.basicStatus()?.['lockStatus'];
    return locked
      ? this.Characteristic.LockCurrentState.SECURED
      : this.Characteristic.LockCurrentState.UNSECURED;
  }

  /** remoteClimateStatus === 2: the car is running the PTC resistive heater. */
  readHeatActive(): boolean {
    return this.basicStatus()?.['remoteClimateStatus'] === 2;
  }

  /** remoteClimateStatus === 3: the car is running the AC compressor. */
  readCoolActive(): boolean {
    return this.basicStatus()?.['remoteClimateStatus'] === 3;
  }

  /** Returns the interior temperature for the HeaterCooler CurrentTemperature
   * characteristic. Falls back to 20 °C when no valid reading is cached, so
   * HomeKit always gets a value in range rather than 0 (below the minimum). */
  readInteriorTempForClimate(): number {
    if (this.isTemperatureValid('interiorTemperature')) {
      return this.readTemperature('interiorTemperature');
    }
    return this._lastInteriorTemperature ?? 20;
  }

  readContactState(field: string): CharacteristicValue {
    const value = this.basicStatus()?.[field];
    return value
      ? this.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
      : this.Characteristic.ContactSensorState.CONTACT_DETECTED;
  }

  /** true when the API returned a plausible temperature rather than an
   * unavailable-field sentinel (-128 has been observed on other fields
   * in the same response, e.g. tyre pressures, when a value isn't ready). */
  isTemperatureValid(field: string): boolean {
    const value = this.basicStatus()?.[field];
    return typeof value === 'number' && value > -60 && value < 80;
  }

  readTemperature(field: string): number {
    if (!this.isTemperatureValid(field)) {
      return field === 'interiorTemperature'
        ? (this._lastInteriorTemperature ?? 0)
        : (this._lastExteriorTemperature ?? 0);
    }
    const value = this.basicStatus()![field] as number;
    if (field === 'interiorTemperature') this._lastInteriorTemperature = value;
    else                                  this._lastExteriorTemperature = value;
    return value;
  }

  readTemperatureFault(field: string): CharacteristicValue {
    return this.isTemperatureValid(field)
      ? this.Characteristic.StatusFault.NO_FAULT
      : this.Characteristic.StatusFault.GENERAL_FAULT;
  }

  readSeatHeat(field: string): boolean {
    return Boolean(this.basicStatus()?.[field]);
  }

  readRearDefrost(): boolean {
    return Boolean(this.basicStatus()?.['rmtHtdRrWndSt']);
  }

  // -------------------------------------------------------- answering HomeKit

  /**
   * Runs a HomeKit write without keeping HomeKit waiting for the car. A quick failure is still
   * reported straight back. Anything slower is answered as accepted and finishes in the
   * background, after which the tile is set to what really happened. Rejects only if the
   * command fails before the reply is sent; the commands log their own failures.
   */
  async sendControl(key: ControlKey, value: unknown, command: () => Promise<void>): Promise<void> {
    const id = ++this._requestId;
    this._pending.set(key, { value, id });

    const finished = command()
      // Moving a slider doesn't change anything a status reading reports.
      .then(() => { if (key !== 'heatTemp' && key !== 'coolTemp') this._commandsAccepted++; })
      .finally(() => {
        // A newer tap on the same tile owns it now.
        if (this._pending.get(key)?.id !== id) return;
        this._pending.delete(key);
        this.pushControlCharacteristics();
      });

    let timer: NodeJS.Timeout | undefined;
    const replyDue = new Promise<void>((resolve) => { timer = setTimeout(resolve, HOMEKIT_REPLY_MS); });
    try {
      await Promise.race([finished, replyDue]);
    } finally {
      clearTimeout(timer);
      // If the reply has gone, nobody is left to receive a later rejection.
      finished.catch(() => {});
    }
  }

  private shownOn(key: ControlKey, actual: boolean): boolean {
    const pending = this._pending.get(key);
    return pending ? Boolean(pending.value) : actual;
  }

  private shownActive(key: 'heat' | 'cool', actual: boolean): CharacteristicValue {
    return this.shownOn(key, actual) ? this.Characteristic.Active.ACTIVE : this.Characteristic.Active.INACTIVE;
  }

  private shownLockTarget(): CharacteristicValue {
    const pending = this._pending.get('lock');
    if (pending) return pending.value as CharacteristicValue;
    return this.readLockState() === this.Characteristic.LockCurrentState.SECURED
      ? this.Characteristic.LockTargetState.SECURED
      : this.Characteristic.LockTargetState.UNSECURED;
  }

  // --------------------------------------------------------------- lock write

  /**
   * Handles a HomeKit lock/unlock request. Confirmed working against real
   * hardware. See CHANGELOG.md for history.
   */
  async setLockTarget(value: CharacteristicValue): Promise<void> {
    const wantLocked = value === this.Characteristic.LockTargetState.SECURED;
    this.log.info(`${wantLocked ? 'Locking' : 'Unlocking'} the MG4 via HomeKit...`);

    try {
      const result = wantLocked
        ? await this.client.lockVehicle(this.vin)
        : await this.client.unlockVehicle(this.vin);

      // The control response echoes a fresh basicVehicleStatus with the new
      // lock state when present, so reflect it immediately rather than
      // waiting for the next poll. If it's missing, patch just the lock bit
      // optimistically; the next poll corrects it either way.
      const freshStatus = (result as StatusData | undefined)?.['basicVehicleStatus'] as BasicStatus | undefined;
      this._lastStatus = {
        ...this._lastStatus,
        basicVehicleStatus: {
          ...this.basicStatus(),
          ...(freshStatus ?? { lockStatus: wantLocked ? 1 : 0 }),
        },
      };
      this.lockService.updateCharacteristic(this.Characteristic.LockCurrentState, this.readLockState());
      this.log.info(`${wantLocked ? 'Lock' : 'Unlock'} command succeeded.`);
    } catch (err) {
      this.log.warn(`${wantLocked ? 'Lock' : 'Unlock'} command failed: ${(err as Error).message}`);
      this.lockService.updateCharacteristic(
        this.Characteristic.LockCurrentState,
        this.Characteristic.LockCurrentState.JAMMED,
      );
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  // ---------------------------------------------------------------- writes

  /**
   * One HomeKit switch per physical seat, but the API sets both seats in a
   * single request, so this sends the other seat's last known level along
   * with the one actually being changed, rather than clobbering it to off.
   */
  async setSeatHeat(side: 'left' | 'right', value: boolean): Promise<void> {
    const otherField = side === 'left' ? 'frontRightSeatHeatLevel' : 'frontLeftSeatHeatLevel';
    // Counts a tap on the other seat that's still on its way to the car.
    const otherOn    = this.shownOn(side === 'left' ? 'rightSeat' : 'leftSeat', this.readSeatHeat(otherField));
    const leftLevel  = side === 'left'  ? (value ? 3 : 0) : (otherOn ? 3 : 0);
    const rightLevel = side === 'right' ? (value ? 3 : 0) : (otherOn ? 3 : 0);
    this.log.info(`Setting seat heat via HomeKit: left=${leftLevel ? 'on' : 'off'} right=${rightLevel ? 'on' : 'off'}`);

    try {
      await this.client.controlHeatedSeats(this.vin, { leftLevel, rightLevel });
      this._lastStatus = {
        ...this._lastStatus,
        basicVehicleStatus: {
          ...this.basicStatus(),
          frontLeftSeatHeatLevel:  leftLevel,
          frontRightSeatHeatLevel: rightLevel,
        },
      };
      this.log.info('Seat heat command succeeded.');
    } catch (err) {
      this.log.warn(`Seat heat command failed: ${(err as Error).message}`);
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  /**
   * Handles a HomeKit Active toggle on the "Cabin Heat" tile. Turning on sends
   * startClimate with the compressor off (PTC resistive heater) at _heatTargetTemp.
   * Since the car has only one underlying climate system, a successful "on" also
   * mirrors Active=INACTIVE onto the Cool tile immediately rather than waiting for
   * the next poll.
   */
  async setHeatActive(value: boolean): Promise<void> {
    this.log.info(`${value ? 'Starting' : 'Stopping'} cabin heat pre-conditioning via HomeKit...`);
    const sentTemp = this._heatTargetTemp;
    try {
      if (value) {
        const idx = 3 + Math.round(sentTemp - 17);
        await this.client.startClimate(this.vin, idx, false);
      } else {
        await this.client.stopClimate(this.vin);
      }
      this._lastStatus = {
        ...this._lastStatus,
        basicVehicleStatus: { ...this.basicStatus(), remoteClimateStatus: value ? 2 : 0 },
      };
      if (value) {
        this.coolService?.updateCharacteristic(this.Characteristic.Active, this.Characteristic.Active.INACTIVE);
        this._frontDefrostActive = false;
        this.frontDefrostService?.updateCharacteristic(this.Characteristic.On, false);
      }
      this.log.info('Cabin heat command succeeded.');
    } catch (err) {
      this.log.warn(`Cabin heat command failed: ${(err as Error).message}`);
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    // The slider moved while the car was still starting, unless it has been turned off since.
    // A failure here is logged by setHeatTemperature; the heat itself is on.
    if (value && this._heatTargetTemp !== sentTemp && this.shownOn('heat', true)) {
      await this.setHeatTemperature(this._heatTargetTemp).catch(() => {});
    }
  }

  /**
   * Handles a HomeKit Active toggle on the "Cabin Cool" tile. Turning it ON is
   * refused: sending the AC compressor flag was confirmed on a real MG4 to run
   * the cabin heater at maximum instead of cooling it (see TESTING.md), so this
   * plugin no longer sends that command until the correct one is known. Turning
   * it OFF still works, in case remoteClimateStatus reads 3 from some other
   * trigger and needs stopping from HomeKit.
   */
  async setCoolActive(value: boolean): Promise<void> {
    if (value) {
      this.log.warn(
        'Cabin Cool is disabled: the compressor command is confirmed to heat the cabin at maximum '
        + 'instead of cooling it on real hardware. See TESTING.md.',
      );
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    this.log.info('Stopping cabin cool pre-conditioning via HomeKit...');
    try {
      await this.client.stopClimate(this.vin);
      this._lastStatus = {
        ...this._lastStatus,
        basicVehicleStatus: { ...this.basicStatus(), remoteClimateStatus: 0 },
      };
      this.log.info('Cabin cool command succeeded.');
    } catch (err) {
      this.log.warn(`Cabin cool command failed: ${(err as Error).message}`);
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  /**
   * Handles a HeatingThresholdTemperature change on the "Cabin Heat" tile.
   * Stores the new target and, if that tile is currently active, re-sends
   * startClimate with the updated index so the car adjusts immediately.
   */
  async setHeatTemperature(temp: number): Promise<void> {
    this._heatTargetTemp = temp;
    // Not if it's on its way off: this would queue behind the stop and turn it back on.
    if (this.readHeatActive() && this.shownOn('heat', true)) {
      this.log.info(`Adjusting cabin heat target to ${temp} °C...`);
      try {
        const idx = 3 + Math.round(temp - 17);
        await this.client.startClimate(this.vin, idx, false);
        this.log.info(`Cabin heat target updated to ${temp} °C.`);
      } catch (err) {
        this.log.warn(`Cabin heat temperature update failed: ${(err as Error).message}`);
        throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      }
    }
  }

  /**
   * Handles a CoolingThresholdTemperature change on the "Cabin Cool" tile.
   * Mirror of setHeatTemperature with the compressor on.
   */
  async setCoolTemperature(temp: number): Promise<void> {
    this._coolTargetTemp = temp;
    // Not if it's on its way off: this would queue behind the stop and turn it back on.
    if (this.readCoolActive() && this.shownOn('cool', true)) {
      this.log.info(`Adjusting cabin cool target to ${temp} °C...`);
      try {
        const idx = 3 + Math.round(temp - 17);
        await this.client.startClimate(this.vin, idx, true);
        this.log.info(`Cabin cool target updated to ${temp} °C.`);
      } catch (err) {
        this.log.warn(`Cabin cool temperature update failed: ${(err as Error).message}`);
        throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      }
    }
  }

  async setRearDefrost(value: boolean): Promise<void> {
    this.log.info(`${value ? 'Starting' : 'Stopping'} rear window defrost via HomeKit...`);
    try {
      await this.client.controlRearWindowHeat(this.vin, value);
      this._lastStatus = {
        ...this._lastStatus,
        basicVehicleStatus: { ...this.basicStatus(), rmtHtdRrWndSt: value ? 1 : 0 },
      };
      this.log.info('Rear defrost command succeeded.');
    } catch (err) {
      this.log.warn(`Rear defrost command failed: ${(err as Error).message}`);
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  /**
   * Handles the "Front window defrost" switch. Unlike rear defrost, the car has no
   * dedicated status field for this: remoteClimateStatus is shared with Heat/Cool, and
   * defrost's own value in it isn't confirmed for this vehicle profile (see TESTING.md).
   * So On/Off here tracks only what HomeKit last commanded (_frontDefrostActive), not a
   * value read back from the car - it won't survive a Homebridge restart, which is fine
   * given the car auto-cancels defrost after roughly 10 minutes anyway. Turning on sends
   * the dedicated front-defrost command (fan 5, compressor on, 22 °C - see
   * saic-client.ts) and mirrors Active=INACTIVE onto Heat/Cool, since all three share the
   * one climate system. Turning off sends the general stopClimate command, since the car
   * has no separate stop for defrost specifically.
   */
  async setFrontDefrost(value: boolean): Promise<void> {
    this.log.info(`${value ? 'Starting' : 'Stopping'} front window defrost via HomeKit...`);
    try {
      if (value) {
        await this.client.startFrontDefrost(this.vin);
      } else {
        await this.client.stopClimate(this.vin);
      }
      this._frontDefrostActive = value;
      if (value) {
        this._lastStatus = {
          ...this._lastStatus,
          basicVehicleStatus: { ...this.basicStatus(), remoteClimateStatus: 0 },
        };
        this.heatService?.updateCharacteristic(this.Characteristic.Active, this.Characteristic.Active.INACTIVE);
        this.coolService?.updateCharacteristic(this.Characteristic.Active, this.Characteristic.Active.INACTIVE);
      }
      this.log.info('Front defrost command succeeded.');
    } catch (err) {
      this.log.warn(`Front defrost command failed: ${(err as Error).message}`);
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  // ---------------------------------------------------------------- polling

  /** Called by the platform on its poll interval. Pushes fresh values into HomeKit. */
  async refresh(): Promise<void> {
    const lastKnownUnplugged = this.chrgMgmtData()?.['ccuOnbdChrgrPlugOn'] === 0;
    const skipCharging = lastKnownUnplugged && this._chargingSkipStreak < MgSaicAccessory.CHARGING_RECHECK_CYCLES;

    const commandsBefore = this._commandsAccepted;

    const [statusResult, firstChargingResult] = await Promise.allSettled([
      this.client.vehicleStatus(this.vin),
      skipCharging ? Promise.resolve(null) : this.client.chargingStatus(this.vin),
    ]);
    let chargingResult = firstChargingResult;
    let chargingSkipped = skipCharging;

    const mileage = statusResult.status === 'fulfilled'
      ? (statusResult.value as { basicVehicleStatus?: BasicStatus } | null)?.basicVehicleStatus?.['mileage']
      : undefined;
    const drivenTo = typeof mileage === 'number' && mileage > 0 ? mileage : undefined;
    if (skipCharging && drivenTo !== undefined
      && this._mileageAtCharging !== undefined && drivenTo !== this._mileageAtCharging) {
      this.log.debug('The car has been driven since the last battery reading: checking it again.');
      chargingSkipped = false;
      [chargingResult] = await Promise.allSettled([this.client.chargingStatus(this.vin)]);
    }

    // Re-throw auth errors so the platform can clear the token and re-login.
    // Check both results; if either is an auth error, surface it.
    for (const result of [statusResult, chargingResult]) {
      if (result.status === 'rejected') {
        const err = result.reason as Error;
        if (err instanceof SaicError && (err.code === 401 || err.code === 403)) throw err;
      }
    }

    if (statusResult.status === 'fulfilled' && this._commandsAccepted !== commandsBefore) {
      // This reading may predate the command, and would undo what the car just confirmed.
      this.log.debug('A command finished during this refresh: ignoring its possibly older status.');
    } else if (statusResult.status === 'fulfilled') {
      this._lastStatus = statusResult.value as StatusData;
      this.detectLockEngaged();
      this.pushStatusCharacteristics();
    } else {
      this.log.warn(`Status refresh failed: ${(statusResult.reason as Error).message}`);
    }

    if (chargingSkipped) {
      this._chargingSkipStreak++;
      this.log.debug('Skipping charging refresh: charger was last seen unplugged.');
    } else if (chargingResult.status === 'fulfilled') {
      this._chargingSkipStreak = 0;
      this._lastCharging = chargingResult.value as ChargingData;
      if (drivenTo !== undefined) this._mileageAtCharging = drivenTo;
      this.pushChargingCharacteristics();
    } else {
      this._chargingSkipStreak = 0;
      this.log.warn(`Charging refresh failed: ${(chargingResult.reason as Error).message}`);
    }
  }

  /**
   * Watches for the lockStatus transition unlocked -> locked - the "just arrived
   * home, about to plug in" moment. If the charger isn't already known to be
   * plugged in, kicks off startLockRefreshSequence() so a plug-in right after
   * locking is caught within a few minutes rather than waiting out the charging
   * skip streak (up to CHARGING_RECHECK_CYCLES polls) or the full poll interval.
   * Ported from mg-saic-ha's lock-engaged post-shutdown refresh trigger.
   */
  private detectLockEngaged(): void {
    const lockStatus = this.basicStatus()?.['lockStatus'] as number | undefined;
    if (this._prevLockStatus === 0 && lockStatus === 1 && !this.readPluggedIn()) {
      this.startLockRefreshSequence();
    }
    if (lockStatus !== undefined) this._prevLockStatus = lockStatus;
  }

  /** Starts the rapid refresh sequence, unless one is already running. */
  private startLockRefreshSequence(): void {
    if (this._lockRefreshTimer) {
      this.log.debug('Lock-triggered refresh sequence already running - not starting a second one.');
      return;
    }
    this.log.debug('Car locked while unplugged - starting rapid refresh sequence to catch plug-in.');
    this.scheduleLockRefreshStep(0);
  }

  private scheduleLockRefreshStep(step: number): void {
    if (step >= MgSaicAccessory.LOCK_REFRESH_SEQUENCE_MS.length) {
      this._lockRefreshTimer = undefined;
      return;
    }
    this._lockRefreshTimer = setTimeout(() => {
      void this.runLockRefreshStep(step);
    }, MgSaicAccessory.LOCK_REFRESH_SEQUENCE_MS[step]);
  }

  /** Runs one extra poll, forcing a real charging check regardless of the skip streak. */
  private async runLockRefreshStep(step: number): Promise<void> {
    this._chargingSkipStreak = MgSaicAccessory.CHARGING_RECHECK_CYCLES;
    try {
      await this.refresh();
    } catch (err) {
      this.log.debug(`Lock-triggered refresh failed: ${(err as Error).message}`);
    }
    if (this.readPluggedIn()) {
      this.log.debug('Plug-in detected - ending rapid refresh sequence.');
      this._lockRefreshTimer = undefined;
      return;
    }
    this.scheduleLockRefreshStep(step + 1);
  }

  /** The tiles HomeKit can change, showing any request still on its way to the car. */
  private pushControlCharacteristics(): void {
    // Without this, locking with the key leaves the Home app on "Unlocking..." because
    // the state it's aiming for still says unlocked.
    if (this._pending.has('lock') || this.basicStatus()?.['lockStatus'] !== undefined) {
      this.lockService.updateCharacteristic(this.Characteristic.LockTargetState, this.shownLockTarget());
    }
    this.heatService?.updateCharacteristic(this.Characteristic.Active, this.shownActive('heat', this.readHeatActive()));
    this.heatService?.updateCharacteristic(
      this.Characteristic.CurrentHeaterCoolerState,
      this.readHeatActive() ? this.Characteristic.CurrentHeaterCoolerState.HEATING : this.Characteristic.CurrentHeaterCoolerState.INACTIVE,
    );
    this.coolService?.updateCharacteristic(this.Characteristic.Active, this.shownActive('cool', this.readCoolActive()));
    this.coolService?.updateCharacteristic(
      this.Characteristic.CurrentHeaterCoolerState,
      this.readCoolActive() ? this.Characteristic.CurrentHeaterCoolerState.COOLING : this.Characteristic.CurrentHeaterCoolerState.INACTIVE,
    );
    this.leftSeatHeatService?.updateCharacteristic(
      this.Characteristic.On, this.shownOn('leftSeat', this.readSeatHeat('frontLeftSeatHeatLevel')),
    );
    this.rightSeatHeatService?.updateCharacteristic(
      this.Characteristic.On, this.shownOn('rightSeat', this.readSeatHeat('frontRightSeatHeatLevel')),
    );
    this.rearDefrostService?.updateCharacteristic(
      this.Characteristic.On, this.shownOn('rearDefrost', this.readRearDefrost()),
    );
    this.frontDefrostService?.updateCharacteristic(
      this.Characteristic.On, this.shownOn('frontDefrost', this._frontDefrostActive),
    );
  }

  private pushBatteryLevel(): void {
    const soc = this.knownSoc();
    if (soc === null) return;
    this.batteryService.updateCharacteristic(this.Characteristic.BatteryLevel, soc);
    this.batteryService.updateCharacteristic(this.Characteristic.StatusLowBattery, this.readLowBattery());
  }

  pushStatusCharacteristics(): void {
    if (this.basicStatus()?.['lockStatus'] !== undefined) {
      this.lockService.updateCharacteristic(this.Characteristic.LockCurrentState, this.readLockState());
    }
    this.pushControlCharacteristics();
    this.pushBatteryLevel();
    if (this.heatService && this.coolService) {
      const interiorTemp = this.readInteriorTempForClimate();
      this.heatService.updateCharacteristic(this.Characteristic.CurrentTemperature, interiorTemp);
      this.coolService.updateCharacteristic(this.Characteristic.CurrentTemperature, interiorTemp);
    }
    if (this.enableDoorSensors && this.contactServices) {
      for (const [[, field], i] of DOOR_FIELDS.map((entry, idx) => [entry, idx] as const)) {
        this.contactServices[i].updateCharacteristic(
          this.Characteristic.ContactSensorState, this.readContactState(field),
        );
      }
    }
    if (this.enableTemperatureSensors && this.interiorTempService && this.exteriorTempService) {
      this.interiorTempService.updateCharacteristic(
        this.Characteristic.CurrentTemperature, this.readTemperature('interiorTemperature'),
      );
      this.interiorTempService.updateCharacteristic(
        this.Characteristic.StatusFault, this.readTemperatureFault('interiorTemperature'),
      );
      this.exteriorTempService.updateCharacteristic(
        this.Characteristic.CurrentTemperature, this.readTemperature('exteriorTemperature'),
      );
      this.exteriorTempService.updateCharacteristic(
        this.Characteristic.StatusFault, this.readTemperatureFault('exteriorTemperature'),
      );
    }
  }

  pushChargingCharacteristics(): void {
    this.pushBatteryLevel();
    this.batteryService.updateCharacteristic(this.Characteristic.ChargingState, this.readChargingState());
    this.outletService.updateCharacteristic(this.Characteristic.On, this.readPluggedIn());
    this.outletService.updateCharacteristic(this.Characteristic.OutletInUse, this.readCharging());
  }
}

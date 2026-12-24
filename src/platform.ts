import type { API, PlatformAccessory, Logging, PlatformConfig } from 'homebridge';
import { SaicClient, SaicError } from './saic-client.js';
import { MgSaicAccessory } from './accessory.js';

const PLUGIN_NAME   = 'homebridge-mg-saic';
const PLATFORM_NAME = 'MgSaic';

export class MgSaicPlatform {
  private log: Logging;
  private config: PlatformConfig;
  private api: API;
  private accessories: PlatformAccessory[] = [];

  private password: string;
  private region: string;
  private pollIntervalMs: number;
  private enablePreconditioning: boolean;
  private enableDoorSensors: boolean;
  private enableTemperatureSensors: boolean;
  private enableHeatedSeats: boolean;
  private enableRearDefrost: boolean;
  private enableFrontDefrost: boolean;
  private configuredVin: string | undefined;

  private client: SaicClient;
  private vehicle?: MgSaicAccessory;

  constructor(log: Logging, config: PlatformConfig, api: API) {
    this.log    = log;
    this.config = config;
    this.api    = api;

    if (!config?.['username']) {
      this.log.warn('No username configured, MG SAIC platform will not start.');
      // Satisfy TypeScript: initialise fields to safe defaults and bail.
      this.password             = '';
      this.region               = 'Australia';
      this.pollIntervalMs       = 900_000;
      this.enablePreconditioning    = false;
      this.enableDoorSensors        = false;
      this.enableTemperatureSensors = false;
      this.enableHeatedSeats        = false;
      this.enableRearDefrost        = false;
      this.enableFrontDefrost       = false;
      this.client = new SaicClient(this.region, { log });
      return;
    }

    this.password = (config['password'] as string | undefined) || process.env['MG_SAIC_PASSWORD'] || '';
    if (!this.password) {
      this.log.warn('No password configured (config.password or MG_SAIC_PASSWORD env var), MG SAIC platform will not start.');
      this.region               = 'Australia';
      this.pollIntervalMs       = 900_000;
      this.enablePreconditioning    = false;
      this.enableDoorSensors        = false;
      this.enableTemperatureSensors = false;
      this.enableHeatedSeats        = false;
      this.enableRearDefrost        = false;
      this.enableFrontDefrost       = false;
      this.client = new SaicClient(this.region, { log });
      return;
    }

    this.region               = (config['region'] as string | undefined) || 'Australia';
    this.pollIntervalMs       = Math.max(5, (config['pollIntervalMinutes'] as number | undefined) ?? 15) * 60 * 1000;
    this.enablePreconditioning    = (config['enablePreconditioning']    as boolean | undefined) ?? true;
    this.enableDoorSensors        = (config['enableDoorSensors']        as boolean | undefined) ?? true;
    this.enableTemperatureSensors = (config['enableTemperatureSensors'] as boolean | undefined) ?? false;
    // Off by default: writable controls not yet confirmed against real hardware when this
    // was written (unlike lock/unlock). See TESTING.md before turning them on. There is no
    // equivalent enableWindowControls option: window open/close was tried and confirmed not
    // to work on a real MG4, see README.md and CHANGELOG.md, so it was removed entirely.
    this.enableHeatedSeats  = (config['enableHeatedSeats']  as boolean | undefined) ?? false;
    this.enableRearDefrost  = (config['enableRearDefrost']  as boolean | undefined) ?? false;
    this.enableFrontDefrost = (config['enableFrontDefrost'] as boolean | undefined) ?? false;
    this.configuredVin      = config['vin'] as string | undefined;

    this.client = new SaicClient(this.region, { log });

    this.api.on('didFinishLaunching', () => void this.didFinishLaunching());
  }

  /** Homebridge calls this once per cached accessory on startup. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.push(accessory);
  }

  /**
   * Keeps trying until the car is found. After a power cut Homebridge is often up before the
   * internet is, and giving up here used to leave the plugin dead until the next restart.
   */
  async didFinishLaunching(attempt = 0): Promise<void> {
    const result = await this.start();
    if (result === 'started') return;
    // Only a network failure is retried quickly. If SAIC itself said no, repeating the login
    // risks having the account paused, so wait the full poll interval.
    const quick = [60_000, 300_000][attempt];
    const delay = result === 'offline' && quick ? Math.min(quick, this.pollIntervalMs) : this.pollIntervalMs;
    this.log.info(`Will try to find the car again in ${Math.round(delay / 60_000)} min.`);
    setTimeout(() => void this.didFinishLaunching(attempt + 1), delay);
  }

  private async start(): Promise<'started' | 'offline' | 'refused'> {
    const failure = (err: unknown): 'offline' | 'refused' => (err instanceof SaicError ? 'refused' : 'offline');
    if (!this.client.isLoggedIn) {
      try {
        await this.client.login(this.config['username'] as string, this.password);
        this.log.info('Logged in to the SAIC gateway.');
      } catch (err) {
        this.log.warn(`Login failed: ${(err as Error).message}`);
        // With a VIN set the car is already known, and polling logs in again by itself.
        if (!this.configuredVin) return failure(err);
      }
    }

    type VehicleListEntry = { vin: string; series?: string; modelName?: string; brandName?: string };
    let vin = this.configuredVin;
    let vehicles: VehicleListEntry[] = [];
    try {
      const list = await this.client.vehicleList() as {
        vinList?: VehicleListEntry[];
        vehicles?: VehicleListEntry[];
      };
      vehicles = list.vinList ?? list.vehicles ?? [];
    } catch (err) {
      this.log.warn(`Could not fetch vehicle list: ${(err as Error).message}`);
      if (!vin) return failure(err);
    }

    if (!vin) {
      if (vehicles.length === 0) {
        this.log.warn('No vehicles returned by the account.');
        return 'refused';
      }
      if (vehicles.length > 1) {
        this.log.warn(
          `Account returned ${vehicles.length} vehicles; this plugin exposes one only. `
          + 'Set the "vin" option in config to pin a specific vehicle. Using the first one for now.',
        );
      }
      vin = vehicles[0].vin;
    }

    // The vehicle's series code (e.g. "EH32...") pins which climate control behaviour
    // applies - different MG4 sub-variants (e.g. the entry-level "Urban" AH4EM) use a
    // different climate protocol than the standard EH32 this plugin targets, per
    // townsmcp/mg-saic-ha's vehicle profiles. Logged so a report of unexpected
    // pre-conditioning behaviour can be matched against the right profile.
    const matchedVehicle = vehicles.find((v) => v.vin === vin);
    if (matchedVehicle?.series) {
      const name = [matchedVehicle.brandName, matchedVehicle.modelName].filter(Boolean).join(' ');
      this.log.info(`Vehicle series: ${matchedVehicle.series}${name ? ` (${name})` : ''}`);
    }

    this.registerAccessory(vin);
    this.startPolling();
    return 'started';
  }

  registerAccessory(vin: string): void {
    const uuid = this.api.hap.uuid.generate(`mg-saic-${vin}`);
    let platformAccessory = this.accessories.find((a) => a.UUID === uuid);

    const isNew = !platformAccessory;
    if (!platformAccessory) {
      platformAccessory = new this.api.platformAccessory('MG4', uuid);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [platformAccessory]);
      this.accessories.push(platformAccessory);
    }

    this.vehicle = new MgSaicAccessory(platformAccessory, this.client, {
      vin,
      log:                    this.log,
      api:                    this.api,
      enablePreconditioning:    this.enablePreconditioning,
      enableDoorSensors:        this.enableDoorSensors,
      enableTemperatureSensors: this.enableTemperatureSensors,
      enableHeatedSeats:        this.enableHeatedSeats,
      enableRearDefrost:        this.enableRearDefrost,
      enableFrontDefrost:       this.enableFrontDefrost,
    });

    // The accessory constructor above adds or reuses services according to the current
    // enable* config. When it came from the cache, those additions only exist in memory
    // until the cached copy on disk is rewritten - Homebridge's API contract is that a
    // plugin mutating a cached accessory calls this itself. Without it the on-disk cache
    // keeps describing whatever set of services the previous run had, which is exactly
    // the kind of drift that makes a newly enabled switch fail to show up in the Home app.
    if (!isNew) {
      this.api.updatePlatformAccessories([platformAccessory]);
    }
  }

  startPolling(): void {
    const poll = async (): Promise<void> => {
      if (!this.vehicle) return;

      // Ensure we are logged in before polling. If the token has been cleared
      // by a 401/403 response, re-login here rather than waiting for the next
      // tick so the very next poll still gets fresh data.
      if (!this.client.isLoggedIn) {
        try {
          await this.client.login(this.config['username'] as string, this.password);
          this.log.info('Re-logged in to the SAIC gateway.');
        } catch (err) {
          this.log.warn(`Re-login failed: ${(err as Error).message}`);
          return;
        }
      }

      try {
        await this.vehicle.refresh();
      } catch (err) {
        // If the refresh itself surfaced a 401/403 (token expired mid-poll),
        // clear the token so the next poll cycle re-logs in automatically.
        if (err instanceof SaicError && (err.code === 401 || err.code === 403)) {
          this.log.warn('Session expired during refresh — will re-login on next poll.');
          this.client.token = '';
        } else {
          this.log.warn(`Refresh failed: ${(err as Error).message}`);
        }
      }
    };

    // First poll shortly after startup, then on the configured interval.
    setTimeout(() => void poll(), 10_000);
    setInterval(() => void poll(), this.pollIntervalMs);
  }
}

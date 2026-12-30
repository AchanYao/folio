import type { ExecutionDriverType } from "@shared/dto/execution-driver.js";
import type { ExecutionDriver, ExecutionDriverRegistry } from "../domain/ports/execution-driver.js";

export class InMemoryExecutionDriverRegistry implements ExecutionDriverRegistry {
  private readonly drivers = new Map<ExecutionDriverType, ExecutionDriver>();

  constructor(drivers: readonly ExecutionDriver[]) {
    for (const driver of drivers) {
      if (this.drivers.has(driver.type)) throw new Error("Duplicate execution driver");
      this.drivers.set(driver.type, driver);
    }
  }

  require(type: ExecutionDriverType): ExecutionDriver {
    const driver = this.drivers.get(type);
    if (!driver) throw new Error("Unknown execution driver");
    return driver;
  }
}

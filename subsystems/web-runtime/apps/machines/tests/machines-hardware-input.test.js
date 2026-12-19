// UpdateHardware's input is typed. It took any object, so an agent's {memoryMb: 2048}
// was saved and never applied; now the short names convert and anything else is refused.
import { test, expect } from "bun:test";
import { HardwareInput, storedHardware } from "../src/server/rpc/MachinesComponentRpc.js";

test("short names become the stored form the engine applies", () => {
  expect(storedHardware({ memoryGb: 2 })).toEqual({ memory: { sizeBytes: 2147483648, sizeString: "2048MiB" } });
  expect(storedHardware({ memoryMb: 1024, cpuCores: 2 })).toEqual({ cpu: { cores: 2 }, memory: { sizeBytes: 1073741824, sizeString: "1024MiB" } });
  expect(storedHardware({ cpu: { cores: 4 } })).toEqual({ cpu: { cores: 4 } });
});

test("the schema refuses unknown or empty hardware instead of saving it", () => {
  expect(HardwareInput.safeParse({ memoryGb: 2 }).success).toBe(true);
  expect(HardwareInput.safeParse({ memory: { sizeBytes: 2147483648 } }).success).toBe(true);
  expect(HardwareInput.safeParse({ ram: "2GB" }).success).toBe(false);
  expect(HardwareInput.safeParse({}).success).toBe(false);
});

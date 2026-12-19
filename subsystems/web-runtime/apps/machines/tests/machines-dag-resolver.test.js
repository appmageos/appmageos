import { test, expect, describe } from "bun:test";
import { WorkloadDagResolver } from "../src/server/services/machines/managers/WorkloadDagResolver.js";

describe("WorkloadDagResolver (Topological Dependency Sorter & Wave Dispatcher)", () => {
  test("1. Empty or independent components resolve to a single wave", () => {
    expect(WorkloadDagResolver.resolveWaves([])).toEqual([]);

    const comps = [
      { id: "c1", dependencies: [] },
      { id: "c2", dependencies: [] }
    ];
    const waves = WorkloadDagResolver.resolveWaves(comps);
    expect(waves).toHaveLength(1);
    expect(waves[0]).toHaveLength(2);
  });

  test("2. Linear dependency resolves to sequential waves", () => {
    // db starts first -> backend waits for db -> frontend waits for backend
    const db = { id: "db", dependencies: [] };
    const backend = { id: "backend", dependencies: [{ componentId: "db" }] };
    const frontend = { id: "frontend", dependencies: [{ componentId: "backend" }] };

    const waves = WorkloadDagResolver.resolveWaves([frontend, db, backend]);
    expect(waves).toHaveLength(3);
    expect(waves[0][0].id).toBe("db");
    expect(waves[1][0].id).toBe("backend");
    expect(waves[2][0].id).toBe("frontend");
  });

  test("3. Throws descriptive error upon cycle detection", () => {
    // c1 -> c2 -> c1 (Cycle)
    const c1 = { id: "c1", dependencies: [{ componentId: "c2" }] };
    const c2 = { id: "c2", dependencies: [{ componentId: "c1" }] };

    expect(() => {
      WorkloadDagResolver.resolveWaves([c1, c2]);
    }).toThrow("Dependency cycle detected");
  });
});

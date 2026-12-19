/**
 * WorkloadDagResolver — Topological Dependency Sorter & Wave Generator
 */
export class WorkloadDagResolver {
  /**
   * Resolve execution waves for a set of components.
   * @param {Array<Object>} components
   * @returns {Array<Array<Object>>} Sequential waves of concurrently runnable components
   */
  static resolveWaves(components = []) {
    if (!components.length) return [];

    const compMap = new Map(components.map(c => [c.id, c]));
    const inDegree = new Map();
    const adjList = new Map();

    for (const c of components) {
      inDegree.set(c.id, 0);
      adjList.set(c.id, []);
    }

    // Build DAG from dependencies
    for (const c of components) {
      const deps = c.dependencies || [];
      for (const dep of deps) {
        if (compMap.has(dep.componentId)) {
          // dep.componentId must start before c.id
          adjList.get(dep.componentId).push(c.id);
          inDegree.set(c.id, (inDegree.get(c.id) || 0) + 1);
        }
      }
    }

    const waves = [];
    let currentWave = [];

    // Initial wave: components with 0 in-degree
    for (const [id, deg] of inDegree.entries()) {
      if (deg === 0) {
        currentWave.push(compMap.get(id));
      }
    }

    let processedCount = 0;

    while (currentWave.length > 0) {
      waves.push(currentWave);
      processedCount += currentWave.length;
      const nextWave = [];

      for (const item of currentWave) {
        for (const neighborId of adjList.get(item.id)) {
          const newDeg = inDegree.get(neighborId) - 1;
          inDegree.set(neighborId, newDeg);
          if (newDeg === 0) {
            nextWave.push(compMap.get(neighborId));
          }
        }
      }

      currentWave = nextWave;
    }

    if (processedCount !== components.length) {
      throw new Error("Dependency cycle detected in Workload component DAG");
    }

    return waves;
  }
}

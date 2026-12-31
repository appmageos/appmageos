/**
 * The data an app container keeps in volumes of its own, such as a database. Such a volume has no name of its own ("anonymous" for
 * the engine) and only this machine's containers use it. It goes with the machine. A volume that somebody named, or that another
 * container uses, is never counted and never deleted here.
 */
const missing = (error) => error?.statusCode === 404;
const unlessGone = (work) => work.catch((error) => { if (missing(error)) return null; throw error; });

/** Names of those volumes of the containers called NAMES, all of one machine. Throws when the engine can't say. */
export async function ownVolumes(engine, names) {
  const boxes = (await Promise.all(names.map((name) => unlessGone(engine.getInstance(name))))).filter(Boolean);
  const mounted = new Set(boxes.flatMap((box) => box.Mounts || []).filter((mount) => mount.Type === "volume" && mount.Name).map((mount) => mount.Name));
  const own = await Promise.all([...mounted].map(async (volume) => {
    if ((await unlessGone(engine.getVolume(volume)))?.Anonymous !== true) return null;
    const users = await engine.volumeUsers(volume);
    return users.every((name) => names.includes(name)) ? volume : null;
  }));
  return own.filter(Boolean);
}

/** How many there are and how much is in them; `bytes` is null when the engine doesn't say. */
export async function ownDataOf(engine, name) {
  try {
    const own = await ownVolumes(engine, [name]);
    const sizes = own.length ? await engine.volumeSizes().catch(() => new Map()) : new Map();
    return { volumes: own.length, bytes: own.every((volume) => Number.isFinite(sizes.get(volume))) ? own.reduce((sum, volume) => sum + sizes.get(volume), 0) : null };
  } catch { return { volumes: null, bytes: null }; }
}

/** The engine deletes them with the container but doesn't say when that failed. Returns those that are still there after one more try. */
export async function deleteVolumes(engine, volumes) {
  const left = await Promise.all(volumes.map((volume) => engine.deleteVolume(volume).then(() => null, (error) => (missing(error) ? null : volume))));
  return left.filter(Boolean);
}
